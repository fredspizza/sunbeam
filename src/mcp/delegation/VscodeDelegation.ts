/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The delegation port (#29) on `DelegateSessions`, the harness registry and the worktree code of the New Session
 * form (`worktree: true`).
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type WorktreeService } from '../../git/WorktreeService';
import { defaultBranchName, worktreePath } from '../../git/worktrees';
import { type HarnessRegistry } from '../../harness/HarnessRegistry';
import {
  delegatesOf,
  type DelegateSessions,
  type DelegateTurnResult,
} from '../../model/DelegateSessions';
import { type SessionOrigin } from '../../model/replaceSession';
import { type SessionStore } from '../../model/SessionStore';
import { delegateOf, type SessionLive } from '../../model/types';
import { errorMessage, type Logger } from '../../util/logger';
import { leavesBase } from '../../util/roots';
import { sessionTitle } from '../../views/sessionPresentation';
import { type CapAllowances } from './capAllowances';
import {
  type AgentChoice,
  type DelegateRequest,
  type DelegateSummary,
  type DelegationPort,
} from './delegationControl';

interface Deps {
  store: SessionStore;
  registry: HarnessRegistry;
  delegates: DelegateSessions;
  worktrees: WorktreeService;
  /** A modal confirmation; true when the user chose `action`. */
  confirm: (message: string, detail: string, action: string) => Promise<boolean>;
  logger: Logger;
  /** #248: the turn-scoped cap allowances (the Review Branch Committee). */
  allowances?: CapAllowances | undefined;
  now?: (() => Date) | undefined;
}

export class VscodeDelegation implements DelegationPort {
  /** Delegates still launching, by caller: their turn is not registered yet, but counts against the cap. */
  private readonly starting = new Map<string, number>();
  /** Branch names a worktree is being created for (parallel `delegate` calls in the same minute). */
  private readonly reservedBranches = new Set<string>();

  constructor(private readonly d: Deps) {}

  agents(): AgentChoice[] {
    return this.d.registry.getEnabled().map((h) => ({
      id: h.id,
      name: h.displayName,
      presets: (h.startPresets ?? []).map((p) => ({ id: p.id, label: p.label })),
      keepsDelegateAlive: this.keepsAlive(h.id),
    }));
  }

  /** Learned from the harness's sessions in this window: an agent that can neither resume nor load. */
  private keepsAlive(harnessId: string): boolean | undefined {
    const known = this.d.store
      .topLevel()
      .find((s) => s.record.harnessId === harnessId && s.capabilities !== undefined);
    return known ? !known.capabilities?.resume : undefined;
  }

  isDelegate(id: string): boolean {
    const node = this.d.store.getSession(id);
    return node !== undefined && delegateOf(node.record) !== undefined;
  }

  delegates(callerId: string): DelegateSummary[] {
    return delegatesOf(this.d.store, callerId)
      .sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt))
      .map((s) => this.summary(s));
  }

  private summary(s: SessionLive): DelegateSummary {
    const r = s.record;
    return {
      id: s.id,
      title: sessionTitle(s),
      harnessId: r.harnessId,
      harness: this.d.registry.get(r.harnessId)?.displayName ?? r.harnessId,
      cwd: r.cwd,
      turnState: delegateOf(r)?.turn?.state,
      connected: s.connected,
      turnRunning: this.d.delegates.isRunning(s.id),
      ...(r.createdWorktree && r.createdBranch
        ? { worktree: { path: r.createdWorktree, branch: r.createdBranch } }
        : {}),
    };
  }

  runningFor(callerId: string): number {
    return this.d.delegates.runningFor(callerId) + (this.starting.get(callerId) ?? 0);
  }

  currentId(delegateId: string): string {
    return this.d.delegates.currentId(delegateId);
  }

  maxRunning(): number {
    return Math.max(
      0,
      vscode.workspace.getConfiguration('sunbeam').get<number>('delegation.maxRunning', 0),
    );
  }

  capExempt(callerId: string, harnessId: string, presetId: string | undefined): boolean {
    return this.d.allowances?.covers(callerId, harnessId, presetId) ?? false;
  }

  async start(
    callerId: string,
    request: DelegateRequest,
  ): Promise<{ delegateId: string; done: Promise<DelegateTurnResult> }> {
    const caller = this.d.store.getSession(callerId);
    if (!caller) throw new Error(`Unknown session ${callerId}`);
    if (delegateOf(caller.record)) throw new Error('A delegate cannot delegate further.');
    // Checked and reserved before the first await, so parallel calls cannot all pass the cap. A delegate a cap
    // allowance covers (#248) uses it up instead.
    const giveBack = this.d.allowances?.take(callerId, request.harnessId, request.presetId);
    const max = this.maxRunning();
    if (!giveBack && max > 0 && this.runningFor(callerId) >= max)
      throw new Error(
        `This session already has ${max} delegate turn(s) running (sunbeam.delegation.maxRunning).`,
      );
    this.starting.set(callerId, (this.starting.get(callerId) ?? 0) + 1);
    try {
      // Taken now: closing the caller while the worktree is created must stop the launch.
      return await this.launch(callerId, caller.record, request, caller.connected);
    } catch (err) {
      giveBack?.();
      throw err;
    } finally {
      const left = (this.starting.get(callerId) ?? 1) - 1;
      if (left > 0) this.starting.set(callerId, left);
      else this.starting.delete(callerId);
    }
  }

  private async launch(
    callerId: string,
    record: SessionLive['record'],
    request: DelegateRequest,
    callerConnected: boolean,
  ): Promise<{ delegateId: string; done: Promise<DelegateTurnResult> }> {
    const { cwd: callerCwd, additionalDirectories } = record;
    const place = request.worktree
      ? await this.createWorktree(callerCwd, request.harnessId)
      : { cwd: callerCwd, origin: undefined };
    try {
      return await this.d.delegates.start({
        callerId,
        harnessId: request.harnessId,
        presetId: request.presetId,
        cwd: place.cwd,
        additionalDirectories: [...additionalDirectories],
        origin: place.origin,
        title: request.title ?? request.prompt,
        prompt: request.prompt,
        callerConnected,
      });
    } catch (err) {
      const { origin } = place;
      if (!origin?.createdWorktree) throw err;
      throw new Error(`${errorMessage(err)} ${await this.afterFailedLaunch(origin)}`, {
        cause: err,
      });
    }
  }

  /**
   * A new worktree and branch off the caller's branch (its commit when detached), like the New Session form's: the
   * branch is `agent/<harness>-<time>` (made unique), the folder follows `sunbeam.worktrees.location`. A caller
   * in a subfolder of its repository gets the same subfolder in the worktree, if it exists there (an untracked
   * folder does not: then the worktree's root).
   */
  private async createWorktree(
    callerCwd: string,
    harnessId: string,
  ): Promise<{ cwd: string; origin: SessionOrigin }> {
    const { worktrees } = this.d;
    const repo = await worktrees.repoInfo(callerCwd);
    if (!repo)
      throw new Error(`${callerCwd} is not in a git repository: no worktree can be created.`);
    const source = repo.branch ?? repo.head;
    if (!source) throw new Error('The repository has no commit to branch from.');
    const base = defaultBranchName(harnessId, (this.d.now ?? (() => new Date()))());
    // Linked worktrees of one repository share its branches: reserve per common git directory, not per checkout.
    const repoKey = (await worktrees.commonDir(repo.root)) ?? repo.root;
    const branch = await this.reserveBranch(repo.root, repoKey, base);
    let created: Awaited<ReturnType<WorktreeService['create']>>;
    try {
      const location = vscode.workspace
        .getConfiguration('sunbeam')
        .get<string>('worktrees.location', '');
      created = await worktrees.create({
        repoRoot: repo.root,
        branch,
        source,
        path: worktreePath(location, repo.root, branch, os.homedir()),
      });
    } finally {
      this.reservedBranches.delete(reservationKey(repoKey, branch));
    }
    // git reports the physical root: compare with the physical cwd (a workspace opened through a symlink).
    const physicalCwd = await fs.realpath(callerCwd).catch(() => callerCwd);
    const rel = path.relative(repo.root, physicalCwd);
    const sub = rel && !leavesBase(rel) ? path.join(created.path, rel) : created.path;
    return {
      cwd: (await isDirectory(sub)) ? sub : created.path,
      origin: {
        baseRef: source,
        startCommit: created.startCommit,
        createdWorktree: created.path,
        createdBranch: created.branch,
        worktreeRepo: created.repoRoot,
      },
    };
  }

  /**
   * The worktree of a delegate that did not start. A session record that owns it (a delegate closed because its
   * caller closed meanwhile) leaves it to Clean Up Session Worktrees. Otherwise nothing lists it, so the user is
   * asked, as after a failed New Session, whether to remove it now. Returns what happened, for the tool error.
   */
  private async afterFailedLaunch(origin: SessionOrigin): Promise<string> {
    const worktree = origin.createdWorktree ?? '';
    const where = `${worktree} (branch ${origin.createdBranch ?? '?'})`;
    if (this.d.store.topLevel().some((s) => s.record.createdWorktree === worktree))
      return `The worktree ${where} was kept; Sunbeam: Clean Up Session Worktrees offers to remove it.`;
    let remove = false;
    try {
      remove = await this.d.confirm(
        'The delegate did not start. Remove the worktree that was just created for it?',
        where,
        'Remove Worktree',
      );
    } catch (err) {
      this.d.logger.warn(`Asking to remove worktree ${worktree} failed: ${errorMessage(err)}`);
    }
    if (!remove) return `The user kept the worktree ${where}.`;
    try {
      await this.d.worktrees.rollBackNew(origin);
      return `The worktree ${where} was removed.`;
    } catch (err) {
      this.d.logger.warn(`Removing worktree ${worktree} failed: ${errorMessage(err)}`);
      return `Removing the worktree ${where} failed: ${errorMessage(err)}`;
    }
  }

  /**
   * `base`, else `base-2`, `base-3`…: the first name neither taken in the repository nor being created. `repoKey`
   * names the repository across its worktrees (its common git directory).
   */
  private async reserveBranch(repoRoot: string, repoKey: string, base: string): Promise<string> {
    for (let n = 1; ; n++) {
      const branch = n === 1 ? base : `${base}-${n}`;
      const key = reservationKey(repoKey, branch);
      if (this.reservedBranches.has(key)) continue;
      // Reserved before the await: a parallel call moves on to the next name.
      this.reservedBranches.add(key);
      if (!(await this.d.worktrees.branchExists(repoRoot, branch))) return branch;
      this.reservedBranches.delete(key);
    }
  }

  continue(delegateId: string, prompt: string): Promise<DelegateTurnResult> {
    return this.d.delegates.continue(delegateId, prompt);
  }

  running(delegateId: string): Promise<DelegateTurnResult> | undefined {
    return this.d.delegates.running(delegateId);
  }

  lastResult(delegateId: string): DelegateTurnResult | undefined {
    return this.d.delegates.lastResult(delegateId);
  }

  end(delegateId: string): Promise<void> {
    return this.d.delegates.end(delegateId);
  }
}

const reservationKey = (repoKey: string, branch: string) => `${repoKey}\0${branch}`;

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}
