/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { BUILTIN_PROMPTS, COMMITTEE_PROMPT_ID } from '../../src/prompts/builtins';
import {
  type CommitteeSession,
  committeeBlocked,
  committeeReviewers,
  formatReviewPresets,
} from '../../src/prompts/committee';
import { expandVariables, isTransformBody, usedVariables } from '../../src/prompts/variables';

const harnesses = [
  { id: 'codex', name: 'Codex', presets: [{ id: 'fast', label: 'Fast' }] },
  { id: 'claude', name: 'Claude Agent', presets: [{ id: 'opus', label: 'Opus' }] },
];

const ok: CommitteeSession = {
  trusted: true,
  delegationSetting: true,
  connected: true,
  delegateOrTemporary: false,
  sunbeamMcp: true,
};

suite('Review Branch Committee (#248)', () => {
  test('reviewers: the available review presets in order, with display names', () => {
    const reviewers = committeeReviewers(
      {
        harnessDefaults: {},
        review: [
          { harness: 'claude', preset: 'opus' },
          { harness: 'gone' },
          { harness: 'codex', preset: 'missing' },
          { harness: 'codex' },
        ],
      },
      harnesses,
    );
    assert.deepEqual(reviewers, [
      { harness: 'claude', preset: 'opus', name: 'Claude Agent · Opus' },
      { harness: 'codex', name: 'Codex' },
    ]);
    assert.equal(
      formatReviewPresets(reviewers),
      '- Claude Agent · Opus — agent: `claude`, preset: `opus`\n' +
        '- Codex — agent: `codex`, no preset (the harness defaults)',
    );
  });

  test('blocked: each reason, Manage Presets only for missing presets', () => {
    const one = [{ harness: 'codex', name: 'Codex' }];
    assert.equal(committeeBlocked(ok, one), undefined);
    assert.match(
      committeeBlocked({ ...ok, delegateOrTemporary: true }, one)?.reason ?? '',
      /from their caller/,
    );
    assert.match(committeeBlocked({ ...ok, trusted: false }, one)?.reason ?? '', /trusted/);
    assert.match(
      committeeBlocked({ ...ok, delegationSetting: false }, one)?.reason ?? '',
      /sunbeam\.mcp\.delegation/,
    );
    const none = committeeBlocked(ok, []);
    assert.ok(none);
    assert.equal(none.managePresets, true);
    assert.match(none.reason, /Manage Presets/);
    assert.match(
      committeeBlocked({ ...ok, connected: false, sunbeamMcp: undefined }, one)?.reason ?? '',
      /not connected/,
    );
    const noMcp = committeeBlocked({ ...ok, sunbeamMcp: false }, one);
    assert.match(noMcp?.reason ?? '', /MCP server/);
    assert.equal(noMcp?.managePresets, undefined);
  });

  test('the built-in prompt: required, a review, carries the delegate prompt and the presets', () => {
    const prompt = BUILTIN_PROMPTS.find((p) => p.id === COMMITTEE_PROMPT_ID);
    assert.ok(prompt);
    assert.equal(prompt.required, true);
    assert.deepEqual(usedVariables(prompt.body), [
      'branch',
      'base',
      'mergeBase',
      'reviewPresets',
      'findings',
    ]);
    assert.equal(isTransformBody(prompt.body), false);
    const text = expandVariables(prompt.body, {
      branch: 'feat/x',
      base: 'main',
      mergeBase: 'abc123',
      reviewPresets: '- Codex — agent: `codex`, no preset (the harness defaults)',
    });
    assert.doesNotMatch(text, /\{\{/);
    assert.match(text, /wait: false/);
    assert.match(text, /delegateIds/);
    assert.match(text, /end_delegate/);
    assert.match(text, /Found by:/);
    assert.match(text, /Report each finding in exactly this format:/);
  });
});
