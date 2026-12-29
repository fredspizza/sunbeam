/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Answers "is this directory the root of a git worktree?" for subagent `isWorktree` detection. Phase 5's
 * `GitService` (built-in Git extension API) will provide the real implementation.
 */
export interface WorktreeProbe {
  isWorktreeRoot(dir: string): Promise<boolean>;
}

/**
 * Phase-2 stand-in: a directory is a worktree root when it contains `.git` — a directory (main worktree) or a
 * `gitdir:` file (linked worktree). No git process, no VS Code API.
 */
export class FsWorktreeProbe implements WorktreeProbe {
  async isWorktreeRoot(dir: string): Promise<boolean> {
    try {
      const dotGit = path.join(dir, '.git');
      const stat = await fs.stat(dotGit);
      if (stat.isDirectory()) return true;
      if (stat.isFile()) return (await fs.readFile(dotGit, 'utf8')).startsWith('gitdir:');
      return false;
    } catch {
      return false;
    }
  }
}
