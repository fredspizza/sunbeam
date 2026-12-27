/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection, type AcpConnectionOptions } from '../../src/acp/AcpConnection';
import { mementoAuthStore, rememberingAuthHandler } from '../../src/acp/authMemory';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { type TrafficLevel } from '../../src/acp/trafficFormat';
import { type SessionUpdateEvent } from '../../src/acp/types';
import {
  MemoryLogger,
  MemorySink,
  NodeFileAccess,
  ScriptedBroker,
  waitFor,
} from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

interface Harness {
  connection: AcpConnection;
  broker: ScriptedBroker;
  sink: MemorySink;
  updates: SessionUpdateEvent[];
  writes: string[];
  setLevel(level: TrafficLevel): void;
}

async function start(
  scenario: string,
  cwd: string,
  overrides: Partial<AcpConnectionOptions> = {},
  broker = new ScriptedBroker(),
): Promise<Harness> {
  const sink = new MemorySink();
  let level: TrafficLevel = 'trace';
  const trafficLog = new TrafficLog(
    'Mock',
    1,
    () => sink,
    () => level,
  );
  const connection = await AcpConnection.start({
    harnessId: 'mock',
    harnessName: 'Mock',
    launch: mockLaunch(scenario),
    processCwd: cwd,
    preferV2: false,
    clientInfo: { name: 'sunbeam-test', title: 'Test', version: '0.0.0' },
    trafficLog,
    files: new NodeFileAccess(),
    broker: () => broker,
    logger: new MemoryLogger(),
    ...overrides,
  });
  const updates: SessionUpdateEvent[] = [];
  const writes: string[] = [];
  connection.onSessionUpdate((e) => updates.push(e));
  connection.onDidWriteFile((e) => writes.push(e.path));
  return { connection, broker, sink, updates, writes, setLevel: (l) => (level = l) };
}

function agentTexts(updates: SessionUpdateEvent[]): string[] {
  return updates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => (u.update['content'] as { text: string }).text);
}

suite('AcpConnection against the mock agent', function () {
  this.timeout(20_000);
  let dir: string;
  const open: AcpConnection[] = [];

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-acp-')));
    await fs.writeFile(path.join(dir, 'a.txt'), 'line1\nline2\nline3\n');
  });

  teardown(async () => {
    for (const c of open.splice(0)) c.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('v1: initialize → new session → prompt → updates in order → permission → fs/terminal → stop → close', async () => {
    const h = await start('basic-v1', dir);
    open.push(h.connection);
    assert.equal(h.connection.protocolVersion, 1);
    assert.equal(h.connection.displayName, 'Mock Agent');
    assert.equal(h.connection.capabilities.loadSession, true);
    assert.equal(h.connection.capabilities.closeSession, true);

    const { sessionId, modes } = await h.connection.newSession({ cwd: dir });
    assert.ok(sessionId.startsWith('mock-session-'));
    assert.ok(modes, 'v1 legacy modes are returned');

    const result = await h.connection.prompt(sessionId, 'do the thing');
    assert.equal(result.stopReason, 'end_turn');

    const top = h.updates
      .filter((u) => u.sessionId === sessionId)
      .map((u) => u.update.sessionUpdate);
    const expectedOrder = [
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'agent_message_chunk', // permission:allow
      'agent_message_chunk', // read:
      'agent_message_chunk', // wrote:
      'agent_message_chunk', // error: (outside roots)
      'agent_message_chunk', // terminal:
      'tool_call_update',
      'plan',
      'plan_update',
      'plan_update',
      'plan_removed',
      'usage_update',
      'config_option_update',
      'current_mode_update',
      'available_commands_update',
      'session_info_update',
      'subagent_update',
      'notice',
      'compaction_update',
      'future_variant',
      'agent_message_chunk', // elicit:
      'agent_message_chunk', // Done
    ];
    assert.deepEqual(top, expectedOrder);

    const unknown = h.updates.find((u) => u.update.sessionUpdate === 'future_variant');
    assert.equal(unknown?.known, false, 'unknown variants are passed through, marked unknown');
    assert.equal(unknown.update['payload'], 42);

    const nested = h.updates.find((u) => u.sessionId === 'child-1');
    assert.equal(
      nested?.update['sessionId'],
      'grandchild-1',
      'nested subagent announced on the child session',
    );

    const config = h.updates.find((u) => u.update.sessionUpdate === 'config_option_update');
    const categories = (config?.update['configOptions'] as { category: string }[]).map(
      (o) => o.category,
    );
    assert.deepEqual(categories, [
      'mode',
      'model',
      'model_config',
      'speed',
      'thought_level',
      'other',
    ]);

    const texts = agentTexts(h.updates);
    assert.ok(texts.includes('permission:allow'));
    assert.ok(texts.includes('read:line2\n'), `line/limit honored: ${texts.join(' | ')}`);
    assert.ok(texts.includes(`wrote:${dir}/out/b.txt`));
    assert.ok(
      texts.some((t) => t.startsWith('error:') && t.includes('outside')),
      'fs outside roots is rejected',
    );
    assert.ok(texts.includes('terminal:0:hello-terminal'));
    assert.ok(texts.includes('elicit:{"action":"accept","content":{"color":"blue"}}'));

    assert.equal(h.broker.permissions.length, 1);
    assert.equal(h.broker.permissions[0]!.toolCallId, 'call-1');
    assert.equal(h.broker.permissions[0]!.title, 'Edit a.txt');
    assert.equal(await fs.readFile(path.join(dir, 'out', 'b.txt'), 'utf8'), 'written by mock\n');
    assert.deepEqual(h.writes, [path.join(dir, 'out', 'b.txt')]);

    // Child roots are tracked for fs restrictions (worktree cwd).
    assert.deepEqual(h.connection.effectiveRoots('child-1'), {
      cwd: path.join(dir, '.worktrees', 'child-1'),
      additionalDirectories: [],
    });
    // Only session/cancel may be sent for a subagent.
    await assert.rejects(h.connection.prompt('child-1', 'hi'), /not allowed for subagent/);

    await h.connection.closeSession(sessionId);
    assert.deepEqual(h.connection.sessionIds, []);

    // Traffic log: named after the session, timestamps come from the channel, payloads redacted.
    assert.ok(h.connection.trafficLog.channelName.startsWith('ACP: Mock (mock-ses'));
    assert.match(h.sink.text, /→ #\d+ initialize/);
    assert.match(h.sink.text, /← #\d+ initialize ok/);
    assert.match(h.sink.text, /\[stderr\] mock agent starting \(token=«redacted»\)/);
    assert.doesNotMatch(h.sink.text, /sk-should-not-matter/);
  });

  test('v1: list, load (replay), resume', async () => {
    const h = await start('basic-v1', dir);
    open.push(h.connection);
    const listed = await h.connection.listSessions();
    assert.equal(listed.sessions[0]?.sessionId, 'old-session-1');
    assert.equal(listed.sessions[0].title, 'Earlier work');

    await h.connection.loadSession('old-session-1', { cwd: dir, additionalDirectories: [] });
    const replayed = h.updates
      .filter((u) => u.sessionId === 'old-session-1')
      .map((u) => u.update.sessionUpdate);
    assert.deepEqual(replayed, ['user_message_chunk', 'agent_message_chunk']);

    await h.connection.resumeSession('old-session-1', { cwd: dir, additionalDirectories: [] });
    assert.deepEqual(h.connection.sessionIds, ['old-session-1']);
  });

  test('v2: negotiated when requested; prompt completes via idle state_update', async () => {
    const h = await start('basic-v2', dir, { preferV2: true });
    open.push(h.connection);
    assert.equal(h.connection.protocolVersion, 2);
    assert.equal(h.connection.capabilities.resumeSession, true, 'resume is baseline in v2');

    const { sessionId } = await h.connection.newSession({ cwd: dir });
    const result = await h.connection.prompt(sessionId, 'hello v2');
    assert.equal(result.stopReason, 'end_turn');
    assert.ok(result.messageId?.startsWith('user-'));

    const kinds = h.updates
      .filter((u) => u.sessionId === sessionId)
      .map((u) => u.update.sessionUpdate);
    assert.deepEqual(kinds, [
      'user_message',
      'state_update',
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call_update',
      'agent_message_chunk', // permission:allow
      'tool_call_update',
      'plan_update',
      'plan_update',
      'plan_removed',
      'usage_update',
      'config_option_update',
      'session_info_update',
      'subagent_update',
      '_future_variant',
      'agent_message_chunk',
      'state_update',
    ]);
    const states = h.updates
      .filter((u) => u.update.sessionUpdate === 'state_update')
      .map((u) => u.update['state']);
    assert.deepEqual(states, ['running', 'idle']);
    assert.equal(h.updates.find((u) => u.update.sessionUpdate === '_future_variant')?.known, false);
    assert.equal(h.broker.permissions[0]?.toolCallId, 'call-1');
    assert.ok(agentTexts(h.updates).includes('permission:allow'));
    await assert.rejects(h.connection.setMode(sessionId, 'plan'), /not supported/);

    // v2 load = resume with replay.
    await h.connection.loadSession('old', { cwd: dir, additionalDirectories: [] });
    const replay = h.updates
      .filter((u) => u.sessionId === 'old')
      .map((u) => u.update.sessionUpdate);
    assert.deepEqual(replay, ['user_message', 'agent_message', 'replay_complete', 'state_update']);
    await h.connection.closeSession(sessionId);
  });

  test('v2 requested, agent selects v1 → reconnects with v1', async () => {
    const h = await start('v1-only', dir, { preferV2: true });
    open.push(h.connection);
    assert.equal(h.connection.protocolVersion, 1);
    const { sessionId } = await h.connection.newSession({ cwd: dir });
    await h.connection.prompt(sessionId, 'x');
    assert.ok(agentTexts(h.updates).includes('v1 fallback works'));
    assert.match(h.sink.text, /Agent selected ACP v1/);
  });

  test('agent echoing v2 with a v1-shaped response → reconnects with v1', async () => {
    const h = await start('misreport-v2', dir, { preferV2: true });
    open.push(h.connection);
    assert.equal(h.connection.protocolVersion, 1);
    const { sessionId } = await h.connection.newSession({ cwd: dir });
    await h.connection.prompt(sessionId, 'x');
    assert.ok(agentTexts(h.updates).includes('v1 fallback works'));
  });

  for (const preferV2 of [false, true]) {
    test(`auth required (v${preferV2 ? 2 : 1}) → auth handler → retry`, async () => {
      let asked = 0;
      const h = await start('auth', dir, {
        preferV2,
        authHandler: async (conn, methods) => {
          asked++;
          assert.equal(methods[0]?.id, 'mock-login');
          await conn.authenticate(methods[0].id);
          return true;
        },
      });
      open.push(h.connection);
      const { sessionId } = await h.connection.newSession({ cwd: dir });
      assert.ok(sessionId);
      assert.equal(asked, 1);
    });
  }

  test('remembered sign-in method (#13): concurrent connections, one picker, then silent', async () => {
    const memento = new Map<string, unknown>();
    const store = mementoAuthStore({
      get: (k) => memento.get(k),
      update: (k, v) => {
        memento.set(k, v);
        return Promise.resolve();
      },
    });
    let picks = 0;
    const handler = rememberingAuthHandler<AcpConnection>(store, {
      pick: async (_conn, methods) => {
        picks++;
        await new Promise((r) => setTimeout(r, 50));
        return methods[0];
      },
      run: async (conn, method) => {
        await conn.authenticate(method.id);
        return true;
      },
    });
    // Each mock agent process requires authentication on its own, like Antigravity.
    const hs = await Promise.all([1, 2, 3].map(() => start('auth', dir, { authHandler: handler })));
    open.push(...hs.map((h) => h.connection));
    const sessions = await Promise.all(hs.map((h) => h.connection.newSession({ cwd: dir })));
    assert.equal(sessions.length, 3);
    assert.equal(picks, 1, 'one picker for three connections');
    assert.equal(store.get('mock'), 'mock-login');
    for (const h of hs)
      assert.ok(
        h.sink.lines.some((l) => l.includes('authenticate')),
        'every connection authenticated itself',
      );
    const later = await start('auth', dir, { authHandler: handler });
    open.push(later.connection);
    await later.connection.newSession({ cwd: dir });
    assert.equal(picks, 1, 'later connections sign in silently');
  });

  test('auth declined → the original error surfaces', async () => {
    const h = await start('auth', dir, { authHandler: () => Promise.resolve(false) });
    open.push(h.connection);
    await assert.rejects(
      h.connection.newSession({ cwd: dir }),
      (err: { code?: number }) => err.code === -32000,
    );
  });

  test('v1 cancel resolves a pending permission request as cancelled', async () => {
    const broker = new ScriptedBroker();
    broker.permissionAnswer = 'wait';
    const h = await start('cancel', dir, {}, broker);
    open.push(h.connection);
    const { sessionId } = await h.connection.newSession({ cwd: dir });
    const turn = h.connection.prompt(sessionId, 'go');
    await waitFor(() => broker.permissions.length === 1, 5000, 'permission request');
    await h.connection.cancel(sessionId);
    const result = await turn;
    assert.equal(result.stopReason, 'cancelled');
    assert.ok(agentTexts(h.updates).includes('permission:cancelled'));
  });

  test('v2 cancel ends the turn with an idle cancelled state', async () => {
    const h = await start('cancel', dir, { preferV2: true });
    open.push(h.connection);
    const { sessionId } = await h.connection.newSession({ cwd: dir });
    const turn = h.connection.prompt(sessionId, 'go');
    await waitFor(
      () => h.updates.some((u) => u.update['state'] === 'running'),
      5000,
      'running state',
    );
    await h.connection.cancel(sessionId);
    assert.equal((await turn).stopReason, 'cancelled');
  });

  test('agent crash → onDisconnected, pending prompt fails', async () => {
    const h = await start('crash', dir);
    open.push(h.connection);
    const { sessionId } = await h.connection.newSession({ cwd: dir });
    let disconnected: { reason: string; expected: boolean } | undefined;
    h.connection.onDisconnected((e) => (disconnected = e));
    await assert.rejects(h.connection.prompt(sessionId, 'boom'));
    await waitFor(() => !!disconnected, 5000, 'disconnect');
    assert.match(disconnected!.reason, /code 3/);
    assert.equal(disconnected!.expected, false);
    assert.equal(h.connection.isConnected, false);
    await assert.rejects(h.connection.prompt(sessionId, 'again'), /not connected/);
  });

  test('command not found → clear error', async () => {
    await assert.rejects(
      start('basic-v1', dir, {
        launch: { command: '/nonexistent/agent-binary', args: [], cwdPolicy: 'session' },
      }),
      /Could not start Mock/,
    );
  });

  test('traffic log level changes take effect live', async () => {
    const h = await start('basic-v1', dir);
    open.push(h.connection);
    h.connection.trafficLog.flush(); // no session bound in this test: open the channel explicitly
    h.setLevel('off');
    const before = h.sink.lines.length;
    await h.connection.listSessions();
    assert.equal(h.sink.lines.length, before, 'off logs nothing');
    h.setLevel('info');
    await h.connection.listSessions();
    const infoLines = h.sink.lines.slice(before);
    assert.ok(infoLines.some((l) => /→ #\d+ session\/list/.test(l)));
    assert.ok(
      infoLines.every((l) => !l.includes('\n')),
      'info logs single-line summaries only',
    );
    h.setLevel('trace');
    const mark = h.sink.lines.length;
    await h.connection.listSessions();
    assert.ok(
      h.sink.lines.slice(mark).some((l) => l.includes('"method": "session/list"')),
      'trace logs payloads',
    );
  });

  test('shutdown closes sessions before killing the process', async () => {
    const h = await start('basic-v1', dir);
    const { sessionId } = await h.connection.newSession({ cwd: dir });
    await h.connection.shutdown();
    assert.match(
      h.sink.text,
      new RegExp(`→ #\\d+ session/close \\(sess ${sessionId.slice(0, 8)}\\)`),
    );
    assert.equal(h.connection.isConnected, false);
  });
});
