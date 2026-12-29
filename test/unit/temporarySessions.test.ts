/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// cspell:ignore AKIAABCDEFGHIJKLMNOP xoxb glpat
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { REDACTED, redactSecrets } from '../../src/acp/redact';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { chatItems, delegationOf, reviewFinding } from '../../src/chat/chatPresentation';
import { RecordPersistence, TranscriptCache } from '../../src/model/persistence';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import {
  isValidTemporaryKeep,
  lastReply,
  TemporarySessions,
  temporaryToForget,
} from '../../src/model/TemporarySessions';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { transcriptForPrompt } from '../../src/model/transcriptText';
import {
  type SessionLive,
  type TemporaryInfo,
  type TemporaryState,
  temporaryOf,
  type TranscriptItem,
} from '../../src/model/types';
import { BUILTIN_PROMPTS, IMPROVE_PROMPT_ID } from '../../src/prompts/builtins';
import {
  effectiveLibrary,
  EMPTY_USER_LIBRARY,
  isTransformPrompt,
  transformPrompts,
} from '../../src/prompts/libraryModel';
import { composerPrompts } from '../../src/prompts/presentation';
import {
  expandVariables,
  extractResult,
  isTransformBody,
  RESULT_INSTRUCTION,
  usedVariables,
} from '../../src/prompts/variables';
import {
  MemoryLogger,
  MemorySink,
  NodeFileAccess,
  ScriptedBroker,
  waitFor,
} from '../support/fakes';
import {
  formatDuration,
  runTargetItems,
  runTargetOf,
  temporaryContextValue,
  temporaryDescription,
  temporaryGroupLabel,
  temporarySessions,
  temporaryStatus,
  temporaryTooltipLines,
} from '../../src/views/temporaryPresentation';
import { mockLaunch } from '../support/mockAgent';

const msg = (role: 'user' | 'agent' | 'thought', text: string): TranscriptItem => ({
  kind: 'message',
  role,
  text,
});

suite('Temporary sessions: prompt variables (#134)', () => {
  test('{{input}} and {{transcript}} are known variables; {{input}} marks a transform', () => {
    assert.deepEqual(usedVariables('Fix {{ input }} using {{transcript}}'), [
      'input',
      'transcript',
    ]);
    assert.equal(isTransformBody('Improve {{input}}'), true);
    assert.equal(isTransformBody('Review {{findings}}'), false);
    assert.equal(
      expandVariables('<p>{{input}}</p>\n{{transcript}}', { input: 'a', transcript: 'b' }),
      '<p>a</p>\nb',
    );
  });

  test('a prompt is a transform when its default body or an override uses {{input}}', () => {
    const base = { name: 'x', description: '', body: 'plain', overrides: {} };
    assert.equal(isTransformPrompt(base), false);
    assert.equal(isTransformPrompt({ ...base, overrides: { codex: 'do {{input}}' } }), true);
    assert.equal(isTransformPrompt({ ...base, body: '{{input}}' }), true);
  });

  test('the built-in Improve prompt is a transform: in the Improve menu, not in the // list', () => {
    const improve = BUILTIN_PROMPTS.find((p) => p.id === IMPROVE_PROMPT_ID);
    assert.ok(improve && !improve.required);
    const lib = effectiveLibrary({ user: EMPTY_USER_LIBRARY, workspace: [], trusted: true });
    assert.deepEqual(
      transformPrompts(lib).map((p) => p.id),
      [IMPROVE_PROMPT_ID],
    );
    assert.ok(!composerPrompts(lib).some((p) => p.id === IMPROVE_PROMPT_ID));
    assert.ok(composerPrompts(lib).some((p) => p.id === 'review-branch'));
  });

  test('extractResult takes the first <result> to the last </result> without the line breaks inside the markers', () => {
    assert.equal(
      extractResult('Sure.\n<result>\nNew text\n\nline 2\n</result>\n'),
      'New text\n\nline 2',
    );
    // #139: a result that mentions the markers itself stays whole.
    assert.equal(
      extractResult('<result>\nWrap the answer in <result> tags.\n</result>'),
      'Wrap the answer in <result> tags.',
    );
    assert.equal(
      extractResult('<result>\nUse <result>x</result> here.\n</result>'),
      'Use <result>x</result> here.',
    );
    assert.equal(extractResult('</result> <result>'), undefined);
    // #139 review: a preamble that mentions the tag stays out (markers on their own lines win).
    assert.equal(
      extractResult('Here it is inside <result> tags:\n<result>\nNew text\n</result>\nDone.'),
      'New text',
    );
    assert.equal(
      extractResult(
        'Wrapped in <result></result>:\n  <result>\nA <result> inside\n</result>\n  </result>  \n',
      ),
      'A <result> inside\n</result>',
    );
    assert.equal(extractResult('<result>\r\n  x\r\n</result>'), '  x');
    assert.equal(extractResult('No marker here'), undefined);
    assert.equal(extractResult('<result>unterminated'), undefined);
    assert.equal(extractResult('<result></result>'), '');
  });
});

suite('Temporary sessions: {{transcript}} (#134)', () => {
  test('user and agent messages since the last /clear, without thoughts or tool calls', () => {
    const transcript: TranscriptItem[] = [
      msg('user', 'old question'),
      msg('agent', 'old answer'),
      msg('user', '/clear'),
      msg('user', 'Fix login'),
      msg('thought', 'thinking…'),
      { kind: 'toolCall', toolCallId: 't1' },
      msg('agent', 'Done.'),
      { kind: 'notice', severity: 'info', title: 'n' },
      msg('agent', '  '),
    ];
    assert.equal(transcriptForPrompt(transcript), 'User:\nFix login\n\nAgent:\nDone.');
  });

  test('keeps the newest characters within the cap, saying earlier ones were left out', () => {
    const transcript = [msg('user', 'a'.repeat(500)), msg('agent', 'tail')];
    const text = transcriptForPrompt(transcript, 100);
    assert.ok(text.length <= 100, String(text.length));
    assert.ok(text.startsWith('[Earlier messages left out]\n\n'));
    assert.ok(text.endsWith('Agent:\ntail'));
  });

  test('redacts secrets', () => {
    const text = transcriptForPrompt([
      msg('user', 'use API_KEY=abc123 and token ghp_abcdefghijklmnopqrstuvwxyz0123'),
    ]);
    assert.ok(!text.includes('abc123'), text);
    assert.ok(!text.includes('ghp_abcdefghijklmnopqrstuvwxyz0123'), text);
    assert.ok(text.includes(REDACTED));
  });

  test('redactSecrets knows common token shapes', () => {
    for (const secret of [
      'sk-ant-abcdefghijklmnop1234',
      'AKIAABCDEFGHIJKLMNOP',
      'xoxb-1234567890-abcdef',
      'glpat-abcdefghijklmnopqrstu',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ])
      assert.equal(redactSecrets(`x ${secret} y`), `x ${REDACTED} y`, secret);
    assert.equal(redactSecrets('nothing secret here'), 'nothing secret here');
  });
});

// ---------------- the run coordinator, against the mock agent ----------------

interface TempRig {
  service: SessionService;
  store: SessionStore;
  temps: TemporarySessions;
  broker: ScriptedBroker;
  connections: AcpConnection[];
  /** `session/delete` calls by session id. */
  deleted: string[];
}

/** A window over shared persistence. The harness id is the mock scenario name. */
function tempRig(
  kv: Map<string, unknown>,
  cacheDir: string,
  keep: number | (() => unknown) = 10,
): TempRig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
  const connections: AcpConnection[] = [];
  const deleted: string[] = [];
  const service = new SessionService({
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
    transcripts: new TranscriptCache(cacheDir, logger, 1),
    connections: {
      connect: async (harnessId, cwd) => {
        if (harnessId === 'not-installed') throw new Error('Mock harness is not installed');
        const c = await AcpConnection.start({
          harnessId,
          harnessName: harnessId,
          launch: mockLaunch(harnessId),
          processCwd: cwd,
          preferV2: false,
          clientInfo: { name: 'test', title: 'Test', version: '0' },
          trafficLog: new TrafficLog(
            harnessId,
            connections.length + 1,
            () => new MemorySink(),
            () => 'off',
          ),
          files: new NodeFileAccess(),
          broker: () => tracking,
          logger,
        });
        const del = c.deleteSession.bind(c);
        c.deleteSession = (id: string) => {
          deleted.push(id);
          return del(id);
        };
        connections.push(c);
        return c;
      },
    },
  });
  const temps = new TemporarySessions({
    store,
    sessions: service,
    logger,
    keep: typeof keep === 'number' ? () => keep : keep,
  });
  return { service, store, temps, broker, connections, deleted };
}

async function closeTempRig(r: TempRig): Promise<void> {
  r.temps.dispose();
  await r.service.dispose();
  for (const c of r.connections) await c.shutdown();
}

function cards(store: SessionStore, id: string) {
  return (store.getSession(id)?.transcript ?? []).flatMap((t) =>
    t.kind === 'delegation' ? [t] : [],
  );
}

suite('Temporary sessions: runs (#134, mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  let kv: Map<string, unknown>;
  let r: TempRig | undefined;

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-temp-')));
    kv = new Map();
  });

  teardown(async () => {
    if (r) await closeTempRig(r);
    r = undefined;
    await fs.rm(dir, { recursive: true, force: true });
  });

  const request = (originId: string, harnessId: string, purpose: 'review' | 'transform') => ({
    originId,
    harnessId,
    harnessName: harnessId === 'temp-review' ? 'Codex' : 'Mock',
    promptName: purpose === 'review' ? 'Review branch' : 'Improve prompt',
    purpose,
    text: purpose === 'review' ? 'Review it.' : 'Improve <prompt>fix login</prompt>',
  });

  test('a review runs once in the original folders, comes back as a card, and ends the session', async () => {
    r = tempRig(kv, path.join(dir, '.cache'));
    const extra = path.join(dir, 'extra');
    await fs.mkdir(extra);
    const origin = await r.service.startSession('temp-no-marker', dir, [extra], {
      baseRef: 'main',
    });
    const { done } = r.temps.start({
      ...request(origin.id, 'temp-review', 'review'),
      presetLabel: 'Fast',
    });
    assert.equal(cards(r.store, origin.id)[0]?.state, 'running', 'card while running');
    const result = await done;
    assert.equal(result.state, 'done');
    assert.ok(result.reply?.includes('[P1] Stop the average loop'), result.reply);
    const temp = r.store.getSession(result.tempId!)!;
    assert.equal(temp.record.cwd, dir);
    assert.deepEqual(temp.record.additionalDirectories, [extra]);
    assert.equal(temp.record.baseRef, 'main');
    assert.equal(temp.record.titleOverride, 'Review branch · Codex');
    assert.equal(temp.connected, false, 'closed after its turn');
    assert.deepEqual(
      r.deleted,
      [temp.id],
      "the agent's copy is deleted (it supports session/delete)",
    );
    const info = temporaryOf(temp.record)!;
    assert.equal(info.state, 'done');
    assert.equal(info.originId, origin.id);
    assert.equal(info.presetLabel, 'Fast');
    assert.deepEqual(info.cost, { amount: 0.04, currency: 'USD' });
    assert.ok(info.finishedAt);
    const card = cards(r.store, origin.id)[0]!;
    assert.equal(card.state, 'done');
    assert.equal(card.tempId, temp.id);
    assert.equal(card.reply, result.reply);
    assert.equal(origin.usage, undefined, "the run's cost is not added to the original session");
    assert.ok(
      !(r.store.getSession(origin.id)?.transcript ?? []).some(
        (t) => t.kind === 'message' && t.role === 'user',
      ),
      'nothing was sent to the original agent',
    );
    r.temps.setOutcome(result, '2 findings');
    assert.equal(temporaryOf(r.store.getSession(temp.id)!.record)?.result, '2 findings');
    assert.equal(cards(r.store, origin.id)[0]?.outcome, '2 findings');
    // A temporary session is never reconnected, and is not left showing as reconnecting.
    assert.equal(await r.service.reconnect(temp.id), 'cannotReconnect');
    assert.notEqual(r.store.getSession(temp.id)?.issue?.kind, 'reconnecting');
    assert.equal(r.store.reconnectingCount(), 0);
  });

  test('a transform asks for <result> and returns its text; a missing marker is an error', async () => {
    r = tempRig(kv, path.join(dir, '.cache'));
    const origin = await r.service.startSession('temp-no-marker', dir);
    const ok = await r.temps.start(request(origin.id, 'temp-improve', 'transform')).done;
    assert.equal(ok.state, 'done');
    assert.equal(ok.result, 'Improved: fix the login bug in `auth.ts`, keep the API, add a test.');
    const sent = r.store
      .getSession(ok.tempId!)!
      .transcript.find((t) => t.kind === 'message' && t.role === 'user');
    assert.ok(
      sent?.kind === 'message' && sent.text.endsWith(RESULT_INSTRUCTION),
      'instruction appended',
    );
    const missing = await r.temps.start(request(origin.id, 'temp-no-marker', 'transform')).done;
    assert.equal(missing.state, 'failed');
    assert.equal(missing.result, undefined);
    assert.match(missing.error ?? '', /no <result>/);
    assert.equal(cards(r.store, origin.id)[1]?.state, 'failed');
    assert.match(
      temporaryOf(r.store.getSession(missing.tempId!)!.record)?.result ?? '',
      /no <result>/,
    );
  });

  test('a harness that cannot start gives an error card without a session', async () => {
    r = tempRig(kv, path.join(dir, '.cache'));
    const origin = await r.service.startSession('temp-no-marker', dir);
    const result = await r.temps.start(request(origin.id, 'not-installed', 'review')).done;
    assert.equal(result.state, 'failed');
    assert.equal(result.tempId, undefined);
    assert.match(cards(r.store, origin.id)[0]?.error ?? '', /not installed/);
    assert.equal(r.store.topLevel().length, 1);
  });

  test('cancel ends the run; closing the original session cancels its runs', async () => {
    r = tempRig(kv, path.join(dir, '.cache'));
    const origin = await r.service.startSession('temp-no-marker', dir);
    const first = r.temps.start(request(origin.id, 'temp-slow', 'review'));
    await waitFor(
      () =>
        !!cards(r!.store, origin.id)[0]?.tempId &&
        r!.store.getSession(cards(r!.store, origin.id)[0]!.tempId!)?.state === 'running',
      10_000,
      'running',
    );
    const tempId = cards(r.store, origin.id)[0]!.tempId!;
    assert.equal(r.temps.isRunning(tempId), true);
    await r.temps.cancel(tempId);
    const cancelled = await first.done;
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(r.store.getSession(tempId)?.connected, false);
    assert.equal(r.temps.isRunning(tempId), false);

    const second = r.temps.start(request(origin.id, 'temp-slow', 'review'));
    await waitFor(
      () =>
        !!cards(r!.store, origin.id)[1]?.tempId &&
        r!.store.getSession(cards(r!.store, origin.id)[1]!.tempId!)?.state === 'running',
      10_000,
      'second running',
    );
    await r.service.close(origin.id);
    assert.equal((await second.done).state, 'cancelled');
    assert.equal(cards(r.store, origin.id)[1]?.state, 'cancelled');
  });

  test('a permission request is never auto-approved; it waits for the user', async () => {
    r = tempRig(kv, path.join(dir, '.cache'));
    r.broker.permissionAnswer = 'wait';
    const origin = await r.service.startSession('temp-no-marker', dir);
    const run = r.temps.start(request(origin.id, 'temp-permission', 'review'));
    const rig = r;
    await waitFor(
      () => {
        const tempId = cards(rig.store, origin.id)[0]?.tempId;
        return !!tempId && rig.store.getSession(tempId)?.state === 'requires_action';
      },
      10_000,
      'waiting for the user',
    );
    assert.equal(r.broker.permissions.length, 1, 'asked the user');
    assert.equal(cards(r.store, origin.id)[0]?.state, 'running');
    r.broker.answerWaiting('allow');
    const result = await run.done;
    assert.equal(result.state, 'done');
    assert.ok(result.reply?.includes('Reviewed with permission.'));
  });

  test('only the newest closed temporary sessions are kept', async () => {
    r = tempRig(kv, path.join(dir, '.cache'), 2);
    const origin = await r.service.startSession('temp-no-marker', dir);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push((await r.temps.start(request(origin.id, 'temp-review', 'review')).done).tempId!);
    assert.equal(r.store.getSession(ids[0]!), undefined, 'the oldest is forgotten');
    assert.ok(r.store.getSession(ids[1]!) && r.store.getSession(ids[2]!));
    assert.ok(r.store.getSession(origin.id), 'normal sessions are never pruned');
    await r.temps.delete(ids[1]!);
    assert.equal(r.store.getSession(ids[1]!), undefined, 'Delete forgets it');
  });

  test('a lowered cap applies on prune, not only when the next run ends (#139)', async () => {
    let keep = 3;
    r = tempRig(kv, path.join(dir, '.cache'), () => keep);
    const origin = await r.service.startSession('temp-no-marker', dir);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push((await r.temps.start(request(origin.id, 'temp-review', 'review')).done).tempId!);
    keep = 1;
    // Overlapping calls (startup and a settings change) forget each session once.
    await Promise.all([r.temps.prune(), r.temps.prune()]);
    const { store } = r;
    assert.deepEqual(
      ids.map((id) => store.getSession(id) !== undefined),
      [false, false, true],
      'only the newest stays',
    );
    assert.ok(r.store.getSession(origin.id), 'normal sessions are never pruned');
  });

  test('a cap that is still changing applies only once it settles, also for a run that ends meanwhile (#139)', async () => {
    let keep: () => unknown = () => 3;
    r = tempRig(kv, path.join(dir, '.cache'), () => keep());
    const origin = await r.service.startSession('temp-no-marker', dir);
    const run = () => r!.temps.start(request(origin.id, 'temp-review', 'review')).done;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await run()).tempId!);
    const { store } = r;
    const kept = () => ids.map((id) => store.getSession(id) !== undefined);

    // The Settings editor passes through 1 while the cap is typed: a run that ends meanwhile doesn't prune with it.
    keep = () => 1;
    r.temps.pruneSoon(10_000);
    ids.push((await run()).tempId!);
    assert.deepEqual(kept(), [true, true, true, true], 'the run end waited for the cap to settle');
    // The next change restarts the wait; only the settled value counts.
    keep = () => 3;
    r.temps.pruneSoon(50);
    await new Promise((res) => setTimeout(res, 150));
    assert.deepEqual(kept(), [false, true, true, true], 'the settled cap applies');
  });

  test('a malformed cap forgets nothing; a failed prune does not stop later ones (#139)', async () => {
    let keep: () => unknown = () => 3;
    r = tempRig(kv, path.join(dir, '.cache'), () => keep());
    const origin = await r.service.startSession('temp-no-marker', dir);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push((await r.temps.start(request(origin.id, 'temp-review', 'review')).done).tempId!);
    const { store } = r;
    const kept = () => ids.map((id) => store.getSession(id) !== undefined);

    for (const bad of ['invalid', Number.NaN, -1, 1.5, 101, null]) {
      keep = () => bad;
      await r.temps.prune();
    }
    assert.deepEqual(kept(), [true, true, true], 'nothing forgotten');
    assert.equal(isValidTemporaryKeep(0), true);
    assert.equal(isValidTemporaryKeep(100), true);

    keep = () => {
      throw new Error('boom');
    };
    await r.temps.prune();
    keep = () => 2;
    await r.temps.prune();
    assert.deepEqual(kept(), [false, true, true], 'the next prune still runs');
  });

  test('a reload marks a running temporary session and its card interrupted, and does not reconnect it', async () => {
    const cacheDir = path.join(dir, '.cache');
    const before = tempRig(kv, cacheDir);
    const origin = await before.service.startSession('temp-no-marker', dir);
    void before.temps.start(request(origin.id, 'temp-slow', 'review')).done;
    await waitFor(
      () =>
        !!cards(before.store, origin.id)[0]?.tempId &&
        before.store.getSession(cards(before.store, origin.id)[0]!.tempId!)?.state === 'running',
      10_000,
      'running',
    );
    const tempId = cards(before.store, origin.id)[0]!.tempId!;
    before.store.flush();
    await new Promise((res) => setTimeout(res, 20));
    before.temps.dispose();
    await before.service.dispose();
    for (const c of before.connections) c.dispose();

    r = tempRig(kv, cacheDir);
    await r.service.restore();
    r.temps.markInterrupted();
    const info = temporaryOf(r.store.getSession(tempId)!.record);
    assert.equal(info?.state, 'interrupted');
    assert.equal(cards(r.store, origin.id)[0]?.state, 'interrupted');
    assert.equal(r.service.reconnectIfRestored(tempId), undefined);
    const outcomes = await r.service.reconnectAll();
    assert.equal(r.store.getSession(tempId)?.connected, false);
    assert.equal(outcomes.length, 1, 'only the original session reconnects');
  });

  test('a review stays actionable and in its turn after reloading with replay (#136)', async () => {
    const cacheDir = path.join(dir, '.cache');
    r = tempRig(kv, cacheDir);
    const origin = await r.service.startSession('reconnect-load-turns', dir);
    await r.service.prompt(origin.id, 'first prompt');
    const run = await r.temps.start(request(origin.id, 'temp-review', 'review')).done;
    r.temps.setOutcome(run, '2 findings');
    await r.service.prompt(origin.id, 'second prompt');

    for (const reload of ['first reload', 'second reload']) {
      await closeTempRig(r);
      r = tempRig(kv, cacheDir);
      await r.service.restore();
      r.temps.markInterrupted();
      assert.deepEqual(await r.service.reconnectAll(), ['loaded']);
      const session = r.store.getSession(origin.id)!;
      assert.equal(session.history, 'replay');
      assert.deepEqual(
        session.transcript.flatMap((t) =>
          t.kind === 'message' ? [t.text] : t.kind === 'delegation' ? [t.runId] : [],
        ),
        ['first prompt', 'an answer', run.runId, 'second prompt', 'an answer'],
        reload,
      );
      const ctx = { store: r.store, harnessDisplayName: () => 'Mock' };
      const card = chatItems(ctx, session).find((item) => item.kind === 'delegation')!;
      assert.equal(card.canOpen, true);
      assert.equal(delegationOf(session, card.id)?.runId, run.runId);
      const finding = reviewFinding(ctx, session, card.id, 0);
      assert.equal(finding?.path, path.join(dir, 'math.ts'));
      assert.equal(finding.finding.line, 3);
      assert.equal(finding.finding.title, 'Stop the average loop before the end of the array');
    }
  });

  test('pure helpers: cap order and the last reply', () => {
    const at = (id: string, finishedAt: string | undefined, state: TemporaryState = 'done') =>
      ({
        id,
        record: {
          id,
          createdAt: '2026-01-01T00:00:00Z',
          temporary: {
            originId: 'o',
            promptName: 'p',
            purpose: 'review',
            state,
            ...(finishedAt ? { finishedAt } : {}),
          },
        },
      }) as unknown as SessionLive;
    const sessions = [
      at('a', '2026-01-03'),
      at('b', '2026-01-05'),
      at('c', undefined),
      at('run', undefined, 'running'),
      { id: 'n', record: { id: 'n', createdAt: '2020-01-01' } } as unknown as SessionLive,
    ];
    assert.deepEqual(temporaryToForget(sessions, 1), ['a', 'c']);
    assert.deepEqual(temporaryToForget(sessions, 10), []);
    assert.deepEqual(temporaryToForget(sessions, 0), ['b', 'a', 'c']);
    const live = {
      transcript: [
        msg('user', 'q1'),
        msg('agent', 'a1'),
        msg('user', 'q2'),
        msg('thought', 't'),
        msg('agent', 'a2'),
        msg('agent', 'a3'),
      ],
    } as unknown as SessionLive;
    assert.equal(lastReply(live), 'a2\n\na3');
  });
});

suite('Temporary sessions: panel rows and Run With… (#134)', () => {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  const at = '2026-12-10T10:00:00.000Z';
  store.addSession(
    {
      id: 'origin',
      harnessId: 'claude',
      cwd: '/w/app',
      additionalDirectories: [],
      titleOverride: 'Fix login',
      archived: false,
      createdAt: at,
      lastSeenAt: at,
    },
    { connected: true },
  );
  const temp = (id: string, info: Partial<TemporaryInfo>, createdAt = at) =>
    store.addSession(
      {
        id,
        harnessId: 'codex',
        cwd: '/w/app',
        additionalDirectories: [],
        titleOverride: 'Review branch · Codex',
        archived: false,
        createdAt,
        lastSeenAt: createdAt,
        temporary: {
          originId: 'origin',
          promptName: 'Review branch',
          purpose: 'review',
          state: 'done',
          ...info,
        },
      },
      { connected: false },
    );

  test('durations, the group label and the newest-first order', () => {
    assert.equal(formatDuration(4_400), '4s');
    assert.equal(formatDuration(125_000), '2m');
    assert.equal(formatDuration(3_900_000), '1h 5m');
    const done = temp('t1', {
      finishedAt: '2026-12-10T10:02:00.000Z',
      cost: { amount: 0.04, currency: 'USD' },
    });
    const running = temp('t2', { state: 'running' }, '2026-12-10T10:05:00.000Z');
    assert.deepEqual(
      temporarySessions(store).map((s) => s.id),
      ['t2', 't1'],
    );
    assert.equal(temporaryGroupLabel(temporarySessions(store)), 'Temporary (1 running)');
    assert.equal(
      temporaryDescription(store, done, new Date('2026-12-10T11:00:00Z'), 'en-US'),
      'for Fix login · 2m · $0.04',
    );
    // #139: no duration while it runs (the row isn't refreshed as time passes).
    assert.equal(
      temporaryDescription(store, running, new Date('2026-12-10T11:00:00Z'), 'en-US'),
      'for Fix login · running · —',
    );
    const lines = Object.fromEntries(temporaryTooltipLines(store, done, 'Codex', 'en-US'));
    assert.equal(lines['Preset'], 'Default');
    assert.equal(lines['State'], 'Disconnected — done');
    assert.equal(temporaryContextValue(true), 'sunbeam.temporarySession running');
  });

  test('a finished temporary row looks disconnected; errors stay red (#156)', () => {
    const status = (id: string, state: TemporaryState) => {
      const s = temporaryStatus(store, temp(id, { state }));
      return [s.icon, s.color, s.label];
    };
    const off = ['debug-disconnect', 'disabledForeground'];
    assert.deepEqual(status('d', 'done'), [...off, 'Disconnected — done']);
    assert.deepEqual(status('c', 'cancelled'), [...off, 'Disconnected — cancelled']);
    assert.deepEqual(status('f', 'failed'), ['error', 'errorForeground', 'Failed']);
    assert.deepEqual(status('i', 'interrupted'), ['error', 'errorForeground', 'Interrupted']);
  });

  test('a temporary session of a removed original says so; unknown cost is a dash', () => {
    const orphan = temp('t3', { originId: 'gone', state: 'failed', result: 'boom' });
    assert.match(
      temporaryDescription(store, orphan, new Date(at)),
      /^for a removed session · 0s · —$/,
    );
    assert.equal(
      Object.fromEntries(temporaryTooltipLines(store, orphan, 'Codex'))['Result'],
      'boom',
    );
  });

  test('Run With… lists each harness and its presets, the current harness first', () => {
    const harnesses = [
      { id: 'codex', name: 'Codex', presets: [{ id: 'fast', label: 'Fast', description: 'mini' }] },
      { id: 'claude', name: 'Claude', presets: [], launchError: 'Not installed' },
    ];
    const items = runTargetItems(harnesses, 'codex');
    assert.deepEqual(
      items.map((i) => (i.separator ? '—' : i.label)),
      ['$(hubot) Codex', '$(blank) Codex · Fast', '—', '$(hubot) Claude'],
    );
    assert.equal(items[3]?.detail, '⚠ Not installed');
    assert.deepEqual(runTargetOf(harnesses, items[1]?.value), {
      harnessId: 'codex',
      harnessName: 'Codex',
      presetId: 'fast',
      presetLabel: 'Fast',
    });
    assert.deepEqual(runTargetOf(harnesses, 'claude'), {
      harnessId: 'claude',
      harnessName: 'Claude',
    });
    assert.equal(runTargetOf(harnesses, 'nope'), undefined);
  });

  test('Run With… for a review (#237): the review presets first, missing ones left out', () => {
    const harnesses = [
      { id: 'codex', name: 'Codex', presets: [{ id: 'fast', label: 'Fast' }] },
      { id: 'claude', name: 'Claude', presets: [] },
    ];
    const items = runTargetItems(harnesses, 'claude', [
      { harness: 'codex', preset: 'fast' },
      { harness: 'claude' },
      { harness: 'codex', preset: 'gone' },
      { harness: 'removed' },
    ]);
    assert.deepEqual(
      items.slice(0, 3).map((i) => (i.separator ? '—' : i.label)),
      ['$(checklist) Codex · Fast', '$(checklist) Claude · defaults', '—'],
    );
    const [review] = items;
    assert.equal(review?.description, 'review preset');
    assert.deepEqual(runTargetOf(harnesses, review.value), {
      harnessId: 'codex',
      harnessName: 'Codex',
      presetId: 'fast',
      presetLabel: 'Fast',
    });
    assert.deepEqual(runTargetOf(harnesses, items[1]?.value), {
      harnessId: 'claude',
      harnessName: 'Claude',
    });
  });
});
