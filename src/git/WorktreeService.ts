/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type SessionRecord } from '../model/types';
import { errorMessage, type Logger } from '../util/logger';
import { type GitCli } from './cli/gitCli';
import { type VscodeGitService } from './GitService';
import { type Repository } from './vendor/git';
import {
  countStatusLines,
  parseAheadBehind,
  fetchFailure,
  parseRemotes,
  parseWorktreeList,
  type WorktreeEntry,
} from './worktrees';

/** A folder's repository, for the New Session isolation step. */
export interface RepoInfo {
  root: string;
  /** Current branch; undefined when HEAD is detached. */
  branch?: string | undefined;
  head?: string | undefined;
  /** Local branch names. */
  branches: string[];
}

export interface CreatedWorktree {
  path: string;
  branch: string;
  /** Main repository root (where `git worktree` commands run). */
  repoRoot: string;
  /** HEAD of the new worktree = tip of the source branch. */
  startCommit: string;
}

/** What the cleanup QuickPick shows for one worktree the extension created. */
export interface WorktreeStatus {
  sessionId: string;
  path: string;
  repoRoot?: string | undefined;
  /** Branch currently checked out in the worktree (from `git worktree list`), else the one we created. */
  branch?: string | undefined;
  baseRef?: string | undefined;
  /** The directory exists. */
  exists: boolean;
  /** `git worktree list` of the repository knows the path. */
  registered: boolean;
  /** Uncommitted changes incl. untracked files; undefined when unknown (missing or git failed). */
  uncommitted?: number | undefined;
  ahead?: number | undefined;
  behind?: number | undefined;
}

export type BranchDeletion = 'deleted' | 'notMerged' | 'missing' | 'none' | 'failed';

/** Worktree operations of the Git extension API on newer VS Code (not in the 1.106 typings we vendor). */
interface WorktreeApi {
  createWorktree?(options: { path?: string; commitish?: string; branch?: string }): Promise<string>;
  deleteWorktree?(path: string, options?: { force?: boolean }): Promise<void>;
}

/** #154: Sunbeam's own refs (a pull request's fetched head), deleted once a worktree started from them. */
const SCRATCH_REFS = 'refs/sunbeam/';

/** #154: how long one `git fetch` of a pull request's base or head may take. */
const FETCH_TIMEOUT_MS = 5 * 60_000;

async function realpath(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Session worktrees (phase 7, overview §7): create one for a new session, describe and remove the ones the
 * extension created. It only ever acts on paths recorded in session records (`createdWorktree`), and refuses
 * the main worktree. The Git extension API is used when it supports worktrees (VS Code after 1.106); otherwise
 * the git executable the Git extension found.
 */
export class WorktreeService {
  constructor(
    private readonly git: VscodeGitService,
    private readonly logger: Logger,
  ) {}

  private async cli(): Promise<GitCli> {
    const cli = await this.git.cli();
    if (!cli)
      throw new Error('Git is not available (the built-in Git extension is disabled or missing).');
    return cli;
  }

  /** The repository of `dir`, or undefined when it is not in a git work tree or git is unavailable. */
  async repoInfo(dir: string): Promise<RepoInfo | undefined> {
    const cli = await this.git.cli();
    if (!cli) return undefined;
    try {
      const root = (await cli.run(dir, ['rev-parse', '--show-toplevel'])).trim();
      if (!root) return undefined;
      const branch = (
        await cli.run(dir, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')
      ).trim();
      const head = (
        await cli.run(dir, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => '')
      ).trim();
      const branches = (
        await cli.run(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
      )
        .split(/\r?\n/)
        .map((b) => b.trim())
        .filter(Boolean);
      return {
        root: path.resolve(root),
        ...(branch ? { branch } : {}),
        ...(head ? { head } : {}),
        branches,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * The repository's common git directory (resolved), shared by its main and linked worktrees, which share branch
   * names; undefined when git cannot tell.
   */
  async commonDir(dir: string): Promise<string | undefined> {
    try {
      const cli = await this.cli();
      const common = (
        await cli.run(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      ).trim();
      return common ? await realpath(common) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether a local branch `name` exists in the repository of `dir`. */
  async branchExists(dir: string, name: string): Promise<boolean> {
    return (await this.cli()).succeeds(dir, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]);
  }

  /**
   * `git fetch <remote> <refspec>` (#154). Through the Git extension first: its askpass signs in with the user's
   * VS Code GitHub account, which the git CLI here cannot (`GIT_TERMINAL_PROMPT=0`, no askpass). The CLI runs only
   * when the extension cannot fetch at all (the repository is not open in Source Control): retrying a failed
   * extension fetch would hide its error behind the CLI's sign-in failure (#154 review). A CLI sign-in failure says
   * how to give git credentials.
   */
  private async fetch(
    cli: GitCli,
    repoRoot: string,
    f: { remote: string; refspec: string },
  ): Promise<void> {
    this.logger.info(`Fetching ${f.refspec} from ${f.remote}`);
    const repo = await this.git.repository(repoRoot).catch(() => undefined);
    if (typeof repo?.fetch === 'function') {
      try {
        await repo.fetch({ remote: f.remote, ref: f.refspec });
        return;
      } catch (err) {
        // The Git extension's GitError has a generic message; git's own words are in `stderr`.
        const stderr = (err as { stderr?: unknown } | undefined)?.stderr;
        const detail =
          typeof stderr === 'string' && stderr.trim() ? stderr.trim() : errorMessage(err);
        throw new Error(fetchFailure(f.remote, detail, 'extension'), { cause: err });
      }
    }
    try {
      // A first fetch of a large repository can take minutes.
      await cli.run(repoRoot, ['fetch', '--no-tags', '--', f.remote, f.refspec], FETCH_TIMEOUT_MS);
    } catch (err) {
      throw new Error(fetchFailure(f.remote, errorMessage(err), 'cli'), { cause: err });
    }
  }

  /** The repository's remotes (fetch URLs); empty when git cannot tell. */
  async remotes(dir: string): Promise<{ name: string; url: string }[]> {
    const cli = await this.git.cli();
    if (!cli) return [];
    try {
      return parseRemotes(await cli.run(dir, ['remote', '-v']));
    } catch {
      return [];
    }
  }

  /**
   * `git worktree add -b <branch> <path> <source>`. Opens the new worktree in Source Control (best effort:
   * VS Code 1.106 does not open repositories outside the workspace through the API).
   *
   * With `fetches` (#154: a pull request), those are fetched first (`source` is then a ref they wrote);
   * `upstream` becomes the new branch's upstream, so its commits can be pushed to the pull request; without it, the
   * branch has none. Other worktrees keep git's own upstream rules.
   */
  async create(options: {
    repoRoot: string;
    branch: string;
    source: string;
    path: string;
    fetches?: readonly { remote: string; refspec: string }[] | undefined;
    upstream?: string | undefined;
  }): Promise<CreatedWorktree> {
    const cli = await this.cli();
    const { repoRoot, branch, source } = options;
    const target = path.resolve(options.path);
    const pullRequest = options.fetches !== undefined || options.upstream !== undefined;
    if (await exists(target)) throw new Error(`${target} already exists.`);
    if (await this.branchExists(repoRoot, branch))
      throw new Error(`A branch named "${branch}" already exists.`);
    try {
      for (const f of options.fetches ?? []) await this.fetch(cli, repoRoot, f);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const repo = (await this.git.repository(repoRoot)) as (Repository & WorktreeApi) | undefined;
      if (typeof repo?.createWorktree === 'function') {
        this.logger.info(`Creating worktree ${target} (${branch} from ${source}) via the Git API`);
        await repo.createWorktree({ path: target, commitish: source, branch });
      } else {
        this.logger.info(`Creating worktree ${target} (${branch} from ${source}) via the git CLI`);
        // --no-track: a remote-tracking start point would become the upstream (`branch.autoSetupMerge`).
        const track = pullRequest ? ['--no-track'] : [];
        await cli.run(repoRoot, ['worktree', 'add', ...track, '-b', branch, target, source]);
      }
    } finally {
      // #154 review: a pull request's head fetched into Sunbeam's own namespace is only the start point.
      if (source.startsWith(SCRATCH_REFS))
        await cli.run(repoRoot, ['update-ref', '-d', source]).catch(() => '');
    }
    const startCommit = (await cli.run(target, ['rev-parse', 'HEAD'])).trim();
    if (pullRequest) await this.setUpstream(cli, target, branch, options.upstream);
    try {
      await this.git.repository(target);
    } catch (err) {
      this.logger.debug(
        `Opening worktree ${target} in Source Control failed: ${errorMessage(err)}`,
      );
    }
    return { path: await realpath(target), branch, repoRoot, startCommit };
  }

  /**
   * The new branch's upstream: `upstream`, or none (#154 review). The Git API's `createWorktree` cannot pass
   * `--no-track`, so an upstream git set from a remote-tracking start point (`branch.autoSetupMerge`) is removed:
   * one for a branch that does not exist on the remote would make Sync push a new branch there.
   */
  private async setUpstream(
    cli: GitCli,
    target: string,
    branch: string,
    upstream: string | undefined,
  ): Promise<void> {
    try {
      if (upstream) await cli.run(target, ['branch', `--set-upstream-to=${upstream}`, branch]);
      else if (await cli.succeeds(target, ['rev-parse', '--verify', '-q', `${branch}@{upstream}`]))
        await cli.run(target, ['branch', '--unset-upstream', branch]);
    } catch (err) {
      this.logger.warn(
        `Setting the upstream of ${branch} to ${upstream ?? 'none'} failed: ${errorMessage(err)}`,
      );
    }
  }

  /** Main repository of a recorded worktree: the record's, else derived from the worktree's common git dir. */
  private async repoRootOf(record: SessionRecord, cli: GitCli): Promise<string | undefined> {
    if (record.worktreeRepo) return record.worktreeRepo;
    if (!record.createdWorktree || !(await exists(record.createdWorktree))) return undefined;
    try {
      const common = (
        await cli.run(record.createdWorktree, [
          'rev-parse',
          '--path-format=absolute',
          '--git-common-dir',
        ])
      ).trim();
      return path.dirname(common);
    } catch {
      return undefined;
    }
  }

  /** The `git worktree list` entry for `wtPath`; `main` is true for the repository's main worktree. */
  private async entryFor(
    cli: GitCli,
    repoRoot: string,
    wtPath: string,
  ): Promise<{ entry: WorktreeEntry; main: boolean } | undefined> {
    let entries: WorktreeEntry[];
    try {
      entries = parseWorktreeList(await cli.run(repoRoot, ['worktree', 'list', '--porcelain']));
    } catch {
      return undefined;
    }
    const wanted = await realpath(wtPath);
    for (const [i, entry] of entries.entries()) {
      if (
        (await realpath(entry.path)) === wanted ||
        path.resolve(entry.path) === path.resolve(wtPath)
      )
        return { entry, main: i === 0 };
    }
    return undefined;
  }

  /** Describes a worktree created by the extension (the record must have `createdWorktree`). */
  async status(record: SessionRecord): Promise<WorktreeStatus> {
    const wtPath = record.createdWorktree;
    if (!wtPath) throw new Error(`Session ${record.id} did not create a worktree`);
    const base: WorktreeStatus = {
      sessionId: record.id,
      path: wtPath,
      branch: record.createdBranch,
      baseRef: record.baseRef,
      exists: await exists(wtPath),
      registered: false,
    };
    const cli = await this.git.cli();
    if (!cli) return base;
    const repoRoot = await this.repoRootOf(record, cli);
    const found = repoRoot ? await this.entryFor(cli, repoRoot, wtPath) : undefined;
    const result: WorktreeStatus = {
      ...base,
      repoRoot,
      registered: !!found && !found.main,
      branch: found?.entry.branch ?? base.branch,
    };
    if (!result.exists) return result;
    try {
      result.uncommitted = countStatusLines(
        await cli.run(wtPath, ['status', '--porcelain', '--untracked-files=normal']),
      );
    } catch (err) {
      this.logger.debug(`git status in ${wtPath} failed: ${errorMessage(err)}`);
    }
    if (record.baseRef) {
      try {
        const counts = parseAheadBehind(
          await cli.run(wtPath, [
            'rev-list',
            '--left-right',
            '--count',
            `${record.baseRef}...HEAD`,
          ]),
        );
        if (counts) Object.assign(result, counts);
      } catch {
        // The base branch was deleted or renamed: ahead/behind unknown.
      }
    }
    return result;
  }

  /**
   * Rolls back a worktree created moments ago for a session that never started (no record owns it): removes it
   * (never forced: uncommitted changes refuse) and its branch, which is still at the source tip and so merged.
   * Callers confirm with the user first.
   */
  async rollBackNew(origin: {
    createdWorktree?: string | undefined;
    createdBranch?: string | undefined;
    worktreeRepo?: string | undefined;
    baseRef?: string | undefined;
    startCommit?: string | undefined;
  }): Promise<void> {
    if (!origin.createdWorktree) return;
    const at = new Date().toISOString();
    const record: SessionRecord = {
      id: 'not-started',
      harnessId: '',
      cwd: origin.createdWorktree,
      additionalDirectories: [],
      archived: false,
      createdAt: at,
      lastSeenAt: at,
      ...origin,
    };
    await this.remove(record, { force: false });
    if ((await this.deleteUnchangedBranch(record)) === 'deleted') return;
    await this.deleteBranchIfMerged(record);
  }

  /**
   * Rollback (#154 review): deletes the branch the extension just created while it still points at `startCommit`
   * (nothing was committed on it). A pull request's branch is not merged into its base, so `deleteBranchIfMerged`
   * would keep it and a second Create would fail on the existing branch.
   */
  private async deleteUnchangedBranch(record: SessionRecord): Promise<BranchDeletion> {
    const branch = record.createdBranch;
    if (!branch || !record.startCommit) return 'none';
    const cli = await this.cli();
    const repoRoot = await this.repoRootOf(record, cli);
    if (!repoRoot) return 'missing';
    const tip = (
      await cli
        .run(repoRoot, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])
        .catch(() => '')
    ).trim();
    if (!tip) return 'missing';
    if (tip !== record.startCommit) return 'notMerged';
    try {
      await cli.run(repoRoot, ['branch', '-D', branch]);
      return 'deleted';
    } catch (err) {
      this.logger.warn(`Deleting branch ${branch} failed: ${errorMessage(err)}`);
      return 'failed';
    }
  }

  /**
   * Removes a worktree the extension created: `git worktree remove` (with `--force` only when `force`), or a
   * prune when its directory is already gone. Refuses paths git does not list as a linked worktree.
   */
  async remove(record: SessionRecord, options: { force: boolean }): Promise<void> {
    const wtPath = record.createdWorktree;
    if (!wtPath) throw new Error(`Session ${record.id} did not create a worktree`);
    const cli = await this.cli();
    const repoRoot = await this.repoRootOf(record, cli);
    if (!repoRoot) {
      if (await exists(wtPath))
        throw new Error(`Cannot find the repository of ${wtPath}; it was not removed.`);
      return; // Directory and repository both gone: nothing left to remove.
    }
    const found = await this.entryFor(cli, repoRoot, wtPath);
    if (found?.main)
      throw new Error(`${wtPath} is the main worktree of ${repoRoot}; refusing to remove it.`);
    if (!found) {
      if (await exists(wtPath))
        throw new Error(`${wtPath} is not a worktree of ${repoRoot}; it was not removed.`);
      return;
    }
    if (!(await exists(wtPath))) {
      await cli.run(repoRoot, ['worktree', 'prune']);
      return;
    }
    const repo = (await this.git.repository(repoRoot).catch(() => undefined)) as
      (Repository & WorktreeApi) | undefined;
    if (typeof repo?.deleteWorktree === 'function') {
      await repo.deleteWorktree(found.entry.path, { force: options.force });
    } else {
      await cli.run(repoRoot, [
        'worktree',
        'remove',
        ...(options.force ? ['--force'] : []),
        found.entry.path,
      ]);
    }
    this.logger.info(`Removed worktree ${wtPath}${options.force ? ' (forced)' : ''}`);
  }

  /**
   * Deletes the branch the extension created for a worktree, only if it is merged into the recorded base
   * (`git merge-base --is-ancestor`). Never touches other branches.
   */
  async deleteBranchIfMerged(record: SessionRecord): Promise<BranchDeletion> {
    const branch = record.createdBranch;
    const baseRef = record.baseRef;
    if (!branch || !baseRef) return 'none';
    const cli = await this.cli();
    const repoRoot = await this.repoRootOf(record, cli);
    if (!repoRoot) return 'missing';
    if (!(await cli.succeeds(repoRoot, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])))
      return 'missing';
    const merged = await cli.succeeds(repoRoot, [
      'merge-base',
      '--is-ancestor',
      `refs/heads/${branch}`,
      baseRef,
    ]);
    if (!merged) return 'notMerged';
    try {
      // -D: ancestry against the recorded base was checked above; -d would compare with the main HEAD instead.
      await cli.run(repoRoot, ['branch', '-D', branch]);
      return 'deleted';
    } catch (err) {
      this.logger.warn(`Deleting branch ${branch} failed: ${errorMessage(err)}`);
      return 'failed';
    }
  }
}
