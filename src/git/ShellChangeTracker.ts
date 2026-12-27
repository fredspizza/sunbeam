/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs, watch as fsWatch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type * as vscode from 'vscode';
import { turnActive } from '../model/stateDeriver';
import { type SessionStore, type ToolCallChange } from '../model/SessionStore';
import { type ShellChangedFile } from '../model/types';
import { errorMessage, type Logger } from '../util/logger';
import { type GitCli } from './cli/gitCli';
import { repoTopLevel, snapshotTree, treeChanges } from './snapshots';

// Files changed by a shell command (#112). Around each live `execute` tool call: a git snapshot of each
// repository in the session's roots before and after (the exact diff), or, outside git, a file watcher (names
// only; Node's recursive `fs.watch`, independent of VS Code's watcher service and its exclude settings). Everything that changed in between is credited to the command; a command that overlapped another one
// in the same repository or folder is flagged, as its list may include the other's changes.

const EXECUTE = 'execute';
// A cancelled call is finished too (#303): measured up to then, and nothing to measure when first seen so.
const DONE = new Set(['completed', 'failed', 'cancelled']);
/** Finished runs kept to detect overlaps with commands still running. */
const HISTORY = 50;
/** Never reported by the watcher fallback: VCS internals and dependencies. */
const IGNORED = /[\\/](?:\.git|node_modules)(?:[\\/]|$)/;
/** File events arrive shortly after the writes: the watcher fallback waits this long after the command. */
const WATCH_SETTLE_MS = 500;

interface WatchScope {
  kind: 'watch';
  /** Paths with events; classified by a stat when the command ends. */
  touched: Set<string>;
  close(): void;
}

type Scope = { kind: 'git'; repo: string; before: Promise<string | undefined> } | WatchScope;

interface Run {
  sessionId: string;
  toolCallId: string;
  start: number;
  end?: number | undefined;
  /** Repository roots or watched folders: overlapping runs share one. */
  keys: Set<string>;
  scopes: Promise<Scope[]>;
}

export interface ShellChangeTrackerOptions {
  store: SessionStore;
  /** The git executable, or undefined without git (then every root is watched). */
  cli: () => Promise<GitCli | undefined>;
  enabled: () => boolean;
  logger: Logger;
  now?: () => number;
}

export class ShellChangeTracker implements vscode.Disposable {
  private readonly running = new Map<string, Run>();
  private readonly finished: Run[] = [];
  /** Tool calls already measured or seen finished, so a late update does not start them again. */
  private readonly seen = new Set<string>();
  /** Repository of each root, cached so later commands snapshot without the lookup delay. */
  private readonly repos = new Map<string, Promise<string | undefined>>();
  /** Roots known to be outside git (resolved lookups), so their watcher starts with the command. */
  private readonly plain = new Set<string>();
  private readonly disposables: { dispose(): void }[] = [];
  private readonly now: () => number;

  constructor(private readonly options: ShellChangeTrackerOptions) {
    this.now = options.now ?? Date.now;
    this.disposables.push(
      options.store.onDidUpdateToolCall((c) => {
        this.onToolCall(c);
      }),
      // A turn that ends with a command still marked running (cancelled, disconnected): measure it now.
      options.store.onDidChangeSession((c) => {
        if (!c.keys.includes('state')) return;
        const node = options.store.get(c.sessionId);
        if (node && turnActive(node)) return;
        for (const [key, run] of this.running)
          if (run.sessionId === c.sessionId)
            this.finish(key, run).catch((err: unknown) => {
              this.options.logger.warn(`Shell change tracking failed: ${errorMessage(err)}`);
            });
      }),
    );
  }

  private onToolCall({ sessionId, toolCall: tc }: ToolCallChange): void {
    if (tc.kind !== EXECUTE) return;
    const key = `${sessionId}\u0000${tc.toolCallId}`;
    const done = DONE.has(tc.status ?? '');
    const run = this.running.get(key);
    if (run) {
      if (done)
        this.finish(key, run).catch((err: unknown) => {
          this.options.logger.warn(`Shell change tracking failed: ${errorMessage(err)}`);
        });
      return;
    }
    if (this.seen.has(key)) return;
    this.seen.add(key);
    // First seen finished (a replayed or instant call): nothing to measure.
    if (done || !this.options.enabled()) return;
    const roots = this.options.store.effectiveRoots(sessionId);
    const dirs = [roots?.cwd ?? '', ...(roots?.additionalDirectories ?? [])].filter((d) =>
      path.isAbsolute(d),
    );
    if (!dirs.length) return;
    const started: Run = {
      sessionId,
      toolCallId: tc.toolCallId,
      start: this.now(),
      keys: new Set(dirs.map((d) => path.normalize(d))),
      scopes: Promise.resolve([]),
    };
    // Watchers start now, before the git lookup, unless the folder is known to be in git: events of writes made
    // while the lookup runs would be lost.
    const early = new Map(
      dirs
        .filter((d) => !this.repos.has(d) || this.plain.has(d))
        .map((d) => [d, watch(path.normalize(d))] as const),
    );
    started.scopes = this.scopes(dirs, started, early).catch((err: unknown) => {
      this.options.logger.warn(`Shell change tracking failed: ${errorMessage(err)}`);
      for (const w of early.values()) w.close();
      return [];
    });
    this.running.set(key, started);
  }

  private async scopes(dirs: string[], run: Run, early: Map<string, WatchScope>): Promise<Scope[]> {
    const cli = await this.options.cli();
    const scopes: Scope[] = [];
    const byRepo = new Set<string>();
    for (const dir of dirs) {
      const repo = cli ? await this.repoOf(cli, dir) : undefined;
      const watcher = early.get(dir);
      if (cli && repo) {
        watcher?.close();
        run.keys.add(repo);
        if (byRepo.has(repo)) continue;
        byRepo.add(repo);
        scopes.push({ kind: 'git', repo, before: this.snapshot(cli, repo) });
      } else {
        this.plain.add(dir);
        scopes.push(watcher ?? watch(path.normalize(dir)));
      }
    }
    return scopes;
  }

  private repoOf(cli: GitCli, dir: string): Promise<string | undefined> {
    let repo = this.repos.get(dir);
    if (!repo) {
      repo = repoTopLevel(cli, dir);
      this.repos.set(dir, repo);
      // Only repositories are cached: a folder outside git is looked up again (it may become one).
      void repo.then((r) => {
        if (!r) this.repos.delete(dir);
      });
    }
    return repo;
  }

  private async snapshot(cli: GitCli, repo: string): Promise<string | undefined> {
    try {
      return await snapshotTree(cli, repo);
    } catch (err) {
      this.options.logger.warn(`Shell change snapshot failed in ${repo}: ${errorMessage(err)}`);
      return undefined;
    }
  }

  private async finish(key: string, run: Run): Promise<void> {
    if (!this.running.delete(key)) return;
    run.end = this.now();
    this.finished.push(run);
    if (this.finished.length > HISTORY) this.finished.shift();
    const files: ShellChangedFile[] = [];
    const cli = await this.options.cli();
    const scopes = await run.scopes;
    if (scopes.some((s) => s.kind === 'watch'))
      await new Promise((r) => setTimeout(r, WATCH_SETTLE_MS));
    for (const scope of scopes) {
      if (scope.kind === 'watch') {
        scope.close();
        files.push(...(await classify(scope.touched, run.start)));
        continue;
      }
      const before = await scope.before;
      const after = cli && before ? await this.snapshot(cli, scope.repo) : undefined;
      if (!cli || !before || !after) continue;
      try {
        for (const change of await treeChanges(cli, scope.repo, before, after))
          files.push({
            path: path.join(scope.repo, ...change.path.split('/')),
            kind: change.kind,
            repo: scope.repo,
            before,
            after,
          });
      } catch (err) {
        this.options.logger.warn(`Shell change diff failed in ${scope.repo}: ${errorMessage(err)}`);
      }
    }
    if (!files.length) return;
    const overlap = this.overlaps(run);
    this.options.store.recordShellChanges(run.sessionId, run.toolCallId, {
      files,
      ...(overlap ? { overlap: true } : {}),
    });
  }

  /** Another command ran in one of the run's repositories or folders while it ran. */
  private overlaps(run: Run): boolean {
    const end = run.end ?? this.now();
    return [...this.running.values(), ...this.finished].some(
      (other) =>
        other !== run &&
        other.start <= end &&
        (other.end ?? Infinity) >= run.start &&
        [...other.keys].some((k) => run.keys.has(k)),
    );
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    for (const run of this.running.values())
      void run.scopes.then((scopes) => {
        for (const s of scopes) if (s.kind === 'watch') s.close();
      });
    this.running.clear();
  }
}

/** Outside git: a recursive watcher on the folder, collecting the paths it reports. */
function watch(root: string): WatchScope {
  const touched = new Set<string>();
  let watcher: FSWatcher | undefined;
  try {
    watcher = fsWatch(root, { recursive: true }, (_event, name) => {
      if (!name) return;
      const p = path.join(root, name);
      if (!IGNORED.test(p)) touched.add(p);
    });
    watcher.on('error', () => watcher?.close());
  } catch {
    // A missing folder or a platform without recursive watching: no list.
  }
  return { kind: 'watch', touched, close: () => watcher?.close() };
}

/**
 * Changed files from watched paths: gone → deleted, created after `start` (birth time, where the platform keeps
 * one) → added, else modified. Directories are skipped.
 */
async function classify(touched: Set<string>, start: number): Promise<ShellChangedFile[]> {
  const files: ShellChangedFile[] = [];
  for (const p of [...touched].sort()) {
    try {
      const st = await fs.stat(p);
      if (st.isDirectory()) continue;
      files.push({
        path: p,
        kind: st.birthtimeMs > 0 && st.birthtimeMs >= start ? 'added' : 'modified',
      });
    } catch {
      files.push({ path: p, kind: 'deleted' });
    }
  }
  return files;
}
