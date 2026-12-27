/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Attaches the built-in Sunbeam MCP server to a session (#66). Transport by what the agent advertises: MCP over
 * ACP (no extra process or port), else loopback HTTP with a per-session bearer token, else a stdio bridge to that
 * endpoint. The server's tools are bound to the session's roots; the registration ends with the connection.
 * No VS Code API: trust and settings come in through `groups`, read at every setup and every MCP request, so
 * turning a group off takes effect at the agent's next call.
 */
import { type AcpConnection } from '../acp/AcpConnection';
import { type McpServerHandle, type McpServerSpec, type SessionRoots } from '../acp/types';
import { errorMessage, type Logger } from '../util/logger';
import { type IdeContextSource } from './ide/ideContext';
import { createSunbeamMcpServer, SUNBEAM_MCP_NAME } from './ide/ideServer';
import { type LoopbackMcpServer } from './LoopbackMcpServer';
import { ProposalTracker } from './ui/proposals';
import { type UiControlPort } from './ui/uiControl';
import { type ConfigControlPort } from './config/configControl';
import { type DelegationPort } from './delegation/delegationControl';
import { LaunchTracker } from './delegation/launches';
import { type BrowserPort } from './browser/browserControl';
import { type BrowserPages } from './browser/browserPages';

/** How the stdio bridge is launched: VS Code's own runtime running `dist/mcpBridge.js`. */
interface BridgeLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The tool groups that are on (all off in an untrusted workspace). */
interface SunbeamMcpGroups {
  /** `sunbeam.mcp.ideContext` (#66). */
  ideContext: boolean;
  /** `sunbeam.mcp.uiControl` (#158). */
  uiControl: boolean;
  /** `sunbeam.mcp.configuration` (#158). */
  configuration: boolean;
  /** `sunbeam.mcp.delegation` (#29). */
  delegation: boolean;
  /** `sunbeam.mcp.browser` (#71); also needs VS Code's browser tools (`browser.available`). Absent = off. */
  browser?: boolean;
}

/** What the host knows about the session it attaches to. */
export interface AttachedSession {
  /** Names the session once known (a new session's id comes with the `session/new` answer). */
  caller: () => string | undefined;
  /** A delegate (#29) gets no delegation tools: nesting depth is 1. */
  delegate: boolean;
}

export interface BuiltinMcpHostOptions {
  groups: () => SunbeamMcpGroups;
  source: IdeContextSource;
  /** The UI control group's access to Sunbeam (#158; bound once the views exist); the group is off without it. */
  ui?: (() => UiControlPort | undefined) | undefined;
  /** The configuration group's access to settings (#158); the group is off without it. */
  config?: ConfigControlPort | undefined;
  /** The delegation group's access to delegate sessions (#29; bound late); the group is off without it. */
  delegation?: (() => DelegationPort | undefined) | undefined;
  /** `sunbeam.delegation.waitSeconds` in milliseconds. */
  delegationWaitMs?: (() => number) | undefined;
  /** The browser group's access to VS Code's integrated browser (#71); the group is off without it. */
  browser?:
    | {
        port: BrowserPort;
        pages: BrowserPages;
        /** Whether VS Code offers every browser tool now (read at every setup and MCP request). */
        available: () => boolean;
      }
    | undefined;
  loopback: LoopbackMcpServer;
  bridge: BridgeLaunch;
  version: string;
  logger: Logger;
}

/** The connection surface the host needs (`AcpConnection`; fakes in tests). */
export type McpConnection = Pick<
  AcpConnection,
  'capabilities' | 'registerMcpServer' | 'onDisconnected' | 'isConnected'
>;

/** How long the delegation tools wait for a turn by default (below common 60 s MCP client timeouts). */
const DEFAULT_DELEGATION_WAIT_MS = 45_000;

export class BuiltinMcpHost {
  constructor(private readonly o: BuiltinMcpHostOptions) {}

  /**
   * The `mcpServers` entry for a setup request, or undefined when every group is off or no transport fits.
   * Never throws.
   */
  async attach(
    connection: McpConnection,
    roots: SessionRoots,
    session: AttachedSession = { caller: () => undefined, delegate: false },
  ): Promise<McpServerSpec | undefined> {
    const { caller } = session;
    if (!this.anyGroup(session)) return undefined;
    const allRoots = [roots.cwd, ...roots.additionalDirectories];
    // Proposals outlive the per-request server: one tracker for the session's registration.
    const proposals = new ProposalTracker();
    // Delegate launches too (#29): `delegate` may answer before a slow launch has given the delegate its id.
    const launches = new LaunchTracker();
    // Set when the agent's connection closes: a browser call still waiting then must not leave pages or grants.
    const life = { ended: false };
    const factory = () => {
      const groups = this.o.groups();
      const ui = this.o.ui?.();
      const delegation = this.delegationPort(session);
      const browser = this.browserGroup();
      return createSunbeamMcpServer({
        roots: allRoots,
        source: groups.ideContext ? this.o.source : undefined,
        ui: groups.uiControl && ui ? { port: ui, caller, roots: allRoots, proposals } : undefined,
        config: groups.configuration ? this.o.config : undefined,
        delegation: delegation
          ? {
              port: delegation,
              caller,
              waitMs: () => this.o.delegationWaitMs?.() ?? DEFAULT_DELEGATION_WAIT_MS,
              launches,
            }
          : undefined,
        browser: browser
          ? {
              port: browser.port,
              pages: browser.pages,
              caller,
              roots: allRoots,
              active: () => !life.ended,
            }
          : undefined,
        version: this.o.version,
      });
    };
    const support = connection.capabilities.mcp;
    let handle: McpServerHandle | undefined;
    try {
      if (support.acp) handle = connection.registerMcpServer(SUNBEAM_MCP_NAME, factory);
      if (!handle && (support.http || support.stdio)) {
        const reg = await this.o.loopback.register(factory);
        const spec: McpServerSpec = support.http
          ? {
              transport: 'http',
              name: SUNBEAM_MCP_NAME,
              url: reg.url,
              headers: { Authorization: `Bearer ${reg.token}` },
            }
          : {
              transport: 'stdio',
              name: SUNBEAM_MCP_NAME,
              command: this.o.bridge.command,
              args: this.o.bridge.args,
              env: { ...this.o.bridge.env, SUNBEAM_MCP_URL: reg.url, SUNBEAM_MCP_TOKEN: reg.token },
            };
        handle = { spec, dispose: () => reg.dispose() };
      }
    } catch (err) {
      this.o.logger.warn(`Sunbeam MCP server not attached: ${errorMessage(err)}`);
      return undefined;
    }
    if (!handle) {
      this.o.logger.info(
        'Sunbeam MCP server not attached: the agent advertises no MCP transport Sunbeam can serve.',
      );
      return undefined;
    }
    const registration = handle;
    const sub = connection.onDisconnected(() => {
      sub.dispose();
      life.ended = true;
      void registration.dispose();
      this.endBrowserSession(caller());
    });
    // The loopback listener may still have been binding when the agent exited: that disconnect fired before the
    // subscription above, so check again and end the route now (review finding on #163).
    if (!connection.isConnected) {
      sub.dispose();
      void registration.dispose();
      return undefined;
    }
    return registration.spec;
  }

  private anyGroup(session: AttachedSession): boolean {
    const groups = this.o.groups();
    return (
      groups.ideContext ||
      (groups.uiControl && this.o.ui?.() !== undefined) ||
      (groups.configuration && this.o.config !== undefined) ||
      this.delegationPort(session) !== undefined ||
      this.browserGroup() !== undefined
    );
  }

  /** The browser group when it is on and VS Code offers its browser tools. */
  private browserGroup() {
    const browser = this.o.browser;
    if (!browser || this.o.groups().browser !== true || !browser.available()) return undefined;
    return browser;
  }

  /** The session ended (#71): close the browser pages it opened, release the ones the user shared. */
  private endBrowserSession(sessionId: string | undefined): void {
    const browser = this.o.browser;
    if (!browser || !sessionId) return;
    for (const pageId of browser.pages.release(sessionId)) void browser.port.closePage(pageId);
  }

  /** The delegation port when that group is on and the session is not a delegate itself. */
  private delegationPort(session: AttachedSession): DelegationPort | undefined {
    if (session.delegate || !this.o.groups().delegation) return undefined;
    return this.o.delegation?.();
  }
}
