/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The prompt editor's Markdown toolbar actions (#97), as pure text edits: each takes the document and the
 * selection and returns the replacement and the new selection.
 */

export type MarkdownAction =
  'bold' | 'italic' | 'heading' | 'bulletList' | 'numberedList' | 'code' | 'link' | 'quote';

export interface TextEdit {
  /** Replace `doc.slice(from, to)` with `insert`. */
  from: number;
  to: number;
  insert: string;
  /** The selection afterwards, in the new document. */
  anchor: number;
  head: number;
}

/** How many `c` characters run backwards from `end` (exclusive) and forwards from `start` in `text`. */
function runBefore(text: string, end: number, c: string): number {
  let n = 0;
  while (end - n - 1 >= 0 && text[end - n - 1] === c) n++;
  return n;
}

function runAfter(text: string, start: number, c: string): number {
  let n = 0;
  while (text[start + n] === c) n++;
  return n;
}

/**
 * Whether a run of `run` mark characters already applies a `size`-character mark. `*` serves both italic (1)
 * and bold (2): `**x**` is bold but not italic, `***x***` is both.
 */
function hasMark(run: number, size: number, c: string): boolean {
  if (c !== '*') return run >= size;
  return size === 1 ? run % 2 === 1 : run >= 2;
}

/** Surrounds the selection with `mark`, or removes it when it is already there; empty: the caret goes inside. */
function wrap(doc: string, from: number, to: number, mark: string): TextEdit {
  const n = mark.length;
  const c = mark.charAt(0);
  const selected = doc.slice(from, to);
  const outside = Math.min(runBefore(doc, from, c), runAfter(doc, to, c));
  if (hasMark(outside, n, c))
    return { from: from - n, to: to + n, insert: selected, anchor: from - n, head: to - n };
  const inside = Math.min(runAfter(selected, 0, c), runBefore(selected, selected.length, c));
  if (selected.length >= 2 * n && inside < selected.length && hasMark(inside, n, c)) {
    const inner = selected.slice(n, -n);
    return { from, to, insert: inner, anchor: from, head: from + inner.length };
  }
  return { from, to, insert: `${mark}${selected}${mark}`, anchor: from + n, head: to + n };
}

/** The start of the line holding `pos`, and the end of the line holding `end`. */
function lineRange(doc: string, pos: number, end: number): { start: number; stop: number } {
  const start = doc.lastIndexOf('\n', pos - 1) + 1;
  const nl = doc.indexOf('\n', end > pos && doc[end - 1] === '\n' ? end - 1 : end);
  return { start, stop: nl === -1 ? doc.length : nl };
}

/**
 * Adds a prefix to every selected line, or removes it when every non-blank line already has it. `prefix(i)` is
 * the prefix of the i-th line; `pattern` matches any existing prefix of this kind.
 */
function prefixLines(
  doc: string,
  from: number,
  to: number,
  prefix: (i: number) => string,
  pattern: RegExp,
  /** Prefixes replaced when adding this one (default: `pattern`), e.g. the other kind of list marker. */
  replaced: RegExp = pattern,
): TextEdit {
  const { start, stop } = lineRange(doc, from, to);
  const lines = doc.slice(start, stop).split('\n');
  const content = lines.filter((l) => l.trim() !== '');
  const remove = content.length > 0 && content.every((l) => pattern.test(l));
  let i = 0;
  const next = lines.map((l) => {
    if (remove) return l.replace(pattern, '');
    if (l.trim() === '' && lines.length > 1) return l;
    return `${prefix(i++)}${l.replace(replaced, '')}`;
  });
  const insert = next.join('\n');
  // A single line keeps the caret's place relative to its text; several lines stay selected.
  if (lines.length === 1 && from === to) {
    const delta = insert.length - (stop - start);
    const caret = Math.max(start, from + delta);
    return { from: start, to: stop, insert, anchor: caret, head: caret };
  }
  return { from: start, to: stop, insert, anchor: start, head: start + insert.length };
}

/** Any list marker, bulleted or numbered. */
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)]) /;

/** The edit for a toolbar action on the selection `from`–`to` of `doc`. */
export function markdownEdit(
  action: MarkdownAction,
  doc: string,
  from: number,
  to: number,
): TextEdit {
  switch (action) {
    case 'bold':
      return wrap(doc, from, to, '**');
    case 'italic':
      return wrap(doc, from, to, '*');
    case 'code': {
      const selected = doc.slice(from, to);
      if (!selected.includes('\n')) return wrap(doc, from, to, '`');
      // Several lines: a fenced block on lines of its own.
      const before = from > 0 && doc[from - 1] !== '\n' ? '\n' : '';
      const body = selected.endsWith('\n') ? selected : `${selected}\n`;
      const insert = `${before}\`\`\`\n${body}\`\`\`\n`;
      const start = from + before.length + 4;
      return { from, to, insert, anchor: start, head: start + body.length - 1 };
    }
    case 'link': {
      const selected = doc.slice(from, to);
      if (/^https?:\/\/\S+$/.test(selected)) {
        // A selected URL becomes the target; the caret goes to the empty label.
        return { from, to, insert: `[](${selected})`, anchor: from + 1, head: from + 1 };
      }
      const insert = `[${selected}](url)`;
      const url = from + selected.length + 3;
      return { from, to, insert, anchor: url, head: url + 3 };
    }
    case 'heading':
      return prefixLines(doc, from, to, () => '## ', /^#{1,6} /);
    case 'quote':
      return prefixLines(doc, from, to, () => '> ', /^> ?/);
    case 'bulletList':
      return prefixLines(doc, from, to, () => '- ', /^\s*[-*+] /, LIST_MARKER);
    case 'numberedList':
      return prefixLines(doc, from, to, (i) => `${i + 1}. `, /^\s*\d+[.)] /, LIST_MARKER);
  }
}
