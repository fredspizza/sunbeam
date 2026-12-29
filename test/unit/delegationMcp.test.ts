/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { BuiltinMcpHost, type McpConnection } from '../../src/mcp/BuiltinMcpHost';
import { createSunbeamMcpServer } from '../../src/mcp/ide/ideServer';
import { type IdeContextSource } from '../../src/mcp/ide/ideContext';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import {
  type AgentChoice,
  type DelegateRequest,
  type DelegateSummary,
  type DelegationPort,
} from '../../src/mcp/delegation/delegationControl';
import { CapAllowances } from '../../src/mcp/delegation/capAllowances';
import {
  MULTI_RESULT_REPLY_CHARS,
  withCappedReplies,
} from '../../src/mcp/delegation/delegationTools';
import { LaunchTracker } from '../../src/mcp/delegation/launches';
import { type DelegateTurnResult } from '../../src/model/DelegateSessions';
import { MemoryLogger } from '../support/fakes';
import { connect, type ToolResult } from '../support/mcpClient';

const DELEGATION_TOOLS = [
  'continue',
  'delegate',
  'end_delegate',
  'get_delegate_result',
  'list_agents',
];

const noIde: IdeContextSource = {
  diagnostics: () => [],
  activeEditor: () => undefined,
  openEditors: () => [],
  terminalRuns: () => [],
};

const parse = (r: ToolResult) => JSON.parse(r.content[0]?.text ?? '{}') as Record<string, unknown>;

const done = (delegateId: string, over: Partial<DelegateTurnResult> = {}): DelegateTurnResult => ({
  delegateId,
  state: 'done',
  reply: 'All done.',
  stopReason: 'end_turn',
  changedFiles: ['a.ts'],
  cost: { amount: 0.02, currency: 'USD' },
  durationMs: 1200,
  ...over,
});

const summary = (over: Partial<DelegateSummary> & { id: string }): DelegateSummary => ({
  title: over.id,
  harnessId: 'codex-acp',
  harness: 'Codex',
  cwd: '/w',
  turnState: 'done',
  connected: false,
  turnRunning: false,
  ...over,
});

/** A scriptable port that records what the tools did. */
class FakePort implements DelegationPort {
  agentList: AgentChoice[] = [
    {
      id: 'codex-acp',
      name: 'Codex',
      presets: [{ id: 'fast', label: 'Fast' }],
      keepsDelegateAlive: false,
    },
    { id: 'gemini', name: 'Gemini', presets: [], keepsDelegateAlive: undefined },
  ];
  /** Delegates by caller. */
  byCaller = new Map<string, DelegateSummary[]>([
    ['s1', [summary({ id: 'd1' }), summary({ id: 'd2', turnState: 'interrupted' })]],
    ['s2', [summary({ id: 'other' })]],
  ]);
  delegateIds = new Set(['d1', 'd2', 'other']);
  max = 0;
  runningCount = 0;
  started: { callerId: string; request: DelegateRequest }[] = [];
  continued: { id: string; prompt: string }[] = [];
  ended: string[] = [];
  /** The next turn's outcome; a pending promise keeps it running. */
  next: Promise<DelegateTurnResult> | undefined;
  runningTurns = new Map<string, Promise<DelegateTurnResult>>();
  results = new Map<string, DelegateTurnResult>();
  startError: Error | undefined;
  /** Set: the launch waits for it (a slow worktree or agent setup); a rejection fails the launch. */
  launchGate: Promise<void> | undefined;

  agents() {
    return this.agentList;
  }
  isDelegate(id: string) {
    return this.delegateIds.has(id);
  }
  delegates(callerId: string) {
    return this.byCaller.get(callerId) ?? [];
  }
  runningFor() {
    return this.runningCount;
  }
  maxRunning() {
    return this.max;
  }
  /** #248: harness/preset keys a cap allowance covers. */
  exempt = new Set<string>();
  capExempt(_callerId: string, harnessId: string, presetId: string | undefined) {
    return this.exempt.has(`${harnessId}/${presetId ?? ''}`);
  }
  /** Old id → new id (a delegate started fresh on reconnect). */
  replacedIds = new Map<string, string>();
  currentId(id: string) {
    return this.replacedIds.get(id) ?? id;
  }
  private track(id: string, turn: Promise<DelegateTurnResult>) {
    this.runningTurns.set(id, turn);
    void turn.then((r) => {
      this.runningTurns.delete(id);
      this.results.set(id, r);
    });
    return turn;
  }
  async start(callerId: string, request: DelegateRequest) {
    if (this.launchGate) await this.launchGate;
    if (this.startError) throw this.startError;
    this.started.push({ callerId, request });
    const id = 'new';
    this.delegateIds.add(id);
    this.byCaller.set(callerId, [
      ...this.delegates(callerId),
      summary({ id, turnState: 'running' }),
    ]);
    const turn = this.track(id, this.next ?? Promise.resolve(done(id)));
    return { delegateId: id, done: turn };
  }
  continue(id: string, prompt: string) {
    this.continued.push({ id, prompt });
    return this.track(id, this.next ?? Promise.resolve(done(id, { reply: `re: ${prompt}` })));
  }
  running(id: string) {
    return this.runningTurns.get(id);
  }
  lastResult(id: string) {
    return this.results.get(id);
  }
  end(id: string) {
    this.ended.push(id);
    return Promise.resolve();
  }
}

suite('built-in MCP (#29): delegation tools', function () {
  this.timeout(20_000);
  let loopback: LoopbackMcpServer;
  let port: FakePort;
  let caller: string | undefined;
  let client: Awaited<ReturnType<typeof connect>>;

  setup(async () => {
    loopback = new LoopbackMcpServer(new MemoryLogger());
    port = new FakePort();
    caller = 's1';
    // One per session, as on the host: the server itself is created per request.
    const launches = new LaunchTracker();
    client = await connect(loopback, () =>
      createSunbeamMcpServer({
        roots: ['/w'],
        delegation: {
          port,
          caller: () => caller,
          waitMs: () => 200,
          launches,
        },
        version: '0',
      }),
    );
  });

  teardown(async () => {
    // The listener goes even when closing the client fails, or it keeps mocha from exiting (#196).
    try {
      await client.close();
    } finally {
      await loopback.dispose();
    }
  });

  test('the tools; a session still starting or a delegate cannot use them', async () => {
    assert.deepEqual(await client.tools(), DELEGATION_TOOLS);
    caller = undefined;
    const starting = await client.call('list_agents');
    assert.equal(starting.isError, true);
    assert.match(starting.content[0]?.text ?? '', /still starting/);
    caller = 'd1';
    const nested = await client.call('delegate', { agent: 'codex-acp', prompt: 'x' });
    assert.equal(nested.isError, true);
    assert.match(nested.content[0]?.text ?? '', /cannot delegate further/);
    assert.deepEqual(port.started, []);
  });

  test("list_agents: the agents, and only this session's delegates", async () => {
    const r = parse(await client.call('list_agents'));
    assert.deepEqual(r['agents'], [
      {
        id: 'codex-acp',
        name: 'Codex',
        presets: [{ id: 'fast', label: 'Fast' }],
        keepsDelegateAlive: false,
      },
      { id: 'gemini', name: 'Gemini', presets: [], keepsDelegateAlive: null },
    ]);
    assert.deepEqual(
      (r['delegates'] as { delegateId: string }[]).map((d) => d.delegateId),
      ['d1', 'd2'],
    );
  });

  test('list_agents: running is the turn, connected the process', async () => {
    port.byCaller.set('s1', [
      // `caller` lifetime between turns: the process runs, no turn does.
      summary({ id: 'idle', connected: true, turnRunning: false }),
      // A follow-up turn while the delegate reconnects: no process yet, the turn runs.
      summary({ id: 'resuming', connected: false, turnRunning: true }),
    ]);
    const r = parse(await client.call('list_agents'));
    assert.deepEqual(
      (r['delegates'] as { delegateId: string; running: boolean; connected: boolean }[]).map(
        (d) => [d.delegateId, d.running, d.connected],
      ),
      [
        ['idle', false, true],
        ['resuming', true, false],
      ],
    );
  });

  test('delegate: waits for the answer and returns the turn outcome', async () => {
    const r = await client.call('delegate', {
      agent: 'codex-acp',
      prompt: 'Fix the parser.\nDetails follow.',
      preset: 'fast',
      worktree: true,
    });
    assert.equal(r.isError, undefined, r.content[0]?.text);
    assert.deepEqual(parse(r), {
      delegateId: 'new',
      state: 'done',
      reply: 'All done.',
      stopReason: 'end_turn',
      changedFiles: ['a.ts'],
      cost: { amount: 0.02, currency: 'USD' },
      durationMs: 1200,
    });
    assert.deepEqual(port.started, [
      {
        callerId: 's1',
        request: {
          harnessId: 'codex-acp',
          presetId: 'fast',
          prompt: 'Fix the parser.\nDetails follow.',
          title: 'Fix the parser. · Codex',
          worktree: true,
        },
      },
    ]);
  });

  test('delegate: unknown agent or preset, the running cap and a failed start are tool errors', async () => {
    const unknown = await client.call('delegate', { agent: 'nope', prompt: 'x' });
    assert.match(unknown.content[0]?.text ?? '', /Unknown agent "nope"/);
    const preset = await client.call('delegate', { agent: 'gemini', prompt: 'x', preset: 'p' });
    assert.match(preset.content[0]?.text ?? '', /no start preset "p"/);
    port.max = 2;
    port.runningCount = 2;
    const capped = await client.call('delegate', { agent: 'gemini', prompt: 'x' });
    assert.equal(capped.isError, true);
    assert.match(capped.content[0]?.text ?? '', /sunbeam\.delegation\.maxRunning/);
    port.runningCount = 1;
    port.startError = new Error('spawn failed');
    const failed = await client.call('delegate', { agent: 'gemini', prompt: 'x' });
    assert.match(failed.content[0]?.text ?? '', /could not start: spawn failed/);
    assert.deepEqual(port.started, []);
  });

  test('a long turn answers running; get_delegate_result waits again and returns it', async () => {
    let finish!: (r: DelegateTurnResult) => void;
    port.next = new Promise((resolve) => (finish = resolve));
    const first = parse(await client.call('delegate', { agent: 'gemini', prompt: 'Slow task' }));
    assert.equal(first['state'], 'running');
    assert.equal(first['delegateId'], 'new');
    assert.equal(
      parse(await client.call('get_delegate_result', { delegateId: 'new' }))['state'],
      'running',
    );
    const late = client.call('get_delegate_result', { delegateId: 'new' });
    finish(done('new', { reply: 'Finally.' }));
    assert.equal(parse(await late)['reply'], 'Finally.');
    // Settled: answered at once from the last result.
    assert.equal(
      parse(await client.call('get_delegate_result', { delegateId: 'new' }))['reply'],
      'Finally.',
    );
  });

  test('a slow launch answers with a launch id the tools accept until the delegate has its own', async () => {
    let open!: () => void;
    port.launchGate = new Promise((resolve) => (open = resolve));
    const began = Date.now();
    const first = parse(await client.call('delegate', { agent: 'gemini', prompt: 'Task' }));
    assert.ok(Date.now() - began < 2000, 'answered within the wait budget');
    assert.deepEqual(
      { id: first['delegateId'], state: first['state'], starting: first['starting'] },
      { id: 'launch-1', state: 'running', starting: true },
    );
    const early = await client.call('continue', { delegateId: 'launch-1', prompt: 'More' });
    assert.equal(early.isError, true);
    assert.match(early.content[0]?.text ?? '', /still starting/);
    assert.equal((await client.call('end_delegate', { delegateId: 'launch-1' })).isError, true);
    assert.equal(
      parse(await client.call('get_delegate_result', { delegateId: 'launch-1' }))['starting'],
      true,
      'still starting after another wait',
    );
    open();
    const result = parse(await client.call('get_delegate_result', { delegateId: 'launch-1' }));
    assert.equal(result['delegateId'], 'new', 'the delegate now has its own id');
    assert.equal(result['reply'], 'All done.');
    // The launch id keeps working afterwards.
    assert.equal(
      parse(await client.call('end_delegate', { delegateId: 'launch-1' }))['delegateId'],
      'new',
    );
    assert.deepEqual(port.ended, ['new']);
  });

  test('a launch that fails after the answer: get_delegate_result reports the error', async () => {
    let fail!: () => void;
    port.launchGate = new Promise((_, reject) => {
      fail = () => {
        reject(new Error('spawn failed'));
      };
    });
    assert.equal(
      parse(await client.call('delegate', { agent: 'gemini', prompt: 'Task' }))['starting'],
      true,
    );
    fail();
    const r = await client.call('get_delegate_result', { delegateId: 'launch-1' });
    assert.equal(r.isError, true);
    assert.match(r.content[0]?.text ?? '', /could not start: spawn failed/);
    const unknown = await client.call('get_delegate_result', { delegateId: 'launch-9' });
    assert.equal(unknown.isError, true);
  });

  test('the launch and the turn share one wait budget', async () => {
    // The launch takes most of the 200 ms budget; the turn, starting after it, would finish after it ran out.
    port.launchGate = new Promise((resolve) =>
      setTimeout(() => {
        port.next = new Promise((r) => {
          setTimeout(() => {
            r(done('new'));
          }, 150);
        });
        resolve();
      }, 150),
    );
    const began = Date.now();
    const r = parse(await client.call('delegate', { agent: 'gemini', prompt: 'Task' }));
    const took = Date.now() - began;
    assert.equal(r['state'], 'running', 'not the answer: the budget ran out first');
    assert.equal(r['delegateId'], 'new');
    assert.ok(took < 290, `one budget, not two (${took} ms)`);
  });

  test('#248 delegate with wait: false answers at once with the launch id', async () => {
    port.next = new Promise(() => undefined);
    const began = Date.now();
    const r = parse(
      await client.call('delegate', { agent: 'gemini', prompt: 'Review', wait: false }),
    );
    assert.ok(Date.now() - began < 150, 'did not wait');
    assert.deepEqual(
      { id: r['delegateId'], state: r['state'], starting: r['starting'] },
      { id: 'launch-1', state: 'running', starting: true },
    );
    assert.equal(
      parse(await client.call('get_delegate_result', { delegateId: 'launch-1' }))['delegateId'],
      'new',
    );
  });

  test('#248 get_delegate_result with delegateIds waits for all and reports each', async () => {
    let finish!: (r: DelegateTurnResult) => void;
    port.runningTurns.set('d1', new Promise((resolve) => (finish = resolve)));
    port.results.set('d2', done('d2', { reply: 'Two.' }));
    const pending = client.call('get_delegate_result', {
      delegateIds: ['d1', 'd2', 'other', 'd1'],
    });
    setTimeout(() => {
      finish(done('d1', { reply: 'One.' }));
    }, 50);
    const r = parse(await pending);
    assert.equal(r['allFinished'], true);
    const results = r['results'] as Record<string, unknown>[];
    assert.deepEqual(
      results.map((x) => [x['delegateId'], x['state'], x['reply'] ?? x['error']]),
      [
        ['d1', 'done', 'One.'],
        ['d2', 'done', 'Two.'],
        [
          'other',
          'error',
          "No delegate other of this session. list_agents shows this session's delegates.",
        ],
      ],
    );
    port.runningTurns.set('d1', new Promise(() => undefined));
    const partial = parse(await client.call('get_delegate_result', { delegateIds: ['d1', 'd2'] }));
    assert.equal(partial['allFinished'], false, 'the budget ran out while d1 runs');
    const both = await client.call('get_delegate_result', {
      delegateId: 'd1',
      delegateIds: ['d2'],
    });
    assert.equal(both.isError, true);
    assert.equal((await client.call('get_delegate_result', {})).isError, true);
  });

  test('#248 a delegate covered by a cap allowance is not held to maxRunning', async () => {
    port.max = 1;
    port.runningCount = 1;
    port.exempt.add('codex-acp/fast');
    const covered = await client.call('delegate', {
      agent: 'codex-acp',
      preset: 'fast',
      prompt: 'Review',
    });
    assert.equal(covered.isError, undefined, covered.content[0]?.text);
    const other = await client.call('delegate', { agent: 'codex-acp', prompt: 'Review' });
    assert.equal(other.isError, true, 'the harness defaults are another pair');
    assert.match(other.content[0]?.text ?? '', /maxRunning/);
  });

  test('continue: only own delegates, never while a turn runs', async () => {
    const other = await client.call('continue', { delegateId: 'other', prompt: 'x' });
    assert.equal(other.isError, true);
    assert.match(other.content[0]?.text ?? '', /No delegate other of this session/);
    const ok = parse(await client.call('continue', { delegateId: 'd1', prompt: 'More' }));
    assert.equal(ok['reply'], 're: More');
    port.next = new Promise(() => undefined);
    assert.equal(
      parse(await client.call('continue', { delegateId: 'd1', prompt: 'Slow' }))['state'],
      'running',
    );
    const busy = await client.call('continue', { delegateId: 'd1', prompt: 'Again' });
    assert.equal(busy.isError, true);
    assert.match(busy.content[0]?.text ?? '', /still running/);
    assert.deepEqual(
      port.continued.map((c) => c.prompt),
      ['More', 'Slow'],
    );
  });

  test('a delegate started fresh under a new id: running answers and later calls use the new id', async () => {
    // As DelegateSessions does on a fresh start: the turn moves to the new id while it runs.
    port.continue = (id: string, prompt: string) => {
      port.continued.push({ id, prompt });
      port.replacedIds.set(id, 'd1b');
      port.byCaller.set('s1', [summary({ id: 'd1b', turnState: 'running' })]);
      return new Promise<DelegateTurnResult>(() => undefined);
    };
    const first = parse(await client.call('continue', { delegateId: 'd1', prompt: 'Go' }));
    assert.equal(first['state'], 'running');
    assert.equal(first['delegateId'], 'd1b', 'the id it has now');
    port.results.set('d1b', done('d1b', { reply: 'Moved.' }));
    const byOld = parse(await client.call('get_delegate_result', { delegateId: 'd1' }));
    assert.equal(byOld['reply'], 'Moved.', 'the old id still finds it');
  });

  test('get_delegate_result after a reload; end_delegate ends only own delegates', async () => {
    const interrupted = parse(await client.call('get_delegate_result', { delegateId: 'd2' }));
    assert.equal(interrupted['state'], 'interrupted');
    assert.match(String(interrupted['message']), /reload interrupted/);
    const other = await client.call('end_delegate', { delegateId: 'other' });
    assert.equal(other.isError, true);
    assert.equal(parse(await client.call('end_delegate', { delegateId: 'd1' }))['ok'], true);
    assert.deepEqual(port.ended, ['d1']);
  });
});

suite('built-in MCP (#29): the delegation group on the host', function () {
  this.timeout(20_000);

  test('read at every request; never for a delegate (depth 1)', async () => {
    const loopback = new LoopbackMcpServer(new MemoryLogger());
    const groups = { ideContext: false, uiControl: false, configuration: false, delegation: true };
    const factories: Parameters<LoopbackMcpServer['register']>[0][] = [];
    const register = loopback.register.bind(loopback);
    loopback.register = async (factory) => {
      factories.push(factory);
      return register(factory);
    };
    const connection = {
      capabilities: { mcp: { stdio: true, http: true, sse: false, acp: false } },
      registerMcpServer: () => undefined,
      onDisconnected: () => ({ dispose: () => undefined }),
      isConnected: true,
    } as unknown as McpConnection;
    const host = new BuiltinMcpHost({
      groups: () => groups,
      source: noIde,
      delegation: () => new FakePort(),
      loopback,
      bridge: { command: 'node', args: [], env: {} },
      version: '0',
      logger: new MemoryLogger(),
    });
    const roots = { cwd: '/w', additionalDirectories: [] };
    assert.ok(await host.attach(connection, roots, { caller: () => 's1', delegate: false }));
    const client = await connect(loopback, factories.at(-1)!);
    assert.deepEqual(await client.tools(), DELEGATION_TOOLS);
    groups.delegation = false;
    groups.ideContext = true;
    assert.equal(
      (await client.tools()).includes('delegate'),
      false,
      'turned off at the next request',
    );
    await client.close();

    groups.delegation = true;
    groups.ideContext = false;
    assert.equal(
      await host.attach(connection, roots, { caller: () => 'd1', delegate: true }),
      undefined,
      'a delegate with only the delegation group on gets no server',
    );
    groups.ideContext = true;
    assert.ok(await host.attach(connection, roots, { caller: () => 'd1', delegate: true }));
    const delegateClient = await connect(loopback, factories.at(-1)!);
    assert.equal((await delegateClient.tools()).includes('delegate'), false);
    await delegateClient.close();
    await loopback.dispose();
  });
});

suite('cap allowances (#248)', () => {
  test('cover the pairs once each, only during the turn and only for its session', () => {
    const a = new CapAllowances();
    const turn = a.scope([
      { harness: 'codex', preset: 'fast' },
      { harness: 'claude' },
      { harness: 'codex', preset: 'fast' },
    ]);
    assert.equal(a.covers('s1', 'codex', 'fast'), false, 'not before the turn starts');
    turn.start('s1');
    assert.equal(a.covers('s2', 'codex', 'fast'), false, 'another session');
    assert.equal(a.covers('s1', 'claude', 'opus'), false, 'another preset');
    assert.ok(a.take('s1', 'claude', undefined));
    assert.equal(a.take('s1', 'claude', undefined), undefined, 'used up');
    const giveBack = a.take('s1', 'codex', 'fast');
    assert.ok(giveBack);
    assert.ok(a.take('s1', 'codex', 'fast'), 'listed twice: twice');
    assert.equal(a.covers('s1', 'codex', 'fast'), false);
    giveBack();
    assert.ok(a.covers('s1', 'codex', 'fast'), 'a failed launch gives it back');
    turn.end();
    assert.equal(a.covers('s1', 'codex', 'fast'), false, 'ends with the turn');
    turn.start('s1');
    assert.equal(a.covers('s1', 'codex', 'fast'), false, 'a scope opens once');
  });
});

suite('multi-id results (#248 review)', () => {
  test('long replies are cut to share the budget and marked; short ones stay whole', () => {
    const short = 'x'.repeat(1000);
    const long = 'y'.repeat(MULTI_RESULT_REPLY_CHARS);
    const out = withCappedReplies([
      { delegateId: 'a', state: 'done', reply: short },
      { delegateId: 'b', state: 'done', reply: long },
      { delegateId: 'c', state: 'done', reply: long },
      { delegateId: 'd', state: 'running' },
    ]);
    const first = out[0];
    assert.ok(first);
    assert.equal(first['reply'], short);
    assert.equal(first['replyTruncated'], undefined);
    const cut = (MULTI_RESULT_REPLY_CHARS - 1000) / 2;
    for (const r of out.slice(1, 3)) {
      assert.equal((r['reply'] as string).length, cut);
      assert.equal(r['replyTruncated'], true);
      assert.equal(r['replyChars'], MULTI_RESULT_REPLY_CHARS);
      assert.match(String(r['message']), /delegateId alone/);
    }
    assert.deepEqual(out[3], { delegateId: 'd', state: 'running' });
    const total = out.reduce(
      (n, r) => n + (typeof r['reply'] === 'string' ? r['reply'].length : 0),
      0,
    );
    assert.ok(total <= MULTI_RESULT_REPLY_CHARS);
    // Everything fits: nothing is cut.
    assert.deepEqual(withCappedReplies([{ reply: short }, { reply: short }]), [
      { reply: short },
      { reply: short },
    ]);
  });
});

suite('multi-id budget and launches (#248 review 2)', () => {
  test('many long replies still fit the budget', () => {
    const long = 'z'.repeat(MULTI_RESULT_REPLY_CHARS);
    const out = withCappedReplies(Array.from({ length: 30 }, () => ({ reply: long })));
    const total = out.reduce((n, r) => n + String(r['reply']).length, 0);
    assert.ok(total <= MULTI_RESULT_REPLY_CHARS, `total ${total}`);
    assert.ok(out.every((r) => r['replyTruncated'] === true));
  });

  test('settled launches stay until collected', async () => {
    const launches = new LaunchTracker();
    const ids = Array.from({ length: 40 }, (_, i) =>
      launches.track(
        Promise.resolve({ delegateId: `d${i}`, done: Promise.resolve({} as DelegateTurnResult) }),
      ),
    );
    await new Promise((r) => setTimeout(r, 0));
    for (const [i, id] of ids.entries())
      assert.deepEqual(launches.get(id), { state: 'started', delegateId: `d${i}` });
    // Collected ones: only the newest 20 are kept.
    assert.equal(launches.get(ids[0] ?? ''), undefined);
    assert.ok(launches.get(ids[39] ?? ''));
  });
});
