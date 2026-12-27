/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Where run cards go after a history replay (#136). The agent's history does not have them, so each one returns to
 * the end of the turn it was in: after the same user prompt, before the next. Pure.
 */
import { clearedFrom, isClearCommand } from './commands';
import { type TranscriptItem } from './types';

export type DelegationItem = Extract<TranscriptItem, { kind: 'delegation' }>;

interface Prompt {
  id: string | undefined;
  text: string;
}

/** The visible run cards of a transcript that is about to be replayed, and the prompts that place them. */
export interface SetAsideCards {
  prompts: Prompt[];
  /** By run ID. `turn`: index in `prompts`, -1 before the first one, undefined for a run started since. */
  cards: Map<string, { item: DelegationItem; turn: number | undefined }>;
}

const promptOf = (t: TranscriptItem): Prompt | undefined =>
  t.kind === 'message' && t.role === 'user' ? { id: t.messageId, text: t.text.trim() } : undefined;

export function setAsideCards(
  transcript: readonly TranscriptItem[],
  skip: (item: DelegationItem) => boolean,
): SetAsideCards {
  const aside: SetAsideCards = { prompts: [], cards: new Map() };
  for (const t of transcript.slice(clearedFrom(transcript))) {
    const prompt = promptOf(t);
    if (prompt) aside.prompts.push(prompt);
    else if (t.kind === 'delegation' && !skip(t))
      aside.cards.set(t.runId, { item: t, turn: aside.prompts.length - 1 });
  }
  return aside;
}

/**
 * Matches prompts by message ID where the replay kept it, else by text, keeping their order (a longest common
 * subsequence), so repeated texts and prompts missing on either side do not shift the others. Returns the index in
 * `replayed` per earlier prompt.
 */
function matchPrompts(
  earlier: readonly Prompt[],
  replayed: readonly Prompt[],
): (number | undefined)[] {
  const ids = new Set(earlier.map((p) => p.id));
  const kept = new Set(replayed.map((p) => p.id).filter((id) => id && ids.has(id)));
  const keyOf = (p: Prompt) => (kept.has(p.id) ? `id ${p.id ?? ''}` : `text ${p.text}`);
  const before = earlier.map(keyOf);
  const after = replayed.map(keyOf);
  const matches = new Array<number | undefined>(before.length).fill(undefined);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    matches[start] = start;
    start++;
  }
  let endB = before.length;
  let endA = after.length;
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1])
    matches[--endB] = --endA;
  const b = before.slice(start, endB);
  const a = after.slice(start, endA);
  // best[i][j]: the best matching of b[i..] and a[j..]. One message ID counts more than all the texts together.
  const weight = (k: string) => (k.startsWith('id ') ? b.length + 1 : 1);
  const best: number[][] = [];
  const at = (i: number, j: number) => best[i]?.[j] ?? 0;
  for (let i = b.length - 1; i >= 0; i--) {
    const row: number[] = [];
    best[i] = row;
    const key = b[i] ?? '';
    for (let j = a.length - 1; j >= 0; j--)
      row[j] = key === a[j] ? at(i + 1, j + 1) + weight(key) : Math.max(at(i + 1, j), at(i, j + 1));
  }
  for (let i = 0, j = 0; i < b.length && j < a.length;)
    if (b[i] === a[j]) matches[start + i++] = start + j++;
    else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  return matches;
}

/**
 * The replayed turn of an earlier turn, both -1 before the first prompt. A prompt without a match (the agent replays
 * another text, or not at all) takes the unmatched prompt with the same position between its matched neighbors, else
 * the nearest earlier turn. Turns before the first match count back from it: the replay may go further back.
 */
function replayedTurns(
  earlier: readonly Prompt[],
  replayed: readonly Prompt[],
): (turn: number) => number {
  const matches = matchPrompts(earlier, replayed);
  const first = matches.findIndex((m) => m !== undefined);
  const firstMatch = matches[first];
  const nextMatch: number[] = [];
  for (let i = matches.length - 1, next = replayed.length; i >= 0; i--)
    nextMatch[i] = next = matches[i] ?? next;
  const turns: number[] = [];
  let previous = -1;
  matches.forEach((match, i) => {
    previous = match ?? Math.min(previous + 1, (nextMatch[i] ?? replayed.length) - 1);
    turns.push(previous);
  });
  return (turn) =>
    firstMatch !== undefined && turn < first
      ? Math.max(-1, firstMatch - (first - turn))
      : (turns[turn] ?? -1);
}

/**
 * Puts the cards back into the replayed transcript. Returns how many had to go to the end because the replay has no
 * prompt to place them by.
 */
export function restoreCards(transcript: TranscriptItem[], aside: SetAsideCards): number {
  if (!aside.cards.size) return 0;
  const from = clearedFrom(transcript);
  const promptAt: number[] = [];
  const replayed: Prompt[] = [];
  transcript.forEach((t, i) => {
    const prompt = i < from ? undefined : promptOf(t);
    if (!prompt) return;
    promptAt.push(i);
    replayed.push(prompt);
  });
  const replayedTurn = replayedTurns(aside.prompts, replayed);
  // The chat starts at the last `/clear`: a card above it would be hidden.
  const min = replayed[0] && isClearCommand(replayed[0].text) ? 0 : -1;
  const byIndex = new Map<number, DelegationItem[]>();
  let unplaced = 0;
  for (const { item, turn } of aside.cards.values()) {
    let index = transcript.length;
    if (turn !== undefined && replayed.length)
      index = promptAt[Math.max(min, replayedTurn(turn)) + 1] ?? transcript.length;
    else if (turn === -1) index = 0;
    else if (turn !== undefined) unplaced++;
    const group = byIndex.get(index);
    if (group) group.push(item);
    else byIndex.set(index, [item]);
  }
  for (const [index, items] of [...byIndex].sort(([x], [y]) => y - x))
    transcript.splice(index, 0, ...items);
  return unplaced;
}
