/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  presetIdFromLabel,
  presetToRaw,
  userPresets,
  withUserPreset,
} from '../../src/harness/presetSettings';
import { parseStartPresets } from '../../src/harness/startOptions';

suite('start presets in user settings (#222)', () => {
  test('ids from labels', () => {
    assert.equal(presetIdFromLabel('Opus, high effort'), 'opus-high-effort');
    assert.equal(presetIdFromLabel('  Café  Plan '), 'cafe-plan');
    assert.equal(presetIdFromLabel('v1.2_fast'), 'v1.2_fast');
    assert.equal(presetIdFromLabel('***'), 'start-option');
    assert.equal(presetIdFromLabel('x'.repeat(80)).length, 64);
    // Unique against the ids in use: labels without Latin letters or digits no longer collide.
    assert.equal(presetIdFromLabel('計画', new Set(['start-option'])), 'start-option-2');
    assert.equal(presetIdFromLabel('Plan', new Set(['plan', 'plan-2', 'other'])), 'plan-3');
    const long = presetIdFromLabel('y'.repeat(80), new Set(['y'.repeat(64)]));
    assert.equal(long, `${'y'.repeat(62)}-2`);
  });

  test('the raw form reads back as the same preset', () => {
    const spec = {
      configOptions: [
        { configId: 'model', value: 'opus' },
        { configId: 'fast', value: true },
      ],
      meta: { a: { b: 1 } },
      startupCommands: [
        { text: '/hello', rerunOnReconnect: false },
        { text: '/remote-control', rerunOnReconnect: true },
      ],
    };
    const raw = presetToRaw('mine', 'Mine', 'desc', spec);
    assert.deepEqual(raw, {
      id: 'mine',
      label: 'Mine',
      description: 'desc',
      configOptions: { model: 'opus', fast: true },
      meta: { a: { b: 1 } },
      startupCommands: ['/hello', { text: '/remote-control', rerunOnReconnect: true }],
    });
    const warnings: string[] = [];
    assert.deepEqual(
      parseStartPresets([raw], 'p', (w) => warnings.push(w)),
      [{ id: 'mine', label: 'Mine', description: 'desc', ...spec }],
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(presetToRaw('e', 'E', undefined, { configOptions: [], startupCommands: [] }), {
      id: 'e',
      label: 'E',
    });
  });

  test('put into the harness entry: added, replaced by id, entry created; duplicates refused', () => {
    const preset = { id: 'p', label: 'P' };
    const other = { id: 'codex', command: 'x' };
    assert.deepEqual(withUserPreset([other], 'claude-agent', preset), [
      other,
      { id: 'claude-agent', presets: [preset] },
    ]);
    const list = [
      { id: 'claude-agent', env: { A: '1' }, presets: [{ id: 'p', label: 'Old' }, { id: 'q' }] },
    ];
    assert.deepEqual(withUserPreset(list, 'claude-agent', preset), [
      { id: 'claude-agent', env: { A: '1' }, presets: [preset, { id: 'q' }] },
    ]);
    assert.equal(list[0]?.presets[0]?.label, 'Old', 'the input is not changed');
    assert.deepEqual(
      userPresets(list, 'claude-agent').map((p) => p['id']),
      ['p', 'q'],
    );
    assert.deepEqual(userPresets(list, 'codex'), []);
    assert.match(
      withUserPreset([{ id: 'a' }, { id: 'a' }], 'a', preset) as string,
      /2 entries for the harness "a"/,
    );
    assert.match(withUserPreset([{ id: 'a', presets: {} }], 'a', preset) as string, /not a list/);
    assert.match(
      withUserPreset([{ id: 'a', presets: [{ id: 'p' }, { id: 'p' }] }], 'a', preset) as string,
      /2 presets with the id "p"/,
    );
  });
});

suite('presetToRaw: MCP servers (#159)', () => {
  test('a Custom list is written; Default writes nothing', () => {
    const spec = { configOptions: [], startupCommands: [] };
    assert.deepEqual(presetToRaw('p', 'P', undefined, { ...spec, mcpServers: ['a', 'b'] }), {
      id: 'p',
      label: 'P',
      mcpServers: ['a', 'b'],
    });
    assert.deepEqual(
      presetToRaw('p', 'P', undefined, { ...spec, mcpServers: [] })['mcpServers'],
      [],
    );
    assert.equal('mcpServers' in presetToRaw('p', 'P', undefined, spec), false);
  });
});
