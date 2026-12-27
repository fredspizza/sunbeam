/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Delegate launches still in progress (#29). Creating a worktree and setting up the agent's session can take
 * longer than the calling agent's MCP tool timeout, so `delegate` answers within its wait budget with a launch id
 * (`launch-N`) that the other tools accept until the delegate has its own id. One tracker per session's
 * registration (like prompt proposals): a session only sees its own launches.
 */
import { type DelegateTurnResult } from '../../model/DelegateSessions';
import { errorMessage } from '../../util/logger';

interface Started {
  delegateId: string;
  done: Promise<DelegateTurnResult>;
}

/** A launch's state: still starting, started (with the delegate's id), or failed (the error for the caller). */
export type LaunchState =
  | { state: 'starting'; started: Promise<Started> }
  | { state: 'started'; delegateId: string }
  | { state: 'failed'; error: string };

/**
 * Settled launches kept after their outcome was collected, so a late `get_delegate_result` still learns it; older
 * ones are forgotten. A launch whose outcome nobody asked for yet is kept (#248 review: a committee starts every
 * reviewer with `wait: false` before collecting any), up to `KEEP_UNCOLLECTED` of them.
 */
const KEEP_SETTLED = 20;
const KEEP_UNCOLLECTED = 500;

export const isLaunchId = (id: string) => /^launch-\d+$/.test(id);

export class LaunchTracker {
  private next = 1;
  private readonly entries = new Map<string, LaunchState>();
  /** Settled launches whose outcome a tool has resolved. */
  private readonly collected = new Set<string>();

  /** Tracks a launch; returns its id. */
  track(started: Promise<Started>): string {
    const id = `launch-${this.next++}`;
    this.entries.set(id, { state: 'starting', started });
    started.then(
      (s) => {
        this.entries.set(id, { state: 'started', delegateId: s.delegateId });
        this.prune();
      },
      (err: unknown) => {
        this.entries.set(id, { state: 'failed', error: errorMessage(err) });
        this.prune();
      },
    );
    return id;
  }

  /** The launch's state, or undefined for an unknown or forgotten id. A settled launch counts as collected. */
  get(id: string): LaunchState | undefined {
    const entry = this.entries.get(id);
    if (entry && entry.state !== 'starting' && !this.collected.has(id)) {
      this.collected.add(id);
      this.prune();
    }
    return entry;
  }

  private prune(): void {
    const settled = [...this.entries.keys()].filter(
      (id) => this.entries.get(id)?.state !== 'starting',
    );
    const done = settled.filter((id) => this.collected.has(id));
    const waiting = settled.filter((id) => !this.collected.has(id));
    const forget = [
      ...done.slice(0, Math.max(0, done.length - KEEP_SETTLED)),
      ...waiting.slice(0, Math.max(0, waiting.length - KEEP_UNCOLLECTED)),
    ];
    for (const id of forget) {
      this.entries.delete(id);
      this.collected.delete(id);
    }
  }
}
