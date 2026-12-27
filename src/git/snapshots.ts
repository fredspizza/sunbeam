/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type FileChangeKind } from '../model/types';
import { type GitCli } from './cli/gitCli';

// Working-tree snapshots around a shell command (#112). A snapshot is a git tree of the working tree as it is
// (tracked and untracked files, `.gitignore` respected), written through a temporary copy of the index: the
// repository's index, HEAD, refs and stash are untouched. Only objects are added, which git's gc prunes later.

/**
 * The top-level directory of the repository containing `dir`; undefined outside git, and for a folder the
 * repository ignores (snapshots would never see its files: it counts as outside git).
 */
export async function repoTopLevel(cli: GitCli, dir: string): Promise<string | undefined> {
  try {
    const top = (await cli.run(dir, ['rev-parse', '--show-toplevel'])).trim();
    if (!top) return undefined;
    if (await cli.succeeds(dir, ['check-ignore', '-q', '.'])) return undefined;
    return path.normalize(top);
  } catch {
    return undefined;
  }
}

/** A tree id of the repository's working tree now. */
export async function snapshotTree(cli: GitCli, repo: string): Promise<string> {
  const indexPath = path.resolve(
    repo,
    (await cli.run(repo, ['rev-parse', '--git-path', 'index'])).trim(),
  );
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-snapshot-'));
  try {
    const tmpIndex = path.join(tmp, 'index');
    // The real index's stat cache makes `add` hash only what changed.
    await copyIndex(indexPath, tmpIndex);
    const env = { GIT_INDEX_FILE: tmpIndex };
    await cli.run(repo, ['add', '--all', '--ignore-errors', '--', '.'], 60_000, env).catch(
      // `--ignore-errors` still exits non-zero for unreadable files; the tree has the rest.
      () => undefined,
    );
    return (await cli.run(repo, ['write-tree'], 30_000, env)).trim();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Copies the index keeping its mtime (#250). Git trusts an entry's stat data only when the entry is older than
 * the index file; entries as new as the index ("racy clean") are re-hashed by content. A copy with a fresh mtime
 * makes every entry look older, so a same-size rewrite in the same timestamp tick as the entry would be
 * recorded with its stale content. No index (new repository): `add` hashes everything.
 */
async function copyIndex(from: string, to: string): Promise<void> {
  try {
    const { atime, mtime } = await fs.stat(from);
    await fs.copyFile(from, to);
    // `Date` truncates to milliseconds: never newer than the original, so no entry loses its racy status.
    await fs.utimes(to, atime, mtime);
  } catch {
    await fs.rm(to, { force: true });
  }
}

export interface TreeChange {
  /** Repository-relative, `/`-separated. */
  path: string;
  kind: FileChangeKind;
}

/** Files that differ between two trees. */
export async function treeChanges(
  cli: GitCli,
  repo: string,
  before: string,
  after: string,
): Promise<TreeChange[]> {
  if (before === after) return [];
  const out = await cli.run(repo, [
    'diff-tree',
    '-r',
    '-z',
    '--no-renames',
    '--name-status',
    before,
    after,
  ]);
  return parseNameStatus(out);
}

/** `git diff-tree -z --name-status` output: `status NUL path NUL` pairs. */
function parseNameStatus(out: string): TreeChange[] {
  const parts = out.split('\0');
  const changes: TreeChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i] ?? '';
    const file = parts[i + 1] ?? '';
    if (!file) continue;
    const kind: FileChangeKind = status.startsWith('A')
      ? 'added'
      : status.startsWith('D')
        ? 'deleted'
        : 'modified';
    changes.push({ path: file, kind });
  }
  return changes;
}

/** The text of `file` (absolute) in a snapshot tree; empty when it is not in it. */
export async function textAt(
  cli: GitCli,
  repo: string,
  tree: string,
  file: string,
): Promise<string> {
  const rel = path.relative(repo, file).split(path.sep).join('/');
  try {
    return await cli.run(repo, ['cat-file', 'blob', `${tree}:${rel}`]);
  } catch {
    return '';
  }
}
