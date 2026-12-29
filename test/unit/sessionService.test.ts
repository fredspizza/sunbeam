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
import { chatView, composerDisabledReason } from '../../src/chat/chatPresentation';
import { LEGACY_MODE_OPTION_ID } from '../../src/model/config';
import { RecordPersistence, TranscriptCache } from '../../src/model/persistence';
import { dumpStore } from '../../src/model/serialize';
import { SessionService, type SessionServiceOptions } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { type SubagentNode } from '../../src/model/types';
import { FsWorktreeProbe } from '../../src/model/worktreeProbe';
import {
  MemoryLogger,
  MemorySink,
  NodeFileAccess,
  ScriptedBroker,
  waitFor,
} from '../support/fakes';
import { assertGolden, normalizeDump } from '../support/golden';
import { mockLaunch } from '../support/mockAgent';

interface Rig {
  service: SessionService;
  store: SessionStore;
  inner: ScriptedBroker;
  broker: TrackingBroker;
  kv: Map<string, unknown>;
  connections: AcpConnection[];
}

function rig(
  dir: string,
  scenario: string,
  preferV2 = false,
  /** A base-ref lookup that takes this long (the real one runs git after `session/new`). */
  baseRefDelayMs?: number,
  extra: Partial<SessionServiceOptions> = {},
): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 5, worktreeProbe: new FsWorktreeProbe() });
  const inner = new ScriptedBroker();
  const broker = new TrackingBroker(store, inner);
  broker.setInner(inner);
  const kv = new Map<string, unknown>();
  const connections: AcpConnection[] = [];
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
    transcripts: new TranscriptCache(path.join(dir, '.cache'), logger, 1),
    ...(baseRefDelayMs === undefined
      ? {}
      : {
          baseRefs: {
            capture: () =>
              new Promise<{ baseRef?: string }>((res) =>
                setTimeout(() => {
                  res({ baseRef: 'main' });
                }, baseRefDelayMs),
              ),
          },
        }),
    ...extra,
    connections: {
      connect: async (harnessId, cwd) => {
        const c = await AcpConnection.start({
          harnessId,
          harnessName: 'Mock',
          launch: mockLaunch(scenario),
          processCwd: cwd,
          preferV2,
          clientInfo: { name: 'test', title: 'Test', version: '0' },
          trafficLog: new TrafficLog(
            'Mock',
            1,
            () => new MemorySink(),
            () => 'off',
          ),
          files: new NodeFileAccess(),
          broker: () => broker,
          logger,
        });
        connections.push(c);
        return c;
      },
    },
  });
  return { service, store, inner, broker, kv, connections };
}

suite('SessionService against the mock agent', function () {
  this.timeout(20_000);
  let dir: string;
  let r: Rig | undefined;

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-svc-')));
    await fs.writeFile(path.join(dir, 'a.txt'), 'line1\nline2\n');
    await fs.mkdir(path.join(dir, '.git'));
    await fs.mkdir(path.join(dir, '.worktrees', 'wt1'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.worktrees', 'wt1', '.git'),
      'gitdir: ../../.git/worktrees/wt1\n',
    );
  });

  teardown(async () => {
    for (const c of r?.connections ?? []) c.dispose();
    await r?.service.dispose();
    r = undefined;
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('v1: store dump matches the golden snapshot', async () => {
    r = rig(dir, 'store-v1');
    const session = await r.service.startSession('mock-store', dir);
    assert.equal(session.state, 'idle');
    await r.service.prompt(session.id, 'build the model');
    r.store.flush();
    await r.store.settled();

    const child = r.store.get('child-wt') as SubagentNode;
    assert.equal(child.isWorktree, true);
    assert.equal(r.store.aggregateState(session.id), 'running', 'child-wt still running');
    assert.equal(
      r.store.get(session.id)?.state,
      'idle',
      'own state is idle; the running child shows in the aggregate',
    );
    assert.equal(r.store.isUnseen(session.id), true, 'finished turn not viewed yet');

    const dump = normalizeDump(dumpStore(r.store), [
      [session.id, '<session>'],
      [dir, '<cwd>'],
    ]);
    await assertGolden('store-v1', dump);
  });

  test('records persist; pending permission → requires_action; disconnect → unknown', async () => {
    r = rig(dir, 'cancel');
    r.inner.permissionAnswer = 'wait';
    const session = await r.service.startSession('mock', dir);
    const turn = r.service.prompt(session.id, 'go');
    await waitFor(
      () => r!.store.get(session.id)?.state === 'requires_action',
      5000,
      'requires_action',
    );
    assert.equal(r.store.get(session.id)?.pendingRequests[0]?.kind, 'permission');
    await r.service.cancel(session.id);
    await turn;
    assert.equal(r.store.get(session.id)?.state, 'idle');
    assert.equal(r.store.get(session.id)?.stopReason, 'cancelled');
    assert.deepEqual(r.store.get(session.id)?.pendingRequests, []);

    r.service.rename(session.id, 'Renamed');
    await new Promise((res) => setTimeout(res, 20));
    const saved = r.kv.get('sunbeam.sessionRecords') as {
      id: string;
      titleOverride?: string;
    }[];
    assert.equal(saved[0]?.titleOverride, 'Renamed');

    r.connections[0]!.dispose();
    await waitFor(
      () => r!.store.get(session.id)?.state === 'unknown',
      5000,
      'unknown after disconnect',
    );
    await assert.rejects(r.service.prompt(session.id, 'again'), /not connected/);
  });

  test('setConfig: legacy mode via session/set_mode, options via set_config_option; refused for subagents', async () => {
    r = rig(dir, 'basic-v1');
    const session = await r.service.startSession('mock', dir);
    await r.service.setConfig(session.id, LEGACY_MODE_OPTION_ID, 'plan');
    assert.equal(r.store.get(session.id)?.modes?.current, 'plan');
    await r.service.prompt(session.id, 'go');
    assert.ok(r.store.get('child-1'));
    await assert.rejects(r.service.setConfig('child-1', 'model', 'x'), /not allowed for subagent/);
    await assert.rejects(r.service.prompt('child-1', 'x'), /not allowed for subagent/);
    // The mock answers set_config_option with an empty option list, which replaces the full set.
    await r.service.setConfig(session.id, 'model', 'small');
    assert.deepEqual(r.store.get(session.id)?.configOptions, []);
  });

  test('v2: state from state_update, upserted messages, modified files from diff changes (#11)', async () => {
    r = rig(dir, 'basic-v2', true);
    const session = await r.service.startSession('mock', dir);
    assert.equal(session.protocolVersion, 2);
    await r.service.prompt(session.id, 'hello');
    r.store.flush();
    const node = r.store.get(session.id)!;
    assert.equal(node.state, 'idle');
    assert.equal(node.stopReason, 'end_turn');
    assert.ok(r.store.isUnseen(session.id));
    assert.equal(node.transcript[0]?.kind === 'message' && node.transcript[0].text, 'hello');
    assert.equal(node.modifiedFiles.get(path.join(dir, 'a.txt'))?.kind, 'modified');
    assert.equal(r.store.get('grandchild-1')?.state, 'unknown', 'v2 subagent unknown state');
    assert.deepEqual(node.usage?.cost, { amount: 0.01, currency: 'USD' });
  });

  test('#178: /clear the agent would refuse starts a replacement instead of a prompt', async () => {
    const calls: [string, string, string][] = [];
    r = rig(dir, 'clear-refused', false, undefined, {
      newConversation: (id, firstPrompt, how) => {
        calls.push([id, firstPrompt, how]);
        return Promise.resolve();
      },
    });
    const session = await r.service.startSession('mock', dir);
    const result = await r.service.prompt(session.id, '/clear  now fix the tests ', [], {
      userInput: true,
    });
    assert.equal(result.stopReason, 'end_turn');
    assert.deepEqual(calls, [[session.id, 'now fix the tests', 'intercepted']]);
    await r.service.submit(session.id, '/reset');
    assert.deepEqual(calls[1], [session.id, '', 'intercepted']);
    r.store.flush();
    const node = r.store.getSession(session.id)!;
    assert.equal(node.transcript.length, 0, 'nothing was sent or shown');
    assert.equal(node.state, 'idle');
    // Not a command: `/clearly` and a command after leading text go to the agent.
    await r.service.prompt(session.id, '/clearly done');
    assert.equal(calls.length, 2);
  });

  test("#178: the agent's own /clear command is not intercepted", async () => {
    const calls: string[] = [];
    r = rig(dir, 'clear-refused', false, undefined, {
      newConversation: (_id, _firstPrompt, how) => {
        calls.push(how);
        return Promise.resolve();
      },
    });
    const session = await r.service.startSession('mock', dir);
    r.store.apply(session.id, [{ type: 'CommandsChanged', commands: [{ name: 'clear' }] }]);
    r.store.flush();
    // Sent to the agent (this mock refuses it anyway, so the refusal path offers a new session).
    await r.service.submit(session.id, '/clear');
    await waitFor(() => calls.length === 1, 2000, 'offer');
    assert.deepEqual(calls, ['refused']);
  });

  test('#178: another agent refusing /clear offers a new session instead of an error', async () => {
    const calls: [string, string, string][] = [];
    r = rig(dir, 'clear-refused-other', false, undefined, {
      newConversation: (id, firstPrompt, how) => {
        calls.push([id, firstPrompt, how]);
        return Promise.resolve();
      },
    });
    const session = await r.service.startSession('mock', dir);
    const result = await r.service.prompt(session.id, '/new go on', [], { userInput: true });
    assert.equal(result.stopReason, 'refusal');
    await waitFor(() => calls.length === 1, 2000, 'offer');
    assert.deepEqual(calls, [[session.id, 'go on', 'refused']]);
  });

  test('#178: startup commands and initial prompts are never intercepted', async () => {
    const calls: string[] = [];
    r = rig(dir, 'clear-refused', false, undefined, {
      newConversation: (id) => {
        calls.push(id);
        return Promise.resolve();
      },
    });
    const session = await r.service.startSession('mock', dir);
    // As `runStartup` sends them: the agent's refusal is an error, and no replacement starts (no loop).
    await assert.rejects(r.service.prompt(session.id, '/clear'), /can't follow/);
    await assert.rejects(
      r.service.runStartup(session.id, { initialPrompt: '/new' }),
      /can't follow/,
    );
    assert.deepEqual(calls, []);
  });

  test('#178: while the replacement starts, prompts wait and a second /clear is ignored', async () => {
    const calls: string[] = [];
    let finish!: () => void;
    r = rig(dir, 'clear-refused', false, undefined, {
      newConversation: (_id, firstPrompt) => {
        calls.push(firstPrompt);
        return new Promise<void>((res) => {
          finish = res;
        });
      },
    });
    const session = await r.service.startSession('mock', dir);
    const clearing = r.service.submit(session.id, '/clear first');
    await waitFor(() => calls.length === 1, 2000, 'replacement started');
    await r.service.submit(session.id, 'do X');
    await r.service.submit(session.id, '/clear again');
    // Steering into the session being replaced queues too.
    await r.service.steer(session.id, 'and Y');
    r.store.flush();
    const node = () => r!.store.getSession(session.id)!;
    assert.deepEqual(
      node().queuedPrompts.map((q) => q.text),
      ['do X', 'and Y'],
      'queued, not sent; the second /clear dropped',
    );
    assert.equal(node().transcript.length, 0, 'nothing reached the old session');
    assert.deepEqual(calls, ['first']);
    // #180: the composer is disabled meanwhile (what is typed would be lost with the tab).
    assert.equal(node().replacing, true);
    assert.equal(composerDisabledReason(node()), 'Starting a new session in place of this one…');
    const composer = () =>
      chatView({ store: r!.store, harnessDisplayName: () => undefined }, node()).composer;
    assert.equal(composer().enabled, false);
    // The hook did not replace the session (as when the launch fails): its queue drains normally.
    finish();
    await clearing;
    assert.equal(node().replacing, undefined);
    assert.equal(composerDisabledReason(node()), undefined);
    assert.equal(composer().enabled, true);
    await waitFor(() => node().queuedPrompts.length === 0, 5000, 'queue drained');
  });

  test('#178: takeQueuedPrompts hands over the queue without new-conversation commands', async () => {
    r = rig(dir, 'clear-refused');
    const session = await r.service.startSession('mock', dir);
    r.store.enqueuePrompt(session.id, 'one', []);
    r.store.enqueuePrompt(session.id, '/reset', []);
    r.store.enqueuePrompt(session.id, 'two', [], 'Review');
    const taken = r.service.takeQueuedPrompts(session.id);
    assert.deepEqual(
      taken.map((q) => q.text),
      ['one', 'two'],
    );
    assert.equal(r.store.getSession(session.id)?.queuedPrompts.length, 0);
    // Handed to the replacement, generated prompts keep their name (#231).
    r.store.setPromptInFlight(session.id, true);
    r.service.enqueuePrompts(session.id, taken);
    assert.deepEqual(
      r.store.getSession(session.id)?.queuedPrompts.map((q) => `${q.text}:${q.title ?? '-'}`),
      ['one:-', 'two:Review'],
    );
    r.store.restoreQueue(session.id);
  });

  test('#180: handOff moves the queue and later input to the replacement, held until released', async () => {
    r = rig(dir, 'clear-refused');
    const old = await r.service.startSession('mock', dir);
    const fresh = await r.service.startSession('mock', dir);
    let finish!: () => void;
    const replacing = r.service.whileReplacing(old.id, () => {
      r!.store.enqueuePrompt(old.id, 'queued before', []);
      r!.service.handOff(old.id, fresh.id);
      return new Promise<void>((res) => {
        finish = res;
      });
    });
    // As a prompt editor still open on the old session would, while it closes.
    await r.service.submit(old.id, 'sent while closing');
    await r.service.steer(old.id, 'steered while closing');
    await r.service.submit(old.id, '/clear');
    r.store.flush();
    const queued = (id: string) => r!.store.getSession(id)!.queuedPrompts.map((q) => q.text);
    assert.deepEqual(queued(old.id), [], 'nothing left on the old session');
    assert.deepEqual(
      queued(fresh.id),
      ['queued before', 'sent while closing', 'steered while closing'],
      'all on the replacement, in order; the /clear dropped',
    );
    assert.equal(r.store.getSession(fresh.id)!.transcript.length, 0, 'held: nothing sent yet');
    finish();
    await replacing;
    // The old session no longer redirects once the replacement ended; the new one is still held.
    assert.equal(r.store.getSession(fresh.id)!.queuedPrompts.length, 3);
    r.service.releaseHandOff(fresh.id);
    await waitFor(() => queued(fresh.id).length === 0, 5000, 'drained after the release');
  });

  test('#178: a steered /clear during a turn is queued, not steered', async () => {
    const calls: string[] = [];
    r = rig(dir, 'clear-refused', false, undefined, {
      newConversation: (_id, firstPrompt) => {
        calls.push(firstPrompt);
        return Promise.resolve();
      },
    });
    const session = await r.service.startSession('mock', dir);
    r.store.setPromptInFlight(session.id, true);
    await r.service.steer(session.id, '/clear later');
    r.store.flush();
    assert.deepEqual(
      r.store.getSession(session.id)?.queuedPrompts.map((q) => q.text),
      ['/clear later'],
    );
    assert.equal(
      r.store.getSession(session.id)?.transcript.length,
      0,
      'no steering notice, nothing sent',
    );
    r.store.setPromptInFlight(session.id, false);
    await waitFor(() => calls.length === 1, 5000, 'replacement once the turn ended');
    assert.deepEqual(calls, ['later']);
  });

  test("#178: copySettings gives the new session the old one's model", async () => {
    r = rig(dir, 'clear-refused');
    const a = await r.service.startSession('mock', dir);
    await r.service.setConfig(a.id, 'model', 'sonnet');
    const b = await r.service.startSession('mock', dir);
    r.store.flush();
    await r.service.copySettings(r.store.getSession(a.id)!, b.id);
    r.store.flush();
    assert.equal(
      r.store.getSession(b.id)?.configOptions.find((o) => o.id === 'model')?.currentValue,
      'sonnet',
    );
  });

  test('a /clear prompt empties the modified files (#41)', async () => {
    r = rig(dir, 'basic-v2', true);
    const session = await r.service.startSession('mock', dir);
    await r.service.prompt(session.id, 'hello');
    r.store.flush();
    assert.ok(r.store.get(session.id)?.modifiedFiles.has(path.join(dir, 'a.txt')));
    // The mock repeats its turn: the edit it re-reports was already counted, so the list stays empty.
    await r.service.prompt(session.id, '  /clear');
    r.store.flush();
    assert.equal(r.store.get(session.id)?.modifiedFiles.size, 0);
  });

  test('v1: a prompt after a reload is added, not merged into a cached prompt with the same counter (#46)', async () => {
    r = rig(dir, 'basic-v1');
    const session = await r.service.startSession('mock', dir);
    // A prompt from an earlier window, restored from the transcript cache: its counter restarted at 1.
    r.store.apply(session.id, [
      { type: 'MessageUpsert', role: 'user', messageId: 'local-1', text: 'earlier prompt' },
    ]);
    await r.service.prompt(session.id, '/clear');
    r.store.flush();
    const users = r.store
      .get(session.id)!
      .transcript.filter((t) => t.kind === 'message' && t.role === 'user')
      .map((t) => (t.kind === 'message' ? t.text : ''));
    assert.deepEqual(users, ['earlier prompt', '/clear']);
  });
  test('a prompt submitted while a turn runs is queued and sent when the turn ends, in order', async () => {
    r = rig(dir, 'basic-v1');
    const session = await r.service.startSession('mock', dir);
    const first = r.service.submit(session.id, 'first');
    // The turn is in flight: these wait in the queue.
    await r.service.submit(session.id, 'second');
    await r.service.submit(session.id, 'third');
    assert.deepEqual(
      r.store.getSession(session.id)?.queuedPrompts.map((q) => q.text),
      ['second', 'third'],
    );
    await first;
    const users = () =>
      r!.store
        .get(session.id)!
        .transcript.filter((t) => t.kind === 'message' && t.role === 'user')
        .map((t) => (t.kind === 'message' ? t.text : ''));
    await waitFor(
      () => users().length === 3 && r!.store.get(session.id)?.state === 'idle',
      10_000,
      'queued prompts sent',
    );
    assert.deepEqual(users(), ['first', 'second', 'third']);
    assert.deepEqual(r.store.getSession(session.id)?.queuedPrompts, []);
  });

  test('#248: a turn scope starts and ends with the turn that sends its prompt, also from the queue', async () => {
    r = rig(dir, 'basic-v1');
    const session = await r.service.startSession('mock', dir);
    const events: string[] = [];
    const scope = (name: string) => ({
      start: (id: string) => events.push(`${name} start ${id === session.id ? 'self' : id}`),
      end: () => events.push(`${name} end`),
    });
    const first = r.service.submit(session.id, 'first', [], { turn: scope('a') });
    await r.service.submit(session.id, 'second', [], { turn: scope('b') });
    assert.deepEqual(events, ['a start self'], 'b waits in the queue');
    await first;
    await waitFor(() => events.length === 4, 10_000, 'queued turn ran');
    assert.deepEqual(events, ['a start self', 'a end', 'b start self', 'b end']);
  });

  test('updates right after session/new are kept while the session is set up (#56)', async () => {
    // The mock announces its commands 50 ms after `session/new`; the base-ref lookup takes 300 ms.
    r = rig(dir, 'commands-after-new', false, 300);
    const session = await r.service.startSession('mock', dir);
    r.store.flush();
    assert.deepEqual(
      r.store.getSession(session.id)?.commands.map((c) => c.name),
      ['model'],
    );
  });

  test('a settings command during a turn is applied at once; other prompts still queue (#56)', async () => {
    r = rig(dir, 'settings-busy');
    r.inner.permissionAnswer = 'wait';
    const session = await r.service.startSession('mock', dir);
    const turn = r.service.prompt(session.id, 'go');
    await waitFor(
      () => r!.store.get(session.id)?.state === 'requires_action',
      5000,
      'requires_action',
    );
    r.store.flush();
    const option = (id: string) =>
      r!.store.getSession(session.id)!.configOptions.find((o) => o.id === id)?.currentValue;

    await r.service.submit(session.id, '/model SONNET');
    assert.equal(option('model'), 'sonnet', 'set at once, by value in any case');
    await r.service.submit(session.id, '/effort Low');
    assert.equal(option('effort'), 'low', 'by choice name');
    // Not settings changes: an unknown value, a command without a setting, a command the agent lacks.
    await r.service.submit(session.id, '/model gpt-9');
    await r.service.submit(session.id, '/context');
    await r.service.submit(session.id, '/mode plan');
    await r.service.submit(session.id, 'plain prompt');
    const node = r.store.getSession(session.id)!;
    assert.deepEqual(
      node.queuedPrompts.map((q) => q.text),
      ['/model gpt-9', '/context', '/mode plan', 'plain prompt'],
    );
    r.store.flush();
    const notices = node.transcript.flatMap((t) => (t.kind === 'notice' ? [t.title] : []));
    assert.deepEqual(notices, ['Model set to Sonnet', 'Effort set to Low']);
    assert.equal(node.state, 'requires_action', 'the turn goes on');

    await r.service.cancel(session.id);
    await turn;
  });

  test('a settings value picked from the completion list is applied while idle, not prompted (#80)', async () => {
    r = rig(dir, 'slash-completion');
    const session = await r.service.startSession('mock', dir);
    await waitFor(
      () => (r!.store.flush(), (r!.store.getSession(session.id)?.commands.length ?? 0) > 0),
      5000,
      'commands',
    );
    assert.equal(await r.service.applySettingsCommand(session.id, '/model haiku'), true);
    assert.equal(await r.service.applySettingsCommand(session.id, '/review main'), false);
    r.store.flush();
    const node = r.store.getSession(session.id)!;
    assert.equal(node.configOptions.find((o) => o.id === 'model')?.currentValue, 'haiku');
    assert.equal(node.state, 'idle', 'no turn was started');
    assert.deepEqual(
      node.transcript.map((t) => t.kind),
      ['notice'],
      'only the notice: no prompt reached the agent',
    );
  });

  test('cancel hands queued prompts back to the composer instead of sending them', async () => {
    r = rig(dir, 'cancel');
    r.inner.permissionAnswer = 'wait';
    const session = await r.service.startSession('mock', dir);
    const turn = r.service.prompt(session.id, 'go');
    await waitFor(
      () => r!.store.get(session.id)?.state === 'requires_action',
      5000,
      'requires_action',
    );
    // Waiting for the user counts as busy too.
    await r.service.submit(session.id, 'next one');
    await r.service.submit(session.id, 'and this');
    const queued = r.store.getSession(session.id)!.queuedPrompts;
    assert.equal(queued.length, 2);
    assert.equal(r.service.takeQueuedPrompt(session.id, queued[1]!.id)?.text, 'and this');
    await r.service.cancel(session.id);
    await turn;
    r.store.flush();
    await new Promise((res) => setTimeout(res, 50));
    const node = r.store.getSession(session.id)!;
    assert.equal(node.state, 'idle');
    assert.deepEqual(node.queuedPrompts, []);
    assert.equal(r.store.takeRestoredDraft(session.id)?.text, 'next one');
    assert.equal(r.store.takeRestoredDraft(session.id), undefined, 'taken once');
    const users = node.transcript.filter((t) => t.kind === 'message' && t.role === 'user');
    assert.equal(users.length, 1, 'nothing sent after the cancel');
  });

  for (const preferV2 of [false, true])
    for (const scenario of ['stop-mid-turn', 'stop-mid-turn-hangs'])
      test(`#303 ${preferV2 ? 'v2' : 'v1'} ${scenario}: archiving mid-turn ends the turn as cancelled, no error`, async () => {
        r = rig(dir, scenario, preferV2);
        const session = await r.service.startSession('mock', dir);
        const turn = r.service.submit(session.id, 'go');
        await waitFor(
          () => r!.store.get(session.id)?.toolCalls.get('call-build')?.status === 'in_progress',
          5000,
          'tool call running',
        );
        await r.service.submit(session.id, 'later');
        await r.service.setArchived(session.id, true);
        // The prompt the archive cut off resolves: no error reaches the chat (or the queue's log).
        await turn;
        r.store.flush();
        const node = r.store.getSession(session.id)!;
        assert.equal(node.record.archived, true);
        assert.equal(node.connected, false);
        assert.equal(node.promptInFlight, false);
        assert.notEqual(node.state, 'running');
        assert.equal(node.toolCalls.get('call-build')?.status, 'cancelled');
        const ends = node.transcript.filter((t) => t.kind === 'turnEnd');
        assert.deepEqual(
          ends.map((t) => t.stopReason),
          ['cancelled'],
          'one turn end, cancelled',
        );
        assert.equal(node.transcript.at(-1)?.kind, 'turnEnd');
        assert.equal(r.store.takeRestoredDraft(session.id)?.text, 'later', 'queue not sent');
        assert.equal(node.issue, undefined, 'not reported as a crash');
        const end = ends[0];
        assert.deepEqual(
          end?.kind === 'turnEnd' ? end.summary?.commands.map((c) => c.outcome) : undefined,
          ['cancelled'],
          'the walkthrough shows the command cancelled (review)',
        );
      });

  const users = (rig: Rig, id: string) =>
    rig.store
      .get(id)!
      .transcript.filter((t) => t.kind === 'message' && t.role === 'user')
      .map((t) => (t.kind === 'message' ? t.text : ''));

  test('#303 review: a prompt sent while the session closes is not sent to the closing agent', async () => {
    r = rig(dir, 'stop-mid-turn');
    const session = await r.service.startSession('mock', dir);
    const turn = r.service.submit(session.id, 'go');
    await waitFor(
      () => r!.store.get(session.id)?.toolCalls.get('call-build')?.status === 'in_progress',
      5000,
      'tool call running',
    );
    const archived = r.service.setArchived(session.id, true);
    // During the cancel wait: queued, and back in the composer once the session closed.
    await r.service.submit(session.id, 'during the wait');
    await r.service.steer(session.id, 'steered meanwhile');
    await archived;
    await turn;
    assert.deepEqual(users(r, session.id), ['go']);
    assert.equal(
      r.store.takeRestoredDraft(session.id)?.text,
      'during the wait\n\nsteered meanwhile',
      'both back in the composer',
    );
  });

  test('#303 review: archiving during startup commands sends no further command; the initial prompt is kept', async () => {
    r = rig(dir, 'stop-mid-turn', false, undefined, {
      startOptions: () => ({
        configOptions: [],
        startupCommands: [
          { text: 'first', rerunOnReconnect: false },
          { text: 'second', rerunOnReconnect: false },
        ],
      }),
    });
    const session = await r.service.startSession('mock', dir);
    const startup = r.service.runStartup(session.id, { initialPrompt: 'hello' });
    await waitFor(
      () => r!.store.get(session.id)?.toolCalls.get('call-build')?.status === 'in_progress',
      5000,
      'first command running',
    );
    await r.service.setArchived(session.id, true);
    await startup;
    assert.deepEqual(users(r, session.id), ['first']);
    assert.equal(r.store.takeRestoredDraft(session.id)?.text, 'hello');
  });

  test('#316: a queued prompt whose send fails goes back to the composer, noting it may have been sent', async () => {
    r = rig(dir, 'crash-mid-turn');
    r.inner.permissionAnswer = 'wait';
    const session = await r.service.startSession('mock', dir);
    r.store.setPromptInFlight(session.id, true);
    await r.service.submit(session.id, 'queued');
    r.store.setPromptInFlight(session.id, false);
    await waitFor(
      () => r!.store.getSession(session.id)?.restoredDraft !== undefined,
      5000,
      'handed back',
    );
    const node = r.store.getSession(session.id)!;
    assert.equal(node.sendingPrompt, undefined);
    const draft = r.store.takeRestoredDraft(session.id);
    assert.equal(draft?.text, 'queued');
    assert.equal(draft.maybeSent, true, 'its request went out before the agent crashed');
  });

  test('#303 review: Close on a session that crashed mid-turn keeps the crash state', async () => {
    r = rig(dir, 'crash-mid-turn');
    r.inner.permissionAnswer = 'wait';
    const session = await r.service.startSession('mock', dir);
    await assert.rejects(r.service.prompt(session.id, 'build'));
    await waitFor(() => r!.store.getSession(session.id)?.connected === false, 5000, 'crashed');
    await r.service.close(session.id);
    const node = r.store.getSession(session.id)!;
    assert.equal(node.toolCalls.get('call-run')?.status, 'in_progress');
    assert.equal(
      node.transcript.some((t) => t.kind === 'turnEnd'),
      false,
      'no turn end invented',
    );
  });

  test('#303 review: a cancel that never gets written does not hold the close', async () => {
    r = rig(dir, 'stop-mid-turn');
    const session = await r.service.startSession('mock', dir);
    const turn = r.service.submit(session.id, 'go');
    await waitFor(
      () => r!.store.get(session.id)?.toolCalls.get('call-build')?.status === 'in_progress',
      5000,
      'tool call running',
    );
    r.connections[0]!.cancel = () => new Promise<void>(() => undefined);
    const started = Date.now();
    await r.service.setArchived(session.id, true);
    await turn;
    assert.ok(Date.now() - started < 4000, `closed in ${Date.now() - started} ms`);
    assert.equal(r.store.getSession(session.id)?.connected, false);
  });

  test('#303 review: a refused Delete leaves the session working, errors reported', async () => {
    r = rig(dir, 'basic-v1');
    const session = await r.service.startSession('mock', dir);
    const connection = r.connections[0]!;
    connection.deleteSession = () => Promise.reject(new Error('session is busy'));
    await assert.rejects(r.service.delete(session.id), /session is busy/);
    assert.equal(r.store.getSession(session.id)?.connected, true);
    await r.service.prompt(session.id, 'still works');
    connection.prompt = () => Promise.reject(new Error('rate limited'));
    await assert.rejects(r.service.prompt(session.id, 'fails'), /rate limited/);
  });

  for (const preferV2 of [false, true]) {
    const v = preferV2 ? 'v2' : 'v1';
    test(`${v}: account quota is fetched after setup and replaced by quota/status_update (#51)`, async () => {
      r = rig(dir, 'quota', preferV2);
      const session = await r.service.startSession('mock-quota', dir);
      assert.equal(r.connections[0]?.protocolVersion, preferV2 ? 2 : 1);
      assert.equal(session.capabilities?.quota, true);
      await waitFor(() => !!r?.store.getSession(session.id)?.quota, 5000, 'initial quota');
      const first = r.store.getSession(session.id)?.quota;
      assert.deepEqual(
        first?.pools.map((p) => [p.poolId, p.state, p.meters.map((m) => m.meterId)]),
        [
          ['plan', 'available', ['5h', 'weekly']],
          ['extra', 'available', ['spend']],
          ['org', 'unavailable', ['org-5h']],
          ['paused', '_paused', []],
        ],
        'unknown state kept as sent',
      );
      assert.equal(first.pools[1]?.meters[0]?.status, '_soft', 'unknown status kept as sent');

      // #183: the end of each turn asks for a fresh snapshot.
      let asked = 0;
      const connection = r.connections[0];
      const quotaStatus = connection.quotaStatus.bind(connection);
      connection.quotaStatus = () => {
        asked++;
        return quotaStatus();
      };
      await r.service.prompt(session.id, 'spend it all');
      await waitFor(() => asked === 1, 5000, 'quota/status after the turn');
      await waitFor(
        () => r?.store.getSession(session.id)?.quota?.pools[0]?.state === 'exhausted',
        5000,
        'quota update',
      );
      assert.equal(
        r.store.getSession(session.id)?.quota?.pools.length,
        1,
        'a full snapshot replaces the previous one',
      );

      assert.equal(await r.service.refreshQuota(session.id), true);
      assert.equal(r.store.getSession(session.id)?.quota?.pools[0]?.state, 'exhausted');

      r.connections[0].dispose();
      await waitFor(() => r?.store.getSession(session.id)?.connected === false);
      assert.equal(r.store.getSession(session.id)?.quota, undefined, 'cleared with the connection');
    });
  }

  test('quota: agents without the capability are never asked; failures leave it unknown (#51)', async () => {
    r = rig(dir, 'basic-v1');
    const plain = await r.service.startSession('mock', dir);
    assert.equal(plain.capabilities?.quota, false);
    assert.equal(await r.service.refreshQuota(plain.id), false);
    assert.equal(r.store.getSession(plain.id)?.quota, undefined);

    const failing = rig(dir, 'quota-error');
    try {
      const s = await failing.service.startSession('mock-quota', dir);
      assert.equal(s.capabilities?.quota, true);
      assert.equal(await failing.service.refreshQuota(s.id), false);
      assert.equal(failing.store.getSession(s.id)?.quota, undefined);
      assert.equal(s.state, 'idle', 'nothing else fails');
    } finally {
      for (const c of failing.connections) c.dispose();
      await failing.service.dispose();
    }
  });
  /** Messages of a session's transcript as `role[:steered]:text`. */
  function messages(store: SessionStore, id: string): string[] {
    store.flush();
    return (store.get(id)?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' ? [`${t.role}${t.steered ? ':steered' : ''}:${t.text}`] : [],
    );
  }

  test('steering: capability detection (#84)', async () => {
    r = rig(dir, 'steer');
    const v1 = await r.service.startSession('mock', dir);
    assert.equal(r.connections[0]!.capabilities.steering, true, 'v1: _meta.steering.supported');
    assert.equal(v1.capabilities?.steering, true);
    const none = rig(dir, 'steer-none');
    const v2 = rig(dir, 'basic-v2', true);
    try {
      const plain = await none.service.startSession('mock', dir);
      assert.equal(plain.capabilities?.steering, false, 'v1 without the extension');
      const s2 = await v2.service.startSession('mock', dir);
      assert.equal(s2.capabilities?.steering, true, 'v2: prompts in any state');
    } finally {
      for (const x of [none, v2]) {
        for (const c of x.connections) c.dispose();
        await x.service.dispose();
      }
    }
  });

  for (const v2 of [false, true]) {
    test(`steering v${v2 ? 2 : 1}: input joins the running turn; the queue is untouched (#84)`, async () => {
      r = rig(dir, 'steer', v2);
      const session = await r.service.startSession('mock', dir);
      const turn = r.service.prompt(session.id, 'update the tests');
      await waitFor(
        () => messages(r!.store, session.id).some((m) => m.startsWith('agent:Checking')),
        5000,
        'the turn is under way',
      );
      await r.service.submit(session.id, 'queued for later');
      await r.service.steer(session.id, 'only update v2');
      assert.deepEqual(
        r.store.getSession(session.id)!.queuedPrompts.map((q) => q.text),
        ['queued for later'],
        'steering does not touch the queue',
      );
      await waitFor(
        () => messages(r!.store, session.id).includes('user:steered:only update v2'),
        5000,
        'steered message',
      );
      await turn;
      await waitFor(
        () => messages(r!.store, session.id).some((m) => m.endsWith('queued for later')),
        5000,
        'queued prompt sent after the turn',
      );
      const all = messages(r.store, session.id);
      assert.deepEqual(all.slice(0, 2), [
        'user:update the tests',
        v2 ? 'agent:Checking the legacy tests.' : 'agent:Checking the legacy tests. ',
      ]);
      assert.ok(all.includes('user:steered:only update v2'), all.join('\n'));
      assert.ok(
        all.some((m) => m.includes('steered:only update v2') && m.startsWith('agent')),
        'the agent got it during the turn',
      );
      assert.ok(all.indexOf('user:steered:only update v2') < all.indexOf('user:queued for later'));
      await r.service.cancel(session.id).catch(() => undefined);
    });
  }

  for (const v2 of [false, true]) {
    test(`generated prompts v${v2 ? 2 : 1}: sent and queued prompts keep their name (#231)`, async () => {
      r = rig(dir, 'steer', v2);
      const session = await r.service.startSession('mock', dir);
      const titled = () => {
        r!.store.flush();
        return (r!.store.get(session.id)?.transcript ?? []).flatMap((t) =>
          t.kind === 'message' && t.role === 'user' ? [`${t.text}:${t.title ?? '-'}`] : [],
        );
      };
      const turn = r.service.submit(session.id, 'update the tests', [], { title: 'Review' });
      await waitFor(
        () => titled().includes('update the tests:Review'),
        5000,
        'the sent prompt is named',
      );
      await r.service.submit(session.id, 'queued for later', [], { title: 'Fix review finding' });
      await r.service.steer(session.id, 'only update v2', [], { title: 'Steered prompt' });
      await turn;
      await waitFor(
        () => titled().some((m) => m.startsWith('queued for later')),
        10_000,
        'the queue drained',
      );
      assert.deepEqual(titled(), [
        'update the tests:Review',
        'only update v2:Steered prompt',
        'queued for later:Fix review finding',
      ]);
      await r.service.cancel(session.id).catch(() => undefined);
    });
  }

  test('steering: an idle agent answers promptRequired and the input is sent as a prompt (#84)', async () => {
    r = rig(dir, 'steer');
    const session = await r.service.startSession('mock', dir);
    const outcome = await r.connections[0]!.steer(session.id, 'hello');
    assert.deepEqual(outcome, { outcome: 'promptRequired' }, 'idle: nothing started');
    // The client still thinks a turn runs (the race): the agent finds none.
    r.store.setPromptInFlight(session.id, true);
    await r.service.steer(session.id, 'too late');
    assert.deepEqual(
      r.store.getSession(session.id)!.queuedPrompts.map((q) => q.text),
      ['too late'],
      'held until the session is idle',
    );
    r.store.setPromptInFlight(session.id, false);
    await waitFor(
      () => messages(r!.store, session.id).includes('user:too late'),
      5000,
      'sent as a normal prompt',
    );
    await r.service.cancel(session.id).catch(() => undefined);
  });

  test('steering: images the agent cannot take are reported once, when the prompt is sent (#59)', async () => {
    const image = {
      uri: '',
      name: 'image.png',
      image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    };
    const skipped = (id: string) => {
      r!.store.flush();
      return r!.store
        .getSession(id)!
        .transcript.filter((t) => t.kind === 'notice' && t.title === 'An image was not sent')
        .length;
    };
    // A rejected steer queues the prompt: nothing was sent, so no notice yet.
    r = rig(dir, 'steer-error');
    const session = await r.service.startSession('mock', dir);
    const turn = r.service.prompt(session.id, 'go');
    await waitFor(() => r!.store.get(session.id)?.state === 'running', 5000, 'running');
    await r.service.steer(session.id, 'look', [image]);
    assert.deepEqual(
      r.store.getSession(session.id)!.queuedPrompts.map((q) => q.text),
      ['look'],
    );
    assert.equal(skipped(session.id), 0, 'queued, not sent');
    await r.service.cancel(session.id);
    await turn;
    for (const c of r.connections) c.dispose();
    await r.service.dispose();

    // promptRequired resubmits through `submit`: one notice when it is finally sent, not one per path.
    r = rig(dir, 'steer');
    const s = await r.service.startSession('mock', dir);
    r.store.setPromptInFlight(s.id, true);
    await r.service.steer(s.id, 'too late', [image]);
    r.store.setPromptInFlight(s.id, false);
    await waitFor(() => messages(r!.store, s.id).includes('user:too late'), 5000, 'sent');
    assert.equal(skipped(s.id), 1);
    await r.service.cancel(s.id).catch(() => undefined);
  });

  test('an image-only prompt or steer the agent cannot take sends nothing, with a notice (#145)', async () => {
    const image = {
      uri: '',
      name: 'image.png',
      image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    };
    const notices = (id: string) => {
      r!.store.flush();
      return r!.store
        .getSession(id)!
        .transcript.filter((t) => t.kind === 'notice' && t.title === 'An image was not sent')
        .length;
    };
    r = rig(dir, 'steer');
    const session = await r.service.startSession('mock', dir);
    assert.deepEqual(await r.service.prompt(session.id, '  ', [image]), {
      stopReason: 'cancelled',
    });
    assert.equal(r.store.getSession(session.id)!.promptInFlight, false, 'no turn started');
    assert.deepEqual(messages(r.store, session.id), [], 'nothing sent');
    assert.equal(notices(session.id), 1);
    assert.equal(
      r.store.takeRestoredDraft(session.id),
      undefined,
      'no draft: its images cannot come back',
    );

    // Steering: the same, without a steer request.
    r.store.setPromptInFlight(session.id, true);
    await r.service.steer(session.id, '', [image]);
    assert.deepEqual(messages(r.store, session.id), [], 'nothing steered');
    assert.equal(notices(session.id), 2);
    assert.equal(r.store.takeRestoredDraft(session.id), undefined);
    r.store.setPromptInFlight(session.id, false);
  });

  test('steering: a rejected steer is queued with a notice; agents without steering queue (#84)', async () => {
    r = rig(dir, 'steer-error');
    const session = await r.service.startSession('mock', dir);
    const turn = r.service.prompt(session.id, 'go');
    await waitFor(() => r!.store.get(session.id)?.state === 'running', 5000, 'running');
    await r.service.steer(session.id, 'redirect');
    r.store.flush();
    const node = r.store.getSession(session.id)!;
    assert.deepEqual(
      node.queuedPrompts.map((q) => q.text),
      ['redirect'],
    );
    assert.ok(
      node.transcript.some((t) => t.kind === 'notice' && t.title.startsWith('Steering failed')),
    );
    assert.ok(!messages(r.store, session.id).some((m) => m.includes('redirect')));
    await r.service.cancel(session.id);
    await turn;

    const none = rig(dir, 'steer-none');
    try {
      const s = await none.service.startSession('mock', dir);
      const t = none.service.prompt(s.id, 'go');
      await waitFor(() => none.store.get(s.id)?.state === 'running', 5000, 'running');
      await none.service.steer(s.id, 'redirect');
      assert.deepEqual(
        none.store.getSession(s.id)!.queuedPrompts.map((q) => q.text),
        ['redirect'],
        'queued like Enter',
      );
      await none.service.cancel(s.id);
      await t;
    } finally {
      for (const c of none.connections) c.dispose();
      await none.service.dispose();
    }
  });

  for (const v2 of [false, true]) {
    test(`async questions v${v2 ? 2 : 1}: the session keeps running; Stop leaves them open (#84)`, async () => {
      r = rig(dir, 'async-question', v2);
      r.broker.setInner(undefined);
      const session = await r.service.startSession('mock', dir);
      const turn = r.service.prompt(session.id, 'go');
      await waitFor(
        () => (r!.store.get(session.id)?.pendingRequests.length ?? 0) > 0,
        5000,
        'question',
      );
      await waitFor(
        () => messages(r!.store, session.id).some((m) => m.includes('Still working')),
        5000,
        'the agent goes on',
      );
      const node = r.store.getSession(session.id)!;
      assert.equal(node.pendingRequests[0]?.async, true);
      assert.equal(node.state, 'running', 'not requires_action while the turn runs');

      await r.service.cancel(session.id);
      await turn;
      await waitFor(() => r!.store.get(session.id)?.state === 'requires_action', 5000, 'needs you');
      assert.equal(r.store.get(session.id)?.pendingRequests.length, 1, 'still open after Stop');
      // A prompt is not held back by the open question.
      const next = r.service.submit(session.id, 'next');
      await waitFor(
        () => messages(r!.store, session.id).includes('user:next'),
        5000,
        'sent, not queued',
      );
      const key = r.store.get(session.id)!.pendingRequests[0]!.key;
      assert.equal(
        r.broker.answerElicitation(key, { action: 'accept', content: { question_0: 'v2' } }),
        true,
      );
      await waitFor(
        () => messages(r!.store, session.id).some((m) => m.includes('async-answer:')),
        5000,
        'answer delivered',
      );
      await r.service.cancel(session.id);
      await next;
    });
  }
});

suite('SessionService start guard (#160)', () => {
  test('a disabled harness starts no new session and launches nothing', async () => {
    const logger = new MemoryLogger();
    const launched: string[] = [];
    const service = new SessionService({
      store: new SessionStore({ logger, debounceMs: 5, worktreeProbe: new FsWorktreeProbe() }),
      logger,
      records: new RecordPersistence({ get: () => undefined, update: () => Promise.resolve() }, 1),
      startBlocked: (id) => (id === 'off' ? 'Off is disabled.' : undefined),
      connections: {
        connect: (harnessId) => {
          launched.push(harnessId);
          return Promise.reject(new Error('not launched in this test'));
        },
      },
    });
    await assert.rejects(service.startSession('off', os.tmpdir()), /^Error: Off is disabled\.$/);
    assert.deepEqual(launched, []);
    await assert.rejects(service.startSession('on', os.tmpdir()), /not launched in this test/);
    assert.deepEqual(launched, ['on'], 'other harnesses still launch');
  });
});
