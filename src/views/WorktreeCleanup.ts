/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { shortRef } from '../git/mergeBase';
import { type BranchDeletion, type WorktreeService } from '../git/WorktreeService';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { type SessionRecord } from '../model/types';
import { errorMessage } from '../util/logger';
import {
  cleanupItems,
  isDirty,
  ownerState,
  removalSummary,
  type CleanupEntry,
} from './cleanupPresentation';
import { type Prompter } from './Prompter';
import { sessionTitle } from './sessionPresentation';

export const REMOVE = 'Remove Worktrees';
export const REMOVE_AND_BRANCHES = 'Remove Worktrees and Merged Branches';
export const INCLUDE_DIRTY = 'Include Worktrees with Uncommitted Changes';
export const SKIP_DIRTY = 'Skip Them';
const REMOVE_ONE = 'Remove Worktree';
const REMOVE_ONE_AND_BRANCH = 'Remove Worktree and Merged Branch';

export interface CleanupResult {
  removed: string[];
  /** Dirty worktrees left alone because the user did not include them. */
  skipped: string[];
  failed: { path: string; error: string }[];
  /** Per removed worktree path: what happened to its branch (when branch deletion was chosen). */
  branches: Record<string, BranchDeletion>;
}

export interface WorktreeCleanupDeps {
  store: SessionStore;
  sessions: SessionService;
  worktrees: WorktreeService;
  prompter: () => Prompter;
  log: vscode.LogOutputChannel;
}

const BRANCH_NOTES: Partial<Record<BranchDeletion, string>> = {
  notMerged: 'not merged into its base, kept',
  missing: 'already gone',
  failed: 'could not be deleted (see the log)',
};

/**
 * Worktree cleanup (phase 7 §2). Lists only worktrees recorded as created by this extension; removes them
 * with `git worktree remove`, adding `--force` only after a second explicit confirm for dirty ones.
 */
export class WorktreeCleanup {
  constructor(private readonly deps: WorktreeCleanupDeps) {}

  private async entries(): Promise<CleanupEntry[]> {
    const { store, worktrees } = this.deps;
    const owners = store.topLevel().filter((s) => s.record.createdWorktree);
    return Promise.all(
      owners.map(async (s) => ({
        status: await worktrees.status(s.record),
        owner: ownerState(s.record, s.connected),
        title: sessionTitle(s),
      })),
    );
  }

  /** `sunbeam.cleanupWorktrees`. Resolves undefined when cancelled or there is nothing to do. */
  async run(): Promise<CleanupResult | undefined> {
    const prompter = this.deps.prompter();
    const entries = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Inspecting worktrees…' },
      () => this.entries(),
    );
    if (!entries.length) {
      void vscode.window.showInformationMessage(
        'There are no worktrees created by Sunbeam sessions.',
      );
      return undefined;
    }
    const picked = await prompter.pickMany(cleanupItems(entries), {
      title: 'Clean Up Session Worktrees',
      placeholder: 'Preselected: sessions that are closed or archived, without uncommitted changes',
    });
    if (!picked?.length) return undefined;
    const ids = new Set(picked.map((p) => p.value));
    let selected = entries.filter((e) => ids.has(e.status.sessionId));
    const action = await prompter.choose(
      `Remove ${selected.length} worktree${selected.length === 1 ? '' : 's'}?`,
      `${removalSummary(selected)}\n\nThis cannot be undone. Branches are deleted only if merged into their base branch.`,
      [REMOVE, REMOVE_AND_BRANCHES],
    );
    if (!action) return undefined;
    const dirty = selected.filter((e) => isDirty(e.status));
    let force = false;
    const skipped: string[] = [];
    if (dirty.length) {
      const choice = await prompter.choose(
        `${dirty.length} selected worktree${dirty.length === 1 ? ' has' : 's have'} uncommitted changes.`,
        `Including them removes them with --force, which permanently discards those changes:\n${dirty
          .map((e) => `• ${e.status.path}`)
          .join('\n')}`,
        [INCLUDE_DIRTY, SKIP_DIRTY],
      );
      if (!choice) return undefined;
      if (choice === INCLUDE_DIRTY) force = true;
      else {
        skipped.push(...dirty.map((e) => e.status.path));
        selected = selected.filter((e) => !isDirty(e.status));
      }
    }
    const result = await this.remove(selected, {
      force,
      deleteBranches: action === REMOVE_AND_BRANCHES,
    });
    result.skipped.push(...skipped);
    this.report(result);
    return result;
  }

  /**
   * Removes the given worktrees. `force` applies only to dirty ones (the caller got the second confirm).
   * Sessions still connected to a worktree are closed first.
   */
  private async remove(
    entries: readonly CleanupEntry[],
    options: { force: boolean; deleteBranches: boolean },
  ): Promise<CleanupResult> {
    const { store, sessions, log } = this.deps;
    const result: CleanupResult = { removed: [], skipped: [], failed: [], branches: {} };
    for (const entry of entries) {
      const session = store.getSession(entry.status.sessionId);
      if (!session?.record.createdWorktree) continue;
      const record: SessionRecord = { ...session.record };
      try {
        if (session.connected) await sessions.close(session.id);
        await this.removeOne(record, entry.status.path, result, {
          force: options.force && isDirty(entry.status),
          deleteBranch: options.deleteBranches,
        });
        sessions.forgetWorktree(session.id);
      } catch (err) {
        log.error(`Removing worktree ${entry.status.path} failed: ${errorMessage(err)}`);
        result.failed.push({ path: entry.status.path, error: errorMessage(err) });
      }
    }
    return result;
  }

  /** Removes one recorded worktree (and its branch when merged, on request), noting the outcome in `result`. */
  private async removeOne(
    record: SessionRecord,
    worktreePath: string,
    result: CleanupResult,
    options: { force: boolean; deleteBranch: boolean },
  ): Promise<void> {
    const { worktrees } = this.deps;
    await worktrees.remove(record, { force: options.force });
    result.removed.push(worktreePath);
    if (options.deleteBranch)
      result.branches[worktreePath] = await worktrees.deleteBranchIfMerged(record);
  }

  private report(result: CleanupResult): void {
    const lines: string[] = [];
    if (result.removed.length)
      lines.push(
        `Removed ${result.removed.length} worktree${result.removed.length === 1 ? '' : 's'}.`,
      );
    for (const [wt, outcome] of Object.entries(result.branches)) {
      const note = BRANCH_NOTES[outcome];
      if (note) lines.push(`Branch of ${wt}: ${note}.`);
    }
    if (result.skipped.length)
      lines.push(`Skipped ${result.skipped.length} with uncommitted changes.`);
    for (const f of result.failed) lines.push(`Could not remove ${f.path}: ${f.error}`);
    if (!lines.length) return;
    if (result.failed.length) void vscode.window.showWarningMessage(lines.join(' '));
    else void vscode.window.showInformationMessage(lines.join(' '));
  }

  /**
   * After archiving (or before deleting) a session that owns a clean worktree: "Remove its worktree too?".
   * Dirty or missing worktrees are left for the cleanup command.
   */
  async offerForSession(sessionId: string): Promise<CleanupResult | undefined> {
    const offer = await this.ask(sessionId);
    if (!offer) return undefined;
    const { session, status, deleteBranch } = offer;
    const result = await this.remove(
      [
        {
          status,
          owner: ownerState(session.record, session.connected),
          title: sessionTitle(session),
        },
      ],
      { force: false, deleteBranches: deleteBranch },
    );
    this.report(result);
    return result;
  }

  /**
   * Delete Session with the same offer (#236 review): asked first, but the session is deleted before the worktree
   * goes. The agent's `session/delete` needs the live connection, which removing the worktree would close; the
   * record is kept from before, since deleting forgets it. A failed delete leaves the worktree alone (it throws).
   */
  async deleteSession(
    sessionId: string,
    deleteSession: () => Promise<void>,
  ): Promise<CleanupResult | undefined> {
    const offer = await this.ask(sessionId);
    const record: SessionRecord | undefined = offer && { ...offer.session.record };
    await deleteSession();
    if (!offer || !record) return undefined;
    const result: CleanupResult = { removed: [], skipped: [], failed: [], branches: {} };
    try {
      await this.removeOne(record, offer.status.path, result, {
        force: false,
        deleteBranch: offer.deleteBranch,
      });
    } catch (err) {
      this.deps.log.error(`Removing worktree ${offer.status.path} failed: ${errorMessage(err)}`);
      result.failed.push({ path: offer.status.path, error: errorMessage(err) });
    }
    this.report(result);
    return result;
  }

  /** "Remove the worktree too?" for a session that owns a clean worktree; undefined when not offered or declined. */
  private async ask(sessionId: string) {
    const session = this.deps.store.getSession(sessionId);
    if (!session?.record.createdWorktree) return undefined;
    const status = await this.deps.worktrees.status(session.record);
    if (!status.exists || !status.registered || isDirty(status)) return undefined;
    const choice = await this.deps
      .prompter()
      .choose(
        `Remove the worktree of "${sessionTitle(session)}" too?`,
        `${status.path}${status.branch ? ` (branch ${status.branch})` : ''} has no uncommitted changes. The branch is deleted only if it is merged into ${status.baseRef ? shortRef(status.baseRef) : 'its base'}.`,
        [REMOVE_ONE, REMOVE_ONE_AND_BRANCH],
      );
    if (!choice) return undefined;
    return { session, status, deleteBranch: choice === REMOVE_ONE_AND_BRANCH };
  }
}
