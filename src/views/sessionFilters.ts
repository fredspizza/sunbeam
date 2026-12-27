/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Grouping and filtering of the Sessions Panel (phase 7 §3). Pure logic: no VS Code API, unit-tested in plain
 * Node. The persisted view state is read from `workspaceState` as untrusted input.
 */
import path from 'node:path';
import { type SessionStore } from '../model/SessionStore';
import { type SessionLive } from '../model/types';
import { sessionTitle } from './sessionPresentation';

export const VIEW_STATE_KEY = 'sunbeam.sessionsView';

export const GROUP_BY_VALUES = ['none', 'folder', 'harness', 'state', 'custom'] as const;
export type GroupBy = (typeof GROUP_BY_VALUES)[number];

export const STATE_FILTER_VALUES = ['needsAction', 'running', 'idle', 'disconnected'] as const;
export type StateFilter = (typeof STATE_FILTER_VALUES)[number];

export const STATE_FILTER_LABELS: Record<StateFilter, string> = {
  needsAction: 'Needs you',
  running: 'Running',
  idle: 'Idle',
  disconnected: 'Disconnected',
};

export interface SessionFilter {
  states: StateFilter[];
  /** Harness ids. */
  harnesses: string[];
  needsAttention: boolean;
  /** Case-insensitive substring of title, cwd or branch. */
  text: string;
}

export interface SessionsViewState {
  groupBy: GroupBy;
  filter: SessionFilter;
}

const EMPTY_FILTER: SessionFilter = {
  states: [],
  harnesses: [],
  needsAttention: false,
  text: '',
};

export function defaultViewState(): SessionsViewState {
  return { groupBy: 'none', filter: { ...EMPTY_FILTER, states: [], harnesses: [] } };
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
}

/** Validates a stored view state; anything unknown falls back to the default. */
export function parseViewState(raw: unknown): SessionsViewState {
  const state = defaultViewState();
  if (!raw || typeof raw !== 'object') return state;
  const r = raw as Record<string, unknown>;
  const groupBy = r['groupBy'];
  if (typeof groupBy === 'string' && (GROUP_BY_VALUES as readonly string[]).includes(groupBy))
    state.groupBy = groupBy as GroupBy;
  const f = r['filter'];
  if (f && typeof f === 'object') {
    const filter = f as Record<string, unknown>;
    state.filter = {
      states: stringArray(filter['states']).filter((s): s is StateFilter =>
        (STATE_FILTER_VALUES as readonly string[]).includes(s),
      ),
      harnesses: stringArray(filter['harnesses']),
      needsAttention: filter['needsAttention'] === true,
      text: typeof filter['text'] === 'string' ? filter['text'] : '',
    };
  }
  return state;
}

export function isFilterActive(filter: SessionFilter): boolean {
  return (
    filter.states.length > 0 ||
    filter.harnesses.length > 0 ||
    filter.needsAttention ||
    filter.text.trim() !== ''
  );
}

/** State bucket of a session, from its aggregate state (a subagent needing input counts for the parent). */
function stateCategory(store: SessionStore, session: SessionLive): StateFilter {
  const aggregate = store.aggregateState(session.id);
  if (aggregate === 'requires_action') return 'needsAction';
  if (session.state === 'unknown' || !session.connected) return 'disconnected';
  if (aggregate === 'running') return 'running';
  return 'idle';
}

export function matchesFilter(
  store: SessionStore,
  session: SessionLive,
  filter: SessionFilter,
): boolean {
  const category = stateCategory(store, session);
  if (filter.needsAttention && category !== 'needsAction') return false;
  if (filter.states.length && !filter.states.includes(category)) return false;
  if (filter.harnesses.length && !filter.harnesses.includes(session.record.harnessId)) return false;
  const text = filter.text.trim().toLowerCase();
  if (text) {
    const haystack = [sessionTitle(session), session.record.cwd, session.branch ?? '']
      .join('\n')
      .toLowerCase();
    if (!haystack.includes(text)) return false;
  }
  return true;
}

/** The view description while a filter is active, e.g. `Filtered: needs you · Codex · "auth"`. */
export function filterDescription(
  filter: SessionFilter,
  harnessName: (id: string) => string,
): string | undefined {
  if (!isFilterActive(filter)) return undefined;
  const parts: string[] = [];
  if (filter.needsAttention) parts.push('needs attention');
  if (filter.states.length)
    parts.push(filter.states.map((s) => STATE_FILTER_LABELS[s].toLowerCase()).join(', '));
  if (filter.harnesses.length) parts.push(filter.harnesses.map(harnessName).join(', '));
  if (filter.text.trim()) parts.push(`"${filter.text.trim()}"`);
  return `Filtered: ${parts.join(' · ')}`;
}

export interface GroupInfo {
  key: string;
  label: string;
  /** Sort rank (lower first); ties by label. */
  rank: number;
}

const NO_GROUP_RANK = 1000;

export interface GroupContext {
  /** Name of the workspace folder containing a path, if any. */
  folderOf(fsPath: string): string | undefined;
  harnessName(harnessId: string): string;
}

/** Which group a session belongs to under `groupBy` (not called for `none`). */
export function groupOf(
  store: SessionStore,
  session: SessionLive,
  groupBy: Exclude<GroupBy, 'none'>,
  ctx: GroupContext,
): GroupInfo {
  switch (groupBy) {
    case 'folder': {
      // A worktree the extension created usually lives outside the workspace: group it with its repository.
      const name =
        ctx.folderOf(session.record.cwd) ??
        (session.record.worktreeRepo ? ctx.folderOf(session.record.worktreeRepo) : undefined);
      return name
        ? { key: `folder:${name}`, label: name, rank: 0 }
        : {
            key: 'folder:',
            label: `Outside the workspace`,
            rank: NO_GROUP_RANK,
          };
    }
    case 'harness': {
      const label = ctx.harnessName(session.record.harnessId);
      return { key: `harness:${session.record.harnessId}`, label, rank: 0 };
    }
    case 'state': {
      if (session.record.archived) return { key: 'state:archived', label: 'Archived', rank: 4 };
      const category = stateCategory(store, session);
      return {
        key: `state:${category}`,
        label: STATE_FILTER_LABELS[category],
        rank: STATE_FILTER_VALUES.indexOf(category),
      };
    }
    case 'custom': {
      const group = session.record.group;
      return group
        ? { key: `custom:${group}`, label: group, rank: 0 }
        : { key: 'custom:', label: 'Ungrouped', rank: NO_GROUP_RANK };
    }
  }
}

export interface SessionGroup extends GroupInfo {
  sessions: SessionLive[];
}

/** Groups already sorted sessions, keeping their order inside each group; groups sorted by rank, then label. */
export function groupSessions(
  store: SessionStore,
  sessions: readonly SessionLive[],
  groupBy: Exclude<GroupBy, 'none'>,
  ctx: GroupContext,
): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const s of sessions) {
    const info = groupOf(store, s, groupBy, ctx);
    let g = groups.get(info.key);
    if (!g) {
      g = { ...info, sessions: [] };
      groups.set(info.key, g);
    }
    g.sessions.push(s);
  }
  return [...groups.values()].sort(
    (a, b) => a.rank - b.rank || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
  );
}

/** Custom group names in use, sorted. */
export function customGroups(sessions: readonly SessionLive[]): string[] {
  return [...new Set(sessions.map((s) => s.record.group).filter((g): g is string => !!g))].sort(
    (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }),
  );
}

/** Workspace folder name containing `fsPath` (the deepest one), given folder roots. */
export function containingFolder(
  folders: readonly { name: string; path: string }[],
  fsPath: string,
): string | undefined {
  let best: { name: string; path: string } | undefined;
  for (const f of folders) {
    const rel = path.relative(f.path, fsPath);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      if (!best || f.path.length > best.path.length) best = f;
    }
  }
  return best?.name;
}
