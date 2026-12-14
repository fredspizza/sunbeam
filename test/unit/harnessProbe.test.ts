import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { LEGACY_MODE_OPTION_ID, recordStartConfig } from '../../src/model/config';
import { ProbeInteractionBroker } from '../../src/acp/ProbeInteractionBroker';
import { type SessionRecord } from '../../src/model/types';
import {
  type HarnessProbeResult,
  HarnessProbes,
  optionsForModel,
  PROBE_CACHE_KEY,
  withDefaultValues,
} from '../../src/model/harnessProbe';
import { type ConfigOption } from '../../src/model/types';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { SessionStore } from '../../src/model/SessionStore';
import { chosenOptions, settingsFields } from '../../src/views/newSession/settingsFields';
import {
  MemoryLogger,
  MemorySink,
  NodeFileAccess,
  ScriptedBroker,
  waitFor,
} from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

interface ProbeRig {
  probes: HarnessProbes;
  kv: Map<string, unknown>;
  sink: MemorySink;
  connections: AcpConnection[];
  connects: number;
  /** Harness ids in the order their connects were called. */
  connected: string[];
  fingerprint: { value: string };
}

function probeRig(
  dir: string,
  scenarios: Record<string, string>,
  options: {
    cached?: unknown;
    timeoutMs?: number;
    connectDelayMs?: number;
    concurrency?: number;
    /** The mock agent writes its PID here. */
    pidFile?: string;
    afterClose?: (harnessId: string, sessionId: string) => Promise<void>;
  } = {},
): ProbeRig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 5 });
  const inner = new ScriptedBroker();
  const broker = new TrackingBroker(store, inner);
  const kv = new Map<string, unknown>();
  if (options.cached !== undefined) kv.set(PROBE_CACHE_KEY, options.cached);
  const sink = new MemorySink();
  const fingerprint = { value: 'v1' };
  const r: ProbeRig = {
    kv,
    sink,
    connections: [],
    connects: 0,
    connected: [],
    fingerprint,
    probes: undefined as unknown as HarnessProbes,
  };
  r.probes = new HarnessProbes({
    cache: {
      get: (k) => kv.get(k),
      update: (k, v) => {
        kv.set(k, v);
        return Promise.resolve();
      },
    },
    logger,
    cwd: () => dir,
    fingerprint: () => fingerprint.value,
    timeoutMs: options.timeoutMs,
    concurrency: options.concurrency,
    afterClose: options.afterClose,
    connections: {
      // Like `ConnectionManager.connect`: the launch's fingerprint first, then the (slow) launch, cancellable.
      connect: async (harnessId, cwd, _forSession, _variant, opts) => {
        assert.equal(opts?.probe, true, 'probes connect as probes (no sign-in prompt)');
        r.connects++;
        r.connected.push(harnessId);
        opts.onLaunch?.(fingerprint.value);
        if (options.connectDelayMs)
          await new Promise((res) => setTimeout(res, options.connectDelayMs));
        if (opts.signal?.aborted) throw new Error('Connection cancelled');
        const scenario = scenarios[harnessId];
        if (!scenario) throw new Error(`Unknown harness "${harnessId}"`);
        const launch = mockLaunch(scenario);
        const c = await AcpConnection.start({
          harnessId,
          harnessName: 'Mock',
          signal: opts.signal,
          launch: options.pidFile
            ? { ...launch, env: { ...launch.env, MOCK_AGENT_PID_FILE: options.pidFile } }
            : launch,
          processCwd: cwd,
          preferV2: false,
          clientInfo: { name: 'test', title: 'Test', version: '0' },
          trafficLog: new TrafficLog(
            'Mock',
            1,
            () => sink,
            () => 'info',
          ),
          files: new NodeFileAccess(),
          broker: () => broker,
          logger,
        });
        r.connections.push(c);
        return c;
      },
    },
  });
  return r;
}

suite('Harness probes (#212)', function () {
  this.timeout(20_000);
  let dir: string;
  let rig: ProbeRig | undefined;

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-probe-')));
  });

  teardown(async () => {
    rig?.probes.dispose();
    for (const c of rig?.connections ?? []) c.dispose();
    rig = undefined;
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('switches through every model, records options per model, closes the session and ends the agent', async () => {
    rig = probeRig(dir, { mock: 'probe-models' });
    const changes: string[] = [];
    rig.probes.onDidChange((id) => changes.push(id));
    await rig.probes.sync(['mock']);
    const { result, running, error } = rig.probes.get('mock');
    assert.equal(running, false);
    assert.equal(error, undefined);
    assert.ok(result);
    assert.deepEqual(result.agentInfo, {
      name: 'mock-agent',
      title: 'Mock Agent',
      version: '2.1.0',
    });
    assert.deepEqual(
      result.options.map((o) => o.id),
      ['model', 'effort', 'mode', 'fast'],
    );
    assert.deepEqual(Object.keys(result.byModel ?? {}).sort(), ['default', 'haiku', 'sonnet']);
    const effort = (model: string) =>
      result.byModel?.[model]?.find((o) => o.id === 'effort')?.choices.map((c) => c.value);
    assert.deepEqual(effort('default'), ['max', 'high', 'low']);
    assert.deepEqual(effort('sonnet'), ['high', 'low']);
    assert.equal(effort('haiku'), undefined, 'Haiku has no effort');
    assert.ok(
      rig.sink.lines.some((l) => l.includes('session/close')),
      'the probe session is closed',
    );
    assert.equal(rig.connections[0]?.isConnected, false, 'the agent process ended');
    assert.deepEqual(changes, ['mock', 'mock'], 'started, finished');
    const cached = rig.kv.get(PROBE_CACHE_KEY) as Record<string, HarnessProbeResult>;
    assert.equal(cached['mock']?.byModel?.['sonnet']?.length, 4, 'cached');
  });

  test('cached results show until a new probe succeeds; a failure keeps them and is reported', async () => {
    const cachedResult: HarnessProbeResult = {
      harnessId: 'gone',
      probedAt: '2026-12-01T00:00:00.000Z',
      protocolVersion: 1,
      options: [],
    };
    rig = probeRig(dir, {}, { cached: { gone: cachedResult, broken: { harnessId: 'other' } } });
    assert.deepEqual(rig.probes.get('gone').result, cachedResult, 'from the cache');
    assert.equal(rig.probes.get('broken').result, undefined, 'malformed entries are dropped');
    await rig.probes.probe('gone');
    assert.deepEqual(rig.probes.get('gone').result, cachedResult, 'kept after a failure');
    assert.match(rig.probes.get('gone').error ?? '', /Unknown harness/);
    await rig.probes.sync([]);
    assert.equal(rig.probes.get('gone').result, undefined, 'a removed harness is forgotten');
  });

  test('an agent that needs sign-in fails quietly (no prompt)', async () => {
    rig = probeRig(dir, { auth: 'auth' });
    await rig.probes.sync(['auth']);
    assert.equal(rig.probes.get('auth').result, undefined);
    assert.ok(rig.probes.get('auth').error);
  });

  test('sync probes again only when the launch changed; a probe asked for while one runs runs once more', async () => {
    rig = probeRig(dir, { mock: 'basic-v1' }, { connectDelayMs: 50 });
    await rig.probes.sync(['mock']);
    assert.equal(rig.connects, 1);
    await rig.probes.sync(['mock']);
    assert.equal(rig.connects, 1, 'unchanged launch: no new probe');
    rig.fingerprint.value = 'v2';
    await rig.probes.sync(['mock']);
    assert.equal(rig.connects, 2, 'changed launch: probed again');
    const first = rig.probes.probe('mock');
    void rig.probes.probe('mock');
    await first;
    assert.equal(rig.connects, 4, 'Retry while running: once more after it');
    const running = rig.probes.probe('mock');
    void rig.probes.sync(['mock']);
    await running;
    assert.equal(rig.connects, 5, 'sync while running, launch unchanged: no second probe');
  });

  test('a probe that times out before its agent is launched launches nothing', async () => {
    rig = probeRig(dir, { mock: 'basic-v1' }, { timeoutMs: 20, connectDelayMs: 100 });
    await rig.probes.probe('mock');
    assert.match(rig.probes.get('mock').error ?? '', /no answer within/);
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(rig.connections.length, 0, 'the cancelled launch never started an agent');
    assert.ok(!rig.sink.lines.some((l) => l.includes('session/new')), 'nothing sent');
  });

  test('an agent that hangs in initialize is killed on timeout', async () => {
    const pidFile = path.join(dir, 'agent.pid');
    rig = probeRig(dir, { hang: 'init-hangs' }, { timeoutMs: 1500, pidFile });
    await rig.probes.probe('hang');
    assert.match(rig.probes.get('hang').error ?? '', /no answer within/);
    const pid = Number(await fs.readFile(pidFile, 'utf8'));
    assert.ok(pid > 0, 'the agent was spawned');
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(() => !alive(), 5000, 'the initializing agent process ended');
  });

  test('disabling a harness: queued probes never launch, running ones record nothing', async () => {
    rig = probeRig(
      dir,
      { a: 'basic-v1', b: 'basic-v1', c: 'basic-v1' },
      { concurrency: 1, connectDelayMs: 150 },
    );
    const all = rig.probes.sync(['a', 'b', 'c']);
    await waitFor(() => rig!.connects === 1, 2000, 'a is launching');
    await rig.probes.sync(['c']);
    await all;
    assert.deepEqual(rig.connected, ['a', 'c'], 'b, queued and then disabled, never launched');
    assert.equal(rig.probes.get('a').result, undefined, 'a was disabled while it ran');
    assert.equal(rig.probes.get('a').error, undefined);
    assert.equal(rig.probes.get('b').result, undefined);
    assert.ok(rig.probes.get('c').result);
    await rig.probes.probe('b');
    assert.deepEqual(rig.connected, ['a', 'c'], 'Retry for a disabled harness does nothing');
  });

  test('a launch change while the agent starts is probed again (the launch used is recorded)', async () => {
    rig = probeRig(dir, { mock: 'basic-v1' }, { connectDelayMs: 150 });
    const done = rig.probes.sync(['mock']);
    await waitFor(() => rig!.connects === 1, 2000, 'launching');
    rig.fingerprint.value = 'v2';
    await done;
    assert.equal(rig.connects, 2, 'probed again with the new launch');
    await rig.probes.sync(['mock']);
    assert.equal(rig.connects, 2, 'the new launch counts as probed');
  });

  test('a harness that failed, disabled and enabled again with the same launch, is probed again', async () => {
    rig = probeRig(dir, {});
    await rig.probes.sync(['missing']);
    assert.ok(rig.probes.get('missing').error);
    await rig.probes.sync([]);
    assert.equal(rig.probes.get('missing').error, undefined, 'forgotten');
    await rig.probes.sync(['missing']);
    assert.equal(rig.connects, 2);
  });

  test("a model switch the agent answers without settings is not recorded with the previous model's", async () => {
    rig = probeRig(dir, { mock: 'probe-silent' });
    await rig.probes.sync(['mock']);
    const result = rig.probes.get('mock').result;
    assert.ok(result);
    assert.deepEqual(Object.keys(result.byModel ?? {}), ['default'], 'only the default model');
  });

  test('after the session is closed and the agent ended, afterClose cleans up for the probe session (#213)', async () => {
    const calls: [string, string, boolean | undefined][] = [];
    const r: ProbeRig = probeRig(
      dir,
      { mock: 'probe-models' },
      {
        afterClose: (harnessId, sessionId) => {
          calls.push([harnessId, sessionId, r.connections[0]?.isConnected]);
          return Promise.reject(new Error('disk full'));
        },
      },
    );
    rig = r;
    await r.probes.sync(['mock']);
    assert.equal(calls.length, 1);
    const [harnessId, sessionId, connected] = calls[0]!;
    assert.equal(harnessId, 'mock');
    assert.ok(sessionId, 'the probe session id');
    assert.equal(connected, false, 'the agent had ended');
    assert.ok(r.probes.get('mock').result, 'a failing cleanup does not fail the probe');
  });

  test('an option an earlier model switch changed is not carried over to later models (#213)', () => {
    const opt = (id: string, value: string, choices: string[], category = 'other'): ConfigOption =>
      ({
        id,
        name: id,
        category,
        type: 'select',
        currentValue: value,
        choices: choices.map((c) => ({ value: c, name: c })),
        grouped: false,
      }) as ConfigOption;
    const modes = ['default', 'auto'];
    const defaults = [
      opt('model', 'default', ['default', 'haiku', 'opus'], 'model'),
      opt('mode', 'auto', modes),
      opt('effort', 'high', ['low', 'high']),
    ];
    // After Haiku the session's mode is `default`; switching to Opus leaves it there.
    const before = [opt('model', 'haiku', [], 'model'), opt('mode', 'default', modes)];
    const after = [
      opt('model', 'opus', [], 'model'),
      opt('mode', 'default', modes),
      opt('effort', 'low', ['low', 'high']),
    ];
    const value = (options: ConfigOption[], id: string) =>
      options.find((o) => o.id === id)?.currentValue;
    const fixed = withDefaultValues(after, before, defaults);
    assert.equal(value(fixed, 'model'), 'opus');
    assert.equal(value(fixed, 'mode'), 'auto', "the agent's default mode, not Haiku's");
    assert.equal(
      value(fixed, 'effort'),
      'low',
      "an option the previous model lacked is the model's own",
    );
    // A value the switch itself changed is the model's own.
    const changed = withDefaultValues(
      [opt('model', 'opus', [], 'model'), opt('mode', 'default', modes)],
      [opt('model', 'sonnet', [], 'model'), opt('mode', 'auto', modes)],
      defaults,
    );
    assert.equal(value(changed, 'mode'), 'default');
    // A default the model does not offer is not used.
    const notOffered = withDefaultValues(
      [opt('model', 'opus', [], 'model'), opt('mode', 'default', ['default'])],
      before,
      defaults,
    );
    assert.equal(value(notOffered, 'mode'), 'default');
  });

  test('model values that are Object keys (constructor, __proto__) never resolve to inherited properties', () => {
    const result: HarnessProbeResult = {
      harnessId: 'h',
      probedAt: '2026-12-14T00:00:00.000Z',
      protocolVersion: 1,
      options: [],
      byModel: {},
    };
    assert.equal(optionsForModel(result, 'constructor'), result.options);
    assert.equal(optionsForModel(result, '__proto__'), result.options);
    assert.equal(optionsForModel(result, 'toString'), result.options);
  });

  test('cached results are validated in depth; malformed ones are dropped', () => {
    const option = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'a',
      grouped: false,
      choices: [{ value: 'a', name: 'A' }],
    };
    const entry = (extra: Record<string, unknown>) => ({
      probedAt: '2026-12-14T00:00:00.000Z',
      protocolVersion: 1,
      options: [option],
      ...extra,
    });
    rig = probeRig(
      dir,
      {},
      {
        cached: {
          good: entry({
            harnessId: 'good',
            byModel: { a: [option] },
            modes: { current: 'ask', available: [{ id: 'ask', name: 'Ask' }] },
            agentInfo: { name: 'x', version: '1' },
          }),
          noChoices: entry({
            harnessId: 'noChoices',
            options: [{ ...option, choices: undefined }],
          }),
          badByModel: entry({ harnessId: 'badByModel', byModel: { a: 'nope' } }),
          badModes: entry({ harnessId: 'badModes', modes: { current: 'ask' } }),
          badChoice: entry({
            harnessId: 'badChoice',
            options: [{ ...option, choices: [{ value: 1 }] }],
          }),
        },
      },
    );
    assert.ok(rig.probes.get('good').result);
    for (const id of ['noChoices', 'badByModel', 'badModes', 'badChoice'])
      assert.equal(rig.probes.get(id).result, undefined, id);
  });
});

suite('New Session settings fields (#212)', () => {
  const choice = (value: string) => ({ value, name: value.toUpperCase() });
  const select = (
    id: string,
    category: 'model' | 'thought_level' | 'mode' | 'other',
    current: string,
    values: string[],
  ) => ({
    id,
    name: id,
    category,
    type: 'select',
    currentValue: current,
    choices: values.map(choice),
    grouped: false,
  });
  const result: HarnessProbeResult = {
    harnessId: 'h',
    probedAt: '2026-12-14T00:00:00.000Z',
    protocolVersion: 1,
    options: [
      select('other', 'other', 'x', ['x', 'y']),
      select('mode', 'mode', 'ask', ['ask', 'plan']),
      select('effort', 'thought_level', 'high', ['max', 'high']),
      select('model', 'model', 'opus', ['opus', 'sonnet']),
    ],
    byModel: {
      sonnet: [
        select('model', 'model', 'sonnet', ['opus', 'sonnet']),
        select('effort', 'thought_level', 'low', ['high', 'low']),
        select('mode', 'mode', 'ask', ['ask', 'plan']),
      ],
    },
  };

  test('model first, then effort and mode; effort follows the model', () => {
    let fields = settingsFields({ result, start: [], edited: new Map() });
    assert.deepEqual(
      fields.map((f) => [f.label, f.value]),
      [
        ['Model', 'opus'],
        ['Effort', 'high'],
        ['Mode', 'ask'],
        ['other', 'x'],
      ],
    );
    assert.deepEqual(chosenOptions({ result, start: [], edited: new Map() }), [], 'all defaults');
    const edited = new Map([
      ['model', 'sonnet'],
      ['effort', 'max'],
    ]);
    fields = settingsFields({ result, start: [], edited });
    assert.deepEqual(
      fields.map((f) => [f.configId, f.value, f.choices.map((c) => c.value).join()]),
      [
        ['model', 'sonnet', 'opus,sonnet'],
        ['effort', 'low', 'high,low'],
        ['mode', 'ask', 'ask,plan'],
      ],
      "an effort the model lacks falls back to the model's own",
    );
    assert.deepEqual(chosenOptions({ result, start: [], edited }), [
      { configId: 'model', value: 'sonnet' },
    ]);
  });

  test("a preset fills the fields in; a value set back to the agent's own still replaces the preset's", () => {
    const start = [
      { configId: 'mode', value: 'plan' },
      { configId: 'effort', value: 'max' },
    ];
    assert.deepEqual(
      settingsFields({ result, start, edited: new Map() }).map((f) => f.value),
      ['opus', 'max', 'plan', 'x'],
    );
    assert.deepEqual(chosenOptions({ result, start, edited: new Map([['mode', 'ask']]) }), [
      { configId: 'effort', value: 'max' },
      { configId: 'mode', value: 'ask' },
    ]);
  });

  test('legacy modes stand in for a missing mode option; booleans are On/Off', () => {
    const legacy: HarnessProbeResult = {
      ...result,
      options: [
        { ...select('fast', 'other', '', []), type: 'boolean', currentValue: false, choices: [] },
      ],
      byModel: undefined,
      modes: {
        current: 'default',
        available: [
          { id: 'default', name: 'Default' },
          { id: 'plan', name: 'Plan' },
        ],
      },
    };
    const fields = settingsFields({
      result: legacy,
      start: [{ configId: 'mode', value: 'plan' }],
      edited: new Map(),
    });
    assert.deepEqual(
      fields.map((f) => [f.configId, f.value, f.choices.map((c) => c.label).join()]),
      [
        [LEGACY_MODE_OPTION_ID, 'plan', 'Default,Plan'],
        ['fast', 'false', 'On,Off'],
      ],
    );
    assert.deepEqual(
      chosenOptions({ result: legacy, start: [], edited: new Map([['fast', 'true']]) }),
      [{ configId: 'fast', value: true }],
    );
  });

  test('a preset value the chosen model does not offer is left out; options the probe never saw pass on', () => {
    const start = [
      { configId: 'effort', value: 'max' },
      { configId: 'unknown', value: 'x' },
    ];
    const haiku: HarnessProbeResult = {
      ...result,
      byModel: {
        ...result.byModel,
        haiku: [
          select('model', 'model', 'haiku', ['opus', 'sonnet', 'haiku']),
          select('mode', 'mode', 'ask', ['ask', 'plan']),
        ],
      },
      options: result.options.map((o) =>
        o.id === 'model' ? select('model', 'model', 'opus', ['opus', 'sonnet', 'haiku']) : o,
      ),
    };
    assert.deepEqual(
      chosenOptions({ result: haiku, start, edited: new Map([['model', 'haiku']]) }),
      [
        { configId: 'model', value: 'haiku' },
        { configId: 'unknown', value: 'x' },
      ],
    );
    assert.deepEqual(chosenOptions({ result: haiku, start, edited: new Map() }), [
      { configId: 'effort', value: 'max' },
      { configId: 'unknown', value: 'x' },
    ]);
  });
});

suite('Harness probe interactions and saved settings (#212)', () => {
  test('probes decline permission and elicitation requests without asking', async () => {
    const lines: string[] = [];
    const broker = new ProbeInteractionBroker((m) => lines.push(m));
    assert.deepEqual(
      await broker.requestPermission({
        sessionId: 's',
        title: 'Run ls',
        options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }],
        raw: {},
      }),
      { outcome: 'cancelled' },
    );
    assert.deepEqual(await broker.elicit({ message: 'Name?', mode: 'form', raw: {} }), {
      action: 'decline',
    });
    assert.equal(lines.length, 2, 'both recorded');
  });

  test('the settings a session started with are read back from its record, malformed entries dropped', () => {
    const record = {
      startConfigOptions: [
        { configId: 'model', value: 'sonnet' },
        { configId: 'fast', value: true },
        { configId: 1, value: 'x' },
        { configId: 'n', value: 3 },
        null,
      ],
    } as unknown as SessionRecord;
    assert.deepEqual(recordStartConfig(record), [
      { configId: 'model', value: 'sonnet' },
      { configId: 'fast', value: true },
    ]);
    assert.equal(recordStartConfig({} as SessionRecord), undefined);
  });
});
