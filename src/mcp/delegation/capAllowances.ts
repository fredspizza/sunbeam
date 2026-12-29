/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Turn-scoped cap allowances (#248). When Sunbeam itself sends the Review Branch Committee prompt, that turn may start
 * one delegate per review preset beyond `sunbeam.delegation.maxRunning`. An allowance lists the harness/preset pairs
 * it covers, each usable once, and ends with the turn. Only Sunbeam grants one (the agent cannot): a prompt carries
 * it through `SessionService.submit`. Pure: no VS Code API.
 */
import { type TurnScope } from '../../model/types';

/** A harness and one of its presets (no preset: the harness defaults). */
export interface AllowedPair {
  harness: string;
  preset?: string | undefined;
}

const keyOf = (harness: string, preset: string | undefined) => `${harness}\0${preset ?? ''}`;

export class CapAllowances {
  /** Session id → the open allowances of its running turns, each a list of the pair keys still unused (a pair listed twice is in it twice). */
  private readonly active = new Map<string, string[][]>();

  /** An allowance for `pairs`, opened when the turn starts and closed when it ends. */
  scope(pairs: readonly AllowedPair[]): TurnScope {
    let open: { sessionId: string; left: string[] } | undefined;
    let started = false;
    return {
      start: (sessionId) => {
        // One turn only: a prompt sent again (resubmitted from the queue) gets no new allowance.
        if (started) return;
        started = true;
        open = { sessionId, left: pairs.map((p) => keyOf(p.harness, p.preset)) };
        this.active.set(sessionId, [...(this.active.get(sessionId) ?? []), open.left]);
      },
      end: () => {
        if (!open) return;
        const { sessionId, left } = open;
        open = undefined;
        const rest = (this.active.get(sessionId) ?? []).filter((l) => l !== left);
        if (rest.length) this.active.set(sessionId, rest);
        else this.active.delete(sessionId);
      },
    };
  }

  /** Whether a delegate of `harness`/`preset` started by `sessionId` now would be covered. */
  covers(sessionId: string, harness: string, preset: string | undefined): boolean {
    const key = keyOf(harness, preset);
    return (this.active.get(sessionId) ?? []).some((left) => left.includes(key));
  }

  /**
   * Uses up the pair (once) when covered. Returns how to give it back (the delegate did not start), or undefined
   * when it is not covered.
   */
  take(sessionId: string, harness: string, preset: string | undefined): (() => void) | undefined {
    const key = keyOf(harness, preset);
    for (const left of this.active.get(sessionId) ?? []) {
      const i = left.indexOf(key);
      if (i >= 0) {
        left.splice(i, 1);
        // Back into the same allowance: a closed one stays closed.
        return () => void left.push(key);
      }
    }
    return undefined;
  }
}
