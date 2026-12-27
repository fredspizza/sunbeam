/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure helpers for session worktrees (phase 7): default branch names, the worktree location template, branch
 * name validation and `git worktree list --porcelain` parsing. No VS Code API, unit-tested in plain Node.
 */
import path from 'node:path';

/** Default of `sunbeam.worktrees.location`. */
const DEFAULT_WORKTREE_LOCATION = '${repoParent}/${repoName}.worktrees';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** `agent/<harness>-<yyyyMMdd-HHmm>` in local time; the harness id is reduced to a safe ref component. */
export function defaultBranchName(harnessId: string, now: Date): string {
  const harness = harnessId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `agent/${harness || 'agent'}-${stamp}`;
}

/**
 * Why `name` is not a valid new branch name (a subset of `git check-ref-format --branch` that covers what a
 * person types), or undefined when it is valid.
 */
export function branchNameProblem(name: string): string | undefined {
  if (!name.trim()) return 'Enter a branch name.';
  if (name !== name.trim()) return 'Branch names cannot start or end with spaces.';
  let hasControl = false;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) hasControl = true;
  }
  if (hasControl || /[\s~^:?*[\\]/.test(name))
    return 'Branch names cannot contain spaces or any of ~ ^ : ? * [ \\';
  if (name.includes('..')) return 'Branch names cannot contain "..".';
  if (name.includes('@{')) return 'Branch names cannot contain "@{".';
  if (name === '@') return '"@" is not a valid branch name.';
  if (name.startsWith('-')) return 'Branch names cannot start with "-".';
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//'))
    return 'Branch names cannot start or end with "/" or contain "//".';
  if (name.endsWith('.')) return 'Branch names cannot end with ".".';
  for (const part of name.split('/')) {
    if (part.startsWith('.')) return 'No part of a branch name can start with ".".';
    if (part.endsWith('.lock')) return 'No part of a branch name can end with ".lock".';
  }
  return undefined;
}

/**
 * Directory for a new worktree: the location template with `${repoParent}`, `${repoName}` and `${userHome}`
 * expanded, plus the branch name with `/` replaced by `-`. A relative template is relative to the repository.
 */
export function worktreePath(
  template: string,
  repoRoot: string,
  branch: string,
  userHome: string,
): string {
  const expanded = (template.trim() || DEFAULT_WORKTREE_LOCATION)
    .replace(/\$\{repoParent\}/g, path.dirname(repoRoot))
    .replace(/\$\{repoName\}/g, path.basename(repoRoot))
    .replace(/\$\{userHome\}/g, userHome);
  const dir = path.resolve(repoRoot, expanded);
  return path.join(dir, branch.replace(/\//g, '-'));
}

export interface WorktreeEntry {
  path: string;
  /** Commit checked out (`HEAD <sha>`). */
  head?: string | undefined;
  /** Short branch name (`refs/heads/` stripped); undefined when detached. */
  branch?: string | undefined;
  bare: boolean;
  detached: boolean;
  /** True when git marks the worktree `prunable` (its directory is gone). */
  prunable: boolean;
}

/** Parses `git worktree list --porcelain` (records separated by blank lines; the first is the main worktree). */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) {
      current = undefined;
      continue;
    }
    const space = line.indexOf(' ');
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? '' : line.slice(space + 1);
    if (key === 'worktree') {
      current = { path: value, bare: false, detached: false, prunable: false };
      entries.push(current);
    } else if (current) {
      if (key === 'HEAD') current.head = value;
      else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
      else if (key === 'bare') current.bare = true;
      else if (key === 'detached') current.detached = true;
      else if (key === 'prunable') current.prunable = true;
    }
  }
  return entries;
}

/** Number of entries in `git status --porcelain` output (uncommitted changes incl. untracked files). */
export function countStatusLines(output: string): number {
  return output.split(/\r?\n/).filter((l) => l.trim() !== '').length;
}

/** Parses `git rev-list --left-right --count <base>...<branch>` → behind (left), ahead (right). */
export function parseAheadBehind(output: string): { ahead: number; behind: number } | undefined {
  const match = /^(\d+)\s+(\d+)$/.exec(output.trim());
  if (!match?.[1] || !match[2]) return undefined;
  return { behind: Number(match[1]), ahead: Number(match[2]) };
}

/** One `name url` per remote of `git remote -v` (fetch URLs), in order, each name once. */
export function parseRemotes(output: string): { name: string; url: string }[] {
  const remotes: { name: string; url: string }[] = [];
  for (const line of output.split(/\r?\n/)) {
    // A partial clone's fetch line ends in its filter: `origin <url> (fetch) [blob:none]` (#154 review).
    const m = /^(\S+)\s+(\S+)(?:\s+\((fetch|push)\)(?:\s+\[[^\]]*\])?)?\s*$/.exec(line);
    if (!m?.[1] || !m[2] || m[3] === 'push') continue;
    if (!remotes.some((r) => r.name === m[1])) remotes.push({ name: m[1], url: m[2] });
  }
  return remotes;
}

/**
 * The error for a failed `git fetch` from `remote` (#154), by the Git extension or the git CLI. A CLI sign-in failure
 * gets its likely cause: the CLI Sunbeam falls back to cannot use VS Code's GitHub sign-in (no askpass,
 * `GIT_TERMINAL_PROMPT=0`). The extension's errors are git's own words.
 */
export function fetchFailure(remote: string, message: string, via: 'extension' | 'cli'): string {
  const auth =
    /terminal prompts disabled|could not read (username|password)|authentication failed|permission denied \(publickey\)|invalid username or password/i;
  if (via === 'extension' || !auth.test(message))
    return `Fetching from ${remote} failed: ${message}`;
  const first = message.split(/\r?\n/).find((l) => l.trim()) ?? message;
  return (
    `Fetching from ${remote} needs a sign-in that git could not get on its own (${first.trim()}). ` +
    'Give git credentials for it (a credential helper, e.g. `gh auth setup-git`, or an SSH remote), then try again.'
  );
}
