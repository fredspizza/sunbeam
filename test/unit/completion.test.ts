/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  completionContext,
  highlightParts,
  MatchRank,
  matchLabel,
  rankMatches,
} from '../../src/chat/webview/completion';

const names = (list: { item: { name: string } }[]) => list.map((r) => r.item.name);

suite('slash-command completion (#80)', () => {
  const commands = [
    { name: 'review', description: 'Review the changes' },
    { name: 'pr-review', description: 'Review a pull request' },
    { name: 'preview', description: 'Show a preview' },
    { name: 'view', description: 'Open a view' },
    { name: 'compact', description: 'Summarize the conversation' },
    { name: 'context', description: 'Show context usage' },
  ];
  const key = (c: { name: string; description: string }) => ({
    label: c.name,
    description: c.description,
  });

  test('matches anywhere in the name: /view finds /review', () => {
    assert.ok(names(rankMatches(commands, 'view', key)).includes('review'));
  });

  test('the exact match first, then the others alphabetically', () => {
    // "view" is inside the other three, never at a word start.
    assert.deepEqual(names(rankMatches(commands, 'view', key)), [
      'view',
      'pr-review',
      'preview',
      'review',
    ]);
  });

  test('ranks by the kind of match', () => {
    const ranked = rankMatches(commands, 're', key);
    assert.deepEqual(
      ranked.map((r) => [r.item.name, r.rank]),
      [
        ['review', MatchRank.Prefix],
        ['pr-review', MatchRank.WordStart],
        ['preview', MatchRank.Substring],
      ],
    );
    assert.deepEqual(
      rankMatches(commands, 'conversation', key).map((r) => [r.item.name, r.rank]),
      [['compact', MatchRank.Description]],
      'description: at a word start',
    );
    assert.deepEqual(rankMatches(commands, 'u', key), [], 'no single-letter description matches');
  });

  test('an empty query lists everything alphabetically, nothing highlighted', () => {
    const all = rankMatches(commands, '', key);
    assert.deepEqual(names(all), [...commands.map((c) => c.name)].sort());
    assert.ok(all.every((r) => r.ranges.length === 0));
  });

  test('matching ignores case; ranges point at the matched characters', () => {
    assert.deepEqual(matchLabel('Review', 'REV'), { rank: MatchRank.Prefix, ranges: [[0, 3]] });
    assert.deepEqual(matchLabel('pr-review', 'rev'), {
      rank: MatchRank.WordStart,
      ranges: [[3, 6]],
    });
    assert.deepEqual(matchLabel('preview', 'view'), {
      rank: MatchRank.Substring,
      ranges: [[3, 7]],
    });
    assert.deepEqual(matchLabel('view', 'View'), { rank: MatchRank.Exact, ranges: [[0, 4]] });
    assert.equal(matchLabel('view', 'x'), undefined);
  });

  test('a second key (a value next to its name) matches without highlighting', () => {
    const choices = [
      { name: 'Default (recommended)', value: 'default' },
      { name: 'Sonnet', value: 'claude-sonnet' },
    ];
    const ranked = rankMatches(choices, 'claude', (c) => ({ label: c.name, alt: c.value }));
    assert.deepEqual(
      ranked.map((r) => [r.item.name, r.rank, r.ranges]),
      [['Sonnet', MatchRank.Prefix, []]],
    );
  });

  test('highlight parts', () => {
    assert.deepEqual(highlightParts('pr-review', [[3, 6]]), [
      { text: 'pr-', match: false },
      { text: 'rev', match: true },
      { text: 'iew', match: false },
    ]);
    assert.deepEqual(highlightParts('view', [[0, 4]]), [{ text: 'view', match: true }]);
    assert.deepEqual(highlightParts('view', []), [{ text: 'view', match: false }]);
  });

  test('what is being completed', () => {
    assert.deepEqual(completionContext('/'), { kind: 'command', query: '' });
    assert.deepEqual(completionContext('/rev'), { kind: 'command', query: 'rev' });
    assert.deepEqual(completionContext('/model '), {
      kind: 'argument',
      command: 'model',
      query: '',
    });
    assert.deepEqual(completionContext('/model son'), {
      kind: 'argument',
      command: 'model',
      query: 'son',
    });
    assert.deepEqual(completionContext('/model a\nb'), { kind: 'none' }, 'one line only');
    assert.deepEqual(completionContext('hello /model'), { kind: 'none' });
    assert.deepEqual(completionContext('/ x'), { kind: 'none' });
  });

  test('`//` as the first non-space characters opens the Prompt Library (#131)', () => {
    assert.deepEqual(completionContext('//'), { kind: 'prompt', query: '' });
    assert.deepEqual(completionContext('  //review br'), { kind: 'prompt', query: 'review br' });
    assert.deepEqual(completionContext('// review'), { kind: 'prompt', query: 'review' });
    assert.deepEqual(completionContext('see //x'), { kind: 'none' }, 'not after other text');
    assert.deepEqual(completionContext('//a\nb'), { kind: 'none' }, 'one line only');
    assert.deepEqual(completionContext('/ /'), { kind: 'none' });
  });
});
