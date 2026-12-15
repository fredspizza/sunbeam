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
import { withoutUserPreset, withUserPreset } from '../../src/harness/presetSettings';
import { groupByModel, NO_MODEL_LABEL, presetModel } from '../../src/views/presetsPresentation';

const preset = (id: string, label: string, model?: string) => ({
  id,
  label,
  configOptions: model ? [{ configId: 'model', value: model }] : [],
});

suite('Manage Presets (#237)', () => {
  suite('grouping', () => {
    test('by model: no model first, then by display name; presets by label', () => {
      const groups = groupByModel({
        id: 'claude-agent',
        name: 'Claude Agent',
        presets: [
          preset('b', 'beta', 'sonnet'),
          preset('plain', 'Plain'),
          preset('a', 'Alpha', 'sonnet'),
          preset('o', 'Opus deep', 'opus'),
        ],
        model: {
          configId: 'model',
          choices: [
            { value: 'opus', name: 'Opus' },
            { value: 'sonnet', name: 'Sonnet' },
          ],
        },
      });
      assert.deepEqual(
        groups.map((g) => [g.model, g.label, g.presets.map((p) => p.id)]),
        [
          [undefined, NO_MODEL_LABEL, ['plain']],
          ['opus', 'Opus', ['o']],
          ['sonnet', 'Sonnet', ['a', 'b']],
        ],
      );
    });

    test('the probe’s model option id; raw values without a probe', () => {
      const p = { id: 'x', label: 'X', configOptions: [{ configId: 'llm', value: 'm1' }] };
      assert.equal(presetModel(p, 'llm'), 'm1');
      assert.equal(presetModel(p, undefined), undefined);
      assert.equal(presetModel(preset('y', 'Y', 'gpt'), undefined), 'gpt');
      const groups = groupByModel({ id: 'c', name: 'C', presets: [preset('y', 'Y', 'gpt')] });
      assert.deepEqual(
        groups.map((g) => g.label),
        ['gpt'],
      );
      // A boolean "model" value is no model.
      const odd = { id: 'z', label: 'Z', configOptions: [{ configId: 'model', value: true }] };
      assert.equal(presetModel(odd, undefined), undefined);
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
