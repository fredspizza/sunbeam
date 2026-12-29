/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type SessionStore } from '../model/SessionStore';
import { type SessionLive } from '../model/types';
import { isWithinRoots } from '../util/roots';

export function sessionsForFile(store: SessionStore, file: string): SessionLive[] {
  return store.topLevel().filter((s) => {
    const roots = store.effectiveRoots(s.id);
    return (
      s.connected &&
      roots !== undefined &&
      isWithinRoots(file, [roots.cwd, ...roots.additionalDirectories])
    );
  });
}
