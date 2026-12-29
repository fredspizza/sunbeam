/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * A `globalState` wrapper that does not lose writes (#184). VS Code's extension host keeps a copy of the extension's
 * global state and flushes it on a 0 ms timer. The main process sends each write back with the whole state, and the
 * copy is replaced by it. When the echo of an earlier write lands between a newer `update()` and its flush, the
 * flush sends the old state: the newer write is lost (checked in VS Code 1.150, `ExtensionMemento`).
 *
 * This wrapper runs writes one at a time, reads its own pending values back, and checks the stored value after each
 * write. If the value was lost, it writes again. No VS Code import: the inner store is injected.
 */
import { isDeepStrictEqual } from 'node:util';

/** The `Memento` surface the wrapper needs (VS Code `globalState`; a fake in tests). */
export interface MementoStore {
  keys(): readonly string[];
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** Attempts per write before giving up: the first write and two repeats. */
const ATTEMPTS = 3;

export class ConsistentMemento {
  /** Values written but not yet confirmed: what `get` returns until the write is confirmed. */
  private readonly pending = new Map<string, { value: unknown }>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly inner: MementoStore,
    /** Called when a write was lost and is repeated (for the log). */
    private readonly onLost: (key: string, attempt: number) => void = () => undefined,
  ) {}

  keys(): readonly string[] {
    const keys = new Set(this.inner.keys());
    for (const [key, { value }] of this.pending)
      if (value === undefined) keys.delete(key);
      else keys.add(key);
    return [...keys];
  }

  // Same overloads as `vscode.Memento.get` (the wrapper stands in for `globalState`).
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- mirrors vscode.Memento.get
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    const pending = this.pending.get(key);
    const value = pending ? pending.value : this.inner.get(key);
    return value === undefined ? defaultValue : (value as T);
  }

  update(key: string, value: unknown): Promise<void> {
    // Stored as JSON, like VS Code does: later changes to `value` don't leak in, and comparisons match the store.
    const stored: unknown = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const entry = { value: stored };
    this.pending.set(key, entry);
    const done = this.queue
      .then(() => this.write(key, stored))
      .finally(() => {
        // A newer write of the same key keeps its own entry.
        if (this.pending.get(key) === entry) this.pending.delete(key);
      });
    this.queue = done.catch(() => undefined);
    return done;
  }

  private async write(key: string, value: unknown): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      await this.inner.update(key, value);
      if (isDeepStrictEqual(this.inner.get(key), value)) return;
      if (attempt >= ATTEMPTS)
        throw new Error(`Could not store "${key}": the value was overwritten ${ATTEMPTS} times.`);
      this.onLost(key, attempt);
    }
  }
}
