/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Slash-command completion in the composer (#80): which commands or argument values match what was typed, in
 * which order, and which characters to highlight. Pure; used by the webview and the unit tests.
 */

/** How well a candidate matches; lower ranks first. */
export const MatchRank = {
  Exact: 0,
  Prefix: 1,
  /** At the start of a word inside the name (after `-`, `_`, `:`, `.`, `/` or a space). */
  WordStart: 2,
  Substring: 3,
  /** Not in the name, but at the start of a word in the description. */
  Description: 4,
} as const;
export type MatchRank = (typeof MatchRank)[keyof typeof MatchRank];

/** `[start, end)` of matched characters in the label. */
export type MatchRange = readonly [start: number, end: number];

export interface Ranked<T> {
  item: T;
  rank: MatchRank;
  /** Characters of the label to highlight (empty for description matches and an empty query). */
  ranges: MatchRange[];
}

const WORD_SEPARATOR = /[-_:./\s]/;

/** Where `query` matches `label` (both compared case-insensitively), or undefined. */
export function matchLabel(
  label: string,
  query: string,
): { rank: MatchRank; ranges: MatchRange[] } | undefined {
  const l = label.toLowerCase();
  const q = query.toLowerCase();
  if (q === '') return { rank: MatchRank.Prefix, ranges: [] };
  if (l === q) return { rank: MatchRank.Exact, ranges: [[0, l.length]] };
  if (l.startsWith(q)) return { rank: MatchRank.Prefix, ranges: [[0, q.length]] };
  let first = -1;
  for (let i = l.indexOf(q); i !== -1; i = l.indexOf(q, i + 1)) {
    if (WORD_SEPARATOR.test(l.charAt(i - 1)))
      return { rank: MatchRank.WordStart, ranges: [[i, i + q.length]] };
    if (first === -1) first = i;
  }
  return first === -1
    ? undefined
    : { rank: MatchRank.Substring, ranges: [[first, first + q.length]] };
}

/** A description matches only at the start of one of its words, and only for two or more characters. */
function matchesDescription(description: string | undefined, query: string): boolean {
  if (!description || query.length < 2) return false;
  const d = description.toLowerCase();
  const q = query.toLowerCase();
  for (let i = d.indexOf(q); i !== -1; i = d.indexOf(q, i + 1))
    if (i === 0 || /[^\p{L}\p{N}]/u.test(d.charAt(i - 1))) return true;
  return false;
}

/**
 * The items matching `query`, best first: exact name → prefix → word start → other substring → description;
 * alphabetical (by label) within each group. `alt` is a second key to match (e.g. a choice's value next to its
 * display name); it ranks like the label but highlights nothing.
 */
export function rankMatches<T>(
  items: readonly T[],
  query: string,
  key: (item: T) => { label: string; alt?: string | undefined; description?: string | undefined },
): Ranked<T>[] {
  const ranked: (Ranked<T> & { label: string })[] = [];
  for (const item of items) {
    const { label, alt, description } = key(item);
    const byLabel = matchLabel(label, query);
    const byAlt = alt === undefined || alt === label ? undefined : matchLabel(alt, query);
    const best =
      byLabel && (!byAlt || byLabel.rank <= byAlt.rank)
        ? byLabel
        : byAlt
          ? { rank: byAlt.rank, ranges: [] }
          : matchesDescription(description, query)
            ? { rank: MatchRank.Description, ranges: [] }
            : undefined;
    if (best) ranked.push({ item, label, ...best });
  }
  ranked.sort(
    (a, b) => a.rank - b.rank || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
  );
  return ranked.map(({ item, rank, ranges }) => ({ item, rank, ranges }));
}

/** Splits a label into plain and highlighted pieces, in order. */
export function highlightParts(
  label: string,
  ranges: readonly MatchRange[],
): { text: string; match: boolean }[] {
  const parts: { text: string; match: boolean }[] = [];
  let at = 0;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (start > at) parts.push({ text: label.slice(at, start), match: false });
    if (end > Math.max(start, at))
      parts.push({ text: label.slice(Math.max(start, at), end), match: true });
    at = Math.max(at, end);
  }
  if (at < label.length) parts.push({ text: label.slice(at), match: false });
  return parts;
}

/** What the composer is completing, from its text. */
export type CompletionContext =
  /** `//` as the first non-space characters (#131): a Prompt Library name typed so far (single line). */
  | { kind: 'prompt'; query: string }
  | { kind: 'command'; query: string }
  /** After `/<name> `: the argument typed so far (single line). */
  | { kind: 'argument'; command: string; query: string }
  | { kind: 'none' };

export function completionContext(text: string): CompletionContext {
  const prompt = /^\s*\/\/([^\n]*)$/.exec(text);
  if (prompt) return { kind: 'prompt', query: (prompt[1] ?? '').trimStart() };
  const name = /^\/(\S*)$/.exec(text);
  if (name) return { kind: 'command', query: name[1] ?? '' };
  const arg = /^\/(\S+) ([^\n]*)$/.exec(text);
  if (arg) return { kind: 'argument', command: arg[1] ?? '', query: arg[2] ?? '' };
  return { kind: 'none' };
}
