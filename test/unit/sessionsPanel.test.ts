/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeConfigOptions } from '../../src/model/adapters/common';
import { getConfig } from '../../src/model/config';
import { type InternalEvent } from '../../src/model/events';
import { SessionStore } from '../../src/model/SessionStore';
import { type SessionRecord } from '../../src/model/types';
import { ClickRouter } from '../../src/views/ClickRouter';
import {
  configPickItems,
  fieldRows,
  formatCost,
  formatTokens,
  formatUsage,
  harnessName,
  otherSettings,
  sessionContextValue,
  sessionDescription,
  sessionTitle,
  sessionTooltipLines,
  statusIconFile,
  statusOf,
} from '../../src/views/sessionPresentation';
import { MemoryLogger } from '../support/fakes';

const logger = new MemoryLogger();

function record(id: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    harnessId: 'codex',
    cwd: `/work/${id}`,
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

function storeWith(...ids: string[]) {
  const store = new SessionStore({ logger, debounceMs: 1 });
  for (const id of ids) store.addSession(record(id), { connected: true, protocolVersion: 1 });
  return store;
}

const options = (raw: unknown[]) => normalizeConfigOptions(raw, logger);
const MODEL = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'opus',
  options: [
    { group: 'a', name: 'Anthropic', options: [{ value: 'opus', name: 'Opus' }] },
    { group: 'l', name: 'Local', options: [{ value: 'qwen', name: 'Qwen' }] },
  ],
};

suite('ClickRouter', () => {
  test('two clicks on the same row within the window are a double click', () => {
    let now = 1000;
    const router = new ClickRouter(
      () => 400,
      () => now,
    );
    assert.equal(router.click('a'), false, 'first click selects only');
    now += 399;
    assert.equal(router.click('a'), true, 'second click within 400 ms');
    now += 100;
    assert.equal(router.click('a'), false, 'a double click consumes the pair');
    now += 401;
    assert.equal(router.click('a'), false, 'too slow: a new first click');
    now += 400;
    assert.equal(router.click('a'), true, 'exactly at the limit still counts');
  });

  test('clicks on different rows never pair; the setting is read live', () => {
    let now = 0;
    let ms = 400;
    const router = new ClickRouter(
      () => ms,
      () => now,
    );
    router.click('a');
    now += 50;
    assert.equal(router.click('b'), false);
    now += 50;
    assert.equal(router.click('a'), false, 'b reset the pending click');
    ms = 100;
    now += 150;
    assert.equal(router.click('a'), false, 'shorter window applies immediately');
  });
});

suite('session presentation', () => {
  test('status icons follow the §6.4 table', () => {
    const store = storeWith('s');
    const s = store.getSession('s')!;
    const icon = () => statusOf(store, s).icon;
    assert.equal(icon(), 'circle-outline', 'idle, nothing to see');
    store.setPromptInFlight('s', true);
    assert.equal(icon(), 'loading~spin');
    store.addPending({
      key: 'k',
      sessionId: 's',
      kind: 'permission',
      title: 't',
      createdAt: '',
    });
    assert.equal(icon(), 'question');
    store.removePending('k');
    store.setPromptInFlight('s', false);
    store.recordTurnEnd('s', 'end_turn');
    assert.equal(icon(), 'pass-filled', 'unseen result');
    assert.equal(statusOf(store, s).color, 'charts.green');
    store.markViewed('s');
    assert.equal(icon(), 'circle-outline', 'seen');
    store.recordTurnEnd('s', 'refusal');
    assert.equal(icon(), 'error');
    store.recordTurnEnd('s', 'cancelled');
    assert.equal(icon(), 'circle-slash');
    store.updateRecord('s', { archived: true });
    assert.equal(icon(), 'archive');
    store.setIssue('s', { kind: 'reconnecting' });
    assert.equal(statusOf(store, s).icon, 'sync~spin');
    store.setIssue('s', undefined);
    store.setConnected('s', false);
    assert.equal(
      icon(),
      'archive',
      'archiving closes the session: archived wins over disconnected',
    );
    store.updateRecord('s', { archived: false });
    assert.equal(icon(), 'debug-disconnect');
    assert.equal(statusOf(store, s).label, 'Disconnected');
  });

  test("a parent shows a child's requires_action and running (aggregate state)", () => {
    const store = storeWith('p');
    const sub: InternalEvent = {
      type: 'SubagentUpsert',
      childId: 'c',
      patch: { state: { state: 'running' } },
    };
    store.apply('p', [sub]);
    const parent = store.getSession('p')!;
    assert.equal(statusOf(store, parent).icon, 'loading~spin');
    assert.match(statusOf(store, parent).label, /subagent is running/);
    store.addPending({ key: 'k', sessionId: 'c', kind: 'permission', title: 't', createdAt: '' });
    assert.equal(statusOf(store, parent).icon, 'question');
    assert.match(statusOf(store, parent).label, /subagent needs your input/);
    const child = store.get('c')!;
    store.removePending('k');
    store.apply('p', [{ type: 'SubagentUpsert', childId: 'c', patch: { state: null } }]);
    assert.equal(statusOf(store, child).icon, 'ellipsis', 'subagent without a state');
  });

  test('title fallback chain, harness name, description with model and archived', () => {
    const store = storeWith('s');
    const s = store.getSession('s')!;
    assert.equal(sessionTitle(s), 's', 'basename of cwd');
    store.apply('s', [{ type: 'TitleChanged', title: 'Agent title' }]);
    assert.equal(sessionTitle(s), 'Agent title');
    store.updateRecord('s', { titleOverride: 'Mine' });
    assert.equal(sessionTitle(s), 'Mine');
    // #34: a title fixed at creation / import; the agent's title is never used, not even after clearing it.
    store.updateRecord('s', { fixedTitle: true });
    store.apply('s', [{ type: 'TitleChanged', title: 'Continue session' }]);
    assert.equal(sessionTitle(s), 'Mine', 'the agent does not replace it');
    store.updateRecord('s', { titleOverride: undefined });
    assert.equal(sessionTitle(s), 's', 'cleared: the folder name, not the agent title');

    assert.equal(harnessName(s, 'Codex'), 'Codex', 'definition name without agentInfo');
    s.agentInfo = { name: 'codex-acp', title: 'Codex CLI' };
    assert.equal(harnessName(s, 'Codex'), 'Codex CLI');
    assert.equal(sessionDescription(s, 'Codex CLI'), 'Codex CLI', 'unknown model omitted');
    store.apply('s', [{ type: 'ConfigOptionsReplaced', options: options([MODEL]) }]);
    store.updateRecord('s', { archived: true });
    assert.equal(sessionDescription(s, 'Codex CLI'), 'archived · Codex CLI · Opus (Anthropic)');
  });

  test('speed tag (#88): the faster value on the row, nothing when off or slowest', () => {
    const store = storeWith('s');
    const s = store.getSession('s')!;
    const speed = (option: Record<string, unknown>) => {
      store.apply('s', [
        {
          type: 'ConfigOptionsReplaced',
          options: options([MODEL, { name: 'Speed', category: 'speed', ...option }]),
        },
      ]);
    };
    store.apply('s', [{ type: 'ConfigOptionsReplaced', options: options([MODEL]) }]);
    assert.equal(sessionDescription(s, 'Codex'), 'Codex · Opus (Anthropic)', 'no speed option');
    const codex = (currentValue: string) => {
      speed({
        id: 'fast-mode',
        type: 'select',
        currentValue,
        options: [
          { value: 'off', name: 'Off' },
          { value: 'fast', name: 'Fast' },
          { value: 'ultrafast', name: 'Ultrafast' },
        ],
      });
    };
    codex('off');
    assert.equal(sessionDescription(s, 'Codex'), 'Codex · Opus (Anthropic)', 'off');
    codex('ultrafast');
    assert.equal(sessionDescription(s, 'Codex'), 'Codex · Opus (Anthropic) · Ultrafast');
    speed({
      id: 'tier',
      type: 'select',
      currentValue: 'standard',
      options: [
        { value: 'standard', name: 'Standard' },
        { value: 'priority', name: 'Priority' },
      ],
    });
    assert.equal(sessionDescription(s, 'Codex'), 'Codex · Opus (Anthropic)', 'the slowest choice');
    const onOff = (currentValue: string) => {
      speed({
        id: 'fast',
        type: 'select',
        currentValue,
        options: [
          { value: 'off', name: 'Off' },
          { value: 'on', name: 'On' },
        ],
      });
    };
    onOff('off');
    assert.equal(sessionDescription(s, 'Claude'), 'Claude · Opus (Anthropic)', 'select off');
    onOff('on');
    assert.equal(sessionDescription(s, 'Claude'), 'Claude · Opus (Anthropic) · Fast', 'select on');
    speed({ id: 'fast', type: 'boolean', currentValue: false });
    assert.equal(sessionDescription(s, 'Claude'), 'Claude · Opus (Anthropic)', 'boolean off');
    speed({ id: 'fast', type: 'boolean', currentValue: true });
    assert.equal(sessionDescription(s, 'Claude'), 'Claude · Opus (Anthropic) · Fast', 'boolean on');
  });

  test('stored records from before #102 with `pinned: true` load and show no pin', () => {
    const store = new SessionStore({ logger, debounceMs: 1 });
    // Older versions persisted `pinned`; records are read as untrusted data and the field is ignored.
    const legacy = { ...record('old'), pinned: true } as SessionRecord;
    store.addSession(legacy, { connected: true, protocolVersion: 1 });
    const s = store.getSession('old')!;
    assert.equal(sessionDescription(s, 'Codex'), 'Codex');
    assert.equal(sessionContextValue(store, s), 'sunbeam.session unarchived connected');
    assert.ok(
      sessionTooltipLines(store, s, 'Codex', 'en-US').every(([k]) => !/pinned/i.test(k)),
      'no "Pinned" tooltip line',
    );
  });

  test('token, cost and usage formatting', () => {
    assert.equal(formatTokens(950), '950');
    assert.equal(formatTokens(53_000), '53k');
    assert.equal(formatTokens(200_000), '200k');
    assert.equal(formatTokens(1_000_000), '1M');
    assert.equal(formatTokens(1_500_000), '1.5M');
    assert.equal(formatCost({ amount: 0.045, currency: 'USD' }, 'en-US'), '$0.045');
    assert.equal(formatCost({ amount: 12.5, currency: 'EUR' }, 'en-US'), '€12.50');
    assert.equal(formatCost({ amount: 3, currency: 'credits' }, 'en-US'), '3 credits');
    assert.equal(
      formatUsage(
        { used: 53_000, size: 200_000, cost: { amount: 0.045, currency: 'USD' } },
        'en-US',
      ),
      '53k / 200k (27%) · $0.045',
    );
    assert.equal(formatUsage({ used: 53_000, size: 200_000 }, 'en-US'), '53k / 200k (27%) · —');
  });

  test('field rows (#36, #98): order, icons, model with effort, legacy mode, context, other', () => {
    const store = storeWith('s');
    const s = store.getSession('s')!;
    const fields = () => fieldRows(s, 'en-US').map((r) => r.field);
    assert.deepEqual(fields(), ['cwd'], 'no Session ID row');
    store.apply('s', [
      {
        type: 'ModesReplaced',
        modes: { current: 'plan', available: [{ id: 'plan', name: 'Plan' }] },
      },
      {
        type: 'ConfigOptionsReplaced',
        options: options([
          { id: 'fast', name: 'Fast', category: 'speed', type: 'boolean', currentValue: true },
          {
            id: 'effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'high', name: 'High' },
            ],
          },
          MODEL,
          {
            id: 'x',
            name: 'X',
            category: 'collaboration_mode',
            type: 'boolean',
            currentValue: false,
          },
        ]),
      },
      { type: 'UsageChanged', used: 1000, size: 10_000, cost: null },
    ]);
    assert.deepEqual(
      fields(),
      ['cwd', 'model', 'mode', 'usage', 'other'],
      'no Speed / Model Config / Thought Level rows',
    );
    const rows = fieldRows(s, 'en-US');
    const row = (f: string) => rows.find((r) => r.field === f);
    assert.deepEqual(
      rows.map((r) => [r.icon, r.label]),
      [
        ['folder', s.record.cwd],
        ['hubot', 'Opus (Default)'],
        ['play', 'Plan'],
        ['pie-chart', '1k / 10k (10%) · —'],
        ['settings-gear', 'Other Settings'],
      ],
    );
    assert.equal(row('model')?.contextValue, 'sunbeam.field.model effort');
    assert.match(row('model')?.tooltip ?? '', /^Model: Opus[\s\S]*\nEffort: Default$/);
    assert.equal(
      sessionDescription(s, 'Mock'),
      'Mock · Opus (Default) · Fast',
      'effort and speed (#88) in the row too',
    );
    assert.deepEqual(
      otherSettings(s).map((o) => o.option.name),
      ['Fast', 'X'],
      'Speed moves under Other Settings, still changeable',
    );
    assert.equal(row('other')?.description, '2');
    const tooltip = sessionTooltipLines(store, s, 'Mock', 'en-US');
    assert.deepEqual(tooltip[1], ['Session ID', 's'], 'the ID stays in the tooltip');
    // Delegate and temporary sessions (#203): read-only rows, no Change Effort….
    assert.deepEqual(
      fieldRows(s, 'en-US', undefined, true).map((r) => r.contextValue),
      [
        'sunbeam.readOnlyField.cwd',
        'sunbeam.readOnlyField.model',
        'sunbeam.readOnlyField.mode',
        'sunbeam.readOnlyField.usage',
        'sunbeam.readOnlyField.other',
      ],
    );
  });

  test('subagent field rows (#103): own settings, inherited cwd, read-only', () => {
    const store = storeWith('p');
    store.apply('p', [
      { type: 'SubagentUpsert', childId: 'c', patch: { title: 'Child' } },
      { type: 'ConfigOptionsReplaced', options: options([MODEL]) },
    ]);
    const child = store.get('c')!;
    assert.equal(child.kind, 'subagent');
    store.apply('c', [
      { type: 'ConfigOptionsReplaced', options: options([MODEL]) },
      { type: 'UsageChanged', used: 2000, size: 10_000, cost: null },
    ]);
    const rows = fieldRows(child, 'en-US', {
      cwd: '/work/p',
      additionalDirectories: ['/extra'],
    });
    assert.deepEqual(
      rows.map((r) => [r.field, r.label, r.contextValue]),
      [
        ['cwd', '/work/p', 'sunbeam.readOnlyField.cwd'],
        ['model', 'Opus (Anthropic)', 'sunbeam.readOnlyField.model'],
        ['usage', '2k / 10k (20%) · —', 'sunbeam.readOnlyField.usage'],
      ],
      'read-only context values (no sunbeam.field.*), so no Change… menus',
    );
    assert.match(rows[0]?.tooltip ?? '', /\n\/extra$/, 'inherited additional directories');
    store.apply('p', [{ type: 'SubagentUpsert', childId: 'd', patch: {} }]);
    assert.deepEqual(fieldRows(store.get('d')!, 'en-US'), [], 'nothing reported or inherited');
  });

  test("model row (#36): a 'default' choice shows the model it runs", () => {
    const store = storeWith('s');
    const s = store.getSession('s')!;
    const model = (description: string | undefined) => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default (recommended)', description },
        { value: 'sonnet', name: 'Sonnet' },
      ],
    });
    store.apply('s', [{ type: 'ConfigOptionsReplaced', options: options([model('Opus 5.5')]) }]);
    const row = () => fieldRows(s, 'en-US').find((r) => r.field === 'model')!;
    assert.equal(row().label, 'Opus 5.5');
    assert.equal(row().contextValue, 'sunbeam.field.model', 'no effort option, no Change Effort…');
    assert.match(row().tooltip, /^Model: Opus 5\.5 \(Default \(recommended\)\)/);
    assert.equal(sessionDescription(s, 'Claude'), 'Claude · Opus 5.5', 'collapsed row too');

    const prose = 'Use the default model for your account, which may change over time';
    store.apply('s', [{ type: 'ConfigOptionsReplaced', options: options([model(prose)]) }]);
    assert.equal(row().label, 'Default (recommended)', 'prose is not a model name');
    store.apply('s', [{ type: 'ConfigOptionsReplaced', options: options([model(undefined)]) }]);
    assert.equal(row().label, 'Default (recommended)');
  });

  test('QuickPick items: groups as separators, current marked; booleans On/Off', () => {
    const store = storeWith('s');
    store.apply('s', [{ type: 'ConfigOptionsReplaced', options: options([MODEL]) }]);
    const view = getConfig(store.get('s')!, 'model')!;
    assert.deepEqual(
      configPickItems(view).map((i) => [i.separator ? '—' : '', i.label, i.value, i.description]),
      [
        ['—', 'Anthropic', undefined, undefined],
        ['', 'Opus', 'opus', 'current'],
        ['—', 'Local', undefined, undefined],
        ['', 'Qwen', 'qwen', undefined],
      ],
    );
    store.apply('s', [
      {
        type: 'ConfigOptionsReplaced',
        options: options([
          { id: 'f', name: 'Fast', category: 'speed', type: 'boolean', currentValue: false },
        ]),
      },
    ]);
    const bool = configPickItems(getConfig(store.get('s')!, 'speed')!);
    assert.deepEqual(
      bool.map((i) => [i.label, i.value, i.description]),
      [
        ['On', true, undefined],
        ['Off', false, 'current'],
      ],
    );
  });

  test('context value tokens drive the menus', () => {
    const store = storeWith('s');
    const s = store.getSession('s')!;
    assert.equal(sessionContextValue(store, s), 'sunbeam.session unarchived connected');
    s.capabilities = { close: true, delete: true };
    store.setPromptInFlight('s', true);
    assert.equal(
      sessionContextValue(store, s),
      'sunbeam.session active unarchived connected deletable',
    );
    store.setConnected('s', false);
    assert.doesNotMatch(sessionContextValue(store, s), /\b(connected|deletable|active)\b/);
  });
});

suite('status icon files (#54)', () => {
  // out/test/unit → repository root.
  const root = path.resolve(__dirname, '../../..');
  /** Every icon/color pair `statusOf` returns, with VS Code's default light/dark value of the color. */
  const PAIRS: [string, string, string, string][] = [
    ['sync~spin', 'charts.blue', '#1A85FF', '#3794FF'],
    ['loading~spin', 'charts.blue', '#1A85FF', '#3794FF'],
    ['question', 'charts.yellow', '#BF8803', '#CCA700'],
    ['pass-filled', 'charts.green', '#388A34', '#89D185'],
    ['error', 'errorForeground', '#A1260D', '#F85149'],
    ['circle-slash', 'descriptionForeground', '#717171', '#CCCCCCB3'],
    ['circle-outline', 'descriptionForeground', '#717171', '#CCCCCCB3'],
    ['archive', 'disabledForeground', '#61616180', '#CCCCCC80'],
    ['debug-disconnect', 'disabledForeground', '#61616180', '#CCCCCC80'],
    ['ellipsis', 'disabledForeground', '#61616180', '#CCCCCC80'],
  ];

  test('each status has a light and a dark SVG in its color; spinning icons rotate', () => {
    for (const [icon, color, light, dark] of PAIRS) {
      const files = statusIconFile({ icon, color });
      for (const [file, fill] of [
        [files.light, light],
        [files.dark, dark],
      ] as const) {
        const svg = readFileSync(path.join(root, file), 'utf8');
        assert.match(svg, new RegExp(`^<svg [^>]*fill="${fill}"`), `${file} is filled ${fill}`);
        assert.doesNotMatch(svg, /currentColor/, `${file} has no theme-dependent color`);
        assert.equal(
          svg.includes('<animateTransform'),
          icon.endsWith('~spin'),
          `${file} spins only for ~spin icons`,
        );
      }
    }
  });

  test('file names keep the codicon id first', () => {
    assert.deepEqual(statusIconFile({ icon: 'loading~spin', color: 'charts.blue' }), {
      light: 'media/status/loading.charts.blue.light.svg',
      dark: 'media/status/loading.charts.blue.dark.svg',
    });
  });
});
