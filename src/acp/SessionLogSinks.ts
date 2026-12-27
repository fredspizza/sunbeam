/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type LogSink, type LogSinkFactory } from './TrafficLog';

interface Pooled {
  sink: LogSink;
  refs: number;
  processes: number;
}

/**
 * Shares one log channel per session ID across agent processes (#27).
 *
 * Every reconnect starts a new process with its own `TrafficLog`. Without sharing, each one opened another
 * Output channel with the same `ACP: <harness> (<session>)` name. Logs bound to a session now write to the
 * session's existing channel, which gets a separator line for every process after the first. Logs without a
 * session (e.g. a `session/list` discovery connection) still get a channel of their own.
 *
 * The channel is disposed when the last `TrafficLog` using it is disposed.
 */
export class SessionLogSinks {
  private readonly pool = new Map<string, Pooled>();

  /** @param create makes the underlying channel; read on every call so a replaced factory takes effect. */
  constructor(private readonly create: () => LogSinkFactory) {}

  /** A `LogSinkFactory` for `TrafficLog` that pools channels by session ID. */
  readonly factory: LogSinkFactory = (name, sessionId) => {
    if (sessionId === undefined) return this.create()(name);
    let pooled = this.pool.get(sessionId);
    if (pooled) {
      pooled.processes++;
      pooled.sink.info(`──── Agent process ${pooled.processes} (reconnected) ────`);
    } else {
      pooled = { sink: this.create()(name), refs: 0, processes: 1 };
      this.pool.set(sessionId, pooled);
    }
    pooled.refs++;
    return this.handle(sessionId, pooled);
  };

  /** Forgets pooled channels without disposing them (their logs still own them), e.g. after a factory swap. */
  reset(): void {
    this.pool.clear();
  }

  private handle(sessionId: string, pooled: Pooled): LogSink {
    let released = false;
    const { sink } = pooled;
    return {
      info: (m) => {
        sink.info(m);
      },
      warn: (m) => {
        sink.warn(m);
      },
      error: (m) => {
        sink.error(m);
      },
      show: (preserveFocus) => {
        sink.show(preserveFocus);
      },
      dispose: () => {
        if (released) return;
        released = true;
        if (--pooled.refs > 0) return;
        if (this.pool.get(sessionId) === pooled) this.pool.delete(sessionId);
        sink.dispose();
      },
    };
  }
}
