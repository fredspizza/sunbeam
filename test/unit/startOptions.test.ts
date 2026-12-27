/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { buildHarnessDefinitions } from '../../src/harness/resolve';
import {
  hasRemoteControl,
  parseStartOptions,
  parseStartPresets,
  recordRemoteControl,
  resolveStartOptions,
  storedRemoteControl,
  type StartOptions,
  type StartPreset,
} from '../../src/harness/startOptions';
import { RecordPersistence } from '../../src/model/persistence';
import { LEGACY_MODE_OPTION_ID } from '../../src/model/config';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { DEFAULTS_PRESET, presetItems } from '../../src/views/newSessionPresentation';
import {
  MemoryLogger,
  MemorySink,
  NodeFileAccess,
  ScriptedBroker,
  waitFor,
} from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

suite('session start options (#28): settings and merging', () => {
  test('templates in start options are reported, field by field, and passed through', () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    const spec = parseStartOptions(
      {
        configOptions: { model: '${env:MODEL}', fast: true },
        meta: { claudeCode: { headers: { token: 'Bearer ${env:TOKEN}' } } },
        startupCommands: ['/login ${env:TOKEN}', { text: '/remote', rerunOnReconnect: true }],
      },
      'sunbeam.harnesses["claude"].startOptions',
      warn,
    );
    // The value is still passed through unchanged: this is a warning, not a behavior change.
    assert.deepEqual(spec, {
      configOptions: [
        { configId: 'model', value: '${env:MODEL}' },
        { configId: 'fast', value: true },
      ],
      meta: { claudeCode: { headers: { token: 'Bearer ${env:TOKEN}' } } },
      startupCommands: [
        { text: '/login ${env:TOKEN}', rerunOnReconnect: false },
        { text: '/remote', rerunOnReconnect: true },
      ],
    });
    assert.equal(warnings.length, 3);
    assert.match(
      warnings[0] ?? '',
      /sunbeam\.harnesses\["claude"\]\.startOptions\.configOptions\.model/,
    );
    // The same text for the harness defaults (here) and for presets.
    assert.match(warnings[0] ?? '', /not expanded in start options or presets/);
    assert.match(warnings[1] ?? '', /startOptions\.meta\.claudeCode\.headers\.token/);
    assert.match(warnings[2] ?? '', /startOptions\.startupCommands\[0\]/);
    for (const w of warnings) {
      assert.match(w, /not expanded/);
      // The warning names the field, never the value: no secret reaches the log.
      assert.doesNotMatch(w, /TOKEN/);
      assert.doesNotMatch(w, /MODEL/);
    }
    assert.match(warnings[0] ?? '', /harness "env" setting/);

    // A preset without templates warns about nothing; a template inside it names the preset.
    const quiet: string[] = [];
    parseStartPresets(
      [{ id: 'plain', configOptions: { model: 'sonnet' }, startupCommands: ['/remote-control'] }],
      'sunbeam.harnesses["claude"].presets',
      (m) => quiet.push(m),
    );
    assert.deepEqual(quiet, []);
    const presetWarnings: string[] = [];
    parseStartPresets(
      [{ id: 'leaky', startupCommands: [{ text: '/login ${env:TOKEN}', rerunOnReconnect: true }] }],
      'sunbeam.harnesses["claude"].presets',
      (m) => presetWarnings.push(m),
    );
    assert.equal(presetWarnings.length, 1);
    assert.match(presetWarnings[0] ?? '', /presets\[0\]\.startupCommands\[0\]/);
    assert.doesNotMatch(presetWarnings[0] ?? '', /TOKEN/);
  });

  test('a template warning names the startup command by its place in the settings', () => {
    const warnings: string[] = [];
    const spec = parseStartOptions(
      { startupCommands: ['', '/login ${env:TOKEN}', 7, { text: '/x ${env:TOKEN}' }] },
      'h',
      (m) => warnings.push(m),
    );
    assert.deepEqual(
      spec?.startupCommands.map((c) => c.text),
      ['/login ${env:TOKEN}', '/x ${env:TOKEN}'],
    );
    assert.deepEqual(
      warnings.map((w) => [w.split(':')[0], w.includes('not expanded')]),
      [
        ['h.startupCommands[0]', false],
        ['h.startupCommands[2]', false],
        ['h.startupCommands[1]', true],
        ['h.startupCommands[3]', true],
      ],
    );
  });

  test('template warnings can be told apart from invalid parts', () => {
    const invalid: string[] = [];
    const kept: string[] = [];
    parseStartPresets(
      [{ id: 'p', configOptions: { model: '${env:MODEL}', effort: 3 } }],
      'presets',
      (m) => invalid.push(m),
      (m) => kept.push(m),
    );
    assert.equal(invalid.length, 1);
    assert.match(invalid[0] ?? '', /^presets\[0\]\.configOptions\.effort: expected/);
    assert.equal(kept.length, 1);
    assert.match(kept[0] ?? '', /^presets\[0\]\.configOptions\.model: .*not expanded/);
  });

  test('parse: config options in order, meta, commands as strings or objects; invalid parts reported', () => {
    const warnings: string[] = [];
    const spec = parseStartOptions(
      {
        configOptions: { model: 'sonnet', fast: true, bad: 3 },
        meta: { claudeCode: { options: {} } },
        startupCommands: ['/a', { text: '/remote-control', rerunOnReconnect: true }, 5, { x: 1 }],
      },
      'h.startOptions',
      (m) => warnings.push(m),
    );
    assert.deepEqual(spec, {
      configOptions: [
        { configId: 'model', value: 'sonnet' },
        { configId: 'fast', value: true },
      ],
      meta: { claudeCode: { options: {} } },
      startupCommands: [
        { text: '/a', rerunOnReconnect: false },
        { text: '/remote-control', rerunOnReconnect: true },
      ],
    });
    assert.equal(warnings.length, 3);
    assert.match(warnings[0] ?? '', /h\.startOptions\.configOptions\.bad/);
    assert.equal(
      parseStartOptions(undefined, 'x', () => undefined),
      undefined,
    );
    assert.equal(
      parseStartOptions('nope', 'x', (m) => warnings.push(m)),
      undefined,
    );
    const presets = parseStartPresets(
      [{ id: 'p', startupCommands: ['/x'] }, { label: 'no id' }, { id: 'q', label: 'Q' }],
      'h.presets',
      (m) => warnings.push(m),
    );
    assert.deepEqual(
      presets.map((p) => [p.id, p.label, p.startupCommands.length]),
      [
        ['p', 'p', 1],
        ['q', 'Q', 0],
      ],
    );
    assert.match(warnings.at(-1) ?? '', /needs an "id"/);
  });

  test('resolve: preset over defaults (option keeps its place), meta deep-merged, commands appended', () => {
    const harness = {
      startDefaults: {
        configOptions: [
          { configId: 'model', value: 'opus' },
          { configId: 'effort', value: 'high' },
        ],
        meta: { claudeCode: { options: { a: 1, nested: { x: 1 } } } },
        startupCommands: [{ text: '/first', rerunOnReconnect: false }],
      },
      startPresets: [
        {
          id: 'p',
          label: 'P',
          configOptions: [
            { configId: 'mode', value: 'plan' },
            { configId: 'model', value: 'sonnet' },
          ],
          meta: { claudeCode: { options: { nested: { y: 2 } } } },
          startupCommands: [{ text: '/remote-control', rerunOnReconnect: true }],
        },
      ],
    };
    assert.deepEqual(resolveStartOptions(harness, 'p'), {
      configOptions: [
        { configId: 'model', value: 'sonnet' },
        { configId: 'effort', value: 'high' },
        { configId: 'mode', value: 'plan' },
      ],
      meta: { claudeCode: { options: { a: 1, nested: { x: 1, y: 2 } } } },
      startupCommands: [
        { text: '/first', rerunOnReconnect: false },
        { text: '/remote-control', rerunOnReconnect: true },
      ],
    });
    assert.deepEqual(resolveStartOptions(harness, 'gone'), harness.startDefaults);
    assert.deepEqual(resolveStartOptions({}, undefined), {
      configOptions: [],
      startupCommands: [],
    });
  });

  test('harness definitions: Claude Agent has a Remote Control command; settings presets replace by id', () => {
    const warnings: string[] = [];
    const defs = buildHarnessDefinitions(
      undefined,
      [
        {
          id: 'claude-agent',
          startOptions: { configOptions: { mode: 'default' } },
          presets: [{ id: 'plan', label: 'Plan', configOptions: { mode: 'plan' } }],
        },
        {
          id: 'codex',
          presets: [{ id: 'remote-control', label: 'Mine', startupCommands: ['/x'] }],
          remoteControlCommand: ' /rc ',
        },
        { id: 'antigravity', remoteControlCommand: 5 },
        { id: 'custom', command: 'agent', startOptions: { meta: 'bad' }, presets: {} },
      ],
      undefined,
      (m) => warnings.push(m),
    );
    const claude = defs.find((d) => d.id === 'claude-agent');
    assert.deepEqual(
      claude?.startPresets?.map((p) => p.id),
      ['plan'],
      '#222: no built-in Remote Control preset',
    );
    assert.equal(claude.remoteControlCommand, '/remote-control');
    assert.equal(defs.find((d) => d.id === 'codex')?.remoteControlCommand, '/rc', 'from settings');
    assert.deepEqual(claude.startDefaults?.configOptions, [{ configId: 'mode', value: 'default' }]);
    assert.equal(defs.find((d) => d.id === 'codex')?.startPresets?.[0]?.label, 'Mine');
    assert.deepEqual(defs.find((d) => d.id === 'custom')?.startPresets, []);
    assert.deepEqual(
      warnings.map((w) => /harnesses\["([\w-]+)"\]\.(\w+)/.exec(w)?.slice(1).join('.')),
      ['antigravity.remoteControlCommand', 'custom.startOptions', 'custom.presets'],
    );
    const off = buildHarnessDefinitions(
      undefined,
      [{ id: 'claude-agent', remoteControlCommand: '' }],
      undefined,
      () => undefined,
    );
    assert.equal(off.find((d) => d.id === 'claude-agent')?.remoteControlCommand, undefined);
  });

  test('#222 Remote Control: the checkbox adds or removes the command over the preset', () => {
    const harness = {
      id: 'claude-agent',
      remoteControlCommand: '/remote-control',
      startDefaults: {
        configOptions: [],
        startupCommands: [{ text: '/hello', rerunOnReconnect: false }],
      },
      startPresets: [
        {
          id: 'named',
          label: 'Named',
          configOptions: [],
          startupCommands: [
            { text: '/remote-control laptop', rerunOnReconnect: false },
            { text: '/after', rerunOnReconnect: false },
          ],
        },
      ],
    };
    const texts = (presetId: string | undefined, rc?: boolean) =>
      resolveStartOptions(harness, presetId, rc).startupCommands;
    assert.deepEqual(texts(undefined), [{ text: '/hello', rerunOnReconnect: false }]);
    assert.deepEqual(texts(undefined, true), [
      { text: '/hello', rerunOnReconnect: false },
      { text: '/remote-control', rerunOnReconnect: true },
    ]);
    // Ticked over a preset that has it: the preset's own form stays as it is (place, name, run once).
    const named = [
      { text: '/hello', rerunOnReconnect: false },
      { text: '/remote-control laptop', rerunOnReconnect: false },
      { text: '/after', rerunOnReconnect: false },
    ];
    assert.deepEqual(texts('named', true), named);
    assert.deepEqual(texts('named'), named);
    assert.deepEqual(texts('named', false), [
      { text: '/hello', rerunOnReconnect: false },
      { text: '/after', rerunOnReconnect: false },
    ]);
    // A session started with the former built-in preset keeps Remote Control; a preset of that id wins.
    assert.ok(hasRemoteControl(resolveStartOptions(harness, 'remote-control'), '/remote-control'));
    assert.ok(
      !hasRemoteControl(resolveStartOptions(harness, 'remote-control', false), '/remote-control'),
    );
    assert.ok(
      !hasRemoteControl(
        resolveStartOptions(
          {
            ...harness,
            startPresets: [
              { id: 'remote-control', label: 'Mine', configOptions: [], startupCommands: [] },
            ],
          },
          'remote-control',
        ),
        '/remote-control',
      ),
    );
    // Only Claude Agent had the former built-in preset: another harness's missing `remote-control` decides nothing.
    assert.ok(
      !hasRemoteControl(
        resolveStartOptions({ ...harness, id: 'custom' }, 'remote-control'),
        '/remote-control',
      ),
    );
    assert.equal(
      recordRemoteControl({ harnessId: 'custom', startPresetId: 'remote-control' }),
      undefined,
    );
    // A harness without the command ignores the checkbox.
    assert.deepEqual(resolveStartOptions({}, undefined, true).startupCommands, []);
    assert.equal(
      recordRemoteControl({ harnessId: 'claude-agent', startPresetId: 'remote-control' }),
      true,
    );
    assert.equal(
      recordRemoteControl({
        harnessId: 'claude-agent',
        startPresetId: 'remote-control',
        startRemoteControl: false,
      }),
      false,
    );
    assert.equal(
      recordRemoteControl({ harnessId: 'claude-agent', startPresetId: 'plan' }),
      undefined,
    );
    // A preset of the former id now exists (the user's own): it decides, as when the session starts.
    assert.equal(
      recordRemoteControl({ harnessId: 'claude-agent', startPresetId: 'remote-control' }, [
        { id: 'remote-control', label: 'Mine', configOptions: [], startupCommands: [] },
      ]),
      undefined,
    );
    // Stored records are untrusted: only a boolean is a choice.
    assert.equal(storedRemoteControl({ startRemoteControl: 'false' }), undefined);
    assert.equal(
      recordRemoteControl({ harnessId: 'claude-agent', startRemoteControl: 'false' }),
      undefined,
    );
    assert.equal(storedRemoteControl({ startRemoteControl: false }), false);
  });

  test('Start Options step: defaults first, then presets, with what each does', () => {
    const preset: StartPreset = {
      id: 'rc',
      label: 'Remote Control',
      description: 'from the app',
      configOptions: [],
      startupCommands: [{ text: '/remote-control', rerunOnReconnect: true }],
    };
    const items = presetItems(
      {
        startDefaults: {
          configOptions: [{ configId: 'mode', value: 'plan' }],
          startupCommands: [],
        },
        startPresets: [preset],
      },
      'rc',
    );
    assert.deepEqual(
      items.map((i) => [i.label, i.value, i.picked, i.description, i.detail]),
      [
        ['Defaults', DEFAULTS_PRESET, false, 'mode = plan', undefined],
        [
          'Remote Control',
          'rc',
          true,
          'from the app',
          'mode = plan + /remote-control (again on reconnect)',
        ],
      ],
    );
  });
});

// ---------------- against the mock agent ----------------

interface Rig {
  service: SessionService;
  store: SessionStore;
  sink: MemorySink;
  connections: AcpConnection[];
  kv: Map<string, unknown>;
}

/** The harness id is the mock scenario name; `options` are its start options for every preset id. */
function rig(
  options: (presetId: string | undefined, remoteControl?: boolean) => StartOptions,
  kv = new Map<string, unknown>(),
): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
  const sink = new MemorySink();
  const r: Rig = {
    store,
    sink,
    kv,
    connections: [],
    service: undefined as unknown as SessionService,
  };
  r.service = new SessionService({
    store,
    logger,
    records: new RecordPersistence(
      {
        get: (k) => kv.get(k),
        update: (k, v) => {
          kv.set(k, v);
          return Promise.resolve();
        },
      },
      1,
    ),
    startOptions: (_harnessId, presetId, remoteControl) => options(presetId, remoteControl),
    connections: {
      connect: async (harnessId, cwd, forSession) => {
        const c = await AcpConnection.start({
          harnessId,
          harnessName: harnessId,
          launch: mockLaunch(harnessId),
          processCwd: cwd,
          preferV2: harnessId.endsWith('-v2'),
          clientInfo: { name: 'test', title: 'Test', version: '0' },
          trafficLog: new TrafficLog(
            harnessId,
            1,
            () => sink,
            () => 'trace',
            forSession,
          ),
          files: new NodeFileAccess(),
          broker: () => tracking,
          logger,
        });
        r.connections.push(c);
        return c;
      },
    },
  });
  return r;
}

/** The JSON payload of the first client request `method` in the traffic log. */
function sentParams(sink: MemorySink, method: string): Record<string, unknown> | undefined {
  const log = sink.lines.join('\n');
  const at = log.search(new RegExp(`→ #\\d+ ${method.replace('/', '\\/')}\\b`));
  if (at < 0) return undefined;
  const start = log.indexOf('{', at);
  let depth = 0;
  for (let i = start; i < log.length; i++) {
    if (log[i] === '{') depth++;
    else if (log[i] === '}' && --depth === 0) {
      const message = JSON.parse(log.slice(start, i + 1)) as { params?: Record<string, unknown> };
      return message.params;
    }
  }
  return undefined;
}

function sent(sink: MemorySink, method: string): number {
  return sink.lines.filter((l) => new RegExp(`→ #\\d+ ${method}\\b`).test(l)).length;
}

function userMessages(store: SessionStore, id: string): string[] {
  return (store.get(id)?.transcript ?? []).flatMap((t) =>
    t.kind === 'message' && t.role === 'user' ? [t.text] : [],
  );
}

function current(store: SessionStore, id: string, option: string): unknown {
  return store.getSession(id)?.configOptions.find((o) => o.id === option)?.currentValue;
}

const META = { claudeCode: { options: { settings: { remoteControlAtStartup: true } } } };
const REMOTE: StartOptions = {
  configOptions: [
    { configId: 'model', value: 'sonnet' },
    { configId: 'fast', value: true },
    { configId: 'unknown', value: 'x' },
  ],
  meta: META,
  startupCommands: [
    { text: '/remote-control', rerunOnReconnect: true },
    { text: '/once', rerunOnReconnect: false },
  ],
};

suite('session start options (#28): against the mock agent', function () {
  this.timeout(30_000);
  let dir: string;
  const open: Rig[] = [];
  setup(
    async () =>
      (dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-start-')))),
  );
  teardown(async () => {
    for (const r of open.splice(0)) {
      await r.service.dispose();
      for (const c of r.connections) await c.shutdown();
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('v1 with initial configOptions: sent on session/new with _meta, applied by the agent', async () => {
    const r = rig(() => REMOTE);
    open.push(r);
    const node = await r.service.startSession('start-v1', dir, [], {}, { presetId: 'rc' });
    const params = sentParams(r.sink, 'session/new');
    assert.deepEqual(params?.['configOptions'], [
      { configId: 'model', value: 'sonnet' },
      { configId: 'fast', type: 'boolean', value: true },
      { configId: 'unknown', value: 'x' },
    ]);
    assert.deepEqual(params['_meta'], META);
    assert.equal(sent(r.sink, 'session/set_config_option'), 0, 'the agent applied them');
    assert.equal(current(r.store, node.id, 'model'), 'sonnet');
    assert.equal(current(r.store, node.id, 'fast'), true);
    assert.equal(r.store.getSession(node.id)?.record.startPresetId, 'rc');

    await r.service.runStartup(node.id, { initialPrompt: 'do it' });
    assert.deepEqual(userMessages(r.store, node.id), ['/remote-control', '/once', 'do it']);
    const agent = (r.store.get(node.id)?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' && t.role === 'agent' ? [t.text] : [],
    );
    assert.ok(agent.some((t) => t.includes('Remote Control connected')));
  });

  test('v1 without the capability: no configOptions on the wire, set one by one, unknown skipped', async () => {
    const r = rig(() => REMOTE);
    open.push(r);
    const node = await r.service.startSession('start-v1-plain', dir);
    const params = sentParams(r.sink, 'session/new');
    assert.equal(params?.['configOptions'], undefined);
    assert.deepEqual(params?.['_meta'], META);
    assert.equal(sent(r.sink, 'session/set_config_option'), 2, 'model and fast, not unknown');
    assert.equal(current(r.store, node.id, 'model'), 'sonnet');
    assert.equal(current(r.store, node.id, 'fast'), true);
  });

  test("New Session settings (#212): the chosen list replaces the preset's config, legacy mode after creation, kept on the record", async () => {
    const r = rig(() => REMOTE);
    open.push(r);
    const chosen = [
      { configId: 'fast', value: false },
      { configId: LEGACY_MODE_OPTION_ID, value: 'plan' },
    ];
    const node = await r.service.startSession(
      'start-v1-plain',
      dir,
      [],
      {},
      { presetId: 'rc', configOptions: chosen },
    );
    assert.equal(sent(r.sink, 'session/set_config_option'), 1, 'only fast');
    assert.equal(current(r.store, node.id, 'fast'), false, 'the form wins over the preset');
    assert.equal(
      current(r.store, node.id, 'model'),
      'opus',
      "the preset's model was left out by the form",
    );
    assert.deepEqual(
      sentParams(r.sink, 'session/new')?.['_meta'],
      META,
      "the preset's _meta stays",
    );
    assert.equal(sent(r.sink, 'session/set_mode'), 1);
    assert.equal(r.store.getSession(node.id)?.modes?.current, 'plan');
    assert.deepEqual(r.store.getSession(node.id)?.record.startConfigOptions, chosen);
  });

  test("New Session settings (#212): a chosen legacy mode replaces a preset's `mode`, never sent in session/new", async () => {
    const r = rig(() => ({
      configOptions: [
        { configId: 'model', value: 'sonnet' },
        { configId: 'mode', value: 'default' },
      ],
      startupCommands: [],
    }));
    open.push(r);
    // A list that kept the preset's `mode` next to the chosen legacy mode (records from before the form merged them).
    const node = await r.service.startSession(
      'start-v1',
      dir,
      [],
      {},
      {
        presetId: 'rc',
        configOptions: [
          { configId: 'model', value: 'sonnet' },
          { configId: 'mode', value: 'default' },
          { configId: LEGACY_MODE_OPTION_ID, value: 'plan' },
        ],
      },
    );
    assert.deepEqual(sentParams(r.sink, 'session/new')?.['configOptions'], [
      { configId: 'model', value: 'sonnet' },
    ]);
    assert.equal(sent(r.sink, 'session/set_mode'), 1, 'only the chosen mode');
    assert.equal(r.store.getSession(node.id)?.modes?.current, 'plan');
  });

  test('v2: entries carry type id / boolean', async () => {
    const r = rig(() => REMOTE);
    open.push(r);
    await r.service.startSession('start-v2', dir);
    assert.deepEqual(sentParams(r.sink, 'session/new')?.['configOptions'], [
      { configId: 'model', type: 'id', value: 'sonnet' },
      { configId: 'fast', type: 'boolean', value: true },
      { configId: 'unknown', type: 'id', value: 'x' },
    ]);
  });

  test('reconnect: _meta sent again on resume, only rerunOnReconnect commands run again', async () => {
    const kv = new Map<string, unknown>();
    const first = rig(() => REMOTE, kv);
    open.push(first);
    const node = await first.service.startSession('start-v1', dir, [], {}, { presetId: 'rc' });
    await first.service.runStartup(node.id);
    await first.service.dispose();
    for (const c of first.connections) await c.shutdown();
    open.splice(open.indexOf(first), 1);

    const second = rig(() => REMOTE, kv);
    open.push(second);
    await second.service.restore();
    assert.equal(await second.service.reconnect(node.id), 'resumed');
    assert.deepEqual(sentParams(second.sink, 'session/resume')?.['_meta'], META);
    assert.equal(sentParams(second.sink, 'session/resume')?.['configOptions'], undefined);
    await waitFor(
      () =>
        sent(second.sink, 'session/prompt') === 1 &&
        !second.store.getSession(node.id)?.promptInFlight,
      10_000,
      'the re-run command',
    );
    const prompt = sentParams(second.sink, 'session/prompt');
    assert.deepEqual(prompt?.['prompt'], [{ type: 'text', text: '/remote-control' }]);
  });

  test('#222 Remote Control checkbox: kept on the record, runs at start and again after a reconnect', async () => {
    const harness = { remoteControlCommand: '/remote-control' };
    const options = (presetId: string | undefined, rc?: boolean) =>
      resolveStartOptions(harness, presetId, rc);
    const kv = new Map<string, unknown>();
    const first = rig(options, kv);
    open.push(first);
    const node = await first.service.startSession('start-v1', dir, [], {}, { remoteControl: true });
    assert.equal(first.store.getSession(node.id)?.record.startRemoteControl, true);
    await first.service.runStartup(node.id, { initialPrompt: 'go' });
    assert.deepEqual(userMessages(first.store, node.id), ['/remote-control', 'go']);
    await first.service.dispose();
    for (const c of first.connections) await c.shutdown();
    open.splice(open.indexOf(first), 1);

    const second = rig(options, kv);
    open.push(second);
    await second.service.restore();
    assert.equal(await second.service.reconnect(node.id), 'resumed');
    await waitFor(
      () =>
        sent(second.sink, 'session/prompt') === 1 &&
        !second.store.getSession(node.id)?.promptInFlight,
      10_000,
      'the re-run command',
    );
    assert.deepEqual(sentParams(second.sink, 'session/prompt')?.['prompt'], [
      { type: 'text', text: '/remote-control' },
    ]);
  });
});
