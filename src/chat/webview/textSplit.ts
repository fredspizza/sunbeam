/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Where a file card may split an agent message's Markdown (#187). Pure, shared by the webview and unit tests.
 */

/** A fence opener or closer: up to three spaces, then three or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The offset at or after `at` where the text can be cut into two Markdown blocks: the end of the block `at` falls
 * in (the next blank line, or the end), and never inside a fenced code block (after its closing fence). An offset
 * already at a block boundary (start, end, or right after a blank line) stays.
 */
export function blockBoundary(text: string, at: number): number {
  const target = Math.max(0, Math.min(at, text.length));
  if (target === 0 || target === text.length) return target;
  // Walk the lines up to the target, tracking an open fence.
  let open: string | undefined;
  let lineStart = 0;
  while (lineStart < target) {
    const end = text.indexOf('\n', lineStart);
    const lineEnd = end < 0 ? text.length : end;
    const fence = FENCE.exec(text.slice(lineStart, lineEnd))?.[1];
    if (fence) {
      if (open === undefined) open = fence;
      else if (fence.startsWith(open.charAt(0)) && fence.length >= open.length) open = undefined;
    }
    if (end < 0) break;
    lineStart = end + 1;
  }
  let from = target;
  if (open !== undefined) {
    // Inside a fence: go past its closing fence line (or to the end when it never closes).
    let next = lineStart;
    for (;;) {
      if (next >= text.length) return text.length;
      const end = text.indexOf('\n', next);
      const lineEnd = end < 0 ? text.length : end;
      const fence = FENCE.exec(text.slice(next, lineEnd))?.[1];
      if (fence && fence.startsWith(open.charAt(0)) && fence.length >= open.length) {
        from = lineEnd;
        break;
      }
      if (end < 0) return text.length;
      next = end + 1;
    }
  } else if (
    /\n[ \t]*\n$/.test(text.slice(0, target)) ||
    /^[ \t]*\n[ \t]*\n/.test(text.slice(target))
  ) {
    // Already between blocks.
    return target;
  }
  const blank = /\n[ \t]*\n/g;
  blank.lastIndex = from;
  const m = blank.exec(text);
  return m ? m.index : text.length;
}
