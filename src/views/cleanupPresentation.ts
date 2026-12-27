/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure rules and QuickPick contents of worktree cleanup (phase 7 §2). No VS Code API; unit-tested.
 */
import { shortRef } from '../git/mergeBase';
import { type WorktreeStatus } from '../git/WorktreeService';
import { type PickItem } from './sessionPresentation';

/** The owning session: `active` = connected, `closed` = disconnected, `archived` wins over both. */
export type OwnerState = 'active' | 'closed' | 'archived';

export function ownerState(record: { archived: boolean }, connected: boolean): OwnerState {
  if (record.archived) return 'archived';
  return connected ? 'active' : 'closed';
}

export function isDirty(status: WorktreeStatus): boolean {
  // Unknown counts as dirty: never preselect, and require the explicit second confirm.
  return status.exists && status.uncommitted !== 0;
}

/** Preselected: the session is closed or archived AND the worktree has no uncommitted changes. */
export function defaultSelected(status: WorktreeStatus, owner: OwnerState): boolean {
  return owner !== 'active' && !isDirty(status);
}

function describeStatus(status: WorktreeStatus, owner: OwnerState, title: string): string {
  const parts = [`session "${title}" ${owner}`];
  if (!status.exists) parts.push('folder missing');
  else if (status.uncommitted === undefined) parts.push('changes unknown');
  else if (status.uncommitted === 0) parts.push('no uncommitted changes');
  else parts.push(`${status.uncommitted} uncommitted change${status.uncommitted === 1 ? '' : 's'}`);
  if (status.ahead !== undefined && status.behind !== undefined && status.baseRef)
    parts.push(`↑${status.ahead} ↓${status.behind} vs ${shortRef(status.baseRef)}`);
  return parts.join(' · ');
}

export interface CleanupEntry {
  status: WorktreeStatus;
  owner: OwnerState;
  title: string;
}

export function cleanupItems(entries: readonly CleanupEntry[]): PickItem[] {
  return entries.map((e) => ({
    label: `$(git-branch) ${e.status.branch ?? '(no branch)'}`,
    description: e.status.path,
    detail: describeStatus(e.status, e.owner, e.title),
    value: e.status.sessionId,
    picked: defaultSelected(e.status, e.owner),
  }));
}

/** Text of the confirmation listing what will be removed. */
export function removalSummary(entries: readonly CleanupEntry[]): string {
  return entries
    .map((e) => {
      const notes = [
        isDirty(e.status) ? 'uncommitted changes' : undefined,
        e.owner === 'active' ? 'session will be closed' : undefined,
        !e.status.exists ? 'folder already gone' : undefined,
      ].filter(Boolean);
      return `• ${e.status.path}${notes.length ? ` (${notes.join(', ')})` : ''}`;
    })
    .join('\n');
}
