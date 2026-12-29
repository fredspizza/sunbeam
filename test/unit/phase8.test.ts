/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { SessionLogSinks } from '../../src/acp/SessionLogSinks';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { type TrafficLevel } from '../../src/acp/trafficFormat';
import { ErrorThrottle, statusBarText, summarize } from '../../src/attention/attentionModel';
import { chatItems, chatView } from '../../src/chat/chatPresentation';
import {
  cacheSnapshot,
  RECORDS_KEY,
  RecordPersistence,
  TranscriptCache,
} from '../../src/model/persistence';
import { type InternalEvent } from '../../src/model/events';
import {
  MAYBE_SENT_NOTICE,
  QUEUED_PROMPTS_KEY,
  QueuePersistence,
  restoreNotices,
} from '../../src/model/queuePersistence';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { commandText } from '../../src/model/turnSummary';
import {
  emptySessionData,
  type Interaction,
  type SessionLive,
  type SessionRecord,
  type SubagentNode,
} from '../../src/model/types';
import { Limiter } from '../../src/util/limiter';
import { commandLine } from '../../src/util/shellQuote';
import { importItems } from '../../src/views/newSessionPresentation';
import { issueLabel, sessionContextValue, statusOf } from '../../src/views/sessionPresentation';
import {
  MemoryLogger,
  MemorySink,
  NodeFileAccess,
  ScriptedBroker,
  waitFor,
} from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

function record(id: string, cwd = '/w', extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    harnessId: 'h',
    cwd,
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-12-08T00:00:00Z',
    lastSeenAt: '2026-12-08T00:00:00Z',
    ...extra,
  };
}

function newStore(): SessionStore {
  return new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
}

const ctx = (store: SessionStore) => ({ store, harnessDisplayName: () => 'Mock' });

suite('phase 8: pure parts', () => {
  test('Limiter runs at most N tasks at once, in order', async () => {
    let max = 2;
    const limiter = new Limiter(() => max);
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const task = (i: number) => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      order.push(i);
      running--;
      return i;
    };
    const results = await Promise.all([1, 2, 3, 4, 5].map((i) => limiter.run(task(i))));
    assert.deepEqual(results, [1, 2, 3, 4, 5]);
    assert.equal(peak, 2);
    max = 1;
    peak = 0;
    await Promise.all([6, 7, 8].map((i) => limiter.run(task(i))));
    assert.equal(peak, 1);
    assert.equal(limiter.running, 0);
    assert.equal(limiter.waiting, 0);
    // A failing task frees its slot.
    await assert.rejects(limiter.run(() => Promise.reject(new Error('boom'))));
    assert.equal(await limiter.run(() => Promise.resolve('ok')), 'ok');
  });

  test('beginReconnect(replay) clears history and children; replayed subagents grant nothing', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [
      { type: 'MessageUpsert', role: 'agent', messageId: 'm', text: 'old' },
      {
        type: 'SubagentUpsert',
        childId: 'c1',
        patch: { title: 'old child', state: { state: 'running' }, canCancel: true },
      },
    ]);
    store.setConnected('s', false);
    store.beginReconnect('s', 'replay');
    assert.equal(store.get('c1'), undefined, 'children are dropped until re-announced');
    assert.deepEqual(store.get('s')?.transcript, []);
    assert.ok(store.isReplaying('s'));
    store.apply('s', [
      { type: 'MessageChunk', role: 'agent', text: 'replayed' },
      {
        type: 'SubagentUpsert',
        childId: 'c1',
        patch: { title: 'replayed child', state: { state: 'running' }, canCancel: true },
      },
    ]);
    const child = store.get('c1') as SubagentNode;
    assert.equal(child.title, 'replayed child');
    assert.equal(child.canCancel, false, 'historical capabilities are not granted');
    assert.equal(child.reportedState, undefined, 'historical state is not confirmed');
    store.endReplay('s', true);
    store.setConnected('s', true);
    assert.equal((store.get('s') as SessionLive).history, 'replay');
    assert.equal((store.get('s') as SessionLive).issue, undefined);
    store.apply('s', [
      {
        type: 'SubagentUpsert',
        childId: 'c1',
        patch: { state: { state: 'running' }, canCancel: true },
      },
    ]);
    assert.equal((store.get('c1') as SubagentNode).canCancel, true, 'live re-announcement');
    assert.equal(store.get('c1')?.state, 'running');
  });

  test('modified files: only this session run, not replayed history (#41)', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    const edit = (id: string, file: string): InternalEvent => ({
      type: 'ToolCallUpsert',
      toolCallId: id,
      replace: true,
      patch: {
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: file, oldText: 'a', newText: 'b' }],
      },
    });
    store.apply('s', [edit('t1', '/w/a.txt')]);
    assert.ok(store.get('s')?.modifiedFiles.has('/w/a.txt'));
    store.beginReconnect('s', 'keep');
    assert.equal(store.get('s')?.modifiedFiles.size, 0, 'keep-mode reconnect clears the list');
    store.beginReconnect('s', 'replay');
    store.apply('s', [edit('t1', '/w/a.txt')]);
    assert.equal(store.get('s')?.modifiedFiles.size, 0, 'replayed edits add no files');
    store.endReplay('s', true);
    store.apply('s', [edit('t2', '/w/b.txt')]);
    assert.deepEqual([...store.get('s')!.modifiedFiles.keys()], ['/w/b.txt'], 'live edits count');
  });

  test('beginReconnect(keep) keeps the transcript; an abandoned replay empties it', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: false });
    store.apply('s', [{ type: 'MessageUpsert', role: 'agent', messageId: 'm', text: 'kept' }]);
    store.beginReconnect('s', 'keep');
    assert.equal(store.get('s')?.transcript.length, 1);
    assert.ok(!store.isReplaying('s'));
    store.beginReconnect('s', 'replay');
    store.apply('s', [{ type: 'MessageChunk', role: 'agent', text: 'half' }]);
    store.endReplay('s', false);
    assert.deepEqual(store.get('s')?.transcript, []);
    assert.equal((store.get('s') as SessionLive).history, undefined);
  });

  test('replay keeps updates to visible runs and respects a clear (#136)', () => {
    const store = newStore();
    const session = store.addSession(record('s'), { connected: true });
    const review = {
      harness: 'Mock',
      promptName: 'Review',
      purpose: 'review',
      state: 'running',
    } as const;
    store.addDelegation('s', { ...review, runId: 'old' });
    store.apply('s', [{ type: 'MessageUpsert', role: 'user', messageId: 'clear', text: '/clear' }]);
    store.addDelegation('s', { ...review, runId: 'new' });
    store.beginReconnect('s', 'replay');
    store.updateDelegation('s', 'new', { state: 'done', reply: 'Found a problem' });
    store.endReplay('s', true);
    assert.deepEqual(session.transcript, [
      { kind: 'delegation', ...review, runId: 'new', state: 'done', reply: 'Found a problem' },
    ]);
    store.dispose();
  });

  test('cache snapshot and hydrate: referenced tool calls, plans and cards; no dividers or raw output', () => {
    const node = emptySessionData('s');
    node.transcript = [
      { kind: 'divider', label: 'Reconnected' },
      { kind: 'message', role: 'user', text: 'hi' },
      { kind: 'toolCall', toolCallId: 't1' },
      { kind: 'plan', planId: 'p' },
      { kind: 'plan', planId: 'p' },
      { kind: 'interaction', key: 'permission-1' },
    ];
    node.toolCalls.set('t1', {
      toolCallId: 't1',
      title: 'Edit',
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: '/w/a.txt', oldText: 'a', newText: 'b' }],
      locations: [],
      rawOutput: 'huge',
    });
    node.toolCalls.set('t-unreferenced', {
      toolCallId: 't-unreferenced',
      content: [],
      locations: [],
    });
    node.plans.set('p', { planId: 'p', type: 'items', entries: [{ content: 'step' }] });
    node.interactions.set('permission-1', {
      key: 'permission-1',
      sessionId: 's',
      createdAt: '',
      detail: { kind: 'permission', title: 'Run?', options: [] },
    });
    const snap = cacheSnapshot(node, 10);
    assert.equal(snap.items.length, 5, 'divider dropped');
    assert.deepEqual(
      snap.toolCalls.map((t) => t.toolCallId),
      ['t1'],
    );
    assert.equal(snap.toolCalls[0]?.rawOutput, undefined);
    assert.equal(snap.plans.length, 1);
    assert.equal(snap.interactions.length, 1);
    assert.equal(cacheSnapshot(node, 2).items.length, 2);

    const store = newStore();
    store.addSession(record('s'), { connected: false });
    store.hydrate('s', snap);
    const s = store.getSession('s')!;
    assert.deepEqual(s.transcript[0], {
      kind: 'divider',
      label: 'Earlier history from local cache',
    });
    assert.equal(s.history, 'cache');
    assert.ok(s.toolCalls.has('t1'), 'cached tool calls are shown');
    assert.equal(s.modifiedFiles.size, 0, 'cached tool calls add no modified files (#41)');
    assert.ok(s.plans.has('p'), 'cached plans are kept for the chat');
    assert.equal(s.currentPlanId, undefined, 'but are not the current plan (#43)');
    assert.equal(
      s.interactions.get('permission-1')?.outcome,
      'No answer recorded',
      'the cache cannot tell that the user did not answer (#317)',
    );
    const items = chatItems(ctx(store), s);
    assert.equal(items[0]?.kind, 'divider');
    assert.ok(items.some((i) => i.kind === 'tool'));
    // Hydrating again (already has a transcript) changes nothing.
    store.hydrate('s', { items: [], toolCalls: [], plans: [], interactions: [] });
    assert.equal(s.transcript.length, 6);
  });

  test('an answered or cancelled request writes the cache at once, not after the debounce (#317)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-317-'));
    const logger = new MemoryLogger();
    // Both debounce windows far beyond the test: only the immediate write can produce the file in time.
    const store = new SessionStore({ logger, debounceMs: 60_000 });
    const cache = new TranscriptCache(dir, logger, 60_000);
    const service = new SessionService({
      store,
      logger,
      records: new RecordPersistence(
        { get: () => undefined, update: () => Promise.resolve() },
        60_000,
      ),
      transcripts: cache,
      connections: { connect: () => Promise.reject(new Error('not used')) },
    });
    const inner = new ScriptedBroker();
    inner.permissionAnswer = 'wait';
    const broker = new TrackingBroker(store, inner);
    broker.setInner(inner);
    store.addSession(record('s'), { connected: true });
    const request = {
      sessionId: 's',
      title: 'Run tests?',
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' as const }],
      raw: {},
    };
    /** The saved outcomes once the file holds `n` cards; fails long before the 60 s debounce would write. */
    const saved = async (n: number): Promise<string[]> => {
      const deadline = Date.now() + 2000;
      for (;;) {
        const cards = (await cache.load('s'))?.interactions ?? [];
        if (cards.length >= n && cards.every((i) => i.outcome)) return cards.map((i) => i.outcome!);
        if (Date.now() > deadline) throw new Error(`cache not written: ${JSON.stringify(cards)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    try {
      const answered = broker.requestPermission(request, new AbortController().signal);
      await waitFor(() => inner.permissions.length === 1, 1000, 'the request');
      assert.equal(
        await cache.load('s'),
        undefined,
        'an open request alone waits for the debounce',
      );
      inner.answerWaiting('yes');
      assert.deepEqual(await answered, { outcome: 'selected', optionId: 'yes' });
      assert.deepEqual(await saved(1), ['Allow']);

      const abort = new AbortController();
      const cancelled = broker.requestPermission(request, abort.signal);
      await waitFor(() => inner.permissions.length === 2, 1000, 'the second request');
      abort.abort();
      assert.deepEqual(await cancelled, { outcome: 'cancelled' });
      assert.deepEqual(await saved(2), ['Allow', 'Cancelled']);
    } finally {
      await service.dispose();
      store.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('a cache written before #317 restores "Not answered" as "No answer recorded" (#317 review)', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: false });
    const card = (key: string, outcome?: string) => ({
      key,
      sessionId: 's',
      createdAt: '',
      ...(outcome === undefined ? {} : { outcome }),
      detail: { kind: 'permission' as const, title: 'Run?', options: [] },
    });
    store.hydrate('s', {
      items: ['a', 'b', 'c'].map((key) => ({ kind: 'interaction' as const, key })),
      toolCalls: [],
      plans: [],
      interactions: [card('a', 'Not answered'), card('b'), card('c', 'Allow')],
    });
    const s = store.getSession('s')!;
    assert.deepEqual(
      ['a', 'b', 'c'].map((k) => s.interactions.get(k)?.outcome),
      ['No answer recorded', 'No answer recorded', 'Allow'],
    );
  });

  test('requests after a restart leave the cached cards alone (#315)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-p8-'));
    // Like a window reload: everything is new except the cache folder.
    const start = () => {
      const store = newStore();
      store.addSession(record('s'), { connected: true });
      return {
        store,
        broker: new TrackingBroker(store, new ScriptedBroker()),
        cache: new TranscriptCache(dir, new MemoryLogger(), 1),
      };
    };
    const askBoth = ({ broker }: ReturnType<typeof start>, title: string) => {
      const { signal } = new AbortController();
      const options = [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' as const },
      ];
      const answers = [
        broker.requestPermission({ sessionId: 's', title, options, raw: {} }, signal),
        broker.elicit({ sessionId: 's', mode: 'form', message: title, raw: {} }, signal),
      ];
      const [permission, elicitation] = broker.pendingKeys;
      assert.ok(permission && elicitation);
      return { permission, elicitation, answered: Promise.all(answers) };
    };
    const cards = (interactions: Iterable<Interaction>) =>
      [...interactions].map(({ detail, outcome }) => [
        detail.kind === 'permission' ? detail.title : detail.message,
        outcome,
      ]);
    const save = async ({ store, cache }: ReturnType<typeof start>) => {
      cache.schedule('s', () => cacheSnapshot(store.getSession('s')!, 500));
      await cache.flush();
    };

    const before = start();
    const old = askBoth(before, 'Archive old logs');
    before.broker.answerPermission(old.permission, 'yes');
    before.broker.answerElicitation(old.elicitation, { action: 'decline' });
    await old.answered;
    await save(before);
    before.store.dispose();

    const after = start();
    after.store.hydrate('s', (await after.cache.load('s'))!);
    after.store.beginReconnect('s', 'keep');
    const fresh = askBoth(after, 'Delete the release');
    const session = after.store.getSession('s')!;
    const oldCards = [
      ['Archive old logs', 'Allow'],
      ['Archive old logs', 'Declined'],
    ];
    assert.deepEqual(cards(session.interactions.values()), [
      ...oldCards,
      ['Delete the release', undefined],
      ['Delete the release', undefined],
    ]);
    assert.equal(after.broker.answerPermission(old.permission, 'yes'), false, 'old key refused');
    assert.equal(after.broker.answerElicitation(old.elicitation, { action: 'decline' }), false);

    after.broker.answerPermission(fresh.permission, 'no');
    after.broker.answerElicitation(fresh.elicitation, { action: 'decline' });
    await fresh.answered;
    await save(after);
    assert.deepEqual(cards((await after.cache.load('s'))!.interactions), [
      ...oldCards,
      ['Delete the release', 'Reject'],
      ['Delete the release', 'Declined'],
    ]);
    after.store.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('transcript cache reads version 1 files and ignores garbage', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-p8-'));
    const cache = new TranscriptCache(dir, new MemoryLogger(), 1);
    await fs.writeFile(
      path.join(dir, 'old.json'),
      JSON.stringify({
        version: 1,
        sessionId: 'old',
        savedAt: 'x',
        items: [{ kind: 'message', role: 'agent', text: 'v1' }, 42],
      }),
    );
    await fs.writeFile(
      path.join(dir, 'answers.json'),
      JSON.stringify({
        version: 2,
        sessionId: 'answers',
        savedAt: 'x',
        items: [],
        interactions: [
          {
            key: 'elicitation-1',
            sessionId: 'answers',
            createdAt: '',
            detail: { kind: 'elicitation', mode: 'form', message: 'Pick' },
            outcome: 'Accepted',
            answers: { color: 'b', tags: ['x'], bad: null, n: 2 },
          },
          {
            key: 'elicitation-2',
            sessionId: 'answers',
            createdAt: '',
            detail: { kind: 'elicitation', mode: 'form', message: 'Pick' },
            answers: 'garbage',
          },
        ],
      }),
    );
    const answers = await cache.load('answers');
    assert.deepEqual(
      answers?.interactions.map((i) => i.answers),
      [{ color: 'b', tags: ['x'], n: 2 }, undefined],
      'stored elicitation answers survive a reload; malformed ones are dropped (#95)',
    );
    await fs.writeFile(path.join(dir, 'bad.json'), '{not json');
    const old = await cache.load('old');
    assert.ok(old);
    assert.equal(old.items.length, 1);
    assert.deepEqual(old.toolCalls, []);
    assert.equal(await cache.load('bad'), undefined);
    assert.equal(await cache.load('missing'), undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('terminal output is capped with a truncated marker', () => {
    const store = new SessionStore({
      logger: new MemoryLogger(),
      debounceMs: 1,
      maxTerminalOutput: () => 10,
    });
    store.addSession(record('s'), { connected: true });
    store.terminalOutput('s', 't', '012345');
    assert.equal(store.get('s')?.terminals.get('t')?.truncated, undefined);
    store.terminalOutput('s', 't', '6789ABCD');
    const t = store.get('s')?.terminals.get('t');
    assert.ok(t);
    assert.equal(t.output, '456789ABCD');
    assert.equal(t.truncated, true);
  });

  test('a v1 client terminal shows its command line in the card and the walkthrough (#115)', () => {
    const store = newStore();
    const s = store.addSession(record('s'), { connected: true });
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 't',
        replace: true,
        patch: {
          title: 'Run node',
          kind: 'execute',
          status: 'in_progress',
          content: [{ type: 'terminal', terminalId: 'term-1' }],
        },
      },
    ]);
    store.terminalCreated('s', 'term-1', commandLine('node', ['-e', "console.log('hi')"]), '/w');
    store.terminalCreated('missing', 'term-1', 'ignored', '/w');
    const t = store.get('s')?.terminals.get('term-1');
    assert.ok(t);
    assert.equal(t.command, `node -e 'console.log('\\''hi'\\'')'`);
    assert.equal(t.cwd, '/w');
    const tool = chatItems(ctx(store), s).find((i) => i.kind === 'tool');
    const block = tool?.kind === 'tool' ? tool.blocks[0] : undefined;
    assert.ok(block?.type === 'terminal');
    assert.equal(
      block.command,
      t.command,
      'the card header shows the command, not the terminal ID',
    );
    const node = store.get('s');
    assert.ok(node);
    const call = node.toolCalls.get('t');
    assert.ok(call);
    assert.equal(commandText(call, node.terminals), t.command, 'the walkthrough lists the command');
  });

  test('a restored cache keeps terminal headers, not their output (#115 review)', async () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true });
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 't',
        replace: true,
        patch: {
          title: 'Run node',
          kind: 'execute',
          status: 'completed',
          content: [{ type: 'terminal', terminalId: 'term-x-1' }],
        },
      },
    ]);
    store.terminalCreated('s', 'term-x-1', 'node -e 1', '/w');
    store.terminalOutput('s', 'term-x-1', 'secret-ish output');
    store.terminalExit('s', 'term-x-1', { exitCode: 0, signal: null });
    store.terminalCreated('s', 'term-x-2', 'not shown by a cached call', '/w');
    const node = store.get('s');
    assert.ok(node);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-term-cache-'));
    try {
      const cache = new TranscriptCache(dir, new MemoryLogger(), 1);
      cache.schedule('s', () => cacheSnapshot(node, 10));
      await cache.flush();
      const loaded = await cache.load('s');
      assert.ok(loaded);
      assert.deepEqual(loaded.terminals, [
        {
          terminalId: 'term-x-1',
          output: '',
          command: 'node -e 1',
          cwd: '/w',
          exitStatus: { exitCode: 0, signal: null },
        },
      ]);
      const restored = newStore();
      const r = restored.addSession(record('s'), { connected: false });
      restored.hydrate('s', loaded);
      const tool = chatItems(ctx(restored), r).find((i) => i.kind === 'tool');
      const block = tool?.kind === 'tool' ? tool.blocks[0] : undefined;
      assert.ok(block?.type === 'terminal');
      assert.equal(block.command, 'node -e 1', 'the header is the command, not the terminal ID');
      assert.equal(block.exitCode, 0);
      assert.equal(block.output, '');
      // Files written before have no terminals; malformed entries are dropped.
      await fs.writeFile(
        path.join(dir, (await fs.readdir(dir))[0] ?? ''),
        JSON.stringify({
          version: 2,
          sessionId: 's',
          savedAt: 'x',
          items: [],
          terminals: [{ terminalId: 1 }, null, { terminalId: 'ok', command: 3 }],
        }),
      );
      assert.deepEqual((await cache.load('s'))?.terminals, [
        { terminalId: 'ok', output: '', command: undefined, cwd: undefined, exitStatus: undefined },
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  suite('terminals of an earlier agent process are stale, not running (#351)', () => {
    const toolCall = (toolCallId: string, terminalId: string): InternalEvent => ({
      type: 'ToolCallUpsert',
      toolCallId,
      replace: true,
      patch: {
        title: `Run ${terminalId}`,
        kind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId }],
      },
    });
    /** The terminal block of a tool call's card: earlier terminals move to a new key (#352). */
    const block = (store: SessionStore, toolCallId: string, nodeId = 's') => {
      const node = store.get(nodeId);
      assert.ok(node);
      for (const i of chatItems(ctx(store), node)) {
        if (i.kind !== 'tool' || i.toolCallId !== toolCallId) continue;
        const b = i.blocks.find((x) => x.type === 'terminal');
        if (b?.type === 'terminal') return b;
      }
      assert.fail(`no terminal card for ${toolCallId}`);
    };
    const shows = (store: SessionStore, toolCallId: string, nodeId = 's') => {
      const b = block(store, toolCallId, nodeId);
      if (b.running) return 'running';
      if (b.detached) return 'detached';
      return b.signal ? `killed (${b.signal})` : `exit ${String(b.exitCode)}`;
    };

    test('a reconnect without replay: kept cards stop spinning', () => {
      const store = newStore();
      store.addSession(record('s'), { connected: true });
      store.apply('s', [toolCall('a', 'term-a'), toolCall('b', 'term-b')]);
      store.terminalOutput('s', 'term-a', 'still going');
      store.terminalOutput('s', 'term-b', 'done');
      store.terminalExit('s', 'term-b', { exitCode: 0, signal: null });
      assert.equal(shows(store, 'a'), 'running');
      store.setConnected('s', false);
      assert.equal(shows(store, 'a'), 'detached');
      store.beginReconnect('s', 'keep');
      store.setConnected('s', true);
      assert.equal(shows(store, 'a'), 'detached', 'no spinner forever');
      assert.equal(shows(store, 'b'), 'exit 0', 'a finished terminal keeps its status');
      assert.equal(block(store, 'a').output, 'still going');
    });

    test('cards restored from the cache stay without a spinner once connected', () => {
      const store = newStore();
      store.addSession(record('s'), { connected: false });
      store.hydrate('s', {
        items: [{ kind: 'toolCall', toolCallId: 'a' }],
        toolCalls: [
          {
            toolCallId: 'a',
            kind: 'execute',
            status: 'in_progress',
            content: [{ type: 'terminal', terminalId: 'term-a' }],
            locations: [],
          },
        ],
        plans: [],
        interactions: [],
        terminals: [{ terminalId: 'term-a', output: '', command: 'sleep 100' }],
      });
      store.beginReconnect('s', 'keep');
      store.setConnected('s', true);
      assert.equal(shows(store, 'a'), 'detached');
    });

    test('a v1 replay brings back only tool calls: their terminals are stale too (review)', () => {
      const store = newStore();
      store.addSession(record('s'), { connected: true, protocolVersion: 1 });
      store.beginReconnect('s', 'replay');
      store.apply('s', [toolCall('a', 'term-a')]);
      store.endReplay('s', true);
      store.setConnected('s', true);
      assert.equal(shows(store, 'a'), 'detached', 'no terminal state, still no spinner');
      assert.equal(
        block(store, 'a').terminalId,
        'term-a',
        'no internal key in the header (#352 review)',
      );
    });

    test('a cache written before #115 has no terminals: restored cards are stale (review)', () => {
      const store = newStore();
      store.addSession(record('s'), { connected: false });
      store.hydrate('s', {
        items: [{ kind: 'toolCall', toolCallId: 'a' }],
        toolCalls: [
          {
            toolCallId: 'a',
            kind: 'execute',
            status: 'completed',
            content: [{ type: 'terminal', terminalId: 'term-a' }],
            locations: [],
          },
        ],
        plans: [],
        interactions: [],
      });
      store.beginReconnect('s', 'keep');
      store.setConnected('s', true);
      assert.equal(shows(store, 'a'), 'detached');
    });

    test('a live tool call before its first terminal update still shows a spinner (review)', () => {
      const store = newStore();
      store.addSession(record('s'), { connected: true, protocolVersion: 2 });
      store.apply('s', [toolCall('a', 'term-a')]);
      assert.equal(shows(store, 'a'), 'running');
    });

    test('a subagent whose replay ends after its root: its terminals are stale (review)', () => {
      const store = newStore();
      store.addSession(record('s'), { connected: true, protocolVersion: 2 });
      store.beginReconnect('s', 'replay');
      store.apply('s', [{ type: 'ReplayComplete' }]);
      store.setConnected('s', true);
      store.apply('s', [{ type: 'SubagentUpsert', childId: 'c1', patch: { title: 'child' } }]);
      store.apply('c1', [
        toolCall('a', 'term-c'),
        { type: 'TerminalUpsert', terminalId: 'term-c', command: 'sleep 100' },
      ]);
      store.apply('c1', [{ type: 'ReplayComplete' }]);
      assert.equal(shows(store, 'a', 'c1'), 'detached');
    });

    test("a subagent's replay_complete after the first live turn leaves its terminals alone (#352 review)", () => {
      const store = newStore();
      store.addSession(record('s'), { connected: true, protocolVersion: 2 });
      store.beginReconnect('s', 'replay');
      store.apply('s', [{ type: 'ReplayComplete' }]);
      store.setConnected('s', true);
      store.setPromptInFlight('s', true);
      store.apply('s', [{ type: 'SubagentUpsert', childId: 'c1', patch: { title: 'child' } }]);
      store.apply('c1', [
        toolCall('a', 'term-c'),
        { type: 'TerminalUpsert', terminalId: 'term-c', command: 'sleep 100' },
        { type: 'ReplayComplete' },
      ]);
      assert.equal(shows(store, 'a', 'c1'), 'running');
      assert.equal(store.get('c1')?.terminals.get('term-c')?.earlier, undefined, 'not moved');
    });

    test('a replay: terminals it leaves unfinished are stale after it ends, not during it', () => {
      const store = newStore();
      store.addSession(record('s'), { connected: true });
      store.beginReconnect('s', 'replay');
      store.apply('s', [
        toolCall('a', 'term-a'),
        { type: 'TerminalUpsert', terminalId: 'term-a', command: 'sleep 100' },
      ]);
      store.terminalOutput('s', 'term-a', 'replayed output');
      assert.equal(store.get('s')?.terminals.get('term-a')?.stale, undefined);
      assert.equal(
        store.get('s')?.terminals.get('term-a')?.earlier,
        undefined,
        'not moved during it',
      );
      store.endReplay('s', true);
      store.setConnected('s', true);
      assert.equal(shows(store, 'a'), 'detached');
    });

    suite('a v2 agent that reuses terminal IDs leaves the old cards alone (#352)', () => {
      const reuse = (store: SessionStore) => {
        store.apply('s', [
          toolCall('new', 'term-a'),
          { type: 'TerminalUpsert', terminalId: 'term-a', command: 'npm test' },
          { type: 'TerminalOutputChunk', terminalId: 'term-a', dataBase64: b64('new output') },
        ]);
      };
      const b64 = (text: string) => Buffer.from(text).toString('base64');
      /** The store key of the terminal a tool call shows. */
      const keyOf = (store: SessionStore, toolCallId: string, nodeId = 's') =>
        (
          store.get(nodeId)?.toolCalls.get(toolCallId)?.content[0] as
            { terminalId?: string } | undefined
        )?.terminalId;
      const assertNew = (store: SessionStore) => {
        assert.equal(shows(store, 'new'), 'running');
        assert.equal(block(store, 'new').command, 'npm test');
        assert.equal(block(store, 'new').output, 'new output');
      };

      test('after a reconnect without replay', () => {
        const store = newStore();
        store.addSession(record('s'), { connected: true, protocolVersion: 2 });
        store.apply('s', [
          toolCall('old', 'term-a'),
          { type: 'TerminalUpsert', terminalId: 'term-a', command: 'make' },
          { type: 'TerminalOutputChunk', terminalId: 'term-a', dataBase64: b64('old output') },
          {
            type: 'TerminalUpsert',
            terminalId: 'term-a',
            exitStatus: { exitCode: 2, signal: null },
          },
          toolCall('running', 'term-b'),
          { type: 'TerminalUpsert', terminalId: 'term-b', command: 'sleep 100' },
        ]);
        store.beginReconnect('s', 'keep');
        store.setConnected('s', true);
        reuse(store);
        store.apply('s', [toolCall('new-b', 'term-b')]);
        assertNew(store);
        assert.equal(block(store, 'old').command, 'make');
        assert.equal(block(store, 'old').output, 'old output');
        assert.equal(shows(store, 'old'), 'exit 2');
        assert.equal(keyOf(store, 'old'), 'term-a (earlier)');
        assert.equal(
          block(store, 'old').terminalId,
          'term-a',
          'the card shows the reported ID (review)',
        );
        assert.equal(shows(store, 'running'), 'detached', 'a stale card stays stale');
        assert.equal(block(store, 'running').command, 'sleep 100');
        assert.equal(shows(store, 'new-b'), 'running', 'a new tool call before its first update');
        store.apply('s', [
          {
            type: 'TerminalUpsert',
            terminalId: 'term-a',
            exitStatus: { exitCode: 0, signal: null },
          },
        ]);
        assert.equal(shows(store, 'new'), 'exit 0');
        assert.equal(shows(store, 'old'), 'exit 2');
      });

      test('content sent again for an earlier tool call keeps its moved terminal (review)', () => {
        const store = newStore();
        store.addSession(record('s'), { connected: true, protocolVersion: 2 });
        store.apply('s', [
          toolCall('old', 'term-a'),
          { type: 'TerminalUpsert', terminalId: 'term-a', command: 'sleep 100' },
        ]);
        store.beginReconnect('s', 'keep');
        store.setConnected('s', true);
        // The resumed agent reports the interrupted call as failed, with its content again.
        store.apply('s', [
          {
            type: 'ToolCallUpsert',
            toolCallId: 'old',
            replace: false,
            patch: { status: 'failed', content: [{ type: 'terminal', terminalId: 'term-a' }] },
          },
        ]);
        assert.equal(keyOf(store, 'old'), 'term-a (earlier)');
        assert.equal(shows(store, 'old'), 'detached', 'no spinner forever');
        assert.equal(block(store, 'old').command, 'sleep 100');
        // A full replacement and a content chunk are relinked too; a new tool call keeps the ID as sent.
        store.apply('s', [
          {
            type: 'ToolCallUpsert',
            toolCallId: 'old',
            replace: true,
            patch: { status: 'failed', content: [{ type: 'terminal', terminalId: 'term-a' }] },
          },
          {
            type: 'ToolCallContentChunk',
            toolCallId: 'old',
            content: { type: 'terminal', terminalId: 'term-a' },
          },
        ]);
        assert.deepEqual(store.get('s')?.toolCalls.get('old')?.content, [
          { type: 'terminal', terminalId: 'term-a (earlier)' },
          { type: 'terminal', terminalId: 'term-a (earlier)' },
        ]);
        reuse(store);
        assertNew(store);
        assert.equal(keyOf(store, 'new'), 'term-a');
        assert.equal(block(store, 'old').command, 'sleep 100');
      });

      test('after a second reconnect: each earlier terminal keeps its own key', () => {
        const store = newStore();
        store.addSession(record('s'), { connected: true, protocolVersion: 2 });
        store.apply('s', [
          toolCall('old', 'term-a'),
          { type: 'TerminalUpsert', terminalId: 'term-a', command: 'make' },
        ]);
        store.beginReconnect('s', 'keep');
        reuse(store);
        store.beginReconnect('s', 'keep');
        store.setConnected('s', true);
        assert.equal(keyOf(store, 'old'), 'term-a (earlier)', 'not moved twice');
        assert.equal(keyOf(store, 'new'), 'term-a (earlier 2)');
        assert.equal(block(store, 'new').terminalId, 'term-a');
        assert.equal(block(store, 'new').command, 'npm test');
        assert.equal(shows(store, 'new'), 'detached');
      });

      test('after a window reload: cache entries, moved or not, are moved once', () => {
        const store = newStore();
        store.addSession(record('s'), { connected: true, protocolVersion: 2 });
        store.apply('s', [
          toolCall('old', 'term-a'),
          { type: 'TerminalUpsert', terminalId: 'term-a', command: 'make' },
        ]);
        store.beginReconnect('s', 'keep');
        reuse(store);
        const node = store.get('s');
        assert.ok(node);
        const cached = JSON.parse(JSON.stringify(cacheSnapshot(node, 100))) as Parameters<
          SessionStore['hydrate']
        >[1];
        const restored = newStore();
        restored.addSession(record('s'), { connected: false, protocolVersion: 2 });
        restored.hydrate('s', cached);
        restored.beginReconnect('s', 'keep');
        restored.setConnected('s', true);
        assert.equal(keyOf(restored, 'old'), 'term-a (earlier)');
        assert.equal(keyOf(restored, 'new'), 'term-a (earlier 2)');
        assert.equal(block(restored, 'old').terminalId, 'term-a', 'the label survives the cache');
        assert.equal(block(restored, 'new').command, 'npm test');
        restored.apply('s', [
          toolCall('third', 'term-a'),
          { type: 'TerminalUpsert', terminalId: 'term-a', command: 'ls' },
        ]);
        assert.equal(shows(restored, 'third'), 'running');
        assert.equal(block(restored, 'third').command, 'ls');
        assert.equal(shows(restored, 'new'), 'detached', 'the restored cards keep their terminals');
        assert.equal(block(restored, 'old').command, 'make');
      });

      test('after a replay', () => {
        const store = newStore();
        store.addSession(record('s'), { connected: true, protocolVersion: 2 });
        store.beginReconnect('s', 'replay');
        store.apply('s', [
          toolCall('old', 'term-a'),
          { type: 'TerminalUpsert', terminalId: 'term-a', command: 'make' },
          { type: 'TerminalOutputChunk', terminalId: 'term-a', dataBase64: b64('old output') },
          { type: 'ReplayComplete' },
        ]);
        store.setConnected('s', true);
        reuse(store);
        assertNew(store);
        assert.equal(block(store, 'old').output, 'old output');
        assert.equal(shows(store, 'old'), 'detached');
      });
    });
  });

  test('status, context value, banner and composer for each connection issue', () => {
    const store = newStore();
    const s = store.addSession(record('s'), { connected: false });
    const banner = () => chatView(ctx(store), s).header.connection;
    assert.equal(statusOf(store, s).label, 'Disconnected');
    assert.match(sessionContextValue(store, s), /\bdisconnected\b/);
    assert.equal(banner()?.canReconnect, true);

    store.setIssue('s', { kind: 'reconnecting' });
    assert.equal(statusOf(store, s).icon, 'sync~spin');
    assert.doesNotMatch(sessionContextValue(store, s), /\bdisconnected\b/);
    assert.deepEqual(banner(), {
      message: 'Reconnecting to the agent…',
      canReconnect: false,
      busy: true,
    });

    store.setIssue('s', { kind: 'exited', code: 3 });
    assert.equal(statusOf(store, s).label, 'Disconnected — agent exited (code 3)');
    assert.equal(banner()?.message, 'Agent exited (code 3).');
    assert.equal(chatView(ctx(store), s).composer.enabled, false);

    store.setIssue('s', { kind: 'cannotReconnect' });
    assert.equal(banner()?.canReconnect, false);
    assert.match(chatView(ctx(store), s).composer.disabledReason ?? '', /Read-only/);

    store.setIssue('s', { kind: 'missingFolder', path: '/gone' });
    assert.match(banner()?.message ?? '', /\/gone no longer exists/);
    store.setIssue('s', { kind: 'failed', message: 'nope' });
    assert.equal(issueLabel(s.issue), 'reconnect failed');
    assert.deepEqual(banner(), {
      message: 'Reconnecting failed: nope',
      canReconnect: true,
      busy: false,
      canStartNew: true,
      canArchive: true,
    });
    // #152: a remembered failure says it is not retried; archived sessions offer no Archive.
    store.updateRecord('s', { reconnectFailed: { at: 'x', message: 'nope' }, archived: true });
    assert.match(banner()?.message ?? '', /nope\. Sunbeam will not retry automatically\./);
    assert.equal(banner()?.canArchive, false);

    store.setConnected('s', true);
    assert.equal(s.issue, undefined, 'connecting clears the issue');
    assert.equal(banner(), undefined);
    assert.doesNotMatch(sessionContextValue(store, s), /\bdisconnected\b/);
  });

  test('a terminal without exit status is not shown as running once disconnected', () => {
    const store = newStore();
    const s = store.addSession(record('s'), { connected: true });
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 't',
        replace: true,
        patch: {
          title: 'Run',
          status: 'in_progress',
          content: [{ type: 'terminal', terminalId: 'x' }],
        },
      },
    ]);
    store.terminalOutput('s', 'x', 'out');
    const block = () => {
      const tool = chatItems(ctx(store), s).find((i) => i.kind === 'tool');
      return tool?.kind === 'tool' ? tool.blocks[0] : undefined;
    };
    const live = block();
    assert.ok(live?.type === 'terminal' && live.running);
    store.setConnected('s', false);
    const b = block();
    assert.ok(b?.type === 'terminal' && !b.running && b.detached, 'no invented final status');
    assert.equal(
      chatItems(ctx(store), s).find((i) => i.kind === 'tool')?.kind === 'tool' &&
        (chatItems(ctx(store), s).find((i) => i.kind === 'tool') as { status: string }).status,
      'in_progress',
      'tool calls stay as last reported',
    );
  });

  test('status bar shows reconnect progress', () => {
    const store = newStore();
    store.addSession(record('a'), { connected: false });
    store.addSession(record('b'), { connected: false });
    store.setIssue('a', { kind: 'reconnecting' });
    const summary = summarize(store, (id) => id);
    assert.equal(summary.reconnecting, 1);
    assert.equal(statusBarText(summary), '$(sync~spin) reconnecting 1');
    store.setIssue('a', undefined);
    assert.equal(statusBarText(summarize(store, (id) => id)), '$(hubot) 2 idle');
  });

  test('error toasts: once per session per minute', () => {
    let now = 0;
    const throttle = new ErrorThrottle(() => now);
    assert.ok(throttle.allow('s'));
    assert.ok(!throttle.allow('s'));
    assert.ok(throttle.allow('t'), 'per session');
    now = 59_999;
    assert.ok(!throttle.allow('s'));
    now = 60_000;
    assert.ok(throttle.allow('s'));
  });

  test('import items: newest first, title or short id, folder relative to the workspace', () => {
    const items = importItems(
      [
        { sessionId: 'aaaaaaaa-1111', cwd: '/w/proj/sub', updatedAt: '2026-12-01T10:00:00Z' },
        { sessionId: 'b', cwd: '/elsewhere', title: 'Newer', updatedAt: '2026-12-08T10:00:00Z' },
      ],
      ['/w/proj'],
    );
    assert.deepEqual(
      items.map((i) => [i.label, i.description, i.value]),
      [
        ['Newer', '/elsewhere · 2026-12-08 10:00', 'b'],
        ['aaaaaaaa', 'proj/sub · 2026-12-01 10:00', 'aaaaaaaa-1111'],
      ],
    );
    assert.ok(items.every((i) => !i.picked));
  });
});

// ---------------- reload against the mock agent ----------------

interface Rig {
  service: SessionService;
  store: SessionStore;
  broker: ScriptedBroker;
  connections: AcpConnection[];
  launches: number;
  peak: number;
  /** Implementations launched, in order (`-` when the harness has none; #150). */
  variants: string[];
  /** The implementation a launch without a variant uses (#150). */
  preferred: 'local' | 'registry';
}

/** #150: a harness with two implementations; each is a mock scenario. */
type VariantScenarios = Record<string, { local: string; registry: string }>;

/** A "window": store + service over shared persistence. The harness id is the mock scenario name. */
function window(
  kv: Map<string, unknown>,
  cacheDir: string,
  concurrency = 3,
  log?: { sinks: SessionLogSinks; level: TrafficLevel },
  variantScenarios: VariantScenarios = {},
  ensureHarnessReady?: (harnessId: string, variant?: 'local' | 'registry') => Promise<void>,
  /** Startup commands marked `rerunOnReconnect` (#302: none may run after an abandoned reconnect). */
  rerun: string[] = [],
  /** #317 review: the transcript cache's debounce; long to see only immediate writes. */
  cacheDebounceMs = 1,
  /** Setting `transcript.cacheItems` (#316: 0 turns the cache off). */
  cacheItems?: number,
): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
  const rig: Rig = {
    store,
    broker,
    connections: [],
    launches: 0,
    peak: 0,
    variants: [],
    preferred: 'local',
    service: undefined as unknown as SessionService,
  };
  let active = 0;
  let logSequence = 0;
  const kvStore = {
    get: (k: string) => kv.get(k),
    update: (k: string, v: unknown) => {
      kv.set(k, v);
      return Promise.resolve();
    },
  };
  rig.service = new SessionService({
    store,
    logger,
    queues: new QueuePersistence(kvStore),
    ...(cacheItems === undefined ? {} : { cacheItems: () => cacheItems }),
    reconnectConcurrency: () => concurrency,
    ...(rerun.length
      ? {
          startOptions: () => ({
            configOptions: [],
            startupCommands: rerun.map((text) => ({ text, rerunOnReconnect: true })),
          }),
        }
      : {}),
    records: new RecordPersistence(kvStore, 1),
    transcripts: new TranscriptCache(cacheDir, logger, cacheDebounceMs),
    connections: {
      ...(ensureHarnessReady ? { ensureHarnessReady } : {}),
      connect: async (harnessId, cwd, forSession, variant, options) => {
        if (!options?.skipReadyWait && ensureHarnessReady) {
          await ensureHarnessReady(harnessId, variant);
        }
        rig.launches++;
        const scenarios = variantScenarios[harnessId];
        const launchVariant = scenarios ? (variant ?? rig.preferred) : undefined;
        rig.variants.push(launchVariant ?? '-');
        active++;
        rig.peak = Math.max(rig.peak, active);
        try {
          const c = await AcpConnection.start({
            harnessId,
            harnessName: harnessId,
            launch: mockLaunch(launchVariant ? scenarios![launchVariant] : harnessId),
            launchVariant,
            processCwd: cwd,
            preferV2: harnessId.endsWith('-v2'),
            clientInfo: { name: 'test', title: 'Test', version: '0' },
            trafficLog: new TrafficLog(
              harnessId,
              ++logSequence,
              log?.sinks.factory ?? (() => new MemorySink()),
              () => log?.level ?? 'off',
              forSession,
            ),
            files: new NodeFileAccess(),
            broker: () => tracking,
            logger,
          });
          rig.connections.push(c);
          return c;
        } finally {
          active--;
        }
      },
    },
  });
  return rig;
}

/** Closes a window the way a reload does: caches written, processes stopped. */
async function closeWindow(rig: Rig): Promise<void> {
  await rig.service.dispose();
  for (const c of rig.connections) await c.shutdown();
}

function texts(store: SessionStore, id: string): string[] {
  return (store.get(id)?.transcript ?? []).flatMap((t) =>
    t.kind === 'message' ? [`${t.role}:${t.text}`] : t.kind === 'divider' ? [`— ${t.label}`] : [],
  );
}

suite('phase 8: reconnect after reload (mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  let cacheDir: string;
  const rigs: Rig[] = [];

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-p8-')));
    cacheDir = path.join(dir, '.cache');
    await fs.writeFile(path.join(dir, 'a.txt'), 'line1\n');
  });

  teardown(async () => {
    for (const r of rigs.splice(0)) {
      for (const c of r.connections) c.dispose();
      await r.service.dispose();
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  const open = (
    kv: Map<string, unknown>,
    concurrency?: number,
    log?: { sinks: SessionLogSinks; level: TrafficLevel },
    variantScenarios?: VariantScenarios,
    ensureHarnessReady?: (harnessId: string, variant?: 'local' | 'registry') => Promise<void>,
    rerun?: string[],
    cacheItems?: number,
  ) => {
    const r = window(
      kv,
      cacheDir,
      concurrency,
      log,
      variantScenarios,
      ensureHarnessReady,
      rerun,
      undefined,
      cacheItems,
    );
    rigs.push(r);
    return r;
  };

  /** Prompts that reached the agent as user messages. */
  const userTexts = (store: SessionStore, id: string) =>
    texts(store, id).filter((t) => t.startsWith('user:'));

  for (const [scenario, cacheItems] of [
    ['reconnect-resume', undefined],
    ['reconnect-load', undefined],
    ['reconnect-v2', undefined],
    ['reconnect-resume', 0],
  ] as const)
    test(`#316: queued prompts come back to the composer after a reload, unsent (${scenario}${
      cacheItems === 0 ? ', no transcript cache' : ''
    })`, async () => {
      const kv = new Map<string, unknown>();
      const before = open(kv, undefined, undefined, undefined, undefined, undefined, cacheItems);
      const s = await before.service.startSession(scenario, dir);
      await before.service.prompt(s.id, 'hello');
      // A turn still running when the window closes: what is typed meanwhile waits in the queue.
      before.store.setPromptInFlight(s.id, true);
      const file = { uri: `file://${dir}/a.txt`, name: 'a.txt' };
      const selection = { uri: `file://${dir}/a.txt`, name: 'a.txt:1', text: 'line1' };
      const image = { uri: '', name: 'shot.png', image: { data: 'aGk=', mimeType: 'image/png' } };
      await before.service.submit(s.id, 'first queued', [file]);
      await before.service.submit(s.id, 'second queued', [selection, image]);
      await closeWindow(before);

      const after = open(kv, undefined, undefined, undefined, undefined, undefined, cacheItems);
      await after.service.restore();
      await after.service.reconnect(s.id);
      after.store.flush();
      await new Promise((res) => setTimeout(res, 50));
      const node = after.store.getSession(s.id)!;
      assert.equal(node.connected, true);
      assert.deepEqual(node.queuedPrompts, [], 'nothing waits to be sent');
      assert.ok(
        !userTexts(after.store, s.id).some((t) => t.includes('queued')),
        'not sent to the agent',
      );
      const draft = after.store.takeRestoredDraft(s.id);
      assert.equal(draft?.text, 'first queued\n\nsecond queued', 'in their original order');
      assert.deepEqual(draft.attachments, [file, selection], 'the image is left out');
      assert.deepEqual(draft.droppedImages, ['shot.png']);
      // Taken by a chat panel: saved until the composer's own draft (#281) holds it, then the saved copy goes.
      await new Promise((res) => setTimeout(res, 0));
      assert.equal(
        (kv.get(QUEUED_PROMPTS_KEY) as Record<string, unknown[]>)[s.id]?.length,
        1,
        'kept while handed',
      );
      after.store.confirmHandedDraft(s.id, draft.id);
      await new Promise((res) => setTimeout(res, 0));
      assert.equal((kv.get(QUEUED_PROMPTS_KEY) as Record<string, unknown>)[s.id], undefined);
    });

  test('#316: a draft handed to a composer that never saved it comes back after a reload', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const s = await before.service.startSession('reconnect-resume', dir);
    await before.service.prompt(s.id, 'hello');
    before.store.setPromptInFlight(s.id, true);
    await before.service.submit(s.id, 'queued');
    await before.service.cancel(s.id).catch(() => undefined);
    assert.equal(before.store.takeRestoredDraft(s.id)?.text, 'queued', 'taken, never confirmed');
    await closeWindow(before);
    const after = open(kv);
    await after.service.restore();
    assert.equal(after.store.takeRestoredDraft(s.id)?.text, 'queued');
  });

  test('#316: a never-prompted session started fresh on reconnect takes its restored prompts along', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const s = await before.service.startSession('reconnect-resume', dir);
    // A replacement (Reset, /clear) that holds the handed-over queue before its first prompt ran.
    before.store.setPromptInFlight(s.id, true);
    await before.service.submit(s.id, 'handed over');
    assert.equal(before.store.getSession(s.id)?.record.neverPrompted, true);
    await closeWindow(before);

    const after = open(kv);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), 'startedFresh');
    const fresh = after.store.topLevel().find((t) => t.id !== s.id)!;
    assert.equal(after.store.getSession(s.id), undefined);
    assert.equal(after.store.takeRestoredDraft(fresh.id)?.text, 'handed over');
    await new Promise((res) => setTimeout(res, 0));
    const saved = kv.get(QUEUED_PROMPTS_KEY) as Record<string, unknown[]>;
    assert.equal(saved[s.id], undefined);
    assert.equal(saved[fresh.id]?.length, 1, 'kept until the new composer saved it');
  });

  test('#316: a window closing in order keeps a prompt not sent yet as queued, a sent one not at all', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const [a, b] = [
      await before.service.startSession('reconnect-resume', dir),
      await before.service.startSession('reconnect-resume', dir),
    ];
    for (const s of [a, b]) {
      await before.service.prompt(s.id, 'hello');
      before.store.setPromptInFlight(s.id, true);
      await before.service.submit(s.id, `queued ${s.id === a.id ? 'a' : 'b'}`);
      before.store.takeQueuedPrompt(s.id, undefined, { sending: true });
    }
    // a: its turn runs (the request is out); b: it still waits for its mark to be stored.
    before.store.setPromptInFlight(b.id, false);
    await closeWindow(before);

    const after = open(kv);
    await after.service.restore();
    assert.equal(after.store.takeRestoredDraft(a.id), undefined, 'sent: not back');
    const draft = after.store.takeRestoredDraft(b.id);
    assert.equal(draft?.text, 'queued b');
    assert.equal(draft.maybeSent, undefined, 'never sent: no note');
  });

  test('#316: a queued prompt sent before the reload does not come back', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const s = await before.service.startSession('reconnect-resume', dir);
    await before.service.prompt(s.id, 'hello');
    before.store.setPromptInFlight(s.id, true);
    await before.service.submit(s.id, 'queued then sent');
    assert.equal(
      (kv.get(QUEUED_PROMPTS_KEY) as Record<string, unknown[]>)[s.id]?.length,
      1,
      'saved at once, before the store debounce',
    );
    before.store.setPromptInFlight(s.id, false);
    await waitFor(
      () => userTexts(before.store, s.id).includes('user:queued then sent'),
      5000,
      'queued prompt sent',
    );
    await waitFor(() => before.store.get(s.id)?.state === 'idle', 5000, 'turn ended');
    await closeWindow(before);

    const after = open(kv);
    await after.service.restore();
    assert.equal(after.store.takeRestoredDraft(s.id), undefined);
    assert.deepEqual(kv.get(QUEUED_PROMPTS_KEY), {});
  });

  test('#316: a window closing while a queued prompt is sent gives it back with a note', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const s = await before.service.startSession('reconnect-resume', dir);
    await before.service.prompt(s.id, 'hello');
    before.store.setPromptInFlight(s.id, true);
    await before.service.submit(s.id, 'maybe sent');
    await before.service.submit(s.id, 'still queued');
    // A crash while the prompt is being sent: no orderly shutdown, only what was stored.
    before.store.takeQueuedPrompt(s.id, undefined, { sending: true });
    await new Promise((res) => setTimeout(res, 0));

    const after = open(kv);
    await after.service.restore();
    const draft = after.store.takeRestoredDraft(s.id);
    assert.equal(draft?.text, 'maybe sent\n\nstill queued');
    assert.equal(draft.maybeSent, true);
    assert.deepEqual(restoreNotices(draft), [MAYBE_SENT_NOTICE]);
  });

  test('#316: saved prompts of a deleted session are dropped; a draft no panel took survives reloads', async () => {
    const kv = new Map<string, unknown>();
    kv.set(QUEUED_PROMPTS_KEY, { gone: [{ text: 'orphan', attachments: [] }] });
    const before = open(kv);
    const s = await before.service.startSession('reconnect-resume', dir);
    await before.service.prompt(s.id, 'hello');
    before.store.setPromptInFlight(s.id, true);
    await before.service.submit(s.id, 'queued');
    await closeWindow(before);
    // Two reloads without a chat panel taking the draft: it stays saved.
    const middle = open(kv);
    await middle.service.restore();
    await closeWindow(middle);
    const after = open(kv);
    await after.service.restore();
    assert.equal(after.store.takeRestoredDraft(s.id)?.text, 'queued');
    assert.equal((kv.get(QUEUED_PROMPTS_KEY) as Record<string, unknown>)['gone'], undefined);
  });

  test('resume, load and neither: each follows its path; replay vs cache; subagents; missing cwd', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const missingDir = path.join(dir, 'will-be-deleted');
    await fs.mkdir(missingDir);
    const resume = await before.service.startSession('reconnect-resume', dir);
    const load = await before.service.startSession('reconnect-load', dir);
    const none = await before.service.startSession('reconnect-none', dir);
    const missing = await before.service.startSession('reconnect-resume', missingDir);
    for (const s of [resume, load, none, missing])
      await before.service.prompt(s.id, `hello ${s.id}`);
    before.store.flush();
    assert.ok(before.store.get(`kept-${resume.id}`));
    assert.ok(before.store.get(`gone-${resume.id}`));
    await closeWindow(before);
    await fs.rm(missingDir, { recursive: true });

    // ---- the reload ----
    const after = open(kv);
    const { store, service } = after;
    await service.restore();
    for (const s of [resume, load, none, missing]) {
      assert.equal(store.get(s.id)?.state, 'unknown', 'shown disconnected right away');
      assert.equal(store.getSession(s.id)?.history, 'cache');
    }
    assert.equal(store.getSession(missing.id)?.issue?.kind, 'missingFolder');
    assert.deepEqual(texts(store, none.id), [
      '— Earlier history from local cache',
      `user:hello ${none.id}`,
      'agent:live answer',
    ]);

    const outcomes = await service.reconnectAll();
    assert.deepEqual(outcomes.sort(), ['cannotReconnect', 'loaded', 'resumed']);
    assert.equal(after.launches, 3, 'no launch for the missing folder');

    // Resume (v1, no replay): cached transcript kept, a divider, only re-announced children shown.
    assert.equal(store.get(resume.id)?.state, 'idle');
    assert.deepEqual(texts(store, resume.id), [
      '— Earlier history from local cache',
      `user:hello ${resume.id}`,
      'agent:live answer',
      '— Reconnected',
    ]);
    assert.ok(store.get(resume.id)?.toolCalls.has('call-edit'), 'cached tool call');
    assert.equal(
      store.get(resume.id)?.modifiedFiles.size,
      0,
      'a restarted session starts with no modified files (#41)',
    );
    await waitFor(() => !!store.get(`kept-${resume.id}`), 3000, 're-announced child');
    const kept = store.get(`kept-${resume.id}`) as SubagentNode;
    assert.equal(kept.canCancel, true);
    assert.equal(kept.state, 'running');
    assert.equal(store.get(`gone-${resume.id}`), undefined, 'not re-announced → not shown');

    // Load: the replay replaces the cache; historical subagent updates grant nothing until re-announced.
    assert.deepEqual(texts(store, load.id), [
      'user:earlier prompt',
      'agent:earlier answer',
      '— History replayed by the agent — reconnected',
    ]);
    assert.equal(store.getSession(load.id)?.history, 'replay');
    const hist = store.get(`hist-${load.id}`) as SubagentNode;
    assert.equal(hist.title, 'Historical helper');
    if (!hist.canCancel) assert.equal(hist.reportedState, undefined);
    await waitFor(
      () => (store.get(`hist-${load.id}`) as SubagentNode | undefined)?.canCancel === true,
      3000,
      'live re-announcement grants cancel',
    );

    // Neither: read-only with the cache.
    assert.equal(store.getSession(none.id)?.issue?.kind, 'cannotReconnect');
    assert.equal(store.get(none.id)?.state, 'unknown');
    assert.equal(store.getSession(none.id)?.history, 'cache');

    // The resumed session works again, and the cache follows the live transcript.
    await service.prompt(resume.id, 'after reload');
    assert.ok(texts(store, resume.id).includes('user:after reload'));
    await service.dispose();
    const cache = await new TranscriptCache(cacheDir, new MemoryLogger()).load(load.id);
    assert.deepEqual(
      cache?.items.flatMap((t) => (t.kind === 'message' ? [t.text] : [])),
      ['earlier prompt', 'earlier answer'],
      'the replay replaced the cache',
    );
    assert.ok(Array.isArray(kv.get(RECORDS_KEY)));
  });

  test('v2: resume replays from the start and ends at replay_complete', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const s = await before.service.startSession('reconnect-v2', dir);
    assert.equal(s.protocolVersion, 2);
    // A session that never ran a prompt is started fresh instead (#152).
    await before.service.prompt(s.id, 'hello');
    await closeWindow(before);
    const after = open(kv);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), 'resumed');
    assert.deepEqual(texts(after.store, s.id), [
      'user:earlier prompt',
      'agent:earlier answer',
      '— History replayed by the agent — reconnected',
    ]);
    assert.equal(after.store.get(s.id)?.state, 'idle', 'v2 state_update after resume');
  });

  test('concurrency: at most N agent launches at once; concurrent calls share one attempt', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push((await before.service.startSession('reconnect-resume', dir)).id);
    // A session that never ran a prompt is started fresh instead (#152).
    for (const id of ids) await before.service.prompt(id, 'hello');
    await closeWindow(before);
    const after = open(kv, 2);
    await after.service.restore();
    const first = ids[0]!;
    const shared = after.service.reconnect(first);
    assert.equal(after.service.reconnect(first), shared, 'one attempt per session');
    assert.equal(after.store.getSession(ids[4]!)?.issue, undefined);
    const all = after.service.reconnectAll();
    assert.equal(
      after.store.getSession(ids[4]!)?.issue?.kind,
      'reconnecting',
      'queued shows reconnecting',
    );
    assert.deepEqual(await all, ['resumed', 'resumed', 'resumed', 'resumed', 'resumed']);
    assert.equal(after.launches, 5);
    assert.equal(after.peak, 2);
    assert.deepEqual(after.service.reconnectProgress, { running: 0, waiting: 0 });
    assert.equal(after.store.reconnectingCount(), 0);
  });

  test('crash mid-turn: unknown state, request card cancelled, tool call as last reported; reconnect works', async () => {
    const kv = new Map<string, unknown>();
    const r = open(kv);
    r.broker.permissionAnswer = 'wait';
    const s = await r.service.startSession('crash-mid-turn', dir);
    await assert.rejects(r.service.prompt(s.id, 'build it'));
    await waitFor(() => r.store.get(s.id)?.state === 'unknown', 3000, 'disconnected');
    r.store.flush();
    const node = r.store.getSession(s.id)!;
    assert.equal(node.state, 'unknown');
    assert.deepEqual(node.issue, { kind: 'exited', code: 3, signal: null });
    assert.equal(node.toolCalls.get('call-run')?.status, 'in_progress', 'no invented final status');
    assert.deepEqual(node.pendingRequests, []);
    const card = [...node.interactions.values()][0];
    assert.equal(card?.outcome, 'Cancelled', 'the card can no longer be answered');
    assert.ok(!node.transcript.some((t) => t.kind === 'turnEnd'), 'no turn end invented');

    assert.equal(await r.service.reconnect(s.id), 'resumed');
    assert.equal(node.connected, true);
    assert.equal(node.issue, undefined);
    assert.equal(node.state, 'idle');
    assert.equal(
      node.toolCalls.get('call-run')?.status,
      'in_progress',
      'kept after resume (no replay)',
    );
  });

  test('crash → reconnect → crash → reconnect: one protocol log channel with all three processes (#27)', async () => {
    const channels: { name: string; sink: MemorySink }[] = [];
    const sinks = new SessionLogSinks(() => (name) => {
      const sink = new MemorySink();
      channels.push({ name, sink });
      return sink;
    });
    const r = open(new Map(), undefined, { sinks, level: 'info' });
    const s = await r.service.startSession('crash', dir);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(r.service.prompt(s.id, 'go'));
      await waitFor(() => r.store.get(s.id)?.state === 'unknown', 3000, 'disconnected');
      assert.equal(await r.service.reconnect(s.id), 'resumed');
    }
    assert.deepEqual(
      channels.map((c) => c.name),
      [`ACP: crash (${s.id.slice(0, 8)})`],
      'one channel for the session',
    );
    const lines = channels[0]!.sink.lines;
    const at = (re: RegExp) => lines.flatMap((l, i) => (re.test(l) ? [i] : []));
    const spawns = at(/^info Spawning /);
    const exits = at(/^error Agent process exited \(code 3\)/);
    const separators = at(/Agent process \d \(reconnected\)/);
    const resumes = at(/session\/resume ok/);
    assert.equal(spawns.length, 3, 'three processes');
    assert.equal(exits.length, 2, 'two crashes');
    assert.deepEqual(
      separators.map((i) => lines[i]),
      [
        'info ──── Agent process 2 (reconnected) ────',
        'info ──── Agent process 3 (reconnected) ────',
      ],
    );
    assert.equal(resumes.length, 2);
    // In order: process 1 crashes, then process 2 starts (separator, spawn, resume) and crashes, then process 3.
    assert.ok(
      exits[0]! < separators[0]! && separators[0]! < spawns[1]! && spawns[1]! < resumes[0]!,
    );
    assert.ok(resumes[0]! < exits[1]! && exits[1]! < separators[1]! && separators[1]! < spawns[2]!);
    assert.ok(spawns[2]! < resumes[1]!);
  });

  test('launch failure: failed issue, cache shown again; import adds a listed session', async () => {
    const kv = new Map<string, unknown>();
    kv.set(RECORDS_KEY, [record('ghost', dir, { harnessId: 'no-such-scenario' })]);
    const r = open(kv);
    await r.service.restore();
    assert.equal(await r.service.reconnect('ghost'), 'failed');
    assert.equal(r.store.getSession('ghost')?.issue?.kind, 'failed');
    assert.equal(r.store.get('ghost')?.state, 'unknown');

    const listed = await r.service.listHarnessSessions('reconnect-resume', [dir]);
    assert.deepEqual(
      listed.map((l) => [l.sessionId, l.title]),
      [['cli-session-1', 'Started in a CLI']],
    );
    assert.equal(await r.service.importSession('reconnect-resume', listed[0]!), 'resumed');
    const imported = r.store.getSession('cli-session-1')!;
    assert.equal(imported.connected, true);
    assert.equal(imported.title, 'Started in a CLI');
    assert.equal(imported.record.cwd, dir);
    await assert.rejects(
      r.service.listHarnessSessions('reconnect-none', [dir]),
      /cannot list its sessions/,
    );
  });

  test('a session that never ran a prompt is started fresh on reconnect; a prompted one fails with the reason (#152)', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const empty = await before.service.startSession(
      'reconnect-no-rollout',
      dir,
      [],
      {},
      {
        title: 'Empty one',
      },
    );
    assert.equal(empty.record.neverPrompted, true);
    before.service.setGroup(empty.id, 'Team');
    const used = await before.service.startSession('reconnect-no-rollout', dir);
    await before.service.prompt(used.id, 'hello');
    assert.equal(before.store.getSession(used.id)?.record.neverPrompted, undefined, 'cleared');
    await closeWindow(before);

    const after = open(kv);
    await after.service.restore();
    const replaced: { oldId: string; newId: string }[] = [];
    after.service.onDidReplaceSession((e) => replaced.push(e));
    assert.equal(await after.service.reconnect(empty.id), 'startedFresh');
    assert.equal(replaced.length, 1);
    const { newId } = replaced[0]!;
    assert.equal(replaced[0]!.oldId, empty.id);
    assert.notEqual(newId, empty.id);
    assert.equal(after.store.get(empty.id), undefined, 'the old session is gone');
    const fresh = after.store.getSession(newId)!;
    assert.equal(fresh.connected, true);
    assert.equal(fresh.record.titleOverride, 'Empty one');
    assert.equal(fresh.record.group, 'Team');
    assert.equal(fresh.record.cwd, dir);
    assert.equal(fresh.record.neverPrompted, true, 'still never prompted');
    assert.deepEqual(texts(after.store, newId), [
      '— New session — the previous one never ran a prompt',
    ]);
    after.store.flush();
    await waitFor(
      () => {
        const ids = ((kv.get(RECORDS_KEY) as SessionRecord[] | undefined) ?? []).map((r) => r.id);
        return ids.includes(newId) && !ids.includes(empty.id);
      },
      3000,
      'records persisted',
    );

    // A prompted session is resumed; the agent's reason reaches the issue.
    assert.equal(await after.service.reconnect(used.id), 'failed');
    const issue = after.store.getSession(used.id)?.issue;
    assert.ok(issue?.kind === 'failed');
    assert.match(issue.message, /^Internal error: no rollout found for thread id /);
    assert.equal(after.store.getSession(used.id)?.record.reconnectFailed?.message, issue.message);
    await after.service.setArchived(newId, true); // keep it out of the next window's reconnects
    await closeWindow(after);

    // The next window shows the failure at once and does not retry it automatically.
    const third = open(kv);
    await third.service.restore();
    const restored = third.store.getSession(used.id)!;
    assert.deepEqual(restored.issue, { kind: 'failed', message: issue.message });
    assert.equal(
      third.service.reconnectIfRestored(used.id),
      undefined,
      'no reconnect on Open Chat',
    );
    assert.deepEqual(await third.service.reconnectAll({ auto: true }), []);
    assert.equal(third.launches, 0);
    // Reconnect All (the command) and Reconnect still try.
    assert.deepEqual(await third.service.reconnectAll(), ['failed']);
    assert.equal(third.launches, 1);
  });

  // #150: `agy acp` (local) and the registry binary keep separate session stores. `reconnect-no-rollout` refuses
  // every resume (the other store's sessions), `reconnect-resume` accepts any.
  const AGY: VariantScenarios = {
    agy: { local: 'reconnect-no-rollout', registry: 'reconnect-resume' },
    'agy-none': { local: 'reconnect-no-rollout', registry: 'reconnect-no-rollout' },
  };

  test('a session reconnects with the implementation that created it (#150)', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv, undefined, undefined, AGY);
    before.preferred = 'registry'; // agy not installed yet
    const s = await before.service.startSession('agy', dir);
    await before.service.prompt(s.id, 'hello');
    assert.equal(before.store.getSession(s.id)?.record.launchVariant, 'registry');
    before.preferred = 'local'; // agy installed
    const local = await before.service.startSession('agy', dir);
    assert.equal(local.record.launchVariant, 'local');
    const plain = await before.service.startSession('reconnect-resume', dir);
    assert.equal(
      plain.record.launchVariant,
      undefined,
      'harnesses without a local CLI record none',
    );
    await closeWindow(before);

    const after = open(kv, undefined, undefined, AGY);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), 'resumed');
    assert.deepEqual(after.variants, ['registry'], 'the registry binary, though agy is preferred');
  });

  test('an older record the local CLI refuses is tried with the registry binary (#150)', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv, undefined, undefined, AGY);
    before.preferred = 'registry';
    const s = await before.service.startSession('agy', dir);
    const none = await before.service.startSession('agy-none', dir);
    for (const id of [s.id, none.id]) {
      await before.service.prompt(id, 'hello');
      before.store.updateRecord(id, { launchVariant: undefined }); // recorded before #150
    }
    await closeWindow(before);

    const after = open(kv, undefined, undefined, AGY);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), 'resumed');
    assert.deepEqual(after.variants, ['local', 'registry']);
    const node = after.store.getSession(s.id)!;
    assert.equal(node.record.launchVariant, 'registry', 'learned for the next reconnect');
    assert.equal(node.record.reconnectFailed, undefined, 'the local refusal is not kept');
    assert.equal(node.issue, undefined);

    // Refused by both: the failure is kept (#152), after one try each.
    assert.equal(await after.service.reconnect(none.id), 'failed');
    assert.deepEqual(after.variants.slice(2), ['local', 'registry']);
    const failed = after.store.getSession(none.id)!;
    assert.match(failed.record.reconnectFailed?.message ?? '', /no rollout found/);
    assert.equal(failed.record.launchVariant, undefined);
    assert.equal(after.store.get(none.id)?.state, 'unknown');
  });

  // #317 review: a load refused while one of its requests is open cancels that request after the abandoned replay
  // emptied the transcript. Its immediate cache write must not replace the cached history with nothing.
  for (const retry of [false, true])
    test(`a load refused with a request open keeps the cached history${retry ? ', also after the registry retry' : ''} (#317)`, async () => {
      const kv = new Map<string, unknown>();
      const variants: VariantScenarios = retry
        ? { refused: { local: 'reconnect-load-refused', registry: 'reconnect-load-refused' } }
        : {};
      const harness = retry ? 'refused' : 'reconnect-load-refused';
      const before = open(kv, undefined, undefined, variants);
      before.preferred = 'registry';
      const s = await before.service.startSession(harness, dir);
      await before.service.prompt(s.id, 'hello');
      // Recorded before #150: a local refusal is tried once more with the registry binary.
      if (retry) before.store.updateRecord(s.id, { launchVariant: undefined });
      await closeWindow(before);
      const cached = ['user:hello', 'agent:live answer'];
      const cachedTexts = async () =>
        ((await new TranscriptCache(cacheDir, new MemoryLogger()).load(s.id))?.items ?? []).flatMap(
          (t) => (t.kind === 'message' ? [`${t.role}:${t.text}`] : []),
        );
      assert.deepEqual(await cachedTexts(), cached);

      // Debounced writes far beyond the test: only an immediate write could change the file.
      const after = window(kv, cacheDir, 3, undefined, variants, undefined, [], 60_000);
      rigs.push(after);
      after.broker.permissionAnswer = 'wait';
      await after.service.restore();
      assert.equal(await after.service.reconnect(s.id), 'failed');
      assert.equal(
        after.broker.permissions.length,
        retry ? 2 : 1,
        'each load asked before it failed',
      );
      assert.deepEqual(after.variants, retry ? ['local', 'registry'] : ['-']);
      // Room for a stray immediate write to land.
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(await cachedTexts(), cached, 'the cache file keeps the history');
      assert.deepEqual(
        texts(after.store, s.id).filter((t) => !t.startsWith('—')),
        cached,
        'the chat shows the cached history again',
      );
    });

  test('a successful reconnect clears a remembered failure (#152)', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const s = await before.service.startSession('reconnect-resume', dir);
    await before.service.prompt(s.id, 'hello');
    before.store.updateRecord(s.id, { reconnectFailed: { at: 'x', message: 'earlier' } });
    await closeWindow(before);
    const after = open(kv);
    await after.service.restore();
    assert.equal(after.store.getSession(s.id)?.issue?.kind, 'failed');
    assert.equal(await after.service.reconnect(s.id), 'resumed');
    assert.equal(after.store.getSession(s.id)?.record.reconnectFailed, undefined);
    assert.equal(after.store.getSession(s.id)?.issue, undefined);
  });

  test('waiting for a slow registry does not occupy reconnect concurrency slots (#182)', async () => {
    const kv = new Map<string, unknown>();
    const scenarios: VariantScenarios = {
      'reg-slow': { local: 'reconnect-resume', registry: 'reconnect-resume' },
    };
    const before = open(kv, 3, undefined, scenarios);
    const slow1 = await before.service.startSession('reg-slow', dir);
    const slow2 = await before.service.startSession('reg-slow', dir);
    const fast = await before.service.startSession('reconnect-resume', dir);
    for (const s of [slow1, slow2, fast]) await before.service.prompt(s.id, 'hello');
    await closeWindow(before);

    let releaseRegistry!: () => void;
    const registryGate = new Promise<void>((resolve) => {
      releaseRegistry = resolve;
    });
    const waited: string[] = [];
    // Concurrency = 1: if `slow1` held the slot while waiting on `ensureHarnessReady` — or waited a second time
    // inside `connect()` without `skipReadyWait` — `fast` would block or `waited` would count duplicates.
    const after = open(kv, 1, undefined, scenarios, async (harnessId) => {
      waited.push(harnessId);
      if (harnessId === 'reg-slow') await registryGate;
    });
    await after.service.restore();

    const all = after.service.reconnectAll({ auto: true });
    await waitFor(
      () => after.store.getSession(fast.id)?.connected === true,
      5000,
      'non-registry session reconnects while registry sessions wait',
    );
    assert.equal(after.store.getSession(slow1.id)?.connected, false);
    assert.equal(after.store.getSession(slow1.id)?.issue?.kind, 'reconnecting');
    assert.equal(after.store.getSession(slow2.id)?.issue?.kind, 'reconnecting');

    releaseRegistry();
    assert.deepEqual(await all, ['resumed', 'resumed', 'resumed']);
    assert.equal(after.store.getSession(slow1.id)?.connected, true);
    assert.equal(after.store.getSession(slow2.id)?.connected, true);
    assert.deepEqual(
      waited.sort(),
      ['reconnect-resume', 'reg-slow', 'reg-slow'],
      'each session waits once (skipReadyWait prevents a second wait inside connect)',
    );
  });

  test('archived while it waits for a launch slot: nothing is launched, the session stays closed (#302)', async () => {
    const kv = new Map<string, unknown>();
    const scenarios: VariantScenarios = {
      'reg-slow': { local: 'reconnect-resume', registry: 'reconnect-resume' },
    };
    const before = open(kv, 3, undefined, scenarios);
    const s = await before.service.startSession('reg-slow', dir);
    await before.service.prompt(s.id, 'hello');
    await closeWindow(before);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const after = open(kv, 3, undefined, scenarios, () => gate);
    await after.service.restore();
    const reconnect = after.service.reconnect(s.id);
    await waitFor(
      () => after.store.getSession(s.id)?.issue?.kind === 'reconnecting',
      5000,
      'reconnecting',
    );
    await after.service.setArchived(s.id, true);
    release();
    assert.equal(await reconnect, 'archived');
    assert.equal(after.launches, 0, 'no agent launched');
    const node = after.store.getSession(s.id)!;
    assert.equal(node.record.archived, true);
    assert.equal(node.connected, false);
    assert.equal(node.issue, undefined, 'no "Reconnecting…" left behind');
  });

  /** #302: a session that ran one prompt in an earlier window, restored into a new one. */
  const restoredSession = async (
    kv: Map<string, unknown>,
    harnessId: string,
    archived = false,
  ): Promise<string> => {
    const before = open(kv);
    const s = await before.service.startSession(harnessId, dir);
    await before.service.prompt(s.id, 'hello');
    if (archived) await before.service.setArchived(s.id, true);
    await closeWindow(before);
    return s.id;
  };

  test('archived while session/load hangs: the agent stops at once, no failure, no startup runs (#302)', async () => {
    const kv = new Map<string, unknown>();
    const id = await restoredSession(kv, 'reconnect-load-hangs');
    const after = open(kv, 3, undefined, undefined, undefined, ['/remote-control']);
    await after.service.restore();
    const reconnect = after.service.reconnect(id);
    // The agent never answers the load (10 min replay delay): archiving must still stop it.
    await waitFor(() => after.store.isReplaying(id), 5000, 'loading');
    await after.service.setArchived(id, true);
    assert.equal(await reconnect, 'archived');
    const node = after.store.getSession(id)!;
    assert.equal(node.record.archived, true);
    assert.equal(node.connected, false, 'not left running out of sight');
    assert.equal(node.issue, undefined, 'no failure shown');
    assert.equal(node.record.reconnectFailed, undefined, 'no failure remembered');
    assert.equal(after.connections.length, 1);
    assert.equal(after.connections[0]!.isConnected, false, 'agent process stopped');
    const shown = texts(after.store, id);
    assert.ok(shown.includes('user:hello'), 'the cached chat is shown again');
    assert.equal(shown.includes('user:/remote-control'), false, 'no startup command sent');
    assert.equal(
      shown.some((t) => t.includes('reconnected')),
      false,
      'no reconnected divider',
    );
  });

  test('archived, then unarchived while it loads: it reconnects after all (#302)', async () => {
    const kv = new Map<string, unknown>();
    const id = await restoredSession(kv, 'reconnect-load-slow');
    const after = open(kv, 3, undefined, undefined, undefined, ['/remote-control']);
    await after.service.restore();
    const reconnect = after.service.reconnect(id);
    await waitFor(() => after.store.isReplaying(id), 5000, 'loading');
    await after.service.setArchived(id, true);
    await after.service.setArchived(id, false);
    assert.equal(await reconnect, 'loaded');
    const node = after.store.getSession(id)!;
    assert.equal(node.record.archived, false);
    assert.equal(node.connected, true);
    // The control for the "no startup command sent" checks: a reconnect that goes through sends it.
    await waitFor(
      () => texts(after.store, id).includes('user:/remote-control'),
      5000,
      'startup command sent',
    );
  });

  test('a session archived before its reconnect began is still reconnected on purpose (#302)', async () => {
    const kv = new Map<string, unknown>();
    const id = await restoredSession(kv, 'reconnect-load', true);
    const after = open(kv);
    await after.service.restore();
    assert.equal(await after.service.reconnect(id), 'loaded');
    const node = after.store.getSession(id)!;
    assert.equal(node.record.archived, true);
    assert.equal(node.connected, true);
  });

  test('archived on purpose, unarchived and archived again while it loads: abandoned (#302)', async () => {
    const kv = new Map<string, unknown>();
    const id = await restoredSession(kv, 'reconnect-load-hangs', true);
    const after = open(kv);
    await after.service.restore();
    const reconnect = after.service.reconnect(id);
    await waitFor(() => after.store.isReplaying(id), 5000, 'loading');
    await after.service.setArchived(id, false);
    await after.service.setArchived(id, true);
    assert.equal(await reconnect, 'archived');
    const node = after.store.getSession(id)!;
    assert.equal(node.record.archived, true);
    assert.equal(node.connected, false, 'not left running out of sight');
    assert.equal(after.connections[0]!.isConnected, false, 'agent process stopped');
  });

  test('a Reconnect asked for after archiving does not join the abandoned attempt (#302)', async () => {
    const kv = new Map<string, unknown>();
    const scenarios: VariantScenarios = {
      'reg-slow': { local: 'reconnect-resume', registry: 'reconnect-resume' },
    };
    const id = await (async () => {
      const before = open(kv, 3, undefined, scenarios);
      const s = await before.service.startSession('reg-slow', dir);
      await before.service.prompt(s.id, 'hello');
      await closeWindow(before);
      return s.id;
    })();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const after = open(kv, 3, undefined, scenarios, () => gate);
    await after.service.restore();
    // The automatic reconnect waits for the registry; the user archives the session, then asks for Reconnect.
    const automatic = after.service.reconnect(id);
    await waitFor(
      () => after.store.getSession(id)?.issue?.kind === 'reconnecting',
      5000,
      'reconnecting',
    );
    await after.service.setArchived(id, true);
    const deliberate = after.service.reconnect(id);
    release();
    assert.equal(await deliberate, 'resumed');
    assert.equal(await automatic, 'archived', 'the automatic attempt itself was abandoned');
    const node = after.store.getSession(id)!;
    assert.equal(node.record.archived, true);
    assert.equal(node.connected, true, 'reconnected on purpose');
    assert.equal(after.launches, 1, 'launched once, by the deliberate reconnect');
  });

  test('a never-prompted session archived while started fresh ends archived and closed (#302)', async () => {
    const kv = new Map<string, unknown>();
    const before = open(kv);
    const empty = await before.service.startSession('reconnect-no-rollout', dir);
    assert.equal(empty.record.neverPrompted, true);
    await closeWindow(before);

    const after = open(kv, 3, undefined, undefined, undefined, ['/remote-control']);
    await after.service.restore();
    const replaced: { oldId: string; newId: string; connected: boolean | undefined }[] = [];
    after.service.onDidReplaceSession((e) =>
      replaced.push({ ...e, connected: after.store.getSession(e.newId)?.connected }),
    );
    // The user archives it while the new session in its place is being created.
    const internals = after.service as unknown as {
      createSession: (...args: unknown[]) => Promise<SessionLive>;
    };
    const create = internals.createSession.bind(after.service);
    internals.createSession = async (...args: unknown[]) => {
      await after.service.setArchived(empty.id, true);
      return create(...args);
    };
    assert.equal(await after.service.reconnect(empty.id), 'startedFresh');
    assert.equal(replaced.length, 1);
    assert.equal(replaced[0]!.connected, false, 'closed before chat tabs follow it');
    const fresh = after.store.getSession(replaced[0]!.newId)!;
    assert.equal(fresh.record.archived, true, 'the archive carried over');
    assert.equal(fresh.connected, false, 'closed, not left running out of sight');
    assert.equal(after.connections.at(-1)!.isConnected, false, 'agent process stopped');
    assert.equal(
      texts(after.store, fresh.id).includes('user:/remote-control'),
      false,
      'no startup command sent',
    );
  });
});
