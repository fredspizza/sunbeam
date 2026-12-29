/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Walkthroughs (#120) and plan cards (#122) turned back on: the cards already there show collapsed; a card first
 * rendered in the same update keeps its own rule (#124: short walkthroughs open, the latest plan expanded). Pure, so
 * the webview and unit tests share it.
 */

/** One rendered card, as far as collapsing needs it. */
export interface CardRow {
  id: string;
  kind: string;
}

/**
 * The ids of the cards to collapse: those of a kind in `shownAgain` that were already rendered before this update,
 * that is, not in `fresh` (the ids first rendered by it).
 */
export function cardsToCollapse(
  cards: Iterable<CardRow>,
  shownAgain: ReadonlySet<string>,
  fresh: ReadonlySet<string>,
): string[] {
  const ids: string[] = [];
  for (const card of cards) if (shownAgain.has(card.kind) && !fresh.has(card.id)) ids.push(card.id);
  return ids;
}
