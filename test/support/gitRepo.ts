/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Runs git in `cwd` (tests only; production code goes through the Git extension API). */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim();
}

/** Makes `dir` a git repository on `main` with one commit of its current files (idempotent). */
export function ensureRepo(dir: string): void {
  if (existsSync(path.join(dir, '.git'))) {
    try {
      git(dir, 'rev-parse', '--verify', 'HEAD');
      return;
    } catch {
      // A placeholder `.git` from an older test: re-initialize below.
    }
  }
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, '.gitignore'), 'out/\n.worktrees/\n.git-tests/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'initial', '--allow-empty');
}

/** Adds a linked worktree at `relPath` on a new branch (idempotent). */
export function ensureWorktree(repo: string, relPath: string, branch: string): string {
  const wt = path.join(repo, relPath);
  if (!existsSync(path.join(wt, '.git'))) {
    mkdirSync(path.dirname(wt), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', branch, wt);
  }
  return wt;
}

export function commitFile(repo: string, file: string, content: string, message: string): string {
  writeFileSync(path.join(repo, file), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}
