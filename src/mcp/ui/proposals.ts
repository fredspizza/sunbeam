/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Prompt proposals still waiting for the user (#158). `propose_prompt` waits a bounded time for Save or close, so
 * an MCP client's tool-call timeout never cuts the answer off; a proposal still open then gets an id the agent can
 * ask about later with `get_prompt_proposal`. One tracker per session: a session only sees its own proposals.
 */

/** How a proposal ended: saved by the user, closed without saving, or not shown (an editor for it is open). */
export type ProposalOutcome =
  { outcome: 'saved'; id: string; name: string } | { outcome: 'cancelled' } | { outcome: 'busy' };

/** How long a call waits for the user before answering "still open" (below common 60 s MCP client timeouts). */
export const PROPOSAL_WAIT_MS = 45_000;
/** Settled proposals kept for `get_prompt_proposal`; older ones are forgotten. */
const KEEP_SETTLED = 20;

/** A proposal's state: settled with the user's decision, or still open in the editor. */
export type ProposalState = ProposalOutcome | { outcome: 'open' };

interface Entry {
  promise: Promise<ProposalOutcome>;
  state: ProposalState;
}

export class ProposalTracker {
  private next = 1;
  private readonly entries = new Map<string, Entry>();

  /** Tracks a proposal shown in the editor; returns its id. A failure counts as closed without saving. */
  track(promise: Promise<ProposalOutcome>): string {
    const id = `proposal-${this.next++}`;
    const entry: Entry = {
      promise: promise.catch((): ProposalOutcome => ({ outcome: 'cancelled' })),
      state: { outcome: 'open' },
    };
    void entry.promise.then((outcome) => {
      entry.state = outcome;
      this.prune();
    });
    this.entries.set(id, entry);
    return id;
  }

  /**
   * Waits up to `waitMs` for proposal `id` to settle and returns its state (`open` when the user has not decided
   * yet), or undefined for an unknown or forgotten id.
   */
  async wait(id: string, waitMs: number): Promise<ProposalState | undefined> {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.state.outcome !== 'open') return entry.state;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ProposalState>((resolve) => {
      timer = setTimeout(() => {
        resolve({ outcome: 'open' });
      }, waitMs);
    });
    try {
      return await Promise.race([entry.promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Forgets the oldest settled proposals beyond `KEEP_SETTLED` (open ones are always kept). */
  private prune(): void {
    const settled = [...this.entries].filter(([, e]) => e.state.outcome !== 'open');
    for (const [id] of settled.slice(0, Math.max(0, settled.length - KEEP_SETTLED)))
      this.entries.delete(id);
  }
}
