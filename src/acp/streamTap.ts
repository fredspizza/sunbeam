/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Structural copy of the SDK's `Stream` (identical in v1 and v2) so this module stays SDK-independent. */
export interface MessageStream<M = unknown> {
  writable: WritableStream<M>;
  readable: ReadableStream<M>;
}

export interface TapObserver<M> {
  /** Called for each message written by our side (client → agent). */
  outbound?(message: M): void;
  /** Called for each message read from the agent (agent → client), before the SDK sees it. */
  inbound?(message: M): void;
}

/** Wraps a message stream so every message in both directions is observed without being changed. */
export function tapStream<M>(stream: MessageStream<M>, observer: TapObserver<M>): MessageStream<M> {
  const safe = (fn: ((m: M) => void) | undefined, m: M) => {
    try {
      fn?.(m);
    } catch {
      // Observers (logging) must never break the protocol stream.
    }
  };
  const inbound = new TransformStream<M, M>({
    transform(message, controller) {
      safe(observer.inbound?.bind(observer), message);
      controller.enqueue(message);
    },
  });
  const outbound = new TransformStream<M, M>({
    transform(message, controller) {
      safe(observer.outbound?.bind(observer), message);
      controller.enqueue(message);
    },
  });
  void stream.readable.pipeTo(inbound.writable).catch(() => undefined);
  void outbound.readable.pipeTo(stream.writable).catch(() => undefined);
  return { readable: inbound.readable, writable: outbound.writable };
}
