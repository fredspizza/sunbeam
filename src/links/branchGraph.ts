/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Opens a branch in a commit graph (overview §7, D8): GitLens's Commit Graph when GitLens is installed,
 * else the built-in Source Control Graph. Command ids verified against GitLens 19.7.0 and VS Code 1.106;
 * they are checked against `getCommands` at runtime so a missing command degrades instead of failing.
 */

export const GITLENS_ID = 'eamodio.gitlens';
export const GITLENS_SHOW_IN_GRAPH = 'gitlens.showInCommitGraph';
export const GITLENS_SHOW_GRAPH = 'gitlens.showGraph';
/** Focus command of the built-in Source Control Graph view (`workbench.scm.history`). */
export const BUILTIN_GRAPH_FOCUS = 'workbench.scm.history.focus';

export interface GraphDeps {
  getExtension(id: string): { isActive: boolean; activate(): Thenable<unknown> } | undefined;
  executeCommand(command: string, ...args: unknown[]): Thenable<unknown>;
  getCommands(): Thenable<string[]>;
}

export interface GraphTarget {
  /** Branch name; undefined when HEAD is detached. */
  branch?: string | undefined;
  /** Repository (or worktree) root path. */
  repoRoot: string;
}

export type GraphOutcome = 'gitlens' | 'builtin' | 'unavailable';

/**
 * GitLens reference argument for `gitlens.showInCommitGraph` (`{ ref: GitBranchReference }`, see
 * GitLens `packages/git/src/models/reference.ts`).
 */
function gitLensBranchRef(target: GraphTarget & { branch: string }): unknown {
  return {
    ref: {
      refType: 'branch',
      id: `${target.repoRoot}|heads/${target.branch}`,
      name: target.branch,
      ref: target.branch,
      remote: false,
      repoPath: target.repoRoot,
    },
  };
}

export async function openBranchGraph(
  target: GraphTarget,
  deps: GraphDeps,
  options: { builtInOnly?: boolean } = {},
): Promise<GraphOutcome> {
  const commands = new Set(await deps.getCommands());
  const gitlens = options.builtInOnly ? undefined : deps.getExtension(GITLENS_ID);
  if (gitlens) {
    if (!gitlens.isActive) await gitlens.activate();
    const available = new Set(await deps.getCommands());
    if (target.branch && available.has(GITLENS_SHOW_IN_GRAPH)) {
      await deps.executeCommand(
        GITLENS_SHOW_IN_GRAPH,
        gitLensBranchRef({ ...target, branch: target.branch }),
      );
      return 'gitlens';
    }
    if (available.has(GITLENS_SHOW_GRAPH)) {
      await deps.executeCommand(GITLENS_SHOW_GRAPH);
      return 'gitlens';
    }
  }
  if (commands.has(BUILTIN_GRAPH_FOCUS)) {
    await deps.executeCommand(BUILTIN_GRAPH_FOCUS);
    return 'builtin';
  }
  return 'unavailable';
}
