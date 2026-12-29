/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { cardsToCollapse } from '../../src/chat/webview/cardVisibility';

suite('cards shown again (#122, #124)', () => {
  const cards = [
    { id: 'w1', kind: 'walkthrough' },
    { id: 'p1', kind: 'plan' },
    { id: 'a1', kind: 'agent' },
    { id: 'p2', kind: 'plan' },
    { id: 'w2', kind: 'walkthrough' },
  ];

  test('turned back on: the cards of that kind already there collapse', () => {
    assert.deepEqual(cardsToCollapse(cards, new Set(['plan']), new Set()), ['p1', 'p2']);
    assert.deepEqual(cardsToCollapse(cards, new Set(['plan', 'walkthrough']), new Set()), [
      'w1',
      'p1',
      'p2',
      'w2',
    ]);
  });

  test('a card first rendered in the same update keeps its default open state (#124)', () => {
    assert.deepEqual(cardsToCollapse(cards, new Set(['plan']), new Set(['p2', 'a1'])), ['p1']);
    assert.deepEqual(cardsToCollapse(cards, new Set(['walkthrough']), new Set(['w2'])), ['w1']);
  });

  test('no kind shown again: nothing collapses', () => {
    assert.deepEqual(cardsToCollapse(cards, new Set(), new Set()), []);
  });
});
