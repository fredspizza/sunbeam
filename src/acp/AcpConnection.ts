/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type LaunchSpec, type LaunchVariant } from '../harness/types';
import { Emitter } from '../util/emitter';
import { errorMessage, type Logger } from '../util/logger';
import { ClientHandlers, type FileAccess } from './ClientHandlers';
import { type InteractionBroker } from './InteractionBroker';
import { spawnAgent, type AgentProcess, type ProcessExit } from './processTransport';
import { ProtocolDowngradeError, type ProtocolDriver } from './protocol/driver';
import { createV1Driver } from './protocol/v1';
import { createV2Driver } from './protocol/v2';
import { TerminalManager } from './TerminalManager';
import { type TrafficLog } from './TrafficLog';
import {
  type AgentInfo,
  type AuthMethodInfo,
  type InitializeOutcome,
  type ListSessionsResult,
  type NewSessionParams,
  type NormalizedAgentCapabilities,
  type PromptInput,
  type PromptResult,
  type SteerOutcome,
  type ProtocolVersion,
  type QuotaSnapshot,
  type SessionRoots,
  type SetupExtras,
  type SessionSetupResult,
  type SessionUpdateEvent,
  type McpServerFactory,
  type McpServerHandle,
} from './types';

/** JSON-RPC error code agents use when authentication is required. */
const AUTH_REQUIRED = -32000;

const CLOSE_TIMEOUT_MS = 2000;

export interface DisconnectEvent {
  reason: string;
  exit?: ProcessExit | undefined;
  /** True when we initiated the shutdown. */
  expected: boolean;
}

/** Called when the agent requires authentication. Returns true when the user authenticated (retry), else false. */
export type AuthHandler = (
  connection: AcpConnection,
  methods: AuthMethodInfo[],
) => Promise<boolean>;

export interface AcpConnectionOptions {
  harnessId: string;
  harnessName: string;
  launch: LaunchSpec;
  /** Which implementation of the harness `launch` starts (#150); sessions record it for reconnects. */
  launchVariant?: LaunchVariant | undefined;
  /** Working directory of the agent process. */
  processCwd: string;
  /** Request ACP v2 (setting `experimental.protocolV2`); falls back to v1 when the agent selects v1. */
  preferV2: boolean;
  clientInfo: { name: string; title: string; version: string };
  /** #88: advertise prompt suggestion support (setting `chat.promptSuggestions`); default off. */
  promptSuggestions?: boolean | undefined;
  trafficLog: TrafficLog;
  files: FileAccess;
  broker: () => InteractionBroker;
  logger: Logger;
  authHandler?: AuthHandler | undefined;
  /**
   * #212: ends the start (and the agent process, also while it initializes) when aborted; `start` then rejects.
   * A connection that started is not affected.
   */
  signal?: AbortSignal | undefined;
}

interface SessionEntry extends SessionRoots {
  parentId?: string | undefined;
}

/** Error with a JSON-RPC code, as thrown by the SDK for error responses. */
function errorCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === 'number' ? code : undefined;
}

/**
 * One agent process speaking ACP over stdio, through the official SDK. Hosts any number of sessions (the
 * extension uses one top-level session per process, plus short-lived connections for `session/list`).
 */
export class AcpConnection {
  private static sequence = 0;

  readonly id = ++AcpConnection.sequence;
  private driverRef: ProtocolDriver | undefined;
  private process: AgentProcess | undefined;
  private init!: InitializeOutcome;
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly terminals = new TerminalManager();
  readonly handlers: ClientHandlers;
  private disposed = false;
  private disconnected = false;

  private readonly updateEmitter = new Emitter<SessionUpdateEvent>();
  private readonly disconnectEmitter = new Emitter<DisconnectEvent>();
  private readonly quotaEmitter = new Emitter<QuotaSnapshot>();
  readonly onSessionUpdate = this.updateEmitter.event;
  /** `quota/status_update`: a full, connection-scoped snapshot (#51). */
  readonly onQuotaStatus = this.quotaEmitter.event;
  readonly onDisconnected = this.disconnectEmitter.event;
  readonly onTerminalCreate = this.terminals.onCreate;
  readonly onTerminalOutput = this.terminals.onOutput;
  readonly onTerminalExit = this.terminals.onExit;
  readonly onDidWriteFile;

  private constructor(private readonly options: AcpConnectionOptions) {
    this.handlers = new ClientHandlers(
      options.files,
      this.terminals,
      (sessionId) => this.effectiveRoots(sessionId),
      options.broker,
      options.logger,
    );
    this.onDidWriteFile = this.handlers.onDidWriteFile;
  }

  /** Spawns the agent and initializes it (negotiating v2 → v1 when requested). */
  static async start(options: AcpConnectionOptions): Promise<AcpConnection> {
    const { signal } = options;
    if (signal?.aborted) throw new Error('Connection cancelled');
    const c = new AcpConnection(options);
    // Aborting kills the process, so an `initialize` that never answers ends too (the early-exit race rejects).
    const abort = () => {
      c.dispose();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await c.connect(options.preferV2 ? 2 : 1);
      if (signal?.aborted) throw new Error('Connection cancelled');
    } catch (err) {
      c.options.trafficLog.note(
        `Connection failed: ${signal?.aborted ? 'cancelled' : errorMessage(err)}`,
        'error',
      );
      c.dispose();
      throw signal?.aborted ? new Error('Connection cancelled') : err;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    return c;
  }

  private async connect(version: ProtocolVersion): Promise<void> {
    // Disposed while starting (cancelled, #212): never spawn again (e.g. the v2 → v1 retry).
    if (this.disposed) throw new Error('Connection cancelled');
    const log = this.options.trafficLog;
    const { launch, processCwd } = this.options;
    log.note(
      `Spawning ${launch.command} ${launch.args.join(' ')} (cwd ${processCwd}), requesting ACP v${version}`,
    );
    const proc = spawnAgent(launch, processCwd, (line) => {
      log.stderr(line);
    });
    this.process = proc;
    const driverOptions = {
      bytes: proc.bytes,
      services: this.handlers,
      clientInfo: this.options.clientInfo,
      promptSuggestions: this.options.promptSuggestions === true,
      onUpdate: (e: SessionUpdateEvent) => {
        this.handleUpdate(e);
      },
      onQuota: (q: QuotaSnapshot) => {
        this.quotaEmitter.fire(q);
      },
      observer: {
        inbound: (m: unknown) => {
          log.message('in', m);
        },
        outbound: (m: unknown) => {
          log.message('out', m);
        },
      },
      logger: this.options.logger,
    };
    const driver = version === 2 ? createV2Driver(driverOptions) : createV1Driver(driverOptions);
    this.driverRef = driver;

    // Initialization races against the process exiting (e.g. command not found).
    const exitedEarly = proc.exited.then((exit) => {
      throw new Error(
        exit.error
          ? `Could not start ${this.options.harnessName}: ${exit.error.message}`
          : `${this.options.harnessName} exited during initialization (code ${exit.code ?? exit.signal})`,
      );
    });
    try {
      this.init = await Promise.race([driver.initialize(), exitedEarly]);
    } catch (err) {
      if (err instanceof ProtocolDowngradeError && version === 2 && err.selectedVersion === 1) {
        log.note(
          'Agent selected ACP v1; reconnecting with a v1 initialize (fs/terminal capabilities need v1).',
        );
        this.teardownProcess();
        return this.connect(1);
      }
      throw err;
    }
    void exitedEarly.catch(() => undefined);
    log.note(
      `Negotiated ACP v${this.init.protocolVersion} with ${this.init.agentInfo?.title ?? this.init.agentInfo?.name ?? 'agent'}` +
        (this.init.agentInfo?.version ? ` ${this.init.agentInfo.version}` : ''),
    );
    void proc.exited.then((exit) => {
      this.handleExit(proc, exit);
    });
  }

  private handleExit(proc: AgentProcess, exit: ProcessExit): void {
    if (proc !== this.process || this.disconnected) return;
    this.disconnected = true;
    const reason = exit.error
      ? exit.error.message
      : `Agent process exited (${exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`})`;
    this.options.trafficLog.note(reason, this.disposed ? 'info' : 'error');
    this.options.trafficLog.flush();
    this.terminals.releaseAll();
    this.handlers.dispose();
    this.disconnectEmitter.fire({ reason, exit, expected: this.disposed });
  }

  // ---- state ----

  /** The protocol driver of the live connection (set by `connect`). */
  private driver(): ProtocolDriver {
    if (!this.driverRef) throw new Error(`${this.options.harnessName} is not connected`);
    return this.driverRef;
  }

  get protocolVersion(): ProtocolVersion {
    return this.init.protocolVersion;
  }
  get agentInfo(): AgentInfo | undefined {
    return this.init.agentInfo;
  }
  get agentCapabilities(): unknown {
    return this.init.agentCapabilities;
  }
  get capabilities(): NormalizedAgentCapabilities {
    return this.init.capabilities;
  }
  get authMethods(): AuthMethodInfo[] {
    return this.init.authMethods;
  }
  get harnessId(): string {
    return this.options.harnessId;
  }
  get harnessName(): string {
    return this.options.harnessName;
  }
  get launchVariant(): LaunchVariant | undefined {
    return this.options.launchVariant;
  }
  get launch(): LaunchSpec {
    return this.options.launch;
  }
  get processCwd(): string {
    return this.options.processCwd;
  }
  get trafficLog(): TrafficLog {
    return this.options.trafficLog;
  }
  get isConnected(): boolean {
    return !this.disconnected && !this.disposed;
  }

  /**
   * Serves an MCP server on this connection (MCP over ACP, `mcp/message`; #66). Undefined when the agent does not
   * advertise `mcpCapabilities.acp` or the connection is gone. Registrations end with the connection.
   */
  registerMcpServer(name: string, factory: McpServerFactory): McpServerHandle | undefined {
    if (!this.isConnected || !this.capabilities.mcp.acp) return undefined;
    return this.driver().registerMcpServer(name, factory);
  }

  /**
   * Resolves when the connection is known to be gone, or after `graceMs`. A request that failed because the
   * agent died can reject before the process exit is reported; callers wait for this before deciding whether
   * the failure was a protocol error or a crash.
   */
  async settle(graceMs = 250): Promise<void> {
    if (!this.isConnected) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, graceMs);
      const sub = this.disconnectEmitter.event(done);
      function done() {
        clearTimeout(timer);
        sub.dispose();
        resolve();
      }
    });
  }
  /** Display name per overview §3.6: `agentInfo.title ?? agentInfo.name`, else the harness name. */
  get displayName(): string {
    return this.init.agentInfo?.title ?? this.init.agentInfo?.name ?? this.options.harnessName;
  }
  get sessionIds(): string[] {
    return [...this.sessions.entries()].filter(([, s]) => !s.parentId).map(([id]) => id);
  }

  /** Effective roots of a session or subagent: its own cwd/additionalDirectories, inheriting from the parent. */
  effectiveRoots(sessionId: string): SessionRoots | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    return { cwd: entry.cwd, additionalDirectories: entry.additionalDirectories };
  }

  private handleUpdate(event: SessionUpdateEvent): void {
    const u = event.update;
    if (u.sessionUpdate === 'subagent_update' && typeof u['sessionId'] === 'string') {
      // Track child roots for fs/* restrictions. Patch semantics: omitted = unchanged, null = inherit parent.
      const parent = this.sessions.get(event.sessionId);
      const existing = this.sessions.get(u['sessionId']);
      const inherit = existing ?? {
        cwd: parent?.cwd ?? '',
        additionalDirectories: parent?.additionalDirectories ?? [],
      };
      const cwd =
        u['cwd'] === undefined
          ? inherit.cwd
          : u['cwd'] === null
            ? (parent?.cwd ?? '')
            : typeof u['cwd'] === 'string'
              ? u['cwd']
              : inherit.cwd;
      const dirs =
        u['additionalDirectories'] === undefined
          ? inherit.additionalDirectories
          : u['additionalDirectories'] === null
            ? (parent?.additionalDirectories ?? [])
            : (u['additionalDirectories'] as string[]);
      this.sessions.set(u['sessionId'], {
        cwd,
        additionalDirectories: dirs,
        parentId: event.sessionId,
      });
    }
    this.updateEmitter.fire(event);
  }

  private registerSession(sessionId: string, roots: SessionRoots): void {
    this.sessions.set(sessionId, {
      cwd: roots.cwd,
      additionalDirectories: roots.additionalDirectories,
    });
    this.options.trafficLog.bindSession(sessionId);
  }

  private assertConnected(): void {
    if (!this.isConnected) throw new Error(`${this.options.harnessName} is not connected`);
  }

  /** Runs a session-setup call, authenticating and retrying once if the agent requires auth. */
  private async withAuth<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (errorCode(err) !== AUTH_REQUIRED || !this.authMethods.length || !this.options.authHandler)
        throw err;
      this.options.trafficLog.note('Agent requires authentication');
      const ok = await this.options.authHandler(this, this.authMethods);
      if (!ok) throw err;
      return op();
    }
  }

  // ---- client → agent methods ----

  async authenticate(methodId: string): Promise<void> {
    this.assertConnected();
    await this.driver().authenticate(methodId);
  }

  async newSession(params: NewSessionParams): Promise<SessionSetupResult> {
    this.assertConnected();
    const res = await this.withAuth(() => this.driver().newSession(params));
    this.registerSession(res.sessionId, {
      cwd: params.cwd,
      additionalDirectories: params.additionalDirectories ?? [],
    });
    return res;
  }

  /** `session/load` (v1, replays history). On v2 this is `session/resume` with replay from the start. */
  /** `extras`: agent-specific `_meta` (#28) and the system prompt addition (#55), sent again on load and resume. */
  async loadSession(
    sessionId: string,
    roots: SessionRoots,
    extras?: SetupExtras,
  ): Promise<SessionSetupResult> {
    this.assertConnected();
    if (!this.capabilities.loadSession) throw new Error('Agent does not support session/load');
    // Register first: the agent replays history (and may issue fs requests) before responding.
    this.registerSession(sessionId, roots);
    return this.withAuth(() => this.driver().loadSession(sessionId, roots, extras));
  }

  async resumeSession(
    sessionId: string,
    roots: SessionRoots,
    options: SetupExtras & { replay?: boolean } = {},
  ): Promise<SessionSetupResult> {
    this.assertConnected();
    if (!this.capabilities.resumeSession) throw new Error('Agent does not support session/resume');
    this.registerSession(sessionId, roots);
    return this.withAuth(() =>
      this.driver().resumeSession(sessionId, roots, !!options.replay, {
        meta: options.meta,
        systemPrompt: options.systemPrompt,
        mcpServers: options.mcpServers,
      }),
    );
  }

  async listSessions(cwd?: string, cursor?: string): Promise<ListSessionsResult> {
    this.assertConnected();
    if (!this.capabilities.listSessions) throw new Error('Agent does not support session/list');
    return this.withAuth(() => this.driver().listSessions(cwd, cursor));
  }

  /**
   * `quota/status` (unstable, #51). Not wrapped in `withAuth`: a background refresh must never start a login;
   * a failure only means the quota is unknown.
   */
  async quotaStatus(): Promise<QuotaSnapshot> {
    this.assertConnected();
    if (!this.capabilities.quota) throw new Error('Agent does not support quota/status');
    return this.driver().quotaStatus();
  }

  async closeSession(sessionId: string): Promise<void> {
    this.assertConnected();
    this.assertTopLevel(sessionId, 'session/close');
    if (!this.capabilities.closeSession) throw new Error('Agent does not support session/close');
    await this.driver().closeSession(sessionId);
    this.forgetSession(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.assertConnected();
    this.assertTopLevel(sessionId, 'session/delete');
    if (!this.capabilities.deleteSession) throw new Error('Agent does not support session/delete');
    await this.driver().deleteSession(sessionId);
    this.forgetSession(sessionId);
  }

  async prompt(sessionId: string, prompt: PromptInput): Promise<PromptResult> {
    this.assertConnected();
    this.assertTopLevel(sessionId, 'session/prompt');
    return this.driver().prompt(sessionId, prompt);
  }

  /** Input for the running turn (#84): `_session/steering` on v1, `session/prompt` on v2. */
  async steer(sessionId: string, prompt: PromptInput): Promise<SteerOutcome> {
    this.assertConnected();
    this.assertTopLevel(sessionId, 'Steering');
    if (!this.capabilities.steering) throw new Error('Agent does not support steering');
    return this.driver().steer(sessionId, prompt);
  }

  /** `session/cancel`. Allowed for subagents (the caller checks `capabilities.cancel`). */
  async cancel(sessionId: string): Promise<void> {
    this.assertConnected();
    if (this.protocolVersion === 1) {
      // v1: the client must answer pending permission requests of the turn with `cancelled`.
      this.handlers.cancelPendingInteractions(sessionId);
    }
    await this.driver().cancel(sessionId);
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    this.assertConnected();
    this.assertTopLevel(sessionId, 'session/set_mode');
    await this.driver().setMode(sessionId, modeId);
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<unknown[] | undefined> {
    this.assertConnected();
    this.assertTopLevel(sessionId, 'session/set_config_option');
    return this.driver().setConfigOption(sessionId, configId, value);
  }

  /** Overview §3.5: only `session/cancel` may be sent for a subagent session. */
  private assertTopLevel(sessionId: string, method: string): void {
    if (this.sessions.get(sessionId)?.parentId) {
      throw new Error(`${method} is not allowed for subagent session ${sessionId}`);
    }
  }

  private forgetSession(sessionId: string): void {
    this.terminals.releaseAll(sessionId);
    for (const [id, entry] of this.sessions)
      if (entry.parentId === sessionId) this.sessions.delete(id);
    this.sessions.delete(sessionId);
  }

  /** Graceful shutdown: `session/close` for each top-level session when supported, then kill the process. */
  async shutdown(): Promise<void> {
    if (this.isConnected && this.capabilities.closeSession) {
      const timers: ReturnType<typeof setTimeout>[] = [];
      const closes = this.sessionIds.map((id) =>
        Promise.race([
          this.driver()
            .closeSession(id)
            .catch(() => undefined),
          new Promise((r) => {
            timers.push(setTimeout(r, CLOSE_TIMEOUT_MS));
          }),
        ]),
      );
      try {
        await Promise.all(closes);
      } finally {
        // An answered close must not leave its timeout armed (it kept the process alive for 2 s; #196).
        for (const t of timers) clearTimeout(t);
      }
    }
    this.dispose();
  }

  private teardownProcess(): void {
    try {
      this.driverRef?.close();
    } catch {
      // already closed
    }
    this.process?.kill();
  }

  /**
   * #213: resolves once the agent process has exited (its stdio closed), or after `timeoutMs`. True when it exited
   * (also when it never started). For callers that touch the agent's files after `dispose`.
   */
  async waitForExit(timeoutMs: number): Promise<boolean> {
    const proc = this.process;
    if (!proc) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        proc.exited.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Kills the agent process immediately. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.teardownProcess();
    this.terminals.dispose();
    this.handlers.dispose();
    if (!this.disconnected) {
      this.disconnected = true;
      this.disconnectEmitter.fire({ reason: 'Connection disposed', expected: true });
    }
    this.updateEmitter.dispose();
    this.disconnectEmitter.dispose();
    this.quotaEmitter.dispose();
  }
}
