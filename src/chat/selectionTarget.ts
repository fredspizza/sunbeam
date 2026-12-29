/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import { type SessionStore } from '../model/SessionStore';
import { type SessionLive, userDriven } from '../model/types';
import { isWithinRoots } from '../util/roots';
import { sessionsForFile } from './sessionsForFile';

/**
 * The sessions Add Selection to Chat chooses from (#314): the connected ones working in the file's folder, those
 * with the deepest folder when one contains another (a worktree inside the main checkout). Temporary and delegate
 * sessions are not preferred: their chats have no composer. Every connected session when none matches, or without a
 * local file.
 */
export function selectionCandidates(store: SessionStore, file: string | undefined): SessionLive[] {
  const matching =
    file === undefined ? [] : sessionsForFile(store, file).filter((s) => userDriven(s.record));
  if (file === undefined || !matching.length) return store.topLevel().filter((s) => s.connected);
  const depth = (s: SessionLive) =>
    Math.max(
      ...[s.record.cwd, ...s.record.additionalDirectories]
        .filter((root) => isWithinRoots(file, [root]))
        .map((root) => path.resolve(root).length),
    );
  const deepest = Math.max(...matching.map(depth));
  return matching.filter((s) => depth(s) === deepest);
}

/** A disconnected chat can still be the last active tab. Try the panel selection before asking. */
export function selectionChatTarget(
  store: SessionStore,
  candidates: readonly SessionLive[],
  lastActive: string | undefined,
  selected: string | undefined,
): string | undefined {
  for (const id of [lastActive, selected]) {
    const root = id ? store.rootOf(id) : undefined;
    if (root && candidates.includes(root)) return root.id;
  }
  return undefined;
}
