/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type BaseRefSource } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { FsWorktreeProbe, type WorktreeProbe } from '../model/worktreeProbe';
import { errorMessage, type Logger } from '../util/logger';
import {
  commonDirOf,
  parseUpstream,
  resolveMergeBase,
  scmStatus,
  shownBase,
  statusLetter,
  parseUntracked,
  type MergeBaseResult,
  type StatusLetter,
} from './mergeBase';
import { GitCli, GitCliError } from './cli/gitCli';
import { textAt } from './snapshots';
import { type API, type GitExtension, type Repository } from './vendor/git';

/** Branch shown in the Session Info Panel. `branch` undefined + `detachedSha` = detached HEAD. */
export interface BranchInfo {
  branch?: string | undefined;
  detachedSha?: string | undefined;
  baseRef?: string | undefined;
}

export interface ChangedFile {
  /** Absolute path in the working tree. */
  path: string;
  status: StatusLetter;
  /** For renames: the path at the merge-base. */
  originalPath?: string | undefined;
}

export interface BranchCommit {
  sha: string;
  /** First line of the message. */
  subject: string;
  authorName?: string | undefined;
  authorDate?: Date | undefined;
}

/** Git access for the panels and links (overview §7). All `vscode.git` use lives in `src/git/`. */
export interface GitService extends WorktreeProbe, BaseRefSource {
  /** Branch info for a session or subagent; undefined when its cwd is not in a git repository. */
  branchInfo(nodeId: string): Promise<BranchInfo | undefined>;
  /** Merge-base of the node's branch and its recorded base (cached per cwd, HEAD and base). */
  mergeBase(nodeId: string): Promise<MergeBaseResult | undefined>;
  /**
   * Commits on the node's branch since the merge-base, newest first (at most `max`); undefined when the cwd is
   * not in a git repository (#82).
   */
  branchCommits(nodeId: string, max?: number): Promise<BranchCommit[] | undefined>;
  /**
   * A changed file vs HEAD (#61): its diff (staged and unstaged), or the content of a file git does not track
   * yet (or of any file in a repository without commits). Undefined when the file is not in a repository or
   * has no changes.
   */
  fileChange(file: string): Promise<{ diff: string } | { content: string } | undefined>;
  /** All changes vs the merge-base, incl. untracked; undefined when git is unavailable. */
  branchChanges(nodeId: string): Promise<ChangedFile[] | undefined>;
  /**
   * The node's repository as Source Control shows it: staged, unstaged, conflicted and untracked files, one
   * letter per file (#41). Undefined when the cwd is not in a git repository.
   */
  workingChanges(nodeId: string): Promise<ChangedFile[] | undefined>;
  /** Repository root containing a file or directory, if any. */
  repositoryRoot(fileOrDir: string): Promise<string | undefined>;
  /** Whether `file` exists at `ref` in its repository. */
  existsAt(file: string, ref: string): Promise<boolean>;
  /** The text of `file` in a shell-change snapshot tree of `repo` (#112); empty when absent. */
  snapshotText(repo: string, tree: string, file: string): Promise<string>;
  toGitUri(file: string, ref: string): vscode.Uri;
  /**
   * A repository's branch or remote refs changed (push, fetch, commit; #170), with its root. Fired by Sunbeam's
   * own `.git` watcher, before the sessions in that repository are refreshed.
   */
  readonly onDidChangeRefs: vscode.Event<string>;
}

const DEFAULT_BRANCH_CANDIDATES = ['origin/HEAD', 'main', 'master'];

/**
 * The remote branch `origin/HEAD` points to (e.g. `origin/main`), found by its commit, so the Branch row shows
 * a branch name (#44); `origin/HEAD` itself when none matches.
 */
async function remoteHeadName(repo: Repository, commit: string): Promise<string> {
  try {
    const refs = await repo.getRefs({ pattern: 'refs/remotes/origin' });
    const match = refs.find((r) => r.commit === commit && r.name && !r.name.endsWith('/HEAD'));
    return match?.name ?? 'origin/HEAD';
  } catch {
    return 'origin/HEAD';
  }
}

async function realpath(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** The git directory of a repository or linked worktree (`.git` directory, or the `gitdir:` of a `.git` file). */
async function resolveGitDir(root: string): Promise<string | undefined> {
  const dotGit = path.join(root, '.git');
  try {
    if ((await fs.stat(dotGit)).isDirectory()) return dotGit;
    const match = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, 'utf8'));
    return match?.[1] ? path.resolve(root, match[1].trim()) : undefined;
  } catch {
    return undefined;
  }
}

/** The common git directory of `gitDir` (where a linked worktree's refs live); `gitDir` itself otherwise. */
async function resolveCommonDir(gitDir: string): Promise<string> {
  let commondir: string | undefined;
  try {
    commondir = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8');
  } catch {
    // not a linked worktree
  }
  return commonDirOf(gitDir, commondir);
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * `GitService` on the built-in Git extension API v1. When the Git extension is disabled or missing, every
 * query answers "no repository" (git sections hide) and a one-time message explains why.
 */
export class VscodeGitService implements GitService, vscode.Disposable {
  private api: API | undefined;
  private ready: Promise<API | undefined> | undefined;
  private warned = false;
  private readonly mergeBaseCache = new Map<string, Promise<MergeBaseResult | undefined>>();
  /** In-memory base of worktree subagents (overview §7): parent's branch + worktree HEAD at first sight. */
  private readonly subagentBase = new Map<string, { baseRef?: string; startCommit?: string }>();
  /** Watchers of each open repository, disposed when the Git extension closes it (#26). */
  private readonly watched = new Map<Repository, { dispose(): void }[]>();
  private readonly disposables: { dispose(): void }[] = [];
  /** Debounce timers per repository, so a change in one repo never swallows another's refresh. */
  private readonly refreshTimers = new Map<Repository, ReturnType<typeof setTimeout>>();
  private readonly refsEmitter = new vscode.EventEmitter<string>();
  readonly onDidChangeRefs = this.refsEmitter.event;

  constructor(
    private readonly store: SessionStore,
    private readonly logger: Logger,
  ) {
    this.disposables.push(
      store.onDidChangeSession((c) => {
        if (
          c.keys.includes('worktree') ||
          c.keys.includes('subagents') ||
          c.keys.includes('record')
        ) {
          this.background(this.syncNode(c.sessionId), 'sync');
        }
      }),
    );
  }

  /** Fire-and-forget work: failures (e.g. a repository deleted meanwhile) are logged, never unhandled. */
  private background(work: Promise<void>, what: string): void {
    work.catch((err: unknown) => {
      this.logger.debug(`git ${what} failed: ${errorMessage(err)}`);
    });
  }

  /** The Git extension API, once enabled and initialized; undefined when git is unavailable. */
  private async gitApi(): Promise<API | undefined> {
    this.ready ??= this.loadApi();
    return this.ready;
  }

  private async loadApi(): Promise<API | undefined> {
    const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!ext) {
      this.unavailable('the built-in Git extension is not installed');
      return;
    }
    try {
      const exports = ext.isActive ? ext.exports : await ext.activate();
      if (!exports.enabled) {
        this.unavailable('the built-in Git extension is disabled (git.enabled)');
        return;
      }
      const api = exports.getAPI(1);
      if (api.state !== 'initialized') {
        await new Promise<void>((resolve) => {
          const sub = api.onDidChangeState((s) => {
            if (s === 'initialized') {
              sub.dispose();
              resolve();
            }
          });
        });
      }
      this.api = api;
      for (const repo of api.repositories) this.watch(repo);
      this.disposables.push(
        api.onDidOpenRepository((repo) => {
          this.watch(repo);
        }),
        api.onDidCloseRepository((repo) => {
          this.unwatch(repo);
        }),
      );
      return api;
    } catch (err) {
      this.unavailable(errorMessage(err));
      return;
    }
  }

  private unavailable(reason: string): undefined {
    this.logger.warn(`Git integration unavailable: ${reason}`);
    if (!this.warned) {
      this.warned = true;
      void vscode.window.showInformationMessage(
        `Sunbeam: branch, merge-base and diff links are hidden because ${reason}.`,
      );
    }
    return undefined;
  }

  /** Repository state changes (commits, branch switches) → refresh branches and drop cached merge-bases. */
  private watch(repo: Repository): void {
    if (this.watched.has(repo)) return;
    const own: { dispose(): void }[] = [];
    this.watched.set(repo, own);
    this.background(this.watchGitDir(repo, own), 'watch');
    own.push(
      repo.state.onDidChange(() => {
        clearTimeout(this.refreshTimers.get(repo));
        this.refreshTimers.set(
          repo,
          setTimeout(() => {
            this.refreshTimers.delete(repo);
            this.background(this.refreshRepo(repo), 'refresh');
          }, 100),
        );
      }),
    );
  }

  /** A closed repository: stop watching it, so nothing asks the Git extension about it any more. */
  private unwatch(repo: Repository): void {
    const own = this.watched.get(repo);
    if (!own) return;
    this.watched.delete(repo);
    clearTimeout(this.refreshTimers.get(repo));
    this.refreshTimers.delete(repo);
    for (const d of own) d.dispose();
  }

  /**
   * The Git extension misses `.git` changes of repositories outside the workspace folders (agent worktrees
   * often live there) and of nested repositories in ignored folders: watch HEAD and index of every opened
   * repository and ask the extension to re-read its status (debounced; a redundant status is harmless).
   * Branch and remote refs (in the common git dir) are watched too (#170): a push or fetch changes neither HEAD
   * nor the index, and the extension refreshes only while the window has focus, so a ref change also drops the
   * cached merge-bases and refreshes the sessions directly.
   */
  private async watchGitDir(repo: Repository, own: { dispose(): void }[]): Promise<void> {
    const root = repo.rootUri.fsPath;
    const gitDir = await resolveGitDir(root);
    // Closed meanwhile: `own` was already disposed.
    if (!gitDir || this.watched.get(repo) !== own) return;
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(gitDir), '{HEAD,index}'),
    );
    const commonDir = await resolveCommonDir(gitDir);
    // Recursive only below `refs/`: a recursive watcher on the git dir would also report every object write.
    const refsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(
        vscode.Uri.file(path.join(commonDir, 'refs')),
        '{heads,remotes}/**',
      ),
    );
    const packedRefsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(commonDir), 'packed-refs'),
    );
    // Closed while the common dir was resolved.
    if (this.watched.get(repo) !== own) {
      watcher.dispose();
      refsWatcher.dispose();
      packedRefsWatcher.dispose();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refsChanged = false;
    const poke = (refs: boolean) => {
      refsChanged ||= refs;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (refsChanged) {
          refsChanged = false;
          this.refsEmitter.fire(root);
          this.background(this.refreshRepo(repo), 'refresh');
        }
        // A deleted repository (a worktree removed outside VS Code, or the delete that fired this event): its
        // status would only spawn git in a missing folder (#26).
        void fs.stat(root).then(
          () =>
            repo.status().catch((err: unknown) => {
              this.logger.debug(`git status of ${root} failed: ${errorMessage(err)}`);
            }),
          () => {
            this.logger.debug(`git status of ${root} skipped: the folder no longer exists`);
          },
        );
      }, 100);
    };
    // Wrapped: the events pass a Uri, which must not reach `poke`'s flag.
    const pokeStatus = () => {
      poke(false);
    };
    const pokeRefs = () => {
      poke(true);
    };
    own.push(
      watcher,
      watcher.onDidChange(pokeStatus),
      watcher.onDidCreate(pokeStatus),
      watcher.onDidDelete(pokeStatus),
      refsWatcher,
      refsWatcher.onDidChange(pokeRefs),
      refsWatcher.onDidCreate(pokeRefs),
      refsWatcher.onDidDelete(pokeRefs),
      packedRefsWatcher,
      packedRefsWatcher.onDidChange(pokeRefs),
      packedRefsWatcher.onDidCreate(pokeRefs),
      packedRefsWatcher.onDidDelete(pokeRefs),
      {
        dispose: () => {
          clearTimeout(timer);
        },
      },
    );
  }

  private async refreshRepo(repo: Repository): Promise<void> {
    const root = await realpath(repo.rootUri.fsPath);
    for (const key of [...this.mergeBaseCache.keys()])
      if (key.startsWith(`${root}|`)) this.mergeBaseCache.delete(key);
    for (const session of this.store.topLevel()) {
      for (const id of this.store.subtree(session.id)) {
        const cwd = this.store.effectiveRoots(id)?.cwd;
        if (!cwd || !isInside(root, await realpath(cwd))) continue;
        const own = await this.repoFor(cwd);
        if (!own || (await realpath(own.rootUri.fsPath)) !== root) continue;
        this.store.setBranch(id, repo.state.HEAD?.name);
        this.store.gitChanged(id);
      }
    }
  }

  /** The repository containing `dir`; opens it in SCM when it is a worktree not opened yet. */
  private async repoFor(dir: string): Promise<Repository | undefined> {
    const api = await this.gitApi();
    if (!api) return undefined;
    // A deleted folder (e.g. a worktree removed outside VS Code) has no repository; without this check the
    // Git extension would answer with an enclosing repository, or a stale one.
    try {
      if (!(await fs.stat(dir)).isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    const uri = vscode.Uri.file(dir);
    const known = api.getRepository(uri);
    if (known) {
      // getRepository answers with the closest enclosing repo; a nested worktree must be opened itself.
      const knownRoot = await realpath(known.rootUri.fsPath);
      if (!(await this.hasDotGit(dir, knownRoot))) return known;
    }
    try {
      const opened = (await api.openRepository(uri)) ?? undefined;
      if (opened) {
        this.watch(opened);
        // A freshly opened repository has no state yet (HEAD, changes): load it before answering.
        if (!opened.state.HEAD) await opened.status();
      }
      return opened ?? known ?? undefined;
    } catch {
      return known ?? undefined;
    }
  }

  /** The git executable the Git extension found, as a CLI wrapper; undefined when git is unavailable. */
  async cli(): Promise<GitCli | undefined> {
    const api = await this.gitApi();
    return api ? new GitCli(api.git.path) : undefined;
  }

  /** The repository containing `dir` (opened in Source Control when it is a worktree not opened yet). */
  async repository(dir: string): Promise<Repository | undefined> {
    return this.repoFor(dir);
  }

  /** True when a `.git` entry between `dir` and `knownRoot` (exclusive) marks a nested repo or worktree. */
  private async hasDotGit(dir: string, knownRoot: string): Promise<boolean> {
    let current = await realpath(dir);
    while (current !== knownRoot && isInside(knownRoot, current)) {
      try {
        await fs.stat(path.join(current, '.git'));
        return true;
      } catch {
        current = path.dirname(current);
      }
    }
    return false;
  }

  /** Repository root containing a file or directory. */
  async repositoryRoot(fileOrDir: string): Promise<string | undefined> {
    let dir = path.dirname(fileOrDir);
    try {
      if ((await fs.stat(fileOrDir)).isDirectory()) dir = fileOrDir;
    } catch {
      // A deleted file: use its parent directory.
    }
    const repo = await this.repoFor(dir);
    return repo?.rootUri.fsPath;
  }

  async isWorktreeRoot(dir: string): Promise<boolean> {
    // Without the Git extension, fall back to looking for a `.git` entry.
    if (!(await this.gitApi())) return new FsWorktreeProbe().isWorktreeRoot(dir);
    const repo = await this.repoFor(dir);
    if (!repo) return false;
    return (await realpath(repo.rootUri.fsPath)) === (await realpath(dir));
  }

  /** `BaseRefSource`: current branch and HEAD of `cwd` at session creation. */
  async capture(cwd: string): Promise<{ baseRef?: string; startCommit?: string }> {
    const repo = await this.repoFor(cwd);
    const head = repo?.state.HEAD;
    return {
      ...(head?.name ? { baseRef: head.name } : {}),
      ...(head?.commit ? { startCommit: head.commit } : {}),
    };
  }

  /** Updates branches in a subtree and records the base of worktree subagents seen for the first time. */
  private async syncNode(id: string): Promise<void> {
    for (const nodeId of this.store.subtree(id)) {
      const cwd = this.store.effectiveRoots(nodeId)?.cwd;
      const repo = cwd ? await this.repoFor(cwd) : undefined;
      if (!repo) continue;
      this.store.setBranch(nodeId, repo.state.HEAD?.name);
      if ((await this.base(nodeId, repo))?.recorded) this.store.gitChanged(nodeId);
    }
  }

  /**
   * Base of a node: the session record's, or for a worktree subagent the parent's branch and the worktree
   * HEAD the first time it is asked for (in memory, overview §7). Resolved on demand so callers never race
   * the store's debounced worktree event. `recorded` is true when this call recorded a subagent base.
   */
  private async base(
    nodeId: string,
    repo: Repository,
  ): Promise<
    | ({ baseRef?: string | undefined; startCommit?: string | undefined } & { recorded?: boolean })
    | undefined
  > {
    const node = this.store.get(nodeId);
    if (!node) return undefined;
    if (node.kind === 'session')
      return { baseRef: node.record.baseRef, startCommit: node.record.startCommit };
    const known = this.subagentBase.get(nodeId);
    if (known || !node.isWorktree) return known ?? {};
    const head = repo.state.HEAD?.commit;
    if (!head) return {}; // repository state not loaded yet: record later
    // Ask git for the parent's branch rather than the store, which may not have it yet.
    const parentCwd = this.store.effectiveRoots(node.parentId)?.cwd;
    const parentRepo = parentCwd ? await this.repoFor(parentCwd) : undefined;
    const parentBranch = parentRepo?.state.HEAD?.name ?? this.store.get(node.parentId)?.branch;
    const again = this.subagentBase.get(nodeId);
    if (again) return again; // recorded meanwhile
    const recorded = { ...(parentBranch ? { baseRef: parentBranch } : {}), startCommit: head };
    this.subagentBase.set(nodeId, recorded);
    return { ...recorded, recorded: true };
  }

  async branchInfo(nodeId: string): Promise<BranchInfo | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.repoFor(cwd) : undefined;
    if (!repo) return undefined;
    const head = repo.state.HEAD;
    // The base actually in use: a recorded base that was deleted is replaced by the default branch (#44).
    const baseRef = shownBase(
      (await this.base(nodeId, repo))?.baseRef,
      head?.name,
      await this.mergeBase(nodeId),
    );
    if (head?.name) return { branch: head.name, baseRef };
    return { detachedSha: head?.commit?.slice(0, 7), baseRef };
  }

  async mergeBase(nodeId: string): Promise<MergeBaseResult | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.repoFor(cwd) : undefined;
    if (!repo) return undefined;
    const { baseRef, startCommit } = (await this.base(nodeId, repo)) ?? {};
    const base = { baseRef, startCommit };
    const root = await realpath(repo.rootUri.fsPath);
    // The upstream matters only while working directly on the base branch (`resolveMergeBase` step 1): read it
    // (a git process) only then. Its part of the key changes on push and fetch, while HEAD may not.
    const onBase = !!base.baseRef && repo.state.HEAD?.name === base.baseRef;
    const up = onBase ? await this.upstream(repo) : undefined;
    const upstream = up?.name;
    const upstreamKey = onBase ? `${upstream ?? ''}@${up?.version ?? ''}` : '';
    const key = `${root}|${repo.state.HEAD?.commit ?? ''}|${upstreamKey}|${base.baseRef ?? ''}|${base.startCommit ?? ''}`;
    // Never cache without a known HEAD: the repository state may still be loading.
    let cached = repo.state.HEAD?.commit ? this.mergeBaseCache.get(key) : undefined;
    if (!cached) {
      cached = resolveMergeBase(base, {
        currentBranch: () => repo.state.HEAD?.name,
        head: () => repo.state.HEAD?.commit,
        upstream: () => upstream,
        refExists: async (ref) => {
          try {
            await repo.getCommit(ref);
            return true;
          } catch {
            return false;
          }
        },
        mergeBase: async (a, b) => {
          try {
            return await repo.getMergeBase(a, b);
          } catch {
            return undefined;
          }
        },
        defaultBranch: async () => {
          for (const ref of DEFAULT_BRANCH_CANDIDATES) {
            try {
              const commit = await repo.getCommit(ref);
              return ref === 'origin/HEAD' ? await remoteHeadName(repo, commit.hash) : ref;
            } catch {
              // try the next candidate
            }
          }
          return undefined;
        },
      });
      if (repo.state.HEAD?.commit) this.mergeBaseCache.set(key, cached);
    }
    return cached;
  }

  /**
   * The current branch's upstream (short name and commit), read from git itself (#170): the Git extension's
   * `HEAD.upstream` keeps the pre-push commit while the window has no focus. Undefined without an upstream (or
   * when it is gone, or HEAD is detached). Falls back to the extension's state when git cannot run or fails for
   * another reason. `version`
   * changes on push and fetch: the commit sha (from the extension: its commit and ahead/behind counts).
   */
  private async upstream(repo: Repository): Promise<{ name: string; version: string } | undefined> {
    const cli = await this.cli();
    if (cli) {
      try {
        const up = parseUpstream(
          await cli.run(repo.rootUri.fsPath, [
            'rev-parse',
            '@{upstream}',
            '--abbrev-ref',
            '@{upstream}',
          ]),
        );
        return up && { name: up.name, version: up.sha };
      } catch (err) {
        // Exit 128 is git refusing the revision: no upstream configured, the upstream ref is gone, or HEAD is
        // detached. Anything else (timeout, git not starting, a vanished folder) says nothing about the upstream.
        if (err instanceof GitCliError && err.exitCode === 128) return undefined;
        this.logger.debug(
          `git rev-parse @{upstream} in ${repo.rootUri.fsPath} failed: ${errorMessage(err)}`,
        );
      }
    }
    const head = repo.state.HEAD;
    const up = head?.upstream;
    if (!up) return undefined;
    // `.` is a local upstream (`branch --set-upstream-to <local branch>`): the ref is the branch name.
    const name = up.remote === '.' ? up.name : `${up.remote}/${up.name}`;
    return { name, version: `${up.commit ?? ''}:${head.ahead ?? ''}/${head.behind ?? ''}` };
  }

  async branchCommits(nodeId: string, max = 100): Promise<BranchCommit[] | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.repoFor(cwd) : undefined;
    if (!repo) return undefined;
    const base = await this.mergeBase(nodeId);
    const head = repo.state.HEAD?.commit;
    if (!base || !head || base.sha === head) return [];
    try {
      const commits = await repo.log({ range: `${base.sha}..${head}`, maxEntries: max });
      return commits.map((c) => ({
        sha: c.hash,
        subject: c.message.split('\n')[0] ?? '',
        authorName: c.authorName,
        authorDate: c.authorDate,
      }));
    } catch {
      return [];
    }
  }

  async fileChange(file: string): Promise<{ diff: string } | { content: string } | undefined> {
    const repo = await this.repoFor(path.dirname(file));
    if (!repo) return undefined;
    const readContent = async () => {
      try {
        return { content: await fs.readFile(file, 'utf8') };
      } catch {
        return undefined;
      }
    };
    if (!repo.state.HEAD?.commit) return readContent();
    const targets = new Set([file, await realpath(file)]);
    // As in `workingChanges`: in `untrackedChanges`, or in `workingTreeChanges` with status UNTRACKED (7).
    const untracked = [
      ...repo.state.untrackedChanges,
      ...repo.state.workingTreeChanges.filter((c) => (c.status as number) === 7),
    ].some((c) => targets.has(c.uri.fsPath));
    if (untracked) return readContent();
    try {
      const diff = await repo.diffWith('HEAD', file);
      return diff.trim() ? { diff } : undefined;
    } catch {
      return undefined;
    }
  }

  async branchChanges(nodeId: string): Promise<ChangedFile[] | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.repoFor(cwd) : undefined;
    const base = await this.mergeBase(nodeId);
    if (!repo || !base) return undefined;
    const changes = await repo.diffWith(base.sha);
    const files: ChangedFile[] = changes.map((c) => ({
      path: c.uri.fsPath,
      status: statusLetter(c.status),
      ...(c.renameUri ? { originalPath: c.originalUri.fsPath } : {}),
    }));
    const seen = new Set(files.map((f) => f.path));
    for (const u of await this.untracked(repo)) {
      if (!seen.has(u)) {
        seen.add(u);
        files.push({ path: u, status: 'U' });
      }
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Untracked files, read from git itself (#109): the Git extension's state lags behind the disk while the
   * window has no focus, and it drops file changes that arrive during one of its operations. Listed whatever
   * `git.untrackedChanges` says; `.gitignore` is respected. Falls back to that state when git cannot run.
   */
  private async untracked(repo: Repository): Promise<string[]> {
    const root = repo.rootUri.fsPath;
    const cli = await this.cli();
    if (cli) {
      try {
        return parseUntracked(
          await cli.run(root, ['ls-files', '-z', '--others', '--exclude-standard']),
          root,
        );
      } catch (err) {
        this.logger.debug(`git ls-files in ${root} failed: ${errorMessage(err)}`);
      }
    }
    // With the default `git.untrackedChanges: "mixed"` they are in `workingTreeChanges` with status UNTRACKED (7).
    return [
      ...repo.state.untrackedChanges,
      ...repo.state.workingTreeChanges.filter((c) => (c.status as number) === 7),
    ].map((c) => c.uri.fsPath);
  }

  async workingChanges(nodeId: string): Promise<ChangedFile[] | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.repoFor(cwd) : undefined;
    if (!repo) return undefined;
    const index = new Map<string, number>();
    const tree = new Map<string, number>();
    for (const c of repo.state.indexChanges) index.set(c.uri.fsPath, c.status);
    for (const c of [
      ...repo.state.mergeChanges,
      ...repo.state.workingTreeChanges,
      ...repo.state.untrackedChanges,
    ])
      tree.set(c.uri.fsPath, c.status);
    const files: ChangedFile[] = [];
    for (const p of new Set([...index.keys(), ...tree.keys()])) {
      const status = scmStatus(index.get(p), tree.get(p));
      if (status) files.push({ path: p, status });
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  async existsAt(file: string, ref: string): Promise<boolean> {
    const repo = await this.repoFor(path.dirname(file));
    if (!repo) return false;
    try {
      await repo.show(ref, file);
      return true;
    } catch {
      return false;
    }
  }

  async snapshotText(repo: string, tree: string, file: string): Promise<string> {
    const cli = await this.cli();
    return cli ? textAt(cli, repo, tree, file) : '';
  }

  toGitUri(file: string, ref: string): vscode.Uri {
    const uri = vscode.Uri.file(file);
    return this.api ? this.api.toGitUri(uri, ref) : uri;
  }

  dispose(): void {
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    for (const repo of [...this.watched.keys()]) this.unwatch(repo);
    for (const d of this.disposables) d.dispose();
    this.refsEmitter.dispose();
  }
}
