/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Lets only the newest of overlapping async requests per key take effect: `begin(key)` returns a check that
 * stays true until the next `begin` for the same key. Keys are held weakly.
 */
export class LatestRequest<K extends object> {
  private readonly seq = new WeakMap<K, number>();

  begin(key: K): () => boolean {
    const n = (this.seq.get(key) ?? 0) + 1;
    this.seq.set(key, n);
    return () => this.seq.get(key) === n;
  }
}
