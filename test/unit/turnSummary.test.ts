/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  chatItems,
  contextDifference,
  costDifference,
  walkthroughFile,
  type ChatContext,
} from '../../src/chat/chatPresentation';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { type InternalEvent } from '../../src/model/events';
import { SessionStore } from '../../src/model/SessionStore';
import {
  buildTurnSummary,
  commandOutcome,
  commandText,
  currentTurnItems,
  turnDidWork,
} from '../../src/model/turnSummary';
import {
  type SessionRecord,
  type ToolCall,
  type TranscriptItem,
  type TurnSummary,
} from '../../src/model/types';
import { MemoryLogger } from '../support/fakes';

const record = (id: string): SessionRecord => ({
  id,
  harnessId: 'h',
  cwd: '/repo',
  additionalDirectories: [],
  archived: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
});

function newStore(): SessionStore {
  let clock = Date.parse('2026-12-10T10:00:00.000Z');
  return new SessionStore({
    logger: new MemoryLogger(),
    debounceMs: 5,
    now: () => new Date((clock += 1000)),
  });
}

const usage = (used: number, amount?: number): InternalEvent => ({
  type: 'UsageChanged',
  used,
  size: 200_000,
  cost: amount === undefined ? null : { amount, currency: 'USD' },
});

const tool = (toolCallId: string, patch: Record<string, unknown>): InternalEvent => ({
  type: 'ToolCallUpsert',
  toolCallId,
  patch,
  replace: false,
});

const checklist = (statuses: string[]): InternalEvent => ({
  type: 'PlanUpsert',
  plan: {
    planId: 'todo',
    type: 'items',
    entries: statuses.map((status, i) => ({ content: `step ${i + 1}`, status })),
  },
});

function lastSummary(store: SessionStore, id: string): TurnSummary | undefined {
  const t = store.get(id)?.transcript.at(-1);
  if (t?.kind !== 'turnEnd') assert.fail(`last item is ${t?.kind ?? 'missing'}, not turnEnd`);
  return t.summary;
}

suite('Turn walkthrough (#73)', () => {
  test('turn items: after the last turn end or divider', () => {
    const items: TranscriptItem[] = [
      { kind: 'toolCall', toolCallId: 'a' },
      { kind: 'turnEnd' },
      { kind: 'toolCall', toolCallId: 'b' },
      { kind: 'divider', label: 'Reconnected' },
      { kind: 'toolCall', toolCallId: 'c' },
    ];
    assert.deepEqual(currentTurnItems(items), [{ kind: 'toolCall', toolCallId: 'c' }]);
    assert.deepEqual(currentTurnItems(items.slice(0, 3)), [{ kind: 'toolCall', toolCallId: 'b' }]);
    assert.deepEqual(currentTurnItems([]), []);
  });

  test('command text: terminal command, rawInput.command (string or argv), else title', () => {
    const tc = (p: Partial<ToolCall>): ToolCall => ({
      toolCallId: 't',
      content: [],
      locations: [],
      ...p,
    });
    const terminals = new Map([['term', { terminalId: 'term', output: '', command: 'npm test' }]]);
    assert.equal(
      commandText(tc({ content: [{ type: 'terminal', terminalId: 'term' }] }), terminals),
      'npm test',
    );
    assert.equal(commandText(tc({ rawInput: { command: 'ls -la' } }), new Map()), 'ls -la');
    assert.equal(
      commandText(tc({ rawInput: { command: ['git', 'status'] } }), new Map()),
      'git status',
    );
    assert.equal(commandText(tc({ title: '`make`' }), new Map()), '`make`');
  });

  test('command outcome: exit code, signal, else the tool status', () => {
    const withExit = (exitStatus: { exitCode?: number | null; signal?: string | null }) =>
      commandOutcome(
        {
          toolCallId: 't',
          status: 'completed',
          content: [{ type: 'terminal', terminalId: 'x' }],
          locations: [],
        },
        new Map([['x', { terminalId: 'x', output: '', exitStatus }]]),
      );
    assert.deepEqual(withExit({ exitCode: 0 }), { outcome: 'ok', exitCode: 0 });
    assert.deepEqual(withExit({ exitCode: 2 }), { outcome: 'failed', exitCode: 2 });
    assert.deepEqual(withExit({ exitCode: null, signal: 'SIGKILL' }), {
      outcome: 'failed',
      exitCode: null,
      signal: 'SIGKILL',
    });
    const byStatus = (status: string | undefined) =>
      commandOutcome({ toolCallId: 't', status, content: [], locations: [] }, new Map()).outcome;
    assert.equal(byStatus('completed'), 'ok');
    assert.equal(byStatus('failed'), 'failed');
    assert.equal(byStatus('cancelled'), 'cancelled');
    assert.equal(byStatus('in_progress'), 'unknown');
    assert.equal(byStatus(undefined), 'unknown');
  });

  test('builder: files from diffs and edit locations, fs writes, commands, subagents', () => {
    const summary = buildTurnSummary({
      transcript: [
        { kind: 'toolCall', toolCallId: 'old' },
        { kind: 'turnEnd' },
        { kind: 'toolCall', toolCallId: 'edit' },
        { kind: 'toolCall', toolCallId: 'read' },
        { kind: 'toolCall', toolCallId: 'run' },
        { kind: 'toolCall', toolCallId: 'edit' },
        { kind: 'subagent', childId: 'child' },
      ],
      toolCalls: new Map<string, ToolCall>([
        [
          'old',
          {
            toolCallId: 'old',
            kind: 'edit',
            status: 'completed',
            content: [],
            locations: [{ path: 'old.ts' }],
          },
        ],
        [
          'edit',
          {
            toolCallId: 'edit',
            kind: 'edit',
            status: 'completed',
            content: [{ type: 'diff', path: '/repo/new.ts', oldText: null, newText: 'x' }],
            locations: [{ path: '/repo/new.ts' }, { path: 'src/b.ts' }],
          },
        ],
        [
          'read',
          {
            toolCallId: 'read',
            kind: 'read',
            status: 'completed',
            content: [],
            locations: [{ path: 'src/c.ts' }],
          },
        ],
        [
          'run',
          {
            toolCallId: 'run',
            kind: 'execute',
            status: 'failed',
            rawInput: { command: 'npm test' },
            content: [],
            locations: [],
          },
        ],
      ]),
      terminals: new Map(),
      plans: new Map(),
      start: { completed: [], fsWrites: ['/repo/written.md'] },
      usage: undefined,
      cwd: '/repo',
    });
    assert.deepEqual(summary, {
      files: [
        { path: '/repo/new.ts', kind: 'added' },
        { path: '/repo/src/b.ts', kind: 'modified' },
        { path: '/repo/written.md', kind: 'modified' },
      ],
      commands: [{ toolCallId: 'run', command: 'npm test', outcome: 'failed' }],
      completedSteps: [],
      subagents: ['child'],
    });
    assert.ok(turnDidWork(summary));
    assert.equal(
      turnDidWork({ files: [], commands: [], completedSteps: [], subagents: ['child'] }),
      false,
      'subagents alone are not work: they get their own walkthrough',
    );
  });

  test('store: a v1 turn records completed steps and usage before and after', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [usage(10_000, 0.5), checklist(['completed', 'pending', 'pending'])]);
    store.setPromptInFlight('s', true);
    store.apply('s', [
      tool('e', {
        kind: 'edit',
        status: 'completed',
        locations: [{ path: 'a.ts' }],
        content: [],
      }),
      checklist(['completed', 'completed', 'in_progress']),
      usage(22_000, 0.62),
    ]);
    store.recordFileWrite('s', '/repo/w.ts');
    store.setPromptInFlight('s', false);
    store.recordTurnEnd('s', 'end_turn');
    assert.deepEqual(lastSummary(store, 's'), {
      files: [
        { path: '/repo/a.ts', kind: 'modified' },
        { path: '/repo/w.ts', kind: 'modified' },
      ],
      commands: [],
      completedSteps: ['step 2'],
      subagents: [],
      usageBefore: { used: 10_000, size: 200_000, cost: { amount: 0.5, currency: 'USD' } },
      usageAfter: { used: 22_000, size: 200_000, cost: { amount: 0.62, currency: 'USD' } },
    });
    assert.equal(store.get('s')?.turnStart, undefined, 'cleared at the turn end');
  });

  test('store: chat-only turns get no summary; a steer does not restart the turn', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.setPromptInFlight('s', true);
    store.apply('s', [{ type: 'MessageChunk', role: 'agent', messageId: 'm', text: 'hi' }]);
    store.setPromptInFlight('s', false);
    store.recordTurnEnd('s', 'end_turn');
    assert.equal(lastSummary(store, 's'), undefined);

    store.setPromptInFlight('s', true);
    store.apply('s', [usage(1000)]);
    const start = store.get('s')?.turnStart;
    store.setPromptInFlight('s', true);
    assert.equal(store.get('s')?.turnStart, start, 'still the snapshot of the turn start');
    store.apply('s', [tool('x', { kind: 'execute', status: 'completed', content: [] })]);
    store.recordTurnEnd('s', 'cancelled');
    assert.equal(lastSummary(store, 's')?.commands.length, 1, 'cancelled turns keep their work');
    assert.equal(lastSummary(store, 's')?.usageBefore, undefined, 'unknown at the start');
  });

  test('store: a v2 turn starts on state_update and ends on idle, once', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 2 });
    store.setPromptInFlight('s', true);
    store.apply('s', [usage(5, 1)]);
    store.apply('s', [{ type: 'StateChanged', state: { state: 'running' } }]);
    assert.equal(store.get('s')?.turnStart?.usage, undefined, 'the prompt started the turn');
    store.apply('s', [
      tool('x', { kind: 'execute', status: 'completed', content: [] }),
      { type: 'StateChanged', state: { state: 'idle', stopReason: 'end_turn' } },
    ]);
    assert.equal(lastSummary(store, 's')?.commands.length, 1);
  });

  test('store: subagent turns start and end with their reported state', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [
      { type: 'SubagentUpsert', childId: 'c', patch: { state: { state: 'running' } } },
    ]);
    assert.ok(store.get('c')?.turnStart, 'started when seen running');
    store.apply('c', [tool('x', { kind: 'execute', status: 'completed', content: [] })]);
    store.apply('s', [
      {
        type: 'SubagentUpsert',
        childId: 'c',
        patch: { state: { state: 'idle', stopReason: 'end_turn' } },
      },
    ]);
    assert.equal(lastSummary(store, 'c')?.commands.length, 1);
    // An idle report without a running one before it is not a turn end.
    store.apply('s', [
      { type: 'SubagentUpsert', childId: 'd', patch: { state: { state: 'idle' } } },
    ]);
    assert.deepEqual(store.get('d')?.transcript, []);
  });

  test('store: replayed history gets no summary', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 2 });
    store.beginReconnect('s', 'replay');
    store.apply('s', [
      { type: 'StateChanged', state: { state: 'running' } },
      tool('x', { kind: 'execute', status: 'completed', content: [] }),
      { type: 'StateChanged', state: { state: 'idle', stopReason: 'end_turn' } },
    ]);
    assert.equal(lastSummary(store, 's'), undefined);
    assert.equal(store.get('s')?.turnStart, undefined);
  });
});

suite('Walkthrough card (#73)', () => {
  const ctxOf = (store: SessionStore): ChatContext => ({
    store,
    harnessDisplayName: () => 'Mock',
    locale: 'en-US',
  });

  test('cost and context differences: unknown cost is —, never $0', () => {
    const u = (used: number, amount?: number, currency = 'USD') => ({
      used,
      size: 200_000,
      ...(amount === undefined ? {} : { cost: { amount, currency } }),
    });
    assert.equal(costDifference(u(1, 0.5), u(2, 0.62), 'en-US'), '+$0.12');
    assert.equal(costDifference(undefined, u(2, 0.62)), '—');
    assert.equal(costDifference(u(1), u(2, 0.62)), '—');
    assert.equal(costDifference(u(1, 0.5), u(2)), '—');
    assert.equal(costDifference(u(1, 1, 'USD'), u(2, 2, 'EUR')), '—');
    assert.equal(costDifference(u(1, 0.5), u(2, 0.5), 'en-US'), '+$0.00');
    assert.equal(contextDifference(undefined, undefined), undefined);
    assert.equal(contextDifference(undefined, u(53_000)), '53k / 200k');
    assert.equal(contextDifference(u(41_000), u(53_000)), '53k / 200k (+12k)');
    assert.equal(contextDifference(u(90_000), u(20_000)), '20k / 200k (−70k)');
    assert.equal(contextDifference(u(5), u(5)), '5 / 200k (±0)');
  });

  test('chat item after the turn: files, commands with exit status, steps, subagents, usage', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [usage(41_000, 0.5), checklist(['pending'])]);
    store.setPromptInFlight('s', true);
    store.apply('s', [
      tool('e', {
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/repo/src/a.ts', oldText: 'x', newText: 'y' }],
      }),
      tool('r', {
        kind: 'execute',
        status: 'completed',
        content: [{ type: 'terminal', terminalId: 't1' }],
      }),
      {
        type: 'TerminalUpsert',
        terminalId: 't1',
        command: 'npm test\n--grep x',
        exitStatus: { exitCode: 1 },
      },
      tool('k', { kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 9' } }),
      { type: 'SubagentUpsert', childId: 'c', patch: { title: 'Helper' } },
      checklist(['completed']),
      usage(53_000, 0.62),
    ]);
    store.setPromptInFlight('s', false);
    store.recordTurnEnd('s', 'cancelled');
    const node = store.get('s');
    assert.ok(node);
    const items = chatItems(ctxOf(store), node);
    const w = items.find((i) => i.kind === 'walkthrough');
    assert.ok(w?.kind === 'walkthrough');
    const toolIds = items.filter((i) => i.kind === 'tool').map((i) => i.id);
    assert.deepEqual(
      { ...w, id: undefined },
      {
        id: undefined,
        kind: 'walkthrough',
        headline: '1 file changed · 2 commands (1 failed) · 1 step done',
        files: [{ label: 'src/a.ts', path: '/repo/src/a.ts', change: 'modified' }],
        commands: [
          {
            command: 'npm test…',
            full: 'npm test\n--grep x',
            ok: false,
            status: 'exit 1',
            toolItemId: toolIds[1],
          },
          {
            command: 'sleep 9',
            full: 'sleep 9',
            ok: false,
            status: 'no exit status',
            toolItemId: toolIds[2],
          },
        ],
        steps: ['step 1'],
        subagents: [{ childId: 'c', title: 'Helper' }],
        cost: '+$0.12',
        context: '53k / 200k (+12k)',
        open: true,
      },
    );
    // The walkthrough comes before the "Turn ended: cancelled" line.
    const kinds = items.map((i) => i.kind);
    assert.deepEqual(kinds.slice(-2), ['walkthrough', 'turnEnd']);
    assert.equal(walkthroughFile(node, w.id, 0), '/repo/src/a.ts');
    assert.equal(walkthroughFile(node, w.id, 1), undefined);
    assert.equal(walkthroughFile(node, 'nope', 0), undefined);
  });

  test('long walkthroughs start collapsed; chat-only turns show none', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.setPromptInFlight('s', true);
    store.apply(
      's',
      Array.from({ length: 9 }, (_, i) =>
        tool(`e${i}`, { kind: 'edit', status: 'completed', locations: [{ path: `f${i}.ts` }] }),
      ),
    );
    store.recordTurnEnd('s', 'end_turn');
    store.setPromptInFlight('s', false);
    store.setPromptInFlight('s', true);
    store.apply('s', [{ type: 'MessageChunk', role: 'agent', messageId: 'm', text: 'ok' }]);
    store.recordTurnEnd('s', 'end_turn');
    const node = store.get('s');
    assert.ok(node);
    const walkthroughs = chatItems(ctxOf(store), node).filter((i) => i.kind === 'walkthrough');
    assert.equal(walkthroughs.length, 1);
    assert.equal(walkthroughs[0]?.kind === 'walkthrough' && walkthroughs[0].open, false);
  });

  test('openTurnFile messages are validated', () => {
    assert.deepEqual(parseWebviewMessage({ type: 'openTurnFile', itemId: 'i1w', index: 0 }), {
      type: 'openTurnFile',
      itemId: 'i1w',
      index: 0,
    });
    assert.equal(
      parseWebviewMessage({ type: 'openTurnFile', itemId: 'i1w', index: 0.5 }),
      undefined,
    );
    assert.equal(parseWebviewMessage({ type: 'openTurnFile', index: 0 }), undefined);
  });
});
