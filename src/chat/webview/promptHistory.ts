/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { matchLabel, type MatchRange } from './completion';

/**
 * Composer prompt history (#62): ArrowUp on the first line recalls the previous prompt, ArrowDown on the last line
 * the next one; going past the newest brings back the draft that was being typed; the
 * history button lists them to pick one. Pure, so it is unit tested.
 */

/** The caret is on the text's first line (no line break before it). */
export function onFirstLine(text: string, caret: number): boolean {
  return !text.slice(0, caret).includes('\n');
}

/** The caret is on the text's last line (no line break after it). */
export function onLastLine(text: string, caret: number): boolean {
  return !text.slice(caret).includes('\n');
}

export class PromptHistory {
  /** Oldest first. */
  private entries: readonly string[] = [];
  /** Position in `entries` being shown; `entries.length` = the draft. */
  private index = 0;
  private draft = '';

  /**
   * The session's previous prompts, oldest first. New prompts are added at the end, so while browsing the position
   * stays where it is; otherwise it follows the newest.
   */
  setEntries(entries: readonly string[]): void {
    this.index = this.browsing ? Math.min(this.index, entries.length) : entries.length;
    this.entries = entries;
  }

  get browsing(): boolean {
    return this.index < this.entries.length;
  }

  /** The previous prompt to show, or undefined when there is none (the key then moves the caret as usual). */
  previous(current: string): string | undefined {
    if (this.index === 0) return undefined;
    if (!this.browsing) this.draft = current;
    this.index--;
    return this.entries[this.index];
  }

  /** The next prompt, or the draft after the newest one; undefined when not browsing. */
  next(): string | undefined {
    if (!this.browsing) return undefined;
    this.index++;
    return this.entries[this.index] ?? this.draft;
  }

  /** The text was sent or replaced: start again from the newest prompt, with no draft. */
  reset(): void {
    this.index = this.entries.length;
    this.draft = '';
  }
}

/** A previous prompt in the history list (#62), with the characters matching the filter. */
export interface HistoryMatch {
  text: string;
  ranges: MatchRange[];
}

/** The history list (#62): newest first, the prompts containing `query` (any case), first match highlighted. */
export function filterHistory(entries: readonly string[], query: string): HistoryMatch[] {
  const out: HistoryMatch[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const text = entries[i] ?? '';
    const match = matchLabel(text, query);
    if (match) out.push({ text, ranges: match.ranges });
  }
  return out;
}
