/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * VS Code side of the MCP server configuration (#66): reads `sunbeam.mcpServers`, the harness entry and the
 * session's `.mcp.json`, and tells the user once per harness and server when one is not sent.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import * as vscode from 'vscode';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import { isExecutableFile } from '../harness/localCli';
import { type Logger } from '../util/logger';
import { type ManagedMcpServers } from './ManagedMcpServers';
import { describeApproval, McpJsonApprovals, type ApprovalStore } from './mcpJsonApprovals';
import {
  layerMcpServerSettings,
  mcpServerChoices,
  type McpSelection,
  type McpServerChoice,
  type SkippedMcpServer,
} from './mcpServers';
import { resolveMcpServers, type ResolvedMcpServers } from './resolveMcpServers';

const ALLOW = 'Allow';
const DENY = "Don't Allow";

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export class McpServerSettings {
  /** Configuration warnings and skipped servers already shown (each once per window). */
  private readonly shown = new Set<string>();
  /** Repository `.mcp.json` approvals (review finding on #161), kept in `globalState` on this machine. */
  readonly approvals: McpJsonApprovals;

  constructor(
    private readonly registry: HarnessRegistry,
    private readonly logger: Logger,
    store: ApprovalStore,
    /** #159: the managed servers (`globalState`). */
    private readonly managed: ManagedMcpServers,
  ) {
    this.approvals = new McpJsonApprovals(store, async (request) => {
      const choice = await vscode.window.showWarningMessage(
        `Allow the MCP servers in ${request.file}?`,
        { modal: true, detail: describeApproval(request) },
        ALLOW,
        DENY,
      );
      const approved = choice === ALLOW;
      this.logger.info(
        `${request.file}: MCP servers ${approved ? 'approved' : 'declined'} (${request.hash.slice(0, 12)}).`,
      );
      return approved;
    });
  }

  /** The servers for a session of `harnessId` in `cwd`; `selection`: its Default/Custom choice (#159). */
  resolve(harnessId: string, cwd: string, selection?: McpSelection): Promise<ResolvedMcpServers> {
    const def = this.registry.get(harnessId);
    return resolveMcpServers(
      {
        harnessId,
        harnessServers: def?.mcpServers,
        readMcpJson: def?.readMcpJson,
        globalServers: settingsServers(),
        managedServers: this.managed.all(),
        selection,
        cwd,
        vars: {
          userHome: os.homedir(),
          workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
          cwd,
          env: process.env,
        },
        platform: process.platform,
      },
      {
        readFile: readIfExists,
        isExecutable: isExecutableFile,
        warn: (message) => {
          if (this.once(`config:${message}`)) this.logger.warn(`Invalid MCP setting: ${message}`);
        },
        note: (message) => {
          if (this.once(`note:${message}`)) this.logger.info(message);
        },
        realpath: (file) => fs.realpath(file),
        approveMcpJson: (request) => this.approvals.approve(request),
      },
    );
  }

  /** #159: the user, workspace and managed servers a Default/Custom list chooses from. */
  choices(): McpServerChoice[] {
    const i = vscode.workspace.getConfiguration('sunbeam').inspect<unknown>('mcpServers');
    return mcpServerChoices(i?.globalValue, i?.workspaceValue, this.managed.all());
  }

  /** #159: fires when the choices may have changed (settings or managed servers). */
  onDidChangeChoices(listener: () => void): vscode.Disposable {
    const settings = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sunbeam.mcpServers')) listener();
    });
    const managed = this.managed.onDidChange(listener);
    return new vscode.Disposable(() => {
      settings.dispose();
      managed.dispose();
    });
  }

  /** One warning per harness and server per window; the log has every occurrence. */
  skipped(harnessId: string, skipped: readonly SkippedMcpServer[]): void {
    const fresh = skipped.filter((s) => this.once(`skip:${harnessId}:${s.name}:${s.reason}`));
    if (!fresh.length) return;
    const name = this.registry.get(harnessId)?.displayName ?? harnessId;
    const list = fresh.map((s) => `"${s.name}" (${s.reason})`).join('; ');
    void vscode.window
      .showWarningMessage(`${name}: MCP servers not passed to the agent: ${list}.`, 'Open Settings')
      .then((choice) => {
        if (choice)
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'sunbeam.mcpServers',
          );
      });
  }

  private once(key: string): boolean {
    if (this.shown.has(key)) return false;
    this.shown.add(key);
    return true;
  }
}

/** `sunbeam.mcpServers`, user and workspace scopes layered by name (not VS Code's deep merge). */
function settingsServers(): unknown {
  const i = vscode.workspace.getConfiguration('sunbeam').inspect<unknown>('mcpServers');
  return layerMcpServerSettings(i?.globalValue, i?.workspaceValue);
}
