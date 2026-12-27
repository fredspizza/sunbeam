/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #213: files an agent keeps for a harness probe's session after `session/close`, when it offers no
 * `session/delete` (Antigravity's `agy acp` keeps every conversation). Only the probe's own session's files are
 * deleted: the patterns name exactly one file per session id.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** A session id that can stand in a file name: no separators, no `..`, nothing hidden. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface LeftoverDeps {
  /** Deletes a file; rejects with `ENOENT` when it is missing. */
  unlink(file: string): Promise<void>;
}

const defaultDeps: LeftoverDeps = { unlink: (file) => fs.unlink(file) };

/** The files `patterns` (relative to `home`, `{sessionId}` placeholder) name for `sessionId`; none for an unsafe id. */
export function leftoverFiles(
  patterns: readonly string[],
  sessionId: string,
  home: string,
): string[] {
  if (!SAFE_SESSION_ID.test(sessionId)) return [];
  return patterns.map((p) => path.join(home, p.replaceAll('{sessionId}', sessionId)));
}

/** Deletes the probe session's leftover files; what was deleted or missing, and failures, are only logged. */
export async function removeProbeLeftovers(
  patterns: readonly string[],
  sessionId: string,
  home: string,
  log: (message: string) => void,
  deps: LeftoverDeps = defaultDeps,
): Promise<void> {
  if (!patterns.length) return;
  const files = leftoverFiles(patterns, sessionId, home);
  if (!files.length) {
    log(`Probe session id "${sessionId}" is not a plain id; its files are left alone`);
    return;
  }
  const deleted: string[] = [];
  const missing: string[] = [];
  for (const file of files) {
    try {
      await deps.unlink(file);
      deleted.push(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') missing.push(file);
      else
        log(
          `Deleting the probe session's ${file} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
  }
  // One line: patterns such as a SQLite file's `-wal` / `-shm` siblings are often missing.
  if (deleted.length || missing.length)
    log(
      `Probe session files: deleted ${deleted.length ? deleted.join(', ') : 'none'}` +
        (missing.length ? `; not there: ${missing.join(', ')}` : ''),
    );
}
