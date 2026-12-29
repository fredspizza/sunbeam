/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { Emitter, type Disposable, type Event } from '../util/emitter';
import { type QuotaSourceChange, type SessionStore } from './SessionStore';
import { type QuotaSnapshot } from './types';

/** The quota of one harness (#183): the newest snapshot any of its sessions received. */
export interface HarnessQuota {
  harnessId: string;
  snapshot: QuotaSnapshot;
  /** A session of the harness that advertises `quota` is connected now. */
  connected: boolean;
}

/**
 * Account quota per harness (#183). Sessions of one harness share one account, so the newest snapshot of any of its
 * sessions stands for the harness. A snapshot outlives the connection that sent it (shown greyed out once no
 * session of the harness is connected); a harness that is disabled or removed is dropped.
 *
 * Snapshots: a malformed one (no `pools` list, or no valid pool) is ignored. An empty one is ignored while it is
 * the first of its session's connection (the agent has not read its usage yet), so it never hides a good one; after
 * a non-empty one from the same connection it means the limits are gone (an account change, windows that reset)
 * and the harness's entry is removed.
 *
 * Fed by the store's immediate `onDidChangeQuotaSource`, in order (#183 review): the batched session changes keep
 * only the latest value, so a snapshot followed by a disconnect, or a removal, could be lost between two flushes.
 * Its own `onDidChange` is coalesced to one per task.
 */
export class QuotaTracker implements Disposable {
  private readonly latest = new Map<string, QuotaSnapshot>();
  /** Sessions that sent a non-empty snapshot on their current connection. */
  private readonly reporting = new Set<string>();
  private readonly emitter = new Emitter<void>();
  readonly onDidChange: Event<void> = this.emitter.event;
  private readonly disposables: Disposable[] = [];
  private scheduled = false;
  private disposed = false;

  constructor(
    private readonly store: SessionStore,
    /** Whether the harness exists and is enabled; others are dropped. */
    private readonly isEnabled: (harnessId: string) => boolean,
  ) {
    for (const s of store.topLevel()) this.take(s.id, s.record.harnessId);
    this.disposables.push(
      store.onDidChangeQuotaSource((c) => {
        if (this.apply(c)) this.schedule();
      }),
    );
  }

  /** True when what the tracker shows may have changed. */
  private apply(c: QuotaSourceChange): boolean {
    switch (c.kind) {
      case 'quota':
        return this.take(c.sessionId, c.harnessId);
      case 'connection':
        if (!this.store.getSession(c.sessionId)?.connected) this.reporting.delete(c.sessionId);
        return this.latest.has(c.harnessId);
      case 'removed':
        this.reporting.delete(c.sessionId);
        return this.latest.has(c.harnessId);
    }
  }

  /** Records the session's snapshot when it is newer than the harness's; true when the entries changed. */
  private take(sessionId: string, harnessId: string): boolean {
    const snapshot = this.store.getSession(sessionId)?.quota;
    // A new connection starts without a snapshot (`SessionService.listen`).
    if (!snapshot) {
      this.reporting.delete(sessionId);
      return false;
    }
    if (snapshot.malformed) return false;
    if (!snapshot.pools.length) {
      if (!this.reporting.delete(sessionId)) return false;
      return this.latest.delete(harnessId);
    }
    this.reporting.add(sessionId);
    const known = this.latest.get(harnessId);
    if (known && known.receivedAt > snapshot.receivedAt) return false;
    if (known === snapshot) return false;
    this.latest.set(harnessId, snapshot);
    return true;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.disposed) this.emitter.fire(undefined);
    });
  }

  /** The registry changed (a harness disabled or removed): listeners read the list again. */
  harnessesChanged(): void {
    for (const id of [...this.latest.keys()]) if (!this.isEnabled(id)) this.latest.delete(id);
    this.schedule();
  }

  /** Harnesses with quota, in the order they first reported it. */
  entries(): HarnessQuota[] {
    const out: HarnessQuota[] = [];
    for (const [harnessId, snapshot] of this.latest) {
      if (!this.isEnabled(harnessId)) continue;
      out.push({ harnessId, snapshot, connected: this.connectedSession(harnessId) !== undefined });
    }
    return out;
  }

  /** A connected session of the harness whose agent reports quota (to ask it for a fresh snapshot). */
  connectedSession(harnessId: string): string | undefined {
    return this.store
      .topLevel()
      .find((s) => s.record.harnessId === harnessId && s.connected && s.capabilities?.quota)?.id;
  }

  /**
   * One connected, quota-capable session per enabled harness, whether or not it has reported quota yet (#183
   * review: Refresh must also reach a harness whose first fetch failed or whose entry was cleared).
   */
  refreshTargets(): string[] {
    const targets = new Map<string, string>();
    for (const s of this.store.topLevel()) {
      const harnessId = s.record.harnessId;
      if (targets.has(harnessId) || !s.connected || !s.capabilities?.quota) continue;
      if (this.isEnabled(harnessId)) targets.set(harnessId, s.id);
    }
    return [...targets.values()];
  }

  dispose(): void {
    this.disposed = true;
    for (const d of this.disposables) d.dispose();
    this.emitter.dispose();
  }
}
