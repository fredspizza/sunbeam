/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  afterPresetRemoved,
  designationSettings,
  harnessDefaultPreset,
  initialChoice,
  isDefault,
  isReview,
  parseDesignations,
  reviewTargets,
  withDefault,
  withHarnessDefault,
  withReview,
} from '../../src/harness/presetDesignations';
import {
  withoutUserPreset,
  withUserPreset,
  withUserPresetMoved,
} from '../../src/harness/presetSettings';
import { type ConfigOption } from '../../src/model/types';
import { moveTarget } from '../../src/chat/webview/presetOrder';
import { AGENT_DEFAULTS_LABEL, presetSubtitle } from '../../src/views/presetsPresentation';

const option = (
  id: string,
  name: string,
  category: string,
  choices: [string, string][],
  type = 'select',
) => ({
  id,
  name,
  category: category as ConfigOption['category'],
  type,
  currentValue: undefined,
  choices: choices.map(([value, n]) => ({ value, name: n })),
  grouped: false,
});

suite('Manage Presets (#237)', () => {
  suite('list subtitle (#240)', () => {
    const options: ConfigOption[] = [
      option('model', 'Model', 'model', [['opus', 'Opus 5.5']]),
      option('effort', 'Effort', 'thought_level', [['high', 'High']]),
      option('fast', 'Fast mode', 'other', [], 'boolean'),
    ];
    test('the agent’s names: the model alone, others as "Name: Choice"; commands counted', () => {
      assert.equal(
        presetSubtitle(
          {
            configOptions: [
              { configId: 'model', value: 'opus' },
              { configId: 'effort', value: 'high' },
              { configId: 'fast', value: 'true' },
            ],
            startupCommands: [{ text: '/remote-control' }, { text: '/hello' }],
          },
          options,
          (t) => t.startsWith('/remote-control'),
        ),
        'Opus 5.5 · Effort: High · Fast mode: On · Remote Control · 1 command',
      );
    });
    test('without a probe: config ids and raw values; nothing set: agent defaults', () => {
      assert.equal(
        presetSubtitle(
          {
            configOptions: [{ configId: 'model', value: 'gpt' }],
            startupCommands: [{ text: 'a' }, { text: 'b' }],
          },
          undefined,
        ),
        'model: gpt · 2 commands',
      );
      assert.equal(
        presetSubtitle({ configOptions: [], startupCommands: [] }, options),
        AGENT_DEFAULTS_LABEL,
      );
      // A value the agent no longer offers is shown as it is.
      assert.equal(
        presetSubtitle(
          { configOptions: [{ configId: 'model', value: 'old' }], startupCommands: [] },
          options,
        ),
        'old',
      );
    });
  });

  suite('drop position (#240 review)', () => {
    const ids = ['a', 'b', 'c', 'd'];
    test('before the target, or after it (before the next one, the end when last)', () => {
      assert.equal(moveTarget(ids, 'd', 'b', false), 'b');
      assert.equal(moveTarget(ids, 'a', 'c', true), 'd');
      assert.equal(moveTarget(ids, 'a', 'd', true), undefined);
    });
    test('a drop that keeps it where it is moves nothing', () => {
      // Lower half of the row right above it, upper half of the row right below it.
      assert.equal(moveTarget(ids, 'c', 'b', true), null);
      assert.equal(moveTarget(ids, 'b', 'c', false), null);
      assert.equal(moveTarget(ids, 'd', 'c', true), null);
      assert.equal(moveTarget(ids, 'b', 'b', false), null);
      assert.equal(moveTarget(ids, 'x', 'b', false), null);
    });
    test('the full order counts, also for presets a filter hides', () => {
      // Only a and c shown: dropping a after c puts it after c, before d (not at the end).
      assert.equal(moveTarget(ids, 'a', 'c', true), 'd');
      assert.equal(moveTarget(ids, 'c', 'a', true), 'b');
    });
  });

  suite('reordering user presets (#240)', () => {
    const list = [
      { id: 'other' },
      { id: 'codex', x: 1, presets: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
    ];
    const ids = (next: unknown[] | string) =>
      typeof next === 'string'
        ? next
        : (next[1] as { presets: { id: string }[] }).presets.map((p) => p.id).join(',');
    test('moves before another preset, or to the end; keeps the rest of the entry', () => {
      assert.equal(ids(withUserPresetMoved(list, 'codex', 'c', 'a')), 'c,a,b');
      assert.equal(ids(withUserPresetMoved(list, 'codex', 'a', 'c')), 'b,a,c');
      assert.equal(ids(withUserPresetMoved(list, 'codex', 'a', undefined)), 'b,c,a');
      const next = withUserPresetMoved(list, 'codex', 'a', undefined);
      assert.ok(typeof next !== 'string');
      assert.deepEqual(next[0], { id: 'other' });
      assert.equal((next[1] as { x: number }).x, 1);
      // The input is not changed.
      assert.equal(ids(list), 'a,b,c');
    });
    test('refuses unknown presets and duplicates', () => {
      assert.match(String(withUserPresetMoved(list, 'codex', 'zz', 'a')), /No preset "zz"/);
      assert.match(String(withUserPresetMoved(list, 'codex', 'a', 'zz')), /No preset "zz"/);
      assert.match(String(withUserPresetMoved(list, 'nope', 'a', undefined)), /No preset "a"/);
      assert.match(
        String(withUserPresetMoved([...list, { id: 'codex' }], 'codex', 'a', undefined)),
        /2 entries/,
      );
      assert.match(
        String(
          withUserPresetMoved(
            [{ id: 'codex', presets: [{ id: 'a' }, { id: 'a' }] }],
            'codex',
            'a',
            undefined,
          ),
        ),
        /same id/,
      );
    });
  });

  suite('removing a preset from the user list', () => {
    test('removes it and drops an empty presets key', () => {
      const list = [
        { id: 'codex', presets: [{ id: 'fast' }, { id: 'deep' }] },
        { id: 'claude-agent', enabled: false, presets: [{ id: 'only' }] },
      ];
      assert.deepEqual(withoutUserPreset(list, 'codex', 'fast'), [
        { id: 'codex', presets: [{ id: 'deep' }] },
        list[1],
      ]);
      assert.deepEqual(withoutUserPreset(list, 'claude-agent', 'only'), [
        list[0],
        { id: 'claude-agent', enabled: false },
      ]);
      // The input is not changed.
      assert.equal(list[0]?.presets.length, 2);
    });

    test('refuses duplicates and missing presets', () => {
      assert.match(
        String(withoutUserPreset([{ id: 'a' }, { id: 'a' }], 'a', 'p')),
        /2 entries for the harness "a"/,
      );
      assert.match(
        String(withoutUserPreset([{ id: 'a', presets: [{ id: 'p' }, { id: 'p' }] }], 'a', 'p')),
        /2 presets with the id "p"/,
      );
      assert.match(String(withoutUserPreset([], 'a', 'p')), /No preset "p"/);
      assert.match(String(withoutUserPreset([{ id: 'a' }], 'a', 'p')), /No preset "p"/);
    });

    test('add then remove gives the list back', () => {
      const list = [{ id: 'codex', presets: [{ id: 'deep' }] }];
      const added = withUserPreset(list, 'codex', { id: 'fast', label: 'Fast' });
      assert.ok(Array.isArray(added));
      assert.deepEqual(withoutUserPreset(added, 'codex', 'fast'), list);
    });
  });

  suite('designations', () => {
    const harnesses = [
      { id: 'claude-agent', presets: [{ id: 'opus' }, { id: 'plan' }] },
      { id: 'codex', presets: [{ id: 'fast' }] },
    ];

    test('parse: invalid parts are left out and reported', () => {
      const warnings: string[] = [];
      const d = parseDesignations(
        {
          defaultPreset: { harness: 'codex' },
          harnessDefaultPresets: { 'claude-agent': 'plan', codex: 3 },
          reviewPresets: [
            { harness: 'codex', preset: 'fast' },
            { harness: 'codex', preset: 'fast' },
            'nope',
            { harness: 'claude-agent' },
          ],
        },
        (m) => warnings.push(m),
      );
      assert.deepEqual(d, {
        defaultPreset: { harness: 'codex' },
        harnessDefaults: { 'claude-agent': 'plan' },
        review: [{ harness: 'codex', preset: 'fast' }, { harness: 'claude-agent' }],
      });
      assert.equal(warnings.length, 2);
      assert.deepEqual(parseDesignations({ defaultPreset: 'x', reviewPresets: {} }), {
        harnessDefaults: {},
        review: [],
      });
    });

    test('initial choice: the global default, else its harness default, else nothing', () => {
      const d = parseDesignations({
        defaultPreset: { harness: 'claude-agent', preset: 'opus' },
        harnessDefaultPresets: { 'claude-agent': 'plan' },
      });
      assert.deepEqual(initialChoice(d, harnesses), { harness: 'claude-agent', preset: 'opus' });
      // The preset is gone: the harness's default preset.
      const gone = withDefault(d, { harness: 'claude-agent', preset: 'deleted' });
      assert.deepEqual(initialChoice(gone, harnesses), { harness: 'claude-agent', preset: 'plan' });
      // ... and without one, the harness defaults only.
      assert.deepEqual(
        initialChoice(withHarnessDefault(gone, 'claude-agent', undefined), harnesses),
        { harness: 'claude-agent' },
      );
      // The harness is gone or disabled (not offered): no global default.
      assert.equal(initialChoice(withDefault(d, { harness: 'removed' }), harnesses), undefined);
      assert.equal(initialChoice(withDefault(d, undefined), harnesses), undefined);
      // The harness defaults only, starred on purpose: the harness's default preset does not replace them.
      assert.deepEqual(initialChoice(withDefault(d, { harness: 'claude-agent' }), harnesses), {
        harness: 'claude-agent',
      });
    });

    test('parse: a preset that is given but is no id makes the reference invalid', () => {
      const warnings: string[] = [];
      const d = parseDesignations(
        {
          defaultPreset: { harness: 'codex', preset: '  ' },
          reviewPresets: [
            { harness: 'codex', preset: 3 },
            { harness: 'codex', preset: null },
            { harness: 'codex', preset: 'fast' },
          ],
        },
        (m) => warnings.push(m),
      );
      assert.equal(d.defaultPreset, undefined);
      assert.deepEqual(d.review, [{ harness: 'codex', preset: 'fast' }]);
      assert.equal(warnings.length, 3);
      // So a single malformed review preset never runs the harness defaults.
      assert.deepEqual(
        reviewTargets(
          parseDesignations({ reviewPresets: [{ harness: 'codex', preset: '' }] }),
          harnesses,
        ),
        [],
      );
    });

    test('harness default: only when the preset exists', () => {
      const d = parseDesignations({ harnessDefaultPresets: { codex: 'fast', x: 'y' } });
      assert.equal(harnessDefaultPreset(d, harnesses[1]), 'fast');
      assert.equal(harnessDefaultPreset(d, harnesses[0]), undefined);
      assert.equal(harnessDefaultPreset(d, undefined), undefined);
      assert.equal(
        harnessDefaultPreset(withHarnessDefault(d, 'codex', 'gone'), harnesses[1]),
        undefined,
      );
      // Inherited object keys are no harness ids.
      assert.equal(
        harnessDefaultPreset(d, { id: 'constructor', presets: [{ id: 'fast' }] }),
        undefined,
      );
    });

    test('review targets skip what cannot run, in the order set', () => {
      let d = parseDesignations({});
      d = withReview(d, { harness: 'codex', preset: 'fast' }, true);
      d = withReview(d, { harness: 'claude-agent' }, true);
      d = withReview(d, { harness: 'claude-agent', preset: 'gone' }, true);
      d = withReview(d, { harness: 'removed' }, true);
      assert.deepEqual(reviewTargets(d, harnesses), [
        { harness: 'codex', preset: 'fast' },
        { harness: 'claude-agent' },
      ]);
      assert.ok(isReview(d, { harness: 'claude-agent', preset: undefined }));
      d = withReview(d, { harness: 'codex', preset: 'fast' }, false);
      assert.equal(isReview(d, { harness: 'codex', preset: 'fast' }), false);
    });

    test('deleting a designated preset clears every designation of it', () => {
      let d = parseDesignations({
        defaultPreset: { harness: 'codex', preset: 'fast' },
        harnessDefaultPresets: { codex: 'fast', 'claude-agent': 'opus' },
        reviewPresets: [{ harness: 'codex', preset: 'fast' }, { harness: 'codex' }],
      });
      const { designations, cleared } = afterPresetRemoved(d, 'codex', 'fast');
      assert.equal(cleared.length, 3);
      assert.equal(designations.defaultPreset, undefined);
      assert.deepEqual(designations.harnessDefaults, { 'claude-agent': 'opus' });
      assert.deepEqual(designations.review, [{ harness: 'codex' }]);
      d = designations;
      assert.deepEqual(afterPresetRemoved(d, 'claude-agent', 'plan').cleared, []);
    });

    test('settings values; empty ones are removed', () => {
      const d = withDefault(parseDesignations({}), { harness: 'codex', preset: undefined });
      assert.ok(isDefault(d, { harness: 'codex' }));
      assert.deepEqual(designationSettings(d), {
        defaultPreset: { harness: 'codex' },
        harnessDefaultPresets: undefined,
        reviewPresets: undefined,
      });
    });
  });
});
