/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */
import { type SessionStore } from '../model/SessionStore';
import { type SessionLive } from '../model/types';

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
