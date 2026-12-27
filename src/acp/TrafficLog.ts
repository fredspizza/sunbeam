/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { redactText } from './redact';
import { formatPayload, summarize, type Direction, type TrafficLevel } from './trafficFormat';

/** The subset of `vscode.LogOutputChannel` the traffic log needs (timestamps come from the channel). */
export interface LogSink {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  show(preserveFocus?: boolean): void;
  dispose(): void;
}

/** Creates the channel for a log; `sessionId` is the session the log is bound to, if any (#27 pools by it). */
export type LogSinkFactory = (name: string, sessionId?: string) => LogSink;

const MAX_BUFFERED = 500;
const BIND_TIMEOUT_MS = 10_000;

interface Entry {
  kind: 'info' | 'warn' | 'error';
  text: string;
}

/**
 * Protocol traffic log of one ACP connection (feature 7).
 *
 * The output channel is named `ACP: <harness> (<short session id>)`. Because the session ID is only known after
 * `session/new`, entries are buffered until a session is bound, the connection fails, or 10 s pass — then the
 * channel is created (falling back to `#<n>` instead of the session ID) and the buffer is flushed. A reconnect
 * knows the session up front (`sessionId` in the constructor), so even a failed attempt is named after it.
 * Logs of the same session share one channel when the factory pools them (`SessionLogSinks`).
 *
 * Level (`sunbeam.log.level`, read live on every message): `off` logs nothing; `info` logs one summary
 * line per message plus stderr; `trace` additionally logs the redacted, pretty-printed payload.
 */
export class TrafficLog {
  private sink?: LogSink | undefined;
  private buffer: Entry[] = [];
  private dropped = 0;
  private sessionId?: string | undefined;
  private readonly methodsById = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly harnessName: string,
    private readonly sequence: number,
    private readonly sinkFactory: LogSinkFactory,
    private readonly level: () => TrafficLevel,
    sessionId?: string,
    /** Shown in the channel name instead of the session ID (#212: `probe` for harness probes). */
    private readonly label?: string,
  ) {
    this.sessionId = sessionId;
    this.timer = setTimeout(() => {
      this.open();
    }, BIND_TIMEOUT_MS);
    this.timer.unref();
  }

  get channelName(): string {
    const suffix =
      this.label ?? (this.sessionId ? this.sessionId.slice(0, 8) : `#${this.sequence}`);
    return `ACP: ${this.harnessName} (${suffix})`;
  }

  /** The session the log is named after, once bound. */
  get boundSession(): string | undefined {
    return this.sessionId;
  }

  get isOpen(): boolean {
    return !!this.sink;
  }

  /** Names the channel after the session; opens it (flushing buffered entries). */
  bindSession(sessionId: string): void {
    this.sessionId ??= sessionId;
    this.open();
  }

  /** Logs one JSON-RPC message. */
  message(direction: Direction, message: unknown): void {
    const level = this.level();
    if (level === 'off' || this.disposed) return;
    const m = (message ?? {}) as { id?: string | number | null; method?: string };
    let methodForId: string | undefined;
    if (m.id !== undefined && m.id !== null) {
      // Requests are keyed by the direction they travel in; their responses travel the opposite way.
      if (m.method !== undefined) this.methodsById.set(`${direction}:${m.id}`, m.method);
      else {
        const key = `${direction === 'in' ? 'out' : 'in'}:${m.id}`;
        methodForId = this.methodsById.get(key);
        this.methodsById.delete(key);
      }
    }
    let text = summarize(direction, message, methodForId);
    if (level === 'trace') text += `\n${formatPayload(message)}`;
    const isError = !!(message as { error?: unknown } | undefined)?.error;
    this.write({ kind: isError ? 'warn' : 'info', text });
  }

  /** Logs one line of the agent's stderr. */
  stderr(line: string): void {
    if (this.level() === 'off' || this.disposed) return;
    this.write({ kind: 'info', text: `[stderr] ${redactText(line)}` });
  }

  /** Logs a lifecycle note (spawn, exit, negotiation…). */
  note(text: string, kind: Entry['kind'] = 'info'): void {
    if (this.disposed) return;
    if (this.level() === 'off' && kind === 'info') return;
    this.write({ kind, text });
    if (kind === 'error') this.open();
  }

  show(): void {
    this.open();
    this.sink?.show(true);
  }

  private write(entry: Entry): void {
    if (this.sink) {
      this.sink[entry.kind](entry.text);
      return;
    }
    if (this.buffer.length >= MAX_BUFFERED) {
      this.buffer.shift();
      this.dropped++;
    }
    this.buffer.push(entry);
  }

  private open(): void {
    if (this.sink || this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.sink = this.sinkFactory(this.channelName, this.sessionId);
    if (this.dropped) this.sink.warn(`… ${this.dropped} earlier entries dropped`);
    for (const e of this.buffer) this.sink[e.kind](e.text);
    this.buffer = [];
  }

  /** Flushes buffered entries (opening the channel) without disposing it, e.g. when the process exits. */
  flush(): void {
    this.open();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.disposed = true;
    this.sink?.dispose();
    this.sink = undefined;
    this.buffer = [];
  }
}
