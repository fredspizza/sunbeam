/**
 * Where run cards go after a history replay (#136). The agent's history does not have them, so each one returns to
 * the end of the turn it was in: after the same user prompt, before the next. Pure.
 */
import { clearedFrom, isClearCommand } from './commands';
import { type TranscriptItem } from './types';

export type DelegationItem = Extract<TranscriptItem, { kind: 'delegation' }>;

/** The visible run cards of a transcript that is about to be replayed, and the prompts that place them. */
export interface SetAsideCards {
  prompts: string[];
  /** By run ID. `turn`: index in `prompts`, -1 before the first one, undefined for a run started since. */
  cards: Map<string, { item: DelegationItem; turn: number | undefined }>;
}

const promptText = (t: TranscriptItem): string | undefined =>
  t.kind === 'message' && t.role === 'user' ? t.text.trim() : undefined;

export function setAsideCards(
  transcript: readonly TranscriptItem[],
  skip: (item: DelegationItem) => boolean,
): SetAsideCards {
  const aside: SetAsideCards = { prompts: [], cards: new Map() };
  for (const t of transcript.slice(clearedFrom(transcript))) {
    const text = promptText(t);
    if (text !== undefined) aside.prompts.push(text);
    else if (t.kind === 'delegation' && !skip(t))
      aside.cards.set(t.runId, { item: t, turn: aside.prompts.length - 1 });
  }
  return aside;
}

/**
 * Matches prompts by text, keeping their order (a longest common subsequence), so repeated texts and prompts
 * missing on either side do not shift the others. Returns the index in `after` per prompt of `before`.
 */
function matchPrompts(before: readonly string[], after: readonly string[]): (number | undefined)[] {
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
  // common[i][j]: the most prompts that can match in b[i..] and a[j..].
  const common: number[][] = [];
  const at = (i: number, j: number) => common[i]?.[j] ?? 0;
  for (let i = b.length - 1; i >= 0; i--) {
    const row: number[] = [];
    common[i] = row;
    for (let j = a.length - 1; j >= 0; j--)
      row[j] = b[i] === a[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  }
  for (let i = 0, j = 0; i < b.length && j < a.length;)
    if (b[i] === a[j]) matches[start + i++] = start + j++;
    else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  return matches;
}

/**
 * The replayed turn of each earlier turn. A prompt without a match (the agent replays another text, or not at all)
 * takes the unmatched prompt with the same position between its matched neighbors, else the nearest earlier turn;
 * -1 is before the first prompt.
 */
function replayedTurns(before: readonly string[], after: readonly string[]): number[] {
  const matches = matchPrompts(before, after);
  const turns: number[] = [];
  let previous = -1;
  matches.forEach((match, i) => {
    const next = matches.slice(i).find((m) => m !== undefined) ?? after.length;
    previous = match ?? Math.min(previous + 1, next - 1);
    turns.push(previous);
  });
  return turns;
}

/**
 * Puts the cards back into the replayed transcript. Returns how many had to go to the end because the replay has no
 * prompt to place them by.
 */
export function restoreCards(transcript: TranscriptItem[], aside: SetAsideCards): number {
  if (!aside.cards.size) return 0;
  const from = clearedFrom(transcript);
  const promptAt: number[] = [];
  const after: string[] = [];
  transcript.forEach((t, i) => {
    const text = i < from ? undefined : promptText(t);
    if (text === undefined) return;
    promptAt.push(i);
    after.push(text);
  });
  const turns = replayedTurns(aside.prompts, after);
  // The chat starts at the last `/clear`: a card above it would be hidden.
  const first = after[0] !== undefined && isClearCommand(after[0]) ? 0 : -1;
  const byIndex = new Map<number, DelegationItem[]>();
  let unplaced = 0;
  for (const { item, turn } of aside.cards.values()) {
    let index = transcript.length;
    if (turn !== undefined && turn >= 0 && !after.length) unplaced++;
    else if (turn !== undefined) {
      const replayed = Math.max(first, turns[turn] ?? -1);
      index = promptAt[replayed + 1] ?? transcript.length;
    }
    const group = byIndex.get(index);
    if (group) group.push(item);
    else byIndex.set(index, [item]);
  }
  for (const [index, items] of [...byIndex].sort(([x], [y]) => y - x))
    transcript.splice(index, 0, ...items);
  return unplaced;
}
