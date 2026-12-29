/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Compact unified line diffs for chat cards (pure). Myers' O(ND) algorithm with an edit budget: beyond it
 * the change is shown as "replace everything", which keeps huge rewrites cheap.
 */

interface Op {
  op: ' ' | '-' | '+';
  line: string;
}

const at = (lines: string[], i: number): string => lines[i] ?? '';

const MAX_EDITS = 2000;

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Edit script turning `a` into `b`, or undefined when it needs more than `MAX_EDITS` edits. */
function myers(a: string[], b: string[]): Op[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
          ? (v[offset + k + 1] ?? 0)
          : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, d, offset);
    }
  }
  return undefined;
}

function backtrack(
  trace: Int32Array[],
  a: string[],
  b: string[],
  dEnd: number,
  offset: number,
): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d] ?? new Int32Array(0);
    const k = x - y;
    const prevK =
      k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0)) ? k + 1 : k - 1;
    const prevX = v[offset + prevK] ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ op: ' ', line: at(a, --x) });
      y--;
    }
    if (x === prevX) ops.push({ op: '+', line: at(b, --y) });
    else ops.push({ op: '-', line: at(a, --x) });
  }
  while (x > 0 && y > 0) {
    ops.push({ op: ' ', line: at(a, --x) });
    y--;
  }
  return ops.reverse();
}

export interface UnifiedDiff {
  /** Lines prefixed with ' ', '+', '-', or '@' for a hunk header (`@@ -1,3 +1,4 @@`). */
  lines: string[];
  added: number;
  removed: number;
}

/** Compact unified diff of two texts with `context` lines around each change. */
export function unifiedDiff(oldText: string, newText: string, context = 2): UnifiedDiff {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = myers(a, b) ?? [
    ...a.map((line): Op => ({ op: '-', line })),
    ...b.map((line): Op => ({ op: '+', line })),
  ];
  const added = ops.filter((o) => o.op === '+').length;
  const removed = ops.filter((o) => o.op === '-').length;
  const lines: string[] = [];
  let i = 0;
  let aLine = 1;
  let bLine = 1;
  while (i < ops.length) {
    if (ops[i]?.op === ' ') {
      i++;
      aLine++;
      bLine++;
      continue;
    }
    // A hunk: back up `context` lines, then run until `2 * context` unchanged lines follow.
    const start = Math.max(0, i - context);
    let end = i;
    let quiet = 0;
    while (end < ops.length && quiet <= 2 * context) {
      quiet = ops[end]?.op === ' ' ? quiet + 1 : 0;
      end++;
    }
    end = Math.min(ops.length, end - Math.max(0, quiet - context));
    const back = i - start;
    const hunk = ops.slice(start, end);
    const aCount = hunk.filter((o) => o.op !== '+').length;
    const bCount = hunk.filter((o) => o.op !== '-').length;
    lines.push(`@@ -${aLine - back},${aCount} +${bLine - back},${bCount} @@`);
    for (const o of hunk) lines.push(o.op + o.line);
    for (let j = i; j < end; j++) {
      if (ops[j]?.op !== '+') aLine++;
      if (ops[j]?.op !== '-') bLine++;
    }
    i = end;
  }
  return { lines, added, removed };
}
