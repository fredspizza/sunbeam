/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { Emitter } from '../util/emitter';
import { type Logger } from '../util/logger';
import { type InteractionBroker } from './InteractionBroker';
import { isAllowedPath, sliceLines } from '../util/roots';
import {
  type CreateTerminalParams,
  type TerminalExit,
  type TerminalManager,
} from './TerminalManager';
import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
  type SessionRoots,
} from './types';

/** File access used by `fs/*` handlers. The VS Code implementation prefers open editor buffers. */
export interface FileAccess {
  readText(absPath: string): Promise<string>;
  writeText(absPath: string, content: string): Promise<void>;
}

export interface FileWriteEvent {
  sessionId: string;
  path: string;
}

/**
 * Everything a protocol driver needs to serve agent → client requests, independent of the protocol version.
 * One instance per connection.
 */
export interface ClientServices {
  readTextFile(p: {
    sessionId: string;
    path: string;
    line?: number | null;
    limit?: number | null;
  }): Promise<{
    content: string;
  }>;
  writeTextFile(p: { sessionId: string; path: string; content: string }): Promise<void>;
  createTerminal(p: CreateTerminalParams): { terminalId: string };
  terminalOutput(
    sessionId: string,
    terminalId: string,
  ): { output: string; truncated: boolean; exitStatus?: TerminalExit };
  waitForTerminalExit(
    sessionId: string,
    terminalId: string,
    signal: AbortSignal,
  ): Promise<TerminalExit>;
  killTerminal(sessionId: string, terminalId: string): void;
  releaseTerminal(sessionId: string, terminalId: string): void;
  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome>;
  elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult>;
  elicitationComplete(elicitationId: string): void;
}

/** Implements `ClientServices` with root restrictions (cwd + additionalDirectories of the requesting session). */
export class ClientHandlers implements ClientServices {
  private readonly writeEmitter = new Emitter<FileWriteEvent>();
  /** Fired after an agent wrote a file (phase 2 feeds this into modified-file tracking). */
  readonly onDidWriteFile = this.writeEmitter.event;
  /** Pending interactions per session, so `cancel` can resolve them as cancelled (v1 semantics). */
  private readonly pending = new Map<string, Set<AbortController>>();

  constructor(
    private readonly files: FileAccess,
    private readonly terminals: TerminalManager,
    private readonly rootsFor: (sessionId: string) => SessionRoots | undefined,
    private readonly broker: () => InteractionBroker,
    private readonly logger: Logger,
  ) {}

  private async checkPath(sessionId: string, target: string): Promise<void> {
    const roots = this.rootsFor(sessionId);
    if (!roots) throw RequestError.sessionNotFound(sessionId);
    const allowed = await isAllowedPath(target, [roots.cwd, ...roots.additionalDirectories]);
    if (!allowed) {
      this.logger.warn(
        `Rejected fs access outside session roots: ${target} (session ${sessionId})`,
      );
      throw RequestError.invalidParams(
        { path: target },
        'Path is outside the session working directories',
      );
    }
  }

  async readTextFile(p: {
    sessionId: string;
    path: string;
    line?: number | null;
    limit?: number | null;
  }) {
    await this.checkPath(p.sessionId, p.path);
    let text: string;
    try {
      text = await this.files.readText(p.path);
    } catch {
      throw RequestError.resourceNotFound(p.path);
    }
    return { content: sliceLines(text, p.line, p.limit) };
  }

  async writeTextFile(p: { sessionId: string; path: string; content: string }): Promise<void> {
    await this.checkPath(p.sessionId, p.path);
    await this.files.writeText(p.path, p.content);
    this.writeEmitter.fire({ sessionId: p.sessionId, path: p.path });
  }

  createTerminal(p: CreateTerminalParams): { terminalId: string } {
    const roots = this.rootsFor(p.sessionId);
    if (!roots) throw RequestError.sessionNotFound(p.sessionId);
    return this.terminals.create(p, roots.cwd);
  }

  terminalOutput(sessionId: string, terminalId: string) {
    return this.wrap(() => this.terminals.output(sessionId, terminalId));
  }

  waitForTerminalExit(sessionId: string, terminalId: string, signal: AbortSignal) {
    return this.wrap(() => this.terminals.waitForExit(sessionId, terminalId, signal));
  }

  killTerminal(sessionId: string, terminalId: string): void {
    this.wrap(() => {
      this.terminals.kill(sessionId, terminalId);
    });
  }

  releaseTerminal(sessionId: string, terminalId: string): void {
    this.wrap(() => {
      this.terminals.release(sessionId, terminalId);
    });
  }

  private wrap<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      throw RequestError.invalidParams(undefined, err instanceof Error ? err.message : String(err));
    }
  }

  /** Links the SDK's request signal with our per-session cancellation, and tracks the pending interaction. */
  private async track<T>(
    sessionId: string | undefined,
    signal: AbortSignal,
    run: (s: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const onAbort = () => {
      controller.abort();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) controller.abort();
    const key = sessionId ?? '';
    let set = this.pending.get(key);
    if (!set) this.pending.set(key, (set = new Set()));
    set.add(controller);
    try {
      return await run(controller.signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
      set.delete(controller);
      if (!set.size) this.pending.delete(key);
    }
  }

  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> {
    return this.track(request.sessionId, signal, async (s) => {
      const outcome = await this.broker().requestPermission(request, s);
      return s.aborted ? { outcome: 'cancelled' } : outcome;
    });
  }

  elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult> {
    // An async question (#84) is not part of the turn: cancelling the turn leaves it open (tracked apart).
    const key = request.async ? `async:${request.sessionId ?? ''}` : request.sessionId;
    return this.track(key, signal, async (s) => {
      const result = await this.broker().elicit(request, s);
      return s.aborted ? { action: 'cancel' } : result;
    });
  }

  elicitationComplete(elicitationId: string): void {
    this.broker().elicitationComplete?.(elicitationId);
  }

  /** Resolves every pending permission/elicitation of a session as cancelled (v1 `session/cancel` rule). */
  cancelPendingInteractions(sessionId: string): void {
    for (const c of this.pending.get(sessionId) ?? []) c.abort();
  }

  get pendingInteractionCount(): number {
    let n = 0;
    for (const s of this.pending.values()) n += s.size;
    return n;
  }

  dispose(): void {
    for (const set of this.pending.values()) for (const c of set) c.abort();
    this.pending.clear();
    this.writeEmitter.dispose();
  }
}
