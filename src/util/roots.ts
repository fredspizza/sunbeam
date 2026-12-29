/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

function norm(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * True when `rel` (a `path.relative` result) leaves its base: `..` itself, `..` followed by a separator, or an
 * absolute path (another drive on Windows). Names that merely start with two dots (`..fixtures`) stay inside.
 */
export function leavesBase(rel: string, paths: path.PlatformPath = path): boolean {
  return rel === '..' || rel.startsWith(`..${paths.sep}`) || paths.isAbsolute(rel);
}

/** True when `target` equals or is inside one of `roots` (lexical check on absolute, normalized paths). */
export function isWithinRoots(
  target: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!path.isAbsolute(target)) return false;
  const t = norm(target, platform);
  return roots.some((root) => {
    if (!root || !path.isAbsolute(root)) return false;
    const rel = path.relative(norm(root, platform), t);
    return !leavesBase(rel);
  });
}

/** realpath of `p`, or of its nearest existing ancestor joined with the missing tail (for files not yet created). */
async function realpathLenient(p: string): Promise<string> {
  const tail: string[] = [];
  let current = path.resolve(p);
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Checks `target` against the roots both lexically and after resolving symlinks, so a symlink inside a root
 * cannot be used to reach files outside it.
 */
export async function isAllowedPath(target: string, roots: readonly string[]): Promise<boolean> {
  if (!isWithinRoots(target, roots)) return false;
  const [realTarget, ...realRoots] = await Promise.all([
    realpathLenient(target),
    ...roots.map(realpathLenient),
  ]);
  return isWithinRoots(realTarget, realRoots);
}

/** Applies ACP `line` (1-based) / `limit` to file content, keeping original line endings. */
export function sliceLines(content: string, line?: number | null, limit?: number | null): string {
  if ((line === undefined || line === null) && (limit === undefined || limit === null))
    return content;
  const lines = content.split(/(?<=\n)/);
  const start = Math.max(0, (line ?? 1) - 1);
  const end = limit !== undefined && limit !== null ? start + Math.max(0, limit) : undefined;
  return lines.slice(start, end).join('');
}
