/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type InternalEvent } from '../../src/model/events';
import { SessionStore, type SessionChange } from '../../src/model/SessionStore';
import { deriveState, mostUrgent, turnActive } from '../../src/model/stateDeriver';
import { type SessionRecord, type SubagentNode } from '../../src/model/types';
import { FsWorktreeProbe } from '../../src/model/worktreeProbe';
import { MemoryLogger } from '../support/fakes';

const record = (id: string, cwd = '/repo'): SessionRecord => ({
  id,
  harnessId: 'h',
  cwd,
  additionalDirectories: ['/extra'],
  archived: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
});

function newStore(extra: Partial<ConstructorParameters<typeof SessionStore>[0]> = {}) {
  const logger = new MemoryLogger();
  let clock = Date.parse('2026-12-08T10:00:00.000Z');
  const store = new SessionStore({
    logger,
    debounceMs: 5,
    now: () => new Date((clock += 1000)),
    ...extra,
  });
  return { store, logger };
}

const sub = (childId: string, patch: Record<string, unknown>): InternalEvent => ({
  type: 'SubagentUpsert',
  childId,
  patch,
});

suite('StateDeriver', () => {
  test('state table', () => {
    const top = { kind: 'session' as const, connected: true, pendingRequests: 0 };
    // v1 derivation
    assert.equal(deriveState({ ...top }), 'idle');
    assert.equal(deriveState({ ...top, promptInFlight: true }), 'running');
    assert.equal(
      deriveState({ ...top, promptInFlight: true, pendingRequests: 1 }),
      'requires_action',
    );
    // v2 reported state wins; unknown reported values fall back to v1 derivation
    assert.equal(deriveState({ ...top, reportedState: { state: 'running' } }), 'running');
    assert.equal(
      deriveState({ ...top, reportedState: { state: 'idle' }, promptInFlight: true }),
      'idle',
    );
    assert.equal(
      deriveState({ ...top, reportedState: { state: '_paused' }, promptInFlight: true }),
      'running',
    );
    // disconnect beats everything
    assert.equal(
      deriveState({
        ...top,
        connected: false,
        pendingRequests: 2,
        reportedState: { state: 'running' },
      }),
      'unknown',
    );
    // subagents: reported only; nothing reported = undefined ("—", not running)
    const child = { kind: 'subagent' as const, connected: true, pendingRequests: 0 };
    assert.equal(deriveState({ ...child }), undefined);
    assert.equal(deriveState({ ...child, reportedState: { state: 'running' } }), 'running');
    assert.equal(
      deriveState({ ...child, pendingRequests: 1 }),
      'requires_action',
      'pending child permission',
    );
    assert.equal(deriveState({ ...child, connected: false }), 'unknown');
  });

  test('most urgent wins; undefined ignored', () => {
    assert.equal(mostUrgent(['idle', 'running', undefined, 'unknown']), 'running');
    assert.equal(mostUrgent(['idle', 'requires_action', 'running']), 'requires_action');
    assert.equal(mostUrgent(['unknown', 'idle']), 'idle');
    assert.equal(mostUrgent([undefined]), undefined);
  });
});

suite('SessionStore', () => {
  test('prompt suggestions (#88): replaced, cleared by a new turn, ignored while replaying', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    const s = () => store.getSession('root')!;
    store.apply('root', [{ type: 'PromptSuggestionsReplaced', suggestions: ['a', 'b'] }]);
    assert.deepEqual(s().promptSuggestions, ['a', 'b']);
    store.apply('root', [{ type: 'PromptSuggestionsReplaced', suggestions: ['a', 'b'] }]);
    assert.equal(s().promptSuggestionsSeq, 2, 'an identical list is a new update');
    store.apply('root', [{ type: 'PromptSuggestionsReplaced', suggestions: [] }]);
    assert.equal(s().promptSuggestions, undefined, 'an empty list withdraws them');
    store.apply('root', [{ type: 'PromptSuggestionsReplaced', suggestions: ['a'] }]);
    store.setPromptInFlight('root', true);
    assert.equal(s().promptSuggestions, undefined, 'a new turn clears them');
    store.setPromptInFlight('root', false);
    for (const mode of ['keep', 'replay'] as const) {
      store.apply('root', [{ type: 'PromptSuggestionsReplaced', suggestions: ['old'] }]);
      store.beginReconnect('root', mode);
      assert.equal(s().promptSuggestions, undefined, `a reconnect (${mode}) drops them`);
      if (mode === 'replay') store.endReplay('root', true);
    }
    store.beginReconnect('root', 'replay');
    store.apply('root', [{ type: 'PromptSuggestionsReplaced', suggestions: ['stale'] }]);
    assert.equal(s().promptSuggestions, undefined, 'not part of history');
  });

  test('thought timing (#293): first and latest chunk of a live thought; none while replaying', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    const chunk = (text: string, messageId = 't1'): InternalEvent => ({
      type: 'MessageChunk',
      role: 'thought',
      messageId,
      text,
    });
    const item = (messageId: string) =>
      store
        .getSession('root')!
        .transcript.find((t) => t.kind === 'message' && t.messageId === messageId);
    store.apply('root', [chunk('a'), chunk('b'), chunk('c')]);
    const live = item('t1');
    assert.ok(live?.kind === 'message');
    // The test clock ticks a second per read.
    assert.equal(Date.parse(live.endedAt!) - Date.parse(live.startedAt!), 2000);
    store.apply('root', [{ type: 'MessageChunk', role: 'agent', messageId: 'a1', text: 'x' }]);
    const answer = item('a1');
    assert.ok(answer?.kind === 'message');
    assert.equal(answer.startedAt, undefined, 'only thoughts are timed');
    store.beginReconnect('root', 'replay');
    store.apply('root', [chunk('old', 't2')]);
    const replayed = item('t2');
    assert.ok(replayed?.kind === 'message');
    assert.equal(replayed.startedAt, undefined, 'replayed: no timing');
  });

  test('subagents: nesting, patch semantics, separate inheritance of roots', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    store.apply('root', [
      sub('a', { title: 'A', cwd: '/repo/.wt/a', state: { state: 'running' }, canCancel: true }),
    ]);
    store.apply('a', [sub('b', { title: 'B' })]);
    const a = store.get('a') as SubagentNode;
    const b = store.get('b') as SubagentNode;
    assert.equal(a.parentId, 'root');
    assert.equal(b.parentId, 'a');
    assert.deepEqual(store.subtree('root'), ['root', 'a', 'b']);
    assert.equal(store.rootOf('b')?.id, 'root');
    // b inherits a's cwd and root's additional directories (separately)
    assert.deepEqual(store.effectiveRoots('b'), {
      cwd: '/repo/.wt/a',
      additionalDirectories: ['/extra'],
    });
    assert.equal(b.state, undefined, 'no state reported → undefined');

    // omitted = unchanged
    store.apply('root', [sub('a', { description: 'role' })]);
    assert.equal(a.title, 'A');
    assert.equal(a.canCancel, true);
    // state replaced whole; null clears (unconfirmed, not idle)
    store.apply('root', [sub('a', { state: { state: 'idle', stopReason: 'end_turn' } })]);
    assert.equal(a.state, 'idle');
    assert.equal(a.stopReason, 'end_turn');
    store.apply('root', [sub('a', { state: null })]);
    assert.equal(a.state, undefined);
    // null cwd → inherit parent's effective cwd again; [] dirs replace
    store.apply('root', [sub('a', { cwd: null, additionalDirectories: [] })]);
    assert.deepEqual(store.effectiveRoots('a'), { cwd: '/repo', additionalDirectories: [] });
    assert.deepEqual(store.effectiveRoots('b'), { cwd: '/repo', additionalDirectories: [] });
    // capabilities replaced whole: null = nothing permitted
    store.apply('root', [sub('a', { canCancel: null })]);
    assert.equal(a.canCancel, false);
  });

  test('reparenting, cycles and self-parenting are rejected', () => {
    const { store, logger } = newStore();
    store.addSession(record('root'), { connected: true });
    store.addSession(record('other'), { connected: true });
    store.apply('root', [sub('a', {})]);
    store.apply('a', [sub('b', {})]);
    store.apply('other', [sub('a', { title: 'moved?' })]);
    assert.equal((store.get('a') as SubagentNode).parentId, 'root');
    assert.equal(store.get('a')?.title, undefined, 'rejected update is not applied');
    store.apply('b', [sub('root', {})]);
    store.apply('b', [sub('b', {})]);
    store.apply('a', [sub('other', {})]);
    assert.equal(store.get('root')?.kind, 'session');
    assert.deepEqual(store.children('b'), []);
    assert.equal(logger.lines.filter((l) => l.includes('Rejected subagent_update')).length, 3);
    // `other` is another session (another agent process): an ID collision (#20), flagged once.
    store.apply('other', [sub('a', { title: 'again' })]);
    assert.equal(logger.lines.filter((l) => l.includes('Ignored subagent a')).length, 1);
    const notices = store
      .get('other')
      ?.transcript.filter(
        (t) => t.kind === 'notice' && t.title === 'A subagent could not be shown',
      );
    assert.equal(notices?.length, 1);
    assert.deepEqual(store.children('other'), []);
  });

  test('a subagent cannot be its own ancestor (cycle via a new child id)', () => {
    const { store, logger } = newStore();
    store.addSession(record('root'), { connected: true });
    store.apply('root', [sub('a', {})]);
    store.apply('a', [sub('b', {})]);
    store.apply('b', [sub('a', {})]);
    assert.ok(logger.lines.some((l) => l.includes('Rejected')));
    assert.deepEqual(store.children('b'), []);
  });

  test('state: v1 prompt in flight, pending child permission, aggregate, disconnect', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true, protocolVersion: 1 });
    store.apply('root', [sub('a', { state: { state: 'idle' } })]);
    assert.equal(store.get('root')?.state, 'idle');
    store.setPromptInFlight('root', true);
    assert.equal(store.get('root')?.state, 'running');
    store.addPending({
      key: 'p1',
      sessionId: 'a',
      kind: 'permission',
      title: 'Run',
      createdAt: '',
    });
    assert.equal(store.get('a')?.state, 'requires_action');
    assert.equal(store.get('root')?.state, 'running', 'own state unaffected by the child');
    assert.equal(
      store.aggregateState('root'),
      'requires_action',
      'aggregate shows the child needing action',
    );
    store.removePending('p1');
    assert.equal(store.get('a')?.state, 'idle');
    store.setConnected('root', false);
    assert.equal(store.get('root')?.state, 'unknown');
    assert.equal(store.get('a')?.state, 'unknown');
    assert.equal(
      store.get('root')?.kind === 'session' && store.getSession('root')?.promptInFlight,
      false,
    );
  });

  test('state: v2 state_update and fallback before the first one', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true, protocolVersion: 2 });
    store.setPromptInFlight('root', true);
    assert.equal(store.get('root')?.state, 'running', 'no state_update yet → v1 derivation');
    store.apply('root', [{ type: 'StateChanged', state: { state: 'requires_action' } }]);
    assert.equal(store.get('root')?.state, 'requires_action');
    store.apply('root', [
      { type: 'StateChanged', state: { state: 'idle', stopReason: 'end_turn' } },
    ]);
    assert.equal(store.get('root')?.state, 'idle');
    assert.equal(store.get('root')?.stopReason, 'end_turn');
    assert.ok(store.isUnseen('root'), 'finished turn is unseen until viewed');
    store.markViewed('root');
    assert.equal(store.isUnseen('root'), false);
    assert.ok(store.getSession('root')?.record.lastViewedTurnAt);
  });

  test('#303: endStoppedTurns ends only the turns open when the stop began, once', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true, protocolVersion: 1 });
    const tool = (
      toolCallId: string,
      status: string | undefined,
      kind?: string,
    ): InternalEvent => ({
      type: 'ToolCallUpsert',
      toolCallId,
      patch: { title: toolCallId, ...(status ? { status } : {}), ...(kind ? { kind } : {}) },
      replace: false,
    });
    // An earlier turn that ended with a call left in progress: not the stop's business.
    store.setPromptInFlight('root', true);
    store.apply('root', [tool('stale', 'in_progress')]);
    store.recordTurnEnd('root', 'end_turn');
    store.setPromptInFlight('root', false);
    // The turn the stop interrupts, with a running subagent and one that already finished.
    store.setPromptInFlight('root', true);
    store.apply('root', [
      tool('done', 'completed'),
      tool('run', 'in_progress', 'execute'),
      sub('a', {}),
      sub('b', {}),
    ]);
    store.apply('a', [
      { type: 'StateChanged', state: { state: 'running' } },
      tool('wait', 'pending'),
      tool('new', undefined),
      tool('bad', 'failed'),
    ]);
    store.apply('b', [
      { type: 'StateChanged', state: { state: 'running' } },
      tool('old-b', 'in_progress'),
      { type: 'StateChanged', state: { state: 'idle', stopReason: 'end_turn' } },
    ]);
    const scope = store.openTurns('root');
    assert.deepEqual([...scope].sort(), ['a', 'root']);
    // The agent answers the cancel for the root (its walkthrough is built while `run` is in progress).
    store.recordTurnEnd('root', 'cancelled');
    store.setPromptInFlight('root', false);
    store.setConnected('root', false);
    const events: string[] = [];
    store.onDidUpdateToolCall((e) => events.push(`${e.sessionId}/${e.toolCall.toolCallId}`));
    store.endStoppedTurns(scope);
    store.endStoppedTurns(scope);
    const status = (id: string, tc: string) => store.get(id)?.toolCalls.get(tc)?.status;
    assert.equal(status('root', 'stale'), 'in_progress', 'earlier turns untouched');
    assert.equal(status('root', 'done'), 'completed');
    assert.equal(status('root', 'run'), 'cancelled');
    assert.equal(status('a', 'wait'), 'cancelled');
    assert.equal(status('a', 'new'), 'cancelled');
    assert.equal(status('a', 'bad'), 'failed');
    assert.equal(status('b', 'old-b'), 'in_progress', 'not interrupted by the stop');
    assert.deepEqual(events.sort(), ['a/new', 'a/wait', 'root/run'], 'announced once each');
    const ends = (id: string) =>
      store
        .get(id)!
        .transcript.filter((t) => t.kind === 'turnEnd')
        .map((t) => t.stopReason);
    assert.deepEqual(ends('root'), ['end_turn', 'cancelled'], "the agent's own end, no second one");
    assert.deepEqual(ends('a'), ['cancelled']);
    assert.deepEqual(ends('b'), ['end_turn']);
    const last = store.get('root')!.transcript.findLast((t) => t.kind === 'turnEnd');
    assert.deepEqual(
      last?.kind === 'turnEnd' ? last.summary?.commands.map((c) => c.outcome) : undefined,
      ['cancelled'],
      'the walkthrough shows the command cancelled',
    );
    assert.equal(store.get('a')?.reportedState?.state, 'idle');
  });

  test('cost rule: each session shows only its own cost; missing = unknown', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    store.apply('root', [sub('a', {})]);
    store.apply('root', [
      { type: 'UsageChanged', used: 10, size: 100, cost: { amount: 1, currency: 'USD' } },
    ]);
    store.apply('a', [
      { type: 'UsageChanged', used: 5, size: 100, cost: { amount: 0.25, currency: 'USD' } },
    ]);
    assert.deepEqual(
      store.get('root')?.usage,
      { used: 10, size: 100, cost: { amount: 1, currency: 'USD' } },
      'not summed',
    );
    // v2 patch: omitted cost keeps the previous value
    store.apply('root', [{ type: 'UsageChanged', used: 11, size: 100, cost: undefined }]);
    assert.deepEqual(store.get('root')?.usage?.cost, { amount: 1, currency: 'USD' });
    // v1 snapshot without cost / v2 null: unknown, never 0
    store.apply('root', [{ type: 'UsageChanged', used: 12, size: 100, cost: null }]);
    assert.equal(store.get('root')?.usage?.cost, undefined);
    assert.ok(!('cost' in store.get('root')!.usage!));
  });

  test('transcript: chunks merge by messageId (or consecutive role), upserts replace, tool calls merge', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    store.apply('root', [
      { type: 'MessageChunk', role: 'agent', messageId: 'm1', text: 'Hel' },
      { type: 'MessageChunk', role: 'thought', messageId: 't1', text: 'hmm' },
      { type: 'MessageChunk', role: 'agent', messageId: 'm1', text: 'lo' },
      { type: 'MessageChunk', role: 'user', text: 'a' },
      { type: 'MessageChunk', role: 'user', text: 'b' },
      { type: 'MessageUpsert', role: 'agent', messageId: 'm1', text: 'Hello!' },
      {
        type: 'ToolCallUpsert',
        toolCallId: 't',
        patch: { title: 'Edit', kind: 'edit', status: 'pending' },
        replace: false,
      },
      {
        type: 'ToolCallUpsert',
        toolCallId: 't',
        patch: { status: 'completed', title: null },
        replace: false,
      },
      { type: 'Unknown', variant: 'future', raw: { sessionUpdate: 'future' } },
    ]);
    const t = store.get('root')!.transcript;
    assert.deepEqual(
      t.map((i) => (i.kind === 'message' ? `${i.role}:${i.text}` : i.kind)),
      ['agent:Hello!', 'thought:hmm', 'user:ab', 'toolCall', 'unknown'],
    );
    assert.deepEqual(store.get('root')!.toolCalls.get('t'), {
      toolCallId: 't',
      kind: 'edit',
      status: 'completed',
      content: [],
      locations: [],
    });
  });

  test('plans: upsert, legacy, remove', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    store.apply('root', [
      { type: 'PlanUpsert', plan: { planId: '__legacy', type: 'items', entries: [] } },
      { type: 'PlanUpsert', plan: { planId: 'md', type: 'markdown', content: '# x' } },
      { type: 'PlanRemoved', planId: '__legacy' },
    ]);
    assert.deepEqual([...store.get('root')!.plans.keys()], ['md']);
  });

  test('change events are debounced and coalesced per session', async () => {
    const { store } = newStore({ debounceMs: 20 });
    const changes: SessionChange[] = [];
    let trees = 0;
    store.onDidChangeSession((c) => changes.push(c));
    store.onDidChangeTree(() => trees++);
    store.addSession(record('root'), { connected: true });
    for (let i = 0; i < 100; i++)
      store.apply('root', [{ type: 'MessageChunk', role: 'agent', messageId: 'm', text: 'x' }]);
    assert.equal(changes.length, 0, 'nothing fired synchronously');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(changes.length, 1);
    assert.equal(trees, 1);
    assert.deepEqual(
      new Set(changes[0]!.keys),
      new Set(['record', 'connection', 'state', 'transcript']),
    );
  });

  test('updates for unknown sessions are ignored and logged', () => {
    const { store, logger } = newStore();
    store.apply('ghost', [{ type: 'Notice', severity: 'info', title: 'x' }]);
    assert.ok(logger.lines.some((l) => l.includes('unknown session ghost')));
  });

  test('isWorktree: different effective cwd that is a git worktree root', async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-wt-')));
    const wt = path.join(base, 'wt');
    const plain = path.join(base, 'plain');
    await fs.mkdir(wt);
    await fs.mkdir(plain);
    await fs.writeFile(path.join(wt, '.git'), 'gitdir: /somewhere/.git/worktrees/wt\n');
    await fs.mkdir(path.join(base, '.git'));
    const { store } = newStore({ worktreeProbe: new FsWorktreeProbe() });
    store.addSession(record('root', base), { connected: true });
    store.apply('root', [sub('w', { cwd: wt }), sub('p', { cwd: plain }), sub('same', {})]);
    await store.settled();
    assert.equal((store.get('w') as SubagentNode).isWorktree, true);
    assert.equal((store.get('p') as SubagentNode).isWorktree, false);
    assert.equal(
      (store.get('same') as SubagentNode).isWorktree,
      false,
      'inherits the parent cwd (a repo root) → not its own worktree',
    );
    store.apply('root', [sub('w', { cwd: null })]);
    await store.settled();
    assert.equal((store.get('w') as SubagentNode).isWorktree, false);
    await fs.rm(base, { recursive: true, force: true });
  });

  test('records: title changes and user actions fire record events; removeSession drops the subtree', () => {
    const { store } = newStore();
    const saved: SessionRecord[] = [];
    store.onDidChangeRecord((r) => saved.push(r));
    store.addSession(record('root'), { connected: true });
    store.apply('root', [{ type: 'TitleChanged', title: 'Agent title' }, sub('a', {})]);
    store.updateRecord('root', { archived: true });
    assert.deepEqual(
      saved.map((r) => [r.title, r.archived]),
      [
        ['Agent title', false],
        ['Agent title', true],
      ],
    );
    store.removeSession('root');
    assert.equal(store.get('a'), undefined);
    assert.deepEqual(store.topLevel(), []);
  });
});

suite('Queued prompts across reloads (#316)', () => {
  test('saved prompts join a restored draft after it, with every left-out image and the maybe-sent mark', () => {
    const { store } = newStore();
    store.addSession(record('s'), { connected: true });
    const changes: string[] = [];
    store.onDidChangeQueue((id) => changes.push(id));
    store.enqueuePrompt('s', 'typed earlier', []);
    store.restoreQueue('s');
    store.restoreSavedPrompts('s', [
      {
        text: 'saved one',
        attachments: [{ uri: 'file:///a', name: 'a' }],
        droppedImages: ['x.png', 'y.png'],
      },
      { text: '  ', attachments: [], droppedImages: ['x.png', 'z.png'], maybeSent: true },
    ]);
    store.restoreSavedPrompts('s', []);
    assert.deepEqual(changes, ['s', 's', 's'], 'immediate, one per change');
    const draft = store.takeRestoredDraft('s');
    assert.equal(draft?.text, 'typed earlier\n\nsaved one');
    assert.deepEqual(draft.attachments, [{ uri: 'file:///a', name: 'a' }]);
    assert.deepEqual(draft.droppedImages, ['x.png', 'y.png', 'x.png', 'z.png'], 'all counted');
    assert.equal(draft.maybeSent, true);
    assert.deepEqual(changes, ['s', 's', 's', 's'], 'taking it is a change too');
  });

  test('a taken draft stays handed until confirmed; a second one joins it', () => {
    const { store } = newStore();
    store.addSession(record('s'), { connected: true });
    store.restoreSavedPrompts('s', [{ text: 'one', attachments: [] }]);
    const first = store.takeRestoredDraft('s')!;
    assert.equal(store.getSession('s')?.handedDraft, first);
    store.restoreSavedPrompts('s', [{ text: 'two', attachments: [] }]);
    const second = store.takeRestoredDraft('s')!;
    assert.equal(second.text, 'two', 'the composer gets only the new text');
    assert.equal(store.getSession('s')?.handedDraft?.text, 'one\n\ntwo');
    store.confirmHandedDraft('s', first.id);
    assert.ok(store.getSession('s')?.handedDraft, 'an earlier id confirms nothing');
    store.confirmHandedDraft('s', second.id);
    assert.equal(store.getSession('s')?.handedDraft, undefined);
  });

  test('moveDrafts gives handed, restored and queued prompts to another session, oldest first', () => {
    const { store } = newStore();
    store.addSession(record('old'), { connected: false });
    store.addSession(record('new'), { connected: true });
    store.restoreSavedPrompts('old', [{ text: 'handed', attachments: [] }]);
    store.takeRestoredDraft('old');
    store.restoreSavedPrompts('old', [{ text: 'restored', attachments: [] }]);
    store.enqueuePrompt('old', 'queued', []);
    store.moveDrafts('old', 'new');
    const old = store.getSession('old')!;
    assert.deepEqual(
      [old.handedDraft, old.restoredDraft, old.queuedPrompts],
      [undefined, undefined, []],
    );
    assert.equal(store.takeRestoredDraft('new')?.text, 'handed\n\nrestored\n\nqueued');
  });

  test('a prompt taken for sending stays the sending prompt until done with, or goes back', () => {
    const { store } = newStore();
    store.addSession(record('s'), { connected: true });
    store.enqueuePrompt('s', 'one', []);
    store.enqueuePrompt('s', 'two', []);
    const taken = store.takeQueuedPrompt('s', undefined, { sending: true })!;
    assert.equal(store.getSession('s')?.sendingPrompt, taken);
    store.sentQueuedPrompt('s', 'another');
    assert.equal(store.getSession('s')?.sendingPrompt, taken, 'only its own id clears it');
    store.sentQueuedPrompt('s', taken.id, { to: 'queue' });
    assert.deepEqual(
      store.getSession('s')?.queuedPrompts.map((q) => q.text),
      ['one', 'two'],
      'first in line again',
    );
    const again = store.takeQueuedPrompt('s', undefined, { sending: true })!;
    store.sentQueuedPrompt('s', again.id, { to: 'composer', maybeSent: true });
    const draft = store.takeRestoredDraft('s');
    assert.equal(draft?.text, 'one');
    assert.equal(draft.maybeSent, true);
    const last = store.takeQueuedPrompt('s', undefined, { sending: true })!;
    store.sentQueuedPrompt('s', last.id);
    assert.equal(store.getSession('s')?.sendingPrompt, undefined);
    assert.equal(store.getSession('s')?.restoredDraft, undefined, 'sent: not back');
  });
});

suite('Steering and async questions (#84)', () => {
  test('async questions: running while the turn runs, requires_action once it ended', () => {
    const top = { kind: 'session' as const, connected: true, pendingRequests: 0 };
    assert.equal(deriveState({ ...top, asyncRequests: 1, promptInFlight: true }), 'running');
    assert.equal(
      deriveState({ ...top, asyncRequests: 1, reportedState: { state: 'running' } }),
      'running',
    );
    assert.equal(deriveState({ ...top, asyncRequests: 1 }), 'requires_action');
    assert.equal(
      deriveState({ ...top, asyncRequests: 1, reportedState: { state: 'idle' } }),
      'requires_action',
    );
    assert.equal(deriveState({ ...top, asyncRequests: 1, pendingRequests: 1 }), 'requires_action');

    const ask = (async: boolean) => ({
      key: 'k',
      sessionId: 's',
      kind: 'elicitation' as const,
      title: 'Which suite?',
      createdAt: '',
      async,
    });
    assert.equal(
      turnActive({ state: 'requires_action', pendingRequests: [ask(true)] }),
      false,
      'only an async question: the turn ended',
    );
    assert.equal(turnActive({ state: 'requires_action', pendingRequests: [ask(false)] }), true);
    assert.equal(
      turnActive({
        state: 'requires_action',
        pendingRequests: [ask(true)],
        reportedState: { state: 'requires_action' },
      }),
      true,
      'the agent says it waits',
    );
    assert.equal(turnActive({ state: 'running', pendingRequests: [] }), true);
    assert.equal(turnActive({ state: 'idle', pendingRequests: [], promptInFlight: true }), true);
    assert.equal(turnActive({ state: 'idle', pendingRequests: [] }), false);
  });

  test('generated prompts (#231): a v1 message carries its name; v2 names by ID or by the text sent, never in a replay', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    const user = (messageId: string, text: string, title?: string): InternalEvent => ({
      type: 'MessageUpsert',
      role: 'user',
      messageId,
      text,
      ...(title ? { title } : {}),
    });
    const titles = () =>
      (store.get('root')?.transcript ?? []).flatMap((t) =>
        t.kind === 'message' ? [`${t.messageId}:${t.title ?? '-'}`] : [],
      );
    store.apply('root', [user('local-1', 'review it', 'Review changes')]);
    // A pending name goes to the message with the text sent, not to another user message before it.
    store.expectTitle('root', 'Fix review finding', 'Fix this review finding:\n\n[P1] x');
    store.apply('root', [{ type: 'MessageUpsert', role: 'agent', messageId: 'a', text: 'hm' }]);
    store.apply('root', [user('inj', 'command output')]);
    store.apply('root', [user('m2', 'Fix this review finding:\n\n[P1] x')]);
    store.apply('root', [user('m3', 'Fix this review finding:\n\n[P1] x')]);
    assert.deepEqual(titles(), [
      'local-1:Review changes',
      'a:-',
      'inj:-',
      'm2:Fix review finding',
      'm3:-',
    ]);
    // A whole message must be the text sent: a steer that only starts it is not named (review).
    store.expectTitle('root', 'Review', 'Review all changes');
    store.apply('root', [user('st', 'Review')]);
    store.apply('root', [user('real', 'Review all changes')]);
    assert.deepEqual(titles().slice(-2), ['st:-', 'real:Review']);
    // A first chunk names provisionally: dropped (and re-armed) once the message grows away from the text sent.
    const chunk = (messageId: string, text: string): InternalEvent => ({
      type: 'MessageChunk',
      role: 'user',
      messageId,
      text,
    });
    store.expectTitle('root', 'Review', 'Review all changes');
    store.apply('root', [chunk('c1', 'Review'), chunk('c1', ' only the docs')]);
    store.apply('root', [chunk('c2', 'Review all'), chunk('c2', ' changes')]);
    assert.deepEqual(titles().slice(-2), ['c1:-', 'c2:Review']);
    // The confirmed ID moves a provisional name to the right message.
    store.expectTitle('root', 'Review', 'Review all changes');
    store.apply('root', [chunk('c3', 'Review')]);
    store.apply('root', [user('c4', 'Review all changes')]);
    store.nameMessage('root', 'c4', 'Review');
    assert.deepEqual(titles().slice(-2), ['c3:-', 'c4:Review']);
    store.expectTitle('root', undefined);
    // A first chunk matches the start of the text sent.
    store.expectTitle('root', 'Review', 'Review the branch');
    store.apply('root', [{ type: 'MessageChunk', role: 'user', messageId: 'm4', text: 'Review ' }]);
    // Withdrawn: nothing takes it.
    store.expectTitle('root', 'Gone', 'gone');
    store.expectTitle('root', undefined);
    store.apply('root', [user('m5', 'gone')]);
    assert.deepEqual(titles().slice(-2), ['m4:Review', 'm5:-']);
    // By ID (a steer response): before or after the message arrives, whatever its text.
    store.apply('root', [user('s1', 'steered first')]);
    store.nameMessage('root', 's1', 'Steer one');
    store.nameMessage('root', 's2', 'Steer two');
    store.expectTitle('root', 'Unrelated', 'other');
    store.apply('root', [{ type: 'MessageChunk', role: 'user', messageId: 's2', text: 'later' }]);
    assert.deepEqual(titles().slice(-2), ['s1:Steer one', 's2:Steer two']);
    // A replayed message never takes a name.
    store.expectTitle('root', 'Pending', 'old prompt');
    store.beginReconnect('root', 'replay');
    store.expectTitle('root', 'Pending', 'old prompt');
    store.nameMessage('root', 'r1', 'By id');
    store.apply('root', [user('r1', 'old prompt')]);
    store.endReplay('root', true);
    assert.deepEqual(titles(), ['r1:-']);
    // Queued prompts keep their name.
    store.enqueuePrompt('root', 'later', [], 'Review changes');
    assert.equal(store.getSession('root')?.queuedPrompts[0]?.title, 'Review changes');
  });

  test('markSteered tags the v2 user message whether it arrives before or after the response', () => {
    const { store } = newStore();
    store.addSession(record('root'), { connected: true });
    const user = (messageId: string, text: string): InternalEvent => ({
      type: 'MessageUpsert',
      role: 'user',
      messageId,
      text,
    });
    // Response first, message later.
    store.markSteered('root', 'm1');
    store.apply('root', [user('m1', 'only update v2')]);
    // Message first, response later.
    store.apply('root', [user('m2', 'and skip docs')]);
    store.markSteered('root', 'm2');
    // Chunks too.
    store.markSteered('root', 'm3');
    store.apply('root', [{ type: 'MessageChunk', role: 'user', messageId: 'm3', text: 'x' }]);
    store.apply('root', [user('m4', 'plain')]);
    const tagged = (store.get('root')?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' ? [`${t.messageId}:${t.steered === true}`] : [],
    );
    assert.deepEqual(tagged, ['m1:true', 'm2:true', 'm3:true', 'm4:false']);

    store.removeMessage('root', 'm4');
    assert.equal(
      store.get('root')?.transcript.some((t) => t.kind === 'message' && t.messageId === 'm4'),
      false,
    );
  });
});
