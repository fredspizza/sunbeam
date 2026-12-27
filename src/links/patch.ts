/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Git patches of ACP v2 diff content (pure). v2 diffs carry `changes` plus an optional `git_patch` instead
 * of old/new text; to show "the diff of that single edit" side by side we reverse-apply the file's hunks to
 * its current content (#12). When they no longer apply (the file changed since), callers show the patch.
 */

interface Hunk {
  oldStart: number;
  newStart: number;
  /** Lines prefixed with ' ', '+' or '-'. */
  lines: string[];
}

export interface FilePatch {
  /** The file's section of the patch, from its `diff --git` header (or first `---`) on. */
  text: string;
  hunks: Hunk[];
}

/** Paths in `---`/`+++` lines: `a/x`, `b/x`, `/abs/x` or `/dev/null`. */
function headerPath(line: string): string {
  const raw = (line.slice(4).split('\t')[0] ?? '').trim();
  if (raw === '/dev/null') return raw;
  return /^[ab]\//.test(raw) ? raw.slice(2) : raw;
}

function samePath(candidate: string, target: string): boolean {
  if (candidate === '/dev/null') return false;
  const c = candidate.replace(/\\/g, '/');
  const t = target.replace(/\\/g, '/');
  // ACP v2 patches use absolute paths; tolerate repository-relative `a/`/`b/` paths as well.
  return c === t || t.endsWith(`/${c.replace(/^\/+/, '')}`);
}

/** The hunks of `filePath` in a (possibly multi-file) git patch; undefined when the file is not in it. */
export function filePatch(patch: string, filePath: string): FilePatch | undefined {
  const lines = patch.split('\n');
  let start = -1;
  const at = (i: number): string => lines[i] ?? '';
  for (let i = 0; i < lines.length; i++) {
    const line = at(i);
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      const minus = headerPath(line);
      const plus = headerPath(at(i + 1));
      if (samePath(plus, filePath) || samePath(minus, filePath)) {
        start = i;
        // Include the `diff --git` header lines above, for display.
        let h = i - 1;
        while (h >= 0 && !at(h).startsWith('diff --git ') && !at(h).startsWith('@@')) h--;
        if (h >= 0 && at(h).startsWith('diff --git ')) start = h;
        break;
      }
    }
  }
  if (start < 0) return undefined;
  let end = start + 1;
  let seenHunk = false;
  while (end < lines.length) {
    const line = at(end);
    if (line.startsWith('diff --git ')) break;
    if (seenHunk && line.startsWith('--- ') && lines[end + 1]?.startsWith('+++ ')) break;
    if (line.startsWith('@@')) seenHunk = true;
    end++;
  }
  const section = lines.slice(start, end);
  const hunks: Hunk[] = [];
  for (let i = 0; i < section.length; i++) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(section[i] ?? '');
    if (!header) continue;
    let oldLeft = header[2] === undefined ? 1 : Number(header[2]);
    let newLeft = header[4] === undefined ? 1 : Number(header[4]);
    const hunk: Hunk = { oldStart: Number(header[1]), newStart: Number(header[3]), lines: [] };
    // Consume exactly the counted lines; `\ No newline at end of file` markers are skipped.
    while ((oldLeft > 0 || newLeft > 0) && i + 1 < section.length) {
      const line = section[++i] ?? '';
      if (line.startsWith('\\')) continue;
      const op = line === '' ? ' ' : line[0];
      if (op === '+') newLeft--;
      else if (op === '-') oldLeft--;
      else if (op === ' ') {
        oldLeft--;
        newLeft--;
      } else break;
      hunk.lines.push(line === '' ? ' ' : line);
    }
    hunks.push(hunk);
  }
  return { text: section.join('\n').trimEnd(), hunks };
}

function findBlock(haystack: string[], needle: string[], around: number): number {
  if (needle.length === 0) return Math.min(Math.max(around, 0), haystack.length);
  const matches = (at: number) => needle.every((l, j) => haystack[at + j] === l);
  // Search outward from the expected position.
  for (let delta = 0; delta <= haystack.length; delta++) {
    for (const at of delta === 0 ? [around] : [around - delta, around + delta]) {
      if (at >= 0 && at + needle.length <= haystack.length && matches(at)) return at;
    }
  }
  return -1;
}

/**
 * The text before the patch: reverse-applies `hunks` to `current` (the file after the edit). Undefined
 * when a hunk's new side is not found in `current`.
 */
export function reverseApply(current: string, file: FilePatch): string | undefined {
  const endsWithNewline = current.endsWith('\n');
  const lines = current === '' ? [] : current.replace(/\n$/, '').split('\n');
  let shift = 0;
  for (const hunk of file.hunks) {
    const newSide = hunk.lines.filter((l) => !l.startsWith('-')).map((l) => l.slice(1));
    const oldSide = hunk.lines.filter((l) => !l.startsWith('+')).map((l) => l.slice(1));
    // Positions in the current text: the hunk's new start, moved by the hunks already reverted above it.
    const expected = (newSide.length === 0 ? hunk.newStart : hunk.newStart - 1) + shift;
    const at = findBlock(lines, newSide, Math.max(expected, 0));
    if (at < 0) return undefined;
    lines.splice(at, newSide.length, ...oldSide);
    shift += oldSide.length - newSide.length;
  }
  if (lines.length === 0) return '';
  return lines.join('\n') + (endsWithNewline ? '\n' : '');
}
