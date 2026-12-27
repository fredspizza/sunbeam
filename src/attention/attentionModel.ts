/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Attention signals (phase 7 §4, overview §8): who needs the user, what the badge and the status bar say,
 * and when to notify. Pure logic (no VS Code API), unit-tested with a fake clock and fake focus state.
 */
import { type SessionStore } from '../model/SessionStore';
import { type RunState } from '../model/types';

export type NotificationPolicy = 'always' | 'whenUnfocused' | 'never';

export function parsePolicy(value: unknown): NotificationPolicy {
  return value === 'always' || value === 'never' ? value : 'whenUnfocused';
}

interface NeedsYou {
  /** Session or subagent id. */
  id: string;
  title: string;
  /** Title of the oldest pending request (the tool or question). */
  request?: string | undefined;
  /** Key of that request, to scroll the chat to its card. */
  requestKey?: string | undefined;
  /** Oldest pending request time, ISO (first in line). */
  since: string;
}

export interface AttentionSummary {
  /** Non-archived top-level sessions. */
  sessions: number;
  /** Sessions and subagents whose own state is `running`. */
  running: number;
  /** Sessions and subagents whose own state is `requires_action`, oldest request first. */
  needsYou: NeedsYou[];
  /** Sessions reconnecting or waiting to (phase 8). */
  reconnecting?: number | undefined;
}

/** Counts over every node (sessions and subagents). A parent is not counted for its children. */
export function summarize(store: SessionStore, titleOf: (id: string) => string): AttentionSummary {
  const summary: AttentionSummary = {
    sessions: 0,
    running: 0,
    needsYou: [],
    reconnecting: store.reconnectingCount(),
  };
  for (const session of store.topLevel()) {
    // Temporary sessions (#134) raise nothing of their own: the card in the original chat covers them.
    if (session.record.archived || session.record.temporary) continue;
    summary.sessions++;
    for (const id of store.subtree(session.id)) {
      const node = store.get(id);
      if (!node) continue;
      if (node.state === 'running') summary.running++;
      if (node.state === 'requires_action') {
        const oldest = [...node.pendingRequests].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        )[0];
        summary.needsYou.push({
          id,
          title: titleOf(id),
          request: oldest?.title,
          requestKey: oldest?.key,
          since: oldest?.createdAt ?? '',
        });
      }
    }
  }
  summary.needsYou.sort((a, b) => a.since.localeCompare(b.since));
  return summary;
}

/** View badge: the number of nodes needing the user, with the list as tooltip; undefined at 0. */
export function badgeOf(summary: AttentionSummary): { value: number; tooltip: string } | undefined {
  const n = summary.needsYou.length;
  if (!n) return undefined;
  const lines = summary.needsYou.map((s) => (s.request ? `${s.title}: ${s.request}` : s.title));
  return { value: n, tooltip: `${n} need${n === 1 ? 's' : ''} your input\n${lines.join('\n')}` };
}

/**
 * `$(hubot) 3 running · 1 needs you`; `$(hubot) 2 idle` when nothing is active; while sessions reconnect,
 * `$(sync~spin) reconnecting 2 · 1 running`. Undefined without sessions.
 */
export function statusBarText(summary: AttentionSummary): string | undefined {
  if (!summary.sessions) return undefined;
  const parts: string[] = [];
  if (summary.reconnecting) {
    parts.push(`reconnecting ${summary.reconnecting}`);
    if (summary.running) parts.push(`${summary.running} running`);
    if (summary.needsYou.length) parts.push(`${summary.needsYou.length} needs you`);
    return `$(sync~spin) ${parts.join(' · ')}`;
  }
  if (summary.running) parts.push(`${summary.running} running`);
  if (summary.needsYou.length) parts.push(`${summary.needsYou.length} needs you`);
  if (!parts.length) parts.push(`${summary.sessions} idle`);
  return `$(hubot) ${parts.join(' · ')}`;
}

/**
 * The policy (overview §8): `always`; `never`; `whenUnfocused` = the window is not focused OR the node's
 * chat is not visible.
 */
export function shouldNotify(
  policy: NotificationPolicy,
  windowFocused: boolean,
  chatVisible: boolean,
): boolean {
  if (policy === 'never') return false;
  if (policy === 'always') return true;
  return !windowFocused || !chatVisible;
}

/** At most one notification per node per window (default 10 s); bursts are coalesced. */
export class NotificationGate {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly now: () => number,
    private readonly windowMs = 10_000,
  ) {}

  allow(id: string): boolean {
    const t = this.now();
    const previous = this.last.get(id);
    if (previous !== undefined && t - previous < this.windowMs) return false;
    this.last.set(id, t);
    return true;
  }
}

export type AttentionEvent =
  | { kind: 'needsYou'; id: string }
  | { kind: 'turnEnd'; id: string; stopReason?: string | undefined };

/**
 * Detects transitions between two looks at the store: a node entering `requires_action`, and a top-level
 * session whose turn ended (a new `lastTurnEndedAt`). The first look only records a baseline.
 */
export class TransitionTracker {
  private states = new Map<string, RunState | undefined>();
  private turnEnds = new Map<string, string | undefined>();
  private primed = false;

  update(store: SessionStore): AttentionEvent[] {
    const events: AttentionEvent[] = [];
    const states = new Map<string, RunState | undefined>();
    const turnEnds = new Map<string, string | undefined>();
    for (const session of store.topLevel()) {
      if (session.record.temporary) continue;
      turnEnds.set(session.id, session.lastTurnEndedAt);
      const before = this.turnEnds.get(session.id);
      if (
        this.primed &&
        this.turnEnds.has(session.id) &&
        session.lastTurnEndedAt &&
        session.lastTurnEndedAt !== before &&
        session.state === 'idle'
      ) {
        events.push({ kind: 'turnEnd', id: session.id, stopReason: session.stopReason });
      }
      for (const id of store.subtree(session.id)) {
        const state = store.get(id)?.state;
        states.set(id, state);
        if (this.primed && state === 'requires_action' && this.states.get(id) !== 'requires_action')
          events.push({ kind: 'needsYou', id });
      }
    }
    this.states = states;
    this.turnEnds = turnEnds;
    this.primed = true;
    return events;
  }
}

/** Protocol-error toasts: at most one per session per window (default 60 s); details go to the logs. */
export class ErrorThrottle {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly now: () => number,
    private readonly windowMs = 60_000,
  ) {}

  /** True when a toast for `key` (a session id, or '' for none) may be shown now; records it. */
  allow(key: string): boolean {
    const t = this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < this.windowMs) return false;
    this.last.set(key, t);
    return true;
  }
}
