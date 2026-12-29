/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * "New session from this one" (#33): what moves from the replaced session's record to the new one. Pure, so
 * the hand-over rules are unit-tested.
 */
import { type SessionRecord } from './types';

/** The record fields that describe where a session works; inherited only when the new one works there too. */
export type SessionOrigin = Pick<
  SessionRecord,
  'baseRef' | 'startCommit' | 'createdWorktree' | 'createdBranch' | 'worktreeRepo'
>;

/**
 * The origin a replacement inherits: the same base for diffs, and the extension-created worktree (so cleanup
 * keeps treating it as ours). Only when the new session works in the same folder, without a new worktree.
 */
export function inheritedOrigin(
  old: SessionRecord,
  folder: string,
  newWorktree: boolean,
): SessionOrigin | undefined {
  if (newWorktree || folder !== old.cwd) return undefined;
  const origin: SessionOrigin = {
    baseRef: old.baseRef,
    startCommit: old.startCommit,
    createdWorktree: old.createdWorktree,
    createdBranch: old.createdBranch,
    worktreeRepo: old.worktreeRepo,
  };
  // Without a recorded base the new session captures its own.
  return Object.values(origin).some((v) => v !== undefined) ? origin : undefined;
}

/**
 * Record patches once the replacement started: the new session takes the old one's group (its title comes from
 * the form, prefilled with the old title, #34); the old one is archived and, when the worktree moved, no longer
 * owns it — so worktree cleanup never offers to remove a worktree that is in use.
 */
export function replacementPatches(
  old: SessionRecord,
  worktreeMoved: boolean,
): {
  forNew: Partial<SessionRecord>;
  forOld: Partial<SessionRecord>;
} {
  return {
    forNew: {
      group: old.group,
    },
    forOld: {
      archived: true,
      ...(worktreeMoved
        ? { createdWorktree: undefined, createdBranch: undefined, worktreeRepo: undefined }
        : {}),
    },
  };
}
