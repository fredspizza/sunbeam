/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #293: the collapsed line of a thinking block, like Claude.ai's: the latest sentence while the agent thinks (ACP
 * sends only the thought text, no summaries), `Thought for 12s` once done, `Thought` without timing.
 */

/** The longest live line; the webview cuts it to one line anyway, this keeps the message small. */
const LINE_MAX = 200;

/**
 * The last finished sentence of the thought so far, or the sentence being written when none has finished yet (a
 * line that changed with every token would flicker). Markdown emphasis, headings and list markers are dropped.
 */
export function latestSentence(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/gm, '')
    .replace(/(\*\*|__|\*)(\S(?:[\s\S]*?\S)?)\1/g, '$2');
  // A line break ends a sentence too (headings, list items).
  const sentences = plain
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s !== '');
  if (sentences.length === 0) return '';
  const finished = /[.!?…:]$/;
  const last = sentences[sentences.length - 1] ?? '';
  const pick =
    finished.test(last) || sentences.length === 1 || /\n\s*$/.test(plain)
      ? last
      : (sentences[sentences.length - 2] ?? last);
  return pick.length > LINE_MAX ? `${pick.slice(0, LINE_MAX - 1)}…` : pick;
}

/** `12s`, `1m 5s`, `2m`: at least `1s`. */
export function durationLabel(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `${s}s`;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

/** The thought's collapsed line. `startedAt` / `endedAt` are ISO times; replayed thoughts have none. */
export function thoughtLabel(
  text: string,
  streaming: boolean,
  startedAt: string | undefined,
  endedAt: string | undefined,
): string {
  if (streaming) return latestSentence(text) || 'Thinking…';
  const start = startedAt ? Date.parse(startedAt) : NaN;
  const end = endedAt ? Date.parse(endedAt) : NaN;
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return 'Thought';
  return `Thought for ${durationLabel(end - start)}`;
}
