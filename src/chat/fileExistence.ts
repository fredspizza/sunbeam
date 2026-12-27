/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import { isAllowedPath } from '../util/roots';

/** Re-check a file that existed after this long (deleted files), and one that did not much sooner. */
const FOUND_TTL_MS = 30_000;
const MISSING_TTL_MS = 2_000;
const MAX_ENTRIES = 2_000;

/** True when `absPath` is a regular file inside `roots`, also after resolving symlinks. */
export async function isFileInRoots(absPath: string, roots: readonly string[]): Promise<boolean> {
  try {
    const stat = await fs.stat(absPath);
    return stat.isFile() && (await isAllowedPath(absPath, roots));
  } catch {
    return false;
  }
}

/**
 * Asynchronous `fs.stat` behind a synchronous lookup, for file links in tool-call titles (#24). `get` answers
 * from the cache (undefined while unknown) and starts a check when the entry is missing or stale. `onChange`
 * fires when a check changes what a render would show, so the chats can re-render.
 */
export class FileExistenceCache {
  private readonly entries = new Map<string, { value: boolean; at: number }>();
  private readonly pending = new Set<string>();

  constructor(
    private readonly onChange: () => void,
    private readonly check: (
      absPath: string,
      roots: readonly string[],
    ) => Promise<boolean> = isFileInRoots,
    private readonly now: () => number = Date.now,
  ) {}

  get(absPath: string, roots: readonly string[]): boolean | undefined {
    const key = `${absPath}\0${roots.join('\0')}`;
    const entry = this.entries.get(key);
    const ttl = entry?.value ? FOUND_TTL_MS : MISSING_TTL_MS;
    if ((!entry || this.now() - entry.at >= ttl) && !this.pending.has(key)) {
      this.pending.add(key);
      void this.check(absPath, roots)
        .catch(() => false)
        .then((value) => {
          this.pending.delete(key);
          const shown = this.entries.get(key)?.value ?? false;
          if (this.entries.size >= MAX_ENTRIES) this.entries.clear();
          this.entries.set(key, { value, at: this.now() });
          if (value !== shown) this.onChange();
        });
    }
    return entry?.value;
  }
}
