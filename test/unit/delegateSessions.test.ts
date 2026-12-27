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
import {
  type DelegateLifetime,
  DelegateSessions,
  delegatesOf,
} from '../../src/model/DelegateSessions';
import { RecordPersistence, RECORDS_KEY, TranscriptCache } from '../../src/model/persistence';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { delegateOf, type SessionLive, type SessionRecord } from '../../src/model/types';
import {
  MemoryLogger,
  MemorySink,
  NodeFileAccess,
  ScriptedBroker,
  waitFor,
} from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import {
  delegateContextValue,
  delegatesUnder,
  delegateTurnLabel,
  nestedDelegate,
} from '../../src/views/delegatePresentation';
import { type DelegateTurnState } from '../../src/model/types';

interface Rig {
  service: SessionService;
  store: SessionStore;
  delegates: DelegateSessions;
  connections: AcpConnection[];
  launches: string[];
}

/** A window over shared persistence. The harness id is the mock scenario name. */
function rig(
  kv: Map<string, unknown>,
  cacheDir: string,
  o: {
    lifetime?: DelegateLifetime;
    timeoutMs?: number;
    graceMs?: number;
    startup?: string[];
    rerun?: string[];
  } = {},
): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
  const connections: AcpConnection[] = [];
  const launches: string[] = [];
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
    startOptions: () => ({
      configOptions: [],
      startupCommands: [
        ...(o.startup ?? []).map((text) => ({ text, rerunOnReconnect: false })),
        ...(o.rerun ?? []).map((text) => ({ text, rerunOnReconnect: true })),
      ],
    }),
    connections: {
      connect: async (harnessId, cwd) => {
        launches.push(harnessId);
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
        connections.push(c);
        return c;
      },
    },
  });
  const delegates = new DelegateSessions({
    store,
    sessions: service,
    logger,
    lifetime: () => o.lifetime ?? 'turn',
    turnTimeoutMs: () => o.timeoutMs ?? 0,
    cancelGraceMs: () => o.graceMs ?? 10_000,
  });
  return { service, store, delegates, connections, launches };
}

async function closeRig(r: Rig): Promise<void> {
  r.delegates.dispose();
  await r.service.dispose();
  for (const c of r.connections) await c.shutdown();
}

suite('Delegate sessions (#29, mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  let kv: Map<string, unknown>;
  let r: Rig | undefined;

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-delegate-')));
    kv = new Map();
  });

  teardown(async () => {
    if (r) await closeRig(r);
    r = undefined;
    // A delegate forgotten in the background may still be deleting its cache file.
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const start = (callerId: string, harnessId = 'delegate-edit') => ({
    callerId,
    harnessId,
    cwd: dir,
    additionalDirectories: [],
    title: 'Fix the parser · Mock Delegate',
    prompt: 'Write delegated.txt.',
  });

  test('a turn returns the answer, changed files, cost and duration; the process ends after it', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir, [], { baseRef: 'main' });
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    assert.equal(r.delegates.isRunning(delegateId), true);
    assert.equal(r.delegates.runningFor(caller.id), 1);
    const result = await done;
    assert.equal(result.state, 'done', result.error);
    assert.match(result.reply ?? '', /Done: wrote delegated\.txt\.$/);
    assert.equal(result.stopReason, 'end_turn');
    assert.deepEqual(result.changedFiles, ['delegated.txt']);
    assert.deepEqual(result.cost, { amount: 0.02, currency: 'USD' });
    assert.ok(result.durationMs >= 0);
    const node = r.store.getSession(delegateId)!;
    assert.equal(node.connected, false, 'turn lifetime: the process ended (the agent can resume)');
    assert.equal(node.record.baseRef, 'main', "the caller's base ref");
    assert.equal(node.record.titleOverride, 'Fix the parser · Mock Delegate');
    assert.equal(delegateOf(node.record)?.callerId, caller.id);
    assert.equal(delegateOf(node.record)?.turn?.state, 'done');
    assert.deepEqual(
      delegatesOf(r.store, caller.id).map((s) => s.id),
      [delegateId],
    );
    assert.equal(caller.usage, undefined, "the delegate's cost is not added to the caller");
    assert.equal(r.delegates.lastResult(delegateId)?.reply, result.reply);
  });

  test('continue resumes the delegate for a follow-up turn', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    await done;
    const launchesBefore = r.launches.length;
    const second = await r.delegates.continue(delegateId, 'Again.');
    assert.equal(second.state, 'done', second.error);
    assert.equal(r.launches.length, launchesBefore + 1, 'relaunched and resumed');
    assert.match(second.reply ?? '', /Done: wrote delegated\.txt\.$/);
    assert.equal(r.store.getSession(delegateId)?.connected, false);
  });

  test('a follow-up awaits the commands rerun on reconnect before the prompt', async () => {
    r = rig(kv, path.join(dir, '.cache'), { rerun: ['/remote-control'] });
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    await done;
    // Count prompts in flight on the delegate: a reconnect command in the background would overlap the follow-up.
    const service = r.service;
    const prompt = service.prompt.bind(service);
    let active = 0;
    let most = 0;
    service.prompt = async (...args: Parameters<typeof prompt>) => {
      most = Math.max(most, ++active);
      try {
        return await prompt(...args);
      } finally {
        active--;
      }
    };
    const second = await r.delegates.continue(delegateId, 'Again.');
    assert.equal(second.state, 'done', second.error);
    assert.equal(most, 1, 'one prompt at a time');
    const sent = (r.store.getSession(delegateId)?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.deepEqual(sent.slice(-2), ['/remote-control', 'Again.']);
  });

  test('Cancel while the delegate reconnects ends the turn before its prompt; the process ends again', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    await done;
    const second = r.delegates.continue(delegateId, 'Again.');
    // Still reconnecting: not connected, but its turn shows as running.
    assert.equal(r.store.getSession(delegateId)?.connected, false);
    assert.equal(delegateOf(r.store.getSession(delegateId)!.record)?.turn?.state, 'running');
    await r.delegates.cancel(delegateId);
    assert.equal((await second).state, 'cancelled');
    const node = r.store.getSession(delegateId)!;
    assert.equal(node.connected, false, 'the reconnected process ended again');
    assert.equal(delegateOf(node.record)?.turn?.state, 'cancelled');
    const sent = node.transcript.flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.equal(sent.includes('Again.'), false, 'the prompt was never sent');
  });

  test('archiving a delegate while it reconnects ends its turn as cancelled (#236)', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    r.delegates.restored();
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    await done;
    const second = r.delegates.continue(delegateId, 'Again.');
    assert.equal(r.store.getSession(delegateId)?.connected, false, 'still reconnecting');
    await r.service.setArchived(delegateId, true);
    assert.equal((await second).state, 'cancelled');
    const node = r.store.getSession(delegateId)!;
    assert.equal(node.record.archived, true);
    assert.equal(node.connected, false, 'not left running out of sight');
    const sent = node.transcript.flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.equal(sent.includes('Again.'), false, 'the prompt was never sent');
  });

  test('continue refuses a delegate the user archived: nothing is resumed or sent (#236)', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    r.delegates.restored();
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    await done;
    await r.service.setArchived(delegateId, true);
    const launches = r.launches.length;
    assert.throws(() => r!.delegates.continue(delegateId, 'Again.'), /archived this delegate/);
    assert.equal(r.delegates.isRunning(delegateId), false);
    assert.equal(r.launches.length, launches, 'not resumed');
    const node = r.store.getSession(delegateId)!;
    assert.equal(node.connected, false);
    assert.equal(delegateOf(node.record)?.turn?.state, 'done', 'the last turn is unchanged');
  });

  test('a harness that cannot resume keeps its delegate alive; so does the caller lifetime', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir);
    const live = await r.delegates.start(start(caller.id, 'delegate-no-resume'));
    assert.equal((await live.done).reply, 'live delegate answer');
    assert.equal(r.store.getSession(live.delegateId)?.connected, true);
    const again = await r.delegates.continue(live.delegateId, 'More.');
    assert.equal(again.state, 'done');
    await closeRig(r);

    r = rig(kv, path.join(dir, '.cache2'), { lifetime: 'caller' });
    const caller2 = await r.service.startSession('temp-no-marker', dir);
    const kept = await r.delegates.start(start(caller2.id));
    await kept.done;
    assert.equal(r.store.getSession(kept.delegateId)?.connected, true, 'caller lifetime');
    await r.delegates.end(kept.delegateId);
    assert.equal(r.store.getSession(kept.delegateId)?.connected, false, 'end_delegate');
  });

  test('closing the caller cancels a running turn; deleting it forgets its delegates', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id, 'temp-slow'));
    await waitFor(
      () => r!.store.getSession(delegateId)?.state === 'running',
      5000,
      'delegate running',
    );
    await r.service.close(caller.id);
    const result = await done;
    assert.equal(result.state, 'cancelled');
    assert.equal(r.delegates.isRunning(delegateId), false);

    const cacheDir = path.join(dir, '.cache');
    await r.service.forget(caller.id);
    await waitFor(() => !r!.store.getSession(delegateId), 5000, 'delegate forgotten');
    let left: string[] = [];
    for (let i = 0; i < 50; i++) {
      left = await fs.readdir(cacheDir).catch(() => []);
      if (!left.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(left, [], 'no transcript cache is written back after forgetting');
    await r.service.dispose();
    assert.deepEqual(
      ((kv.get(RECORDS_KEY) as SessionRecord[] | undefined) ?? []).map((x) => x.id),
      [],
      'no record is written back after forgetting',
    );
  });

  test('a caller that closes or is deleted while its delegate launches stops it: nothing is sent', async () => {
    r = rig(kv, path.join(dir, '.cache'), { startup: ['/setup'] });
    const service = r.service;
    const startSession = service.startSession.bind(service);
    let during: (() => Promise<void>) | undefined;
    let launched: string | undefined;
    service.startSession = async (...args: Parameters<typeof startSession>) => {
      const s = await startSession(...args);
      launched = s.id;
      await during?.();
      return s;
    };
    const sent = (id: string) =>
      (r!.store.getSession(id)?.transcript ?? []).flatMap((t) =>
        t.kind === 'message' && t.role === 'user' ? [t.text] : [],
      );

    const closed = await r.service.startSession('temp-no-marker', dir);
    during = () => r!.service.close(closed.id);
    await assert.rejects(r.delegates.start(start(closed.id)), /caller session was closed/);
    const kept = r.store.getSession(launched!)!;
    assert.equal(kept.connected, false, 'the delegate was closed');
    assert.equal(delegateOf(kept.record)?.callerId, closed.id, 'its record stays');
    assert.deepEqual(sent(kept.id), []);
    assert.equal(r.delegates.isRunning(kept.id), false);

    const deleted = await r.service.startSession('temp-no-marker', dir);
    during = () => r!.service.forget(deleted.id);
    await assert.rejects(r.delegates.start(start(deleted.id)), /caller session is gone/);
    await waitFor(() => !r!.store.getSession(launched!), 5000, 'the delegate forgotten');
    assert.deepEqual(delegatesOf(r.store, deleted.id), []);
  });

  test('a caller archived while its delegate launches takes the new delegate along, archived (#236)', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    r.delegates.restored();
    const caller = await r.service.startSession('temp-no-marker', dir);
    const service = r.service;
    const startSession = service.startSession.bind(service);
    let launched: string | undefined;
    // Archived before the delegate is in the store: the cascade cannot see it yet.
    service.startSession = async (...args: Parameters<typeof startSession>) => {
      await service.setArchived(caller.id, true);
      const s = await startSession(...args);
      launched = s.id;
      return s;
    };
    await assert.rejects(r.delegates.start(start(caller.id)), /caller session was archived/);
    const late = r.store.getSession(launched!)!;
    assert.equal(late.record.archived, true, 'archived with its caller');
    assert.equal(delegateOf(late.record)?.archivedWithCaller, true);
    assert.equal(late.connected, false, 'closed');
    assert.equal(r.delegates.isRunning(late.id), false);
    // Unarchiving the caller brings it back, like a delegate that was there already.
    await r.service.setArchived(caller.id, false);
    assert.equal(r.store.getSession(late.id)?.record.archived, false);
  });

  test('a caller that was connected at the request but closed before start gets no delegate', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir);
    await r.service.close(caller.id);
    const before = r.store.topLevel().length;
    await assert.rejects(
      r.delegates.start({ ...start(caller.id), callerConnected: true }),
      /caller session was closed; the delegate was not started/,
    );
    assert.equal(r.store.topLevel().length, before, 'no session was started');
    assert.deepEqual(r.launches, ['temp-no-marker'], 'no agent was launched');
  });

  test('Cancel during a startup command cancels the turn: no further command, no prompt', async () => {
    r = rig(kv, path.join(dir, '.cache'), { startup: ['/one', '/two'] });
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id, 'temp-slow'));
    await waitFor(
      () => r!.store.getSession(delegateId)?.state === 'running',
      5000,
      'startup command running',
    );
    // The panel's or the chat's Cancel Turn: the session service, not the runner.
    await r.service.cancel(delegateId);
    assert.equal((await done).state, 'cancelled');
    const sent = (r.store.getSession(delegateId)?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.deepEqual(sent, ['/one']);
  });

  test('Close on a working delegate ends its turn as cancelled', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id, 'temp-slow'));
    await waitFor(
      () => r!.store.getSession(delegateId)?.state === 'running',
      5000,
      'delegate running',
    );
    await r.service.close(delegateId);
    assert.equal((await done).state, 'cancelled');
  });

  test('a delegate that never ran a prompt is started fresh on continue and stays a delegate', async () => {
    r = rig(kv, path.join(dir, '.cache'), { startup: ['/setup'] });
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    await done;
    // As if its first turn had failed before any prompt reached the agent.
    r.store.updateRecord(delegateId, { neverPrompted: true });
    const result = await r.delegates.continue(delegateId, 'Again.');
    assert.equal(result.state, 'done', result.error);
    assert.notEqual(result.delegateId, delegateId, 'a new session took its place');
    assert.equal(r.delegates.currentId(delegateId), result.delegateId, 'the old id leads to it');
    assert.equal(r.delegates.currentId(result.delegateId), result.delegateId);
    assert.equal(r.store.getSession(delegateId), undefined);
    const fresh = r.store.getSession(result.delegateId)!;
    assert.equal(delegateOf(fresh.record)?.callerId, caller.id);
    assert.equal(delegateOf(fresh.record)?.turn?.state, 'done');
    const sent = fresh.transcript.flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.deepEqual(sent, ['/setup', 'Again.'], 'startup commands once, before the prompt');
    assert.equal(r.delegates.lastResult(result.delegateId)?.state, 'done');
  });

  test('archiving a never-prompted delegate while it is started fresh keeps the archive (#236)', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    r.delegates.restored();
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId, done } = await r.delegates.start(start(caller.id));
    await done;
    r.store.updateRecord(delegateId, { neverPrompted: true });
    // The user archives it while the new session in its place is being created.
    const internals = r.service as unknown as {
      createSession: (...args: unknown[]) => Promise<SessionLive>;
    };
    const create = internals.createSession.bind(r.service);
    let archivedDuring = false;
    internals.createSession = async (...args: unknown[]) => {
      if (!archivedDuring) {
        archivedDuring = true;
        await r!.service.setArchived(delegateId, true);
      }
      return create(...args);
    };
    const result = await r.delegates.continue(delegateId, 'Again.');
    assert.ok(archivedDuring, 'archived during the fresh start');
    assert.equal(result.state, 'cancelled');
    const freshId = r.delegates.currentId(delegateId);
    assert.notEqual(freshId, delegateId, 'a new session took its place');
    const fresh = r.store.getSession(freshId)!;
    assert.equal(fresh.record.archived, true, 'the archive carried over');
    assert.equal(delegateOf(fresh.record)?.callerId, caller.id);
    await waitFor(() => !r!.store.getSession(freshId)?.connected, 5000, 'not left running');
    const sent = fresh.transcript.flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.equal(sent.includes('Again.'), false, 'the prompt was never sent');
  });

  test('an agent that ignores the cancel is shut down after the grace period', async () => {
    r = rig(kv, path.join(dir, '.cache'), { lifetime: 'caller', graceMs: 200, timeoutMs: 300 });
    const caller = await r.service.startSession('temp-no-marker', dir);
    // The turn timeout: cancel, then the process is shut down.
    const timed = await r.delegates.start(start(caller.id, 'delegate-stuck'));
    const result = await timed.done;
    assert.equal(result.state, 'cancelled');
    assert.match(result.error ?? '', /turnTimeoutMinutes/);
    assert.equal(r.store.getSession(timed.delegateId)?.connected, false, 'process shut down');
    await closeRig(r);

    // The caller closing, then the caller deleted: both settle the turn and stop the process.
    r = rig(kv, path.join(dir, '.cache2'), { graceMs: 200 });
    const closing = await r.service.startSession('temp-no-marker', dir);
    const a = await r.delegates.start(start(closing.id, 'delegate-stuck'));
    await waitFor(() => r!.store.getSession(a.delegateId)?.state === 'running', 5000, 'running');
    await r.service.close(closing.id);
    assert.equal((await a.done).state, 'cancelled');
    await waitFor(() => r!.store.getSession(a.delegateId)?.connected === false, 5000, 'stopped');

    const deleting = await r.service.startSession('temp-no-marker', dir);
    const b = await r.delegates.start(start(deleting.id, 'delegate-stuck'));
    await waitFor(() => r!.store.getSession(b.delegateId)?.state === 'running', 5000, 'running');
    await r.service.forget(deleting.id);
    assert.equal((await b.done).state, 'cancelled');
    await waitFor(() => !r!.store.getSession(b.delegateId), 5000, 'the delegate forgotten');
  });

  test('a turn timeout cancels the turn and says why', async () => {
    r = rig(kv, path.join(dir, '.cache'), { timeoutMs: 300 });
    const caller = await r.service.startSession('temp-no-marker', dir);
    const result = await (await r.delegates.start(start(caller.id, 'temp-slow'))).done;
    assert.equal(result.state, 'cancelled');
    assert.match(result.error ?? '', /turnTimeoutMinutes/);
  });

  test('a reload marks a running turn interrupted and never reconnects delegates by itself', async () => {
    r = rig(kv, path.join(dir, '.cache'));
    const caller = await r.service.startSession('temp-no-marker', dir);
    const { delegateId } = await r.delegates.start(start(caller.id, 'temp-slow'));
    await waitFor(
      () => r!.store.getSession(delegateId)?.state === 'running',
      5000,
      'delegate running',
    );
    // The window closes mid-turn: the persisted record still says running.
    r.store.flush();
    await new Promise((res) => setTimeout(res, 20));
    const old = r;
    r = undefined;
    old.delegates.dispose();
    await old.service.dispose();
    for (const c of old.connections) c.dispose();
    const records = [...((kv.get(RECORDS_KEY) as SessionRecord[] | undefined) ?? [])];
    assert.equal(
      delegateOf(records.find((x) => x.id === delegateId)!)?.turn?.state,
      'running',
      'persisted while running',
    );
    kv.set(RECORDS_KEY, records.reverse());

    r = rig(kv, path.join(dir, '.cache'));
    // The delegate's record comes before its caller's here: it must not be forgotten.
    await r.service.restore();
    const restored = r.store.getSession(delegateId);
    assert.ok(restored, 'kept');
    assert.equal(delegateOf(restored.record)?.turn?.state, 'interrupted');
    const outcomes = await r.service.reconnectAll({ auto: true });
    assert.equal(
      r.store.getSession(delegateId)?.connected,
      false,
      'not reconnected by a window load',
    );
    assert.equal(outcomes.length, 1, 'only the caller');
    // A caller that never ran a prompt reconnects as a new session (#152): its delegates follow it.
    const callerId = delegateOf(r.store.getSession(delegateId)!.record)?.callerId;
    assert.ok(callerId && r.store.getSession(callerId), 'the delegate points at a live caller');
    assert.equal(outcomes[0] === 'startedFresh', callerId !== caller.id);
  });
});

suite('Delegate sessions: panel rows (#29)', () => {
  const at = (m: number) => `2026-12-11T10:0${m}:00.000Z`;
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  const add = (id: string, minute: number, extra: Partial<SessionRecord> = {}, connected = false) =>
    store.addSession(
      {
        id,
        harnessId: 'codex',
        cwd: '/w/app',
        additionalDirectories: [],
        archived: false,
        createdAt: at(minute),
        lastSeenAt: at(minute),
        ...extra,
      },
      { connected },
    );
  const delegate = (id: string, minute: number, callerId: string, state?: DelegateTurnState) =>
    add(id, minute, {
      delegate: { callerId, ...(state ? { turn: { state, startedAt: at(minute) } } : {}) },
    });

  test('delegates nest under a caller in the store, oldest first; an orphan shows at the root', () => {
    const caller = add('caller', 0, {}, true);
    const second = delegate('d2', 3, 'caller', 'done');
    const first = delegate('d1', 1, 'caller', 'running');
    const orphan = delegate('d3', 2, 'gone');
    assert.deepEqual(
      delegatesUnder(store, 'caller').map((s) => s.id),
      ['d1', 'd2'],
    );
    assert.equal(nestedDelegate(store, first), true);
    assert.equal(nestedDelegate(store, orphan), false, 'the caller was removed');
    assert.equal(
      nestedDelegate(store, first, () => false),
      false,
      "the caller's row is hidden",
    );
    assert.equal(nestedDelegate(store, caller), false, 'not a delegate');
    assert.equal(delegateTurnLabel(first), 'working');
    assert.equal(delegateTurnLabel(second), 'finished');
    assert.equal(delegateTurnLabel(add('d4', 4, { delegate: { callerId: 'caller' } })), 'starting');
  });

  test('the row menus: Cancel Turn while active, Close while connected, Archive, Delete when supported', () => {
    const idle = delegate('m0', 4, 'caller', 'done');
    assert.equal(delegateContextValue(idle), 'sunbeam.delegateSession unarchived disconnected');
    // Its turn runs while it still reconnects: no live state yet, Cancel Turn is offered all the same.
    const d = delegate('m1', 5, 'caller', 'running');
    assert.equal(delegateContextValue(d), 'sunbeam.delegateSession active unarchived disconnected');
    store.setConnected('m1', true);
    store.setPromptInFlight('m1', true);
    const live = store.getSession('m1')!;
    assert.equal(delegateContextValue(live), 'sunbeam.delegateSession active unarchived connected');
    // #236: Delete like other sessions (connected, and the agent supports `session/delete`).
    live.capabilities = { ...live.capabilities, delete: true } as typeof live.capabilities;
    assert.match(delegateContextValue(live), /\bdeletable\b/);
    store.updateRecord('m0', { archived: true });
    assert.equal(
      delegateContextValue(store.getSession('m0')!),
      'sunbeam.delegateSession archived disconnected',
    );
    // The session menus match `^sunbeam\.session\b`: a delegate row never offers rename or groups.
    assert.doesNotMatch(delegateContextValue(live), /^sunbeam\.session\b/);
  });
});

suite('Delegate sessions: archived with the caller (#236)', () => {
  const at = (m: number) => `2026-12-15T10:0${m}:00.000Z`;
  let store: SessionStore;
  let delegates: DelegateSessions;
  let forgotten: string[];

  const add = (id: string, extra: Partial<SessionRecord> = {}) =>
    store.addSession(
      {
        id,
        harnessId: 'codex',
        cwd: '/w/app',
        additionalDirectories: [],
        archived: false,
        createdAt: at(0),
        lastSeenAt: at(0),
        ...extra,
      },
      { connected: false },
    );
  const delegate = (id: string, callerId: string, extra: Partial<SessionRecord> = {}) =>
    add(id, { delegate: { callerId, turn: { state: 'done', startedAt: at(0) } }, ...extra });
  const archived = (id: string) => store.getSession(id)?.record.archived === true;
  const mark = (id: string) => delegateOf(store.getSession(id)!.record)?.archivedWithCaller;

  setup(() => {
    store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    forgotten = [];
    const noEvent = () => ({ dispose: () => undefined });
    // Only what archiving and the caller checks use; a turn is never started here.
    const sessions = {
      onDidRequestStop: noEvent,
      onDidReplaceSession: noEvent,
      forget: (id: string) => {
        forgotten.push(id);
        store.removeSession(id);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    } as unknown as ConstructorParameters<typeof DelegateSessions>[0]['sessions'];
    delegates = new DelegateSessions({ store, sessions, logger: new MemoryLogger() });
  });

  teardown(() => {
    delegates.dispose();
    store.dispose();
  });

  test('archiving a caller archives its delegates; unarchiving restores only those archived with it', () => {
    add('caller');
    delegate('d1', 'caller');
    delegate('d2', 'caller', { archived: true });
    delegates.restored();

    store.updateRecord('caller', { archived: true });
    assert.equal(archived('d1'), true);
    assert.equal(mark('d1'), true);
    assert.equal(mark('d2'), undefined, 'archived on its own before');

    store.updateRecord('caller', { archived: false });
    assert.equal(archived('d1'), false, 'restored with the caller');
    assert.equal(mark('d1'), undefined);
    assert.equal(archived('d2'), true, 'archived on its own: stays archived');
  });

  test('a delegate the user unarchives while its caller stays archived is not archived again on load', () => {
    add('caller');
    delegate('d1', 'caller');
    delegates.restored();
    store.updateRecord('caller', { archived: true });

    store.updateRecord('d1', { archived: false });
    assert.equal(mark('d1'), false, "the user's choice is kept");
    delegates.restored();
    assert.equal(archived('d1'), false, 'a window load leaves it shown');

    // Archived again by the user: unarchiving the caller later leaves it archived.
    store.updateRecord('d1', { archived: true });
    assert.equal(mark('d1'), undefined);
    store.updateRecord('caller', { archived: false });
    assert.equal(archived('d1'), true);
  });

  test('on load, delegates of archived callers are archived and ones whose caller is gone are forgotten', async () => {
    // The stuck case: a delegate left unarchived under a caller archived before this fix.
    add('caller', { archived: true });
    delegate('stuck', 'caller');
    delegate('orphan', 'gone');
    store.flush();
    await new Promise((res) => setTimeout(res, 5));
    assert.deepEqual(forgotten, [], 'while the window restores, a missing caller may still arrive');
    assert.equal(archived('stuck'), false);

    delegates.restored();
    assert.equal(archived('stuck'), true);
    assert.equal(mark('stuck'), true, 'unarchiving the caller brings it back');
    await waitFor(() => forgotten.includes('orphan'), 2000, 'orphan forgotten');
    assert.equal(store.getSession('orphan'), undefined);
    assert.ok(store.getSession('stuck'), 'a delegate with a caller is kept');
  });

  test('an orphan that owns a worktree Sunbeam created is archived, not forgotten', async () => {
    delegate('owner', 'gone', {
      createdWorktree: '/w/app.worktrees/owner',
      createdBranch: 'agent/owner',
    });
    delegate('plain', 'gone');
    delegates.restored();
    await waitFor(() => forgotten.includes('plain'), 2000, 'plain orphan forgotten');
    await waitFor(() => archived('owner'), 2000, 'worktree owner archived');
    assert.deepEqual(forgotten, ['plain'], 'the worktree owner is kept for Worktree Cleanup');
    assert.equal(store.getSession('owner')?.record.createdWorktree, '/w/app.worktrees/owner');
    // Later checks leave it alone; once its worktree is cleaned up, it goes like any orphan.
    store.flush();
    await new Promise((res) => setTimeout(res, 5));
    assert.deepEqual(forgotten, ['plain']);
    // The user unarchives it: it stays shown, through later checks and a window load.
    store.updateRecord('owner', { archived: false });
    assert.equal(mark('owner'), false, "the user's choice is kept");
    store.flush();
    await new Promise((res) => setTimeout(res, 5));
    delegates.restored();
    await new Promise((res) => setTimeout(res, 5));
    assert.equal(archived('owner'), false, 'not archived again');
    assert.deepEqual(forgotten, ['plain']);
    store.updateRecord('owner', { createdWorktree: undefined, createdBranch: undefined });
    store.flush();
    await waitFor(() => forgotten.includes('owner'), 2000, 'forgotten after cleanup');
  });
});
