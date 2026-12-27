/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import os from 'node:os';
import * as vscode from 'vscode';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import { launchFingerprint, withLaunchVariant } from '../harness/resolve';
import { type LaunchSpec, type LaunchVariant } from '../harness/types';
import { Emitter } from '../util/emitter';
import { type Logger } from '../util/logger';
import { AcpConnection, type AuthHandler } from './AcpConnection';
import { type FileAccess } from './ClientHandlers';
import { type InteractionBroker } from './InteractionBroker';
import { ProbeInteractionBroker } from './ProbeInteractionBroker';
import { normalizeLevel } from './trafficFormat';
import { SessionLogSinks } from './SessionLogSinks';
import { TrafficLog, type LogSinkFactory } from './TrafficLog';

export interface ConnectionManagerOptions {
  registry: HarnessRegistry;
  logger: Logger;
  files: FileAccess;
  broker: InteractionBroker;
  authHandler?: AuthHandler | undefined;
  /** #212: harness probes: the remembered sign-in method only, never a prompt. */
  probeAuthHandler?: AuthHandler | undefined;
  clientInfo: { name: string; title: string; version: string };
  sinkFactory?: LogSinkFactory | undefined;
}

/** Pools the protocol logs of a harness's probes (#212) under one key that no session ID can take. */
const PROBE_LOG_PREFIX = 'harness-probe:';

/** Thrown when launching an agent is attempted in an untrusted workspace. */
class WorkspaceTrustError extends Error {
  constructor() {
    super('Launching agents requires a trusted workspace.');
    this.name = 'WorkspaceTrustError';
  }
}

/** Where the agent process runs: the prepared launch's policy (a binary install carries it too, #160 review). */
function processCwdFor(launch: LaunchSpec, sessionCwd: string): string {
  switch (launch.cwdPolicy) {
    case 'home':
      return os.homedir();
    case 'workspace':
      return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? sessionCwd;
    case 'session':
      return sessionCwd;
  }
}

/** Starts agent processes and keeps track of live connections (for the protocol log picker and shutdown). */
export class ConnectionManager implements vscode.Disposable {
  private readonly connections = new Set<AcpConnection>();
  /** Traffic logs outlive their connections so a crash can still be inspected; disposed on deactivate. */
  private readonly logs = new Set<TrafficLog>();
  private broker: InteractionBroker;
  private logSequence = 0;
  /** One protocol log channel per session, shared by every process that serves it (#27). */
  private readonly sinks = new SessionLogSinks(
    () =>
      this.options.sinkFactory ??
      ((name) => vscode.window.createOutputChannel(name, { log: true })),
  );
  private readonly changeEmitter = new Emitter<void>();
  readonly onDidChange = this.changeEmitter.event;

  /** #212: probes never ask the user anything. */
  private readonly probeBroker: ProbeInteractionBroker;

  constructor(private readonly options: ConnectionManagerOptions) {
    this.broker = options.broker;
    this.probeBroker = new ProbeInteractionBroker((message) => {
      options.logger.info(message);
    });
  }

  /** Replaces how traffic-log channels are created (tests capture the log in memory). */
  setLogSinkFactory(factory: LogSinkFactory | undefined): void {
    this.options.sinkFactory = factory;
    this.sinks.reset();
  }

  /** Replaces the interaction broker (phase 6 chat cards; tests). Applies to existing connections too. */
  setInteractionBroker(broker: InteractionBroker): void {
    this.broker = broker;
  }

  get all(): AcpConnection[] {
    return [...this.connections];
  }

  findBySession(sessionId: string): AcpConnection | undefined {
    return this.all.find((c) => c.effectiveRoots(sessionId) !== undefined);
  }

  /** Waits for the harness's initial registry load / local CLI detection when needed (#182). */
  ensureHarnessReady(harnessId: string, variant?: LaunchVariant): Promise<void> {
    if (!vscode.workspace.isTrusted) return Promise.resolve();
    return this.options.registry.ensureReady(harnessId, variant);
  }

  /**
   * Launches the harness and initializes ACP. Requires a trusted workspace. `forSession` names the session a
   * reconnect is for, so its protocol log goes to that session's channel even if the reconnect fails early.
   * `variant` picks the implementation that created the session (#150); a settings command still wins.
   * `options.skipReadyWait` skips the initial registry/local-CLI wait when the caller already awaited
   * `ensureHarnessReady` (e.g. `SessionService.reconnect` before acquiring a concurrency slot, #182).
   * `options.probe` (#212): a harness probe signs in only with a remembered method, never asking, its permission and
   * elicitation requests are declined without asking, and every probe of a harness logs to one
   * `ACP: <harness> (probe)` channel. `options.signal` cancels the start, ending a process that is initializing.
   * `options.onLaunch` gets the fingerprint (`launchFingerprint`) of the definition the launch uses.
   */
  async connect(
    harnessId: string,
    sessionCwd: string,
    forSession?: string,
    variant?: LaunchVariant,
    options?: {
      skipReadyWait?: boolean;
      probe?: boolean;
      signal?: AbortSignal;
      onLaunch?: (fingerprint: string | undefined) => void;
    },
  ): Promise<AcpConnection> {
    if (!vscode.workspace.isTrusted) throw new WorkspaceTrustError();
    const signal = options?.signal;
    const checkCancelled = () => {
      if (signal?.aborted) throw new Error('Connection cancelled');
    };
    if (!options?.skipReadyWait) await this.options.registry.ensureReady(harnessId, variant);
    checkCancelled();
    const resolved = this.options.registry.get(harnessId);
    if (!resolved) throw new Error(`Unknown harness "${harnessId}"`);
    options?.onLaunch?.(launchFingerprint(resolved));
    const def = withLaunchVariant(resolved, variant);
    const launch = await this.options.registry.prepareLaunch(def, sessionCwd);
    checkCancelled();
    const preferV2 =
      vscode.workspace.getConfiguration('sunbeam').get<boolean>('experimental.protocolV2', false) &&
      def.protocolPreference !== 1;
    const trafficLog = new TrafficLog(
      def.displayName,
      ++this.logSequence,
      this.sinks.factory,
      () => normalizeLevel(vscode.workspace.getConfiguration('sunbeam').get('log.level')),
      options?.probe ? `${PROBE_LOG_PREFIX}${def.id}` : forSession,
      options?.probe ? 'probe' : undefined,
    );
    this.logs.add(trafficLog);
    const connection = await AcpConnection.start({
      harnessId: def.id,
      harnessName: def.displayName,
      launch,
      launchVariant: def.launchVariant,
      processCwd: processCwdFor(launch, sessionCwd),
      preferV2,
      clientInfo: this.options.clientInfo,
      // Probes only read settings; they never show a chat.
      promptSuggestions:
        !options?.probe &&
        vscode.workspace.getConfiguration('sunbeam').get<boolean>('chat.promptSuggestions', true),
      trafficLog,
      files: this.options.files,
      broker: options?.probe ? () => this.probeBroker : () => this.broker,
      logger: this.options.logger,
      authHandler: options?.probe ? this.options.probeAuthHandler : this.options.authHandler,
      signal,
    });
    this.connections.add(connection);
    connection.onDisconnected((e) => {
      this.options.logger[e.expected ? 'info' : 'warn'](`${def.displayName}: ${e.reason}`);
      this.connections.delete(connection);
      this.changeEmitter.fire();
    });
    this.changeEmitter.fire();
    return connection;
  }

  /** Shows the traffic log of the session's connection, or asks which one when no session is given. */
  async showProtocolLog(sessionId?: string): Promise<void> {
    if (sessionId) {
      const c = this.findBySession(sessionId);
      if (c) {
        c.trafficLog.show();
        return;
      }
      // The agent exited: its log is kept, show the latest one of the session.
      const last = [...this.logs].reverse().find((l) => l.boundSession === sessionId);
      if (last) {
        last.show();
        return;
      }
    }
    const items = this.all.flatMap((c) => {
      const ids = c.sessionIds;
      return (ids.length ? ids : [undefined]).map((id) => ({
        label: c.displayName,
        description: id ?? '(no session)',
        detail: c.trafficLog.channelName,
        connection: c,
      }));
    });
    if (!items.length) {
      void vscode.window.showInformationMessage('No agent connections are running.');
      return;
    }
    const picked =
      items.length === 1
        ? items[0]
        : await vscode.window.showQuickPick(items, { title: 'Show Protocol Log' });
    picked?.connection.trafficLog.show();
  }

  async dispose(): Promise<void> {
    await Promise.all(this.all.map((c) => c.shutdown()));
    for (const log of this.logs) log.dispose();
    this.logs.clear();
    this.connections.clear();
    this.changeEmitter.dispose();
  }
}
