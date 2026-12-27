/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { durationLabel, latestSentence, thoughtLabel } from '../../src/chat/thinking';

/** #293: the collapsed line of a thinking block. */
suite('Thinking blocks', () => {
  test('latestSentence: the last finished sentence, not the one being written', () => {
    assert.equal(latestSentence(''), '');
    assert.equal(latestSentence('Looking'), 'Looking', 'the only one, unfinished');
    assert.equal(latestSentence('First. Second is'), 'First.');
    assert.equal(latestSentence('First. Second.'), 'Second.');
    assert.equal(latestSentence('First! Then? Last…'), 'Last…');
    assert.equal(latestSentence('Plan:\n- read the file\n- run'), 'read the file');
    assert.equal(latestSentence('Done.\n'), 'Done.', 'a line break ends it');
  });

  test('latestSentence: markdown dropped, whitespace folded, long ones cut', () => {
    assert.equal(latestSentence('## Checking **the** `foo` call.'), 'Checking the foo call.');
    assert.equal(latestSentence('Keep snake_case_names.'), 'Keep snake_case_names.');
    assert.equal(latestSentence('Code:\n```ts\nconst a = 1;\n```\nAfter.'), 'After.');
    assert.equal(latestSentence('Open ```\nunfinished code'), 'Open');
    const long = latestSentence(`${'word '.repeat(80)}.`);
    assert.equal(long.length, 200);
    assert.ok(long.endsWith('…'));
  });

  test('durationLabel: seconds, then minutes; at least 1s', () => {
    assert.equal(durationLabel(0), '1s');
    assert.equal(durationLabel(1499), '1s');
    assert.equal(durationLabel(12_400), '12s');
    assert.equal(durationLabel(60_000), '1m');
    assert.equal(durationLabel(65_000), '1m 5s');
  });

  test('thoughtLabel: live line, "Thought for Ns", or "Thought" without timing', () => {
    const start = '2026-12-19T10:00:00.000Z';
    const end = '2026-12-19T10:00:12.000Z';
    assert.equal(thoughtLabel('A. B', true, start, end), 'A.');
    assert.equal(thoughtLabel('', true, start, start), 'Thinking…');
    assert.equal(thoughtLabel('A.', false, start, end), 'Thought for 12s');
    assert.equal(thoughtLabel('A.', false, undefined, undefined), 'Thought', 'replayed');
    assert.equal(thoughtLabel('A.', false, end, start), 'Thought', 'a clock that went back');
  });
});
