/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { TrafficLog } from '../../src/acp/TrafficLog';
import {
  DEFAULT_AGENT_INSTRUCTIONS,
  resolveAgentInstructions,
} from '../../src/harness/agentInstructions';
import { buildHarnessDefinitions } from '../../src/harness/resolve';
import { RecordPersistence, TranscriptCache } from '../../src/model/persistence';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { type AgentInstructionsState, type SessionRecord } from '../../src/model/types';
import { agentInstructionsRow, fieldRows } from '../../src/views/sessionPresentation';
import { MemoryLogger, MemorySink, NodeFileAccess, ScriptedBroker } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const TEXT = 'Keep a checklist.';
const SENT = { mode: 'append', content: [{ type: 'text', text: TEXT }] };

suite('agent instructions (#55): settings', () => {
  test('a harness value wins over the global one, even empty; blank means off', () => {
    assert.equal(resolveAgentInstructions(undefined, 'global'), 'global');
    assert.equal(resolveAgentInstructions('mine', 'global'), 'mine');
    assert.equal(resolveAgentInstructions('', 'global'), undefined, 'off for this harness');
    assert.equal(resolveAgentInstructions(undefined, '  '), undefined, 'off globally');
    assert.equal(resolveAgentInstructions(undefined, undefined), undefined);
    assert.equal(resolveAgentInstructions(' x \n', undefined), 'x');
  });

  test('the package.json default is the built-in text', () => {
    const root = path.resolve(__dirname, '../../..');
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      contributes: { configuration: { properties: Record<string, { default?: unknown }> } };
    };
    assert.equal(
      pkg.contributes.configuration.properties['sunbeam.agentInstructions']?.default,
      DEFAULT_AGENT_INSTRUCTIONS,
    );
  });

  test('harnesses[].agentInstructions: strings kept (built-in and custom), other types warned', () => {
    const warnings: string[] = [];
    const defs = buildHarnessDefinitions(
      undefined,
      [
        { id: 'claude-agent', agentInstructions: '' },
        { id: 'codex', agentInstructions: 3 },
        { id: 'mine', command: 'x', agentInstructions: 'custom' },
      ],
      'darwin-aarch64',
      (m) => warnings.push(m),
    );
    const byId = new Map(defs.map((d) => [d.id, d]));
    assert.equal(byId.get('claude-agent')?.agentInstructions, '');
    assert.equal(byId.get('codex')?.agentInstructions, undefined);
    assert.equal(byId.get('mine')?.agentInstructions, 'custom');
    assert.equal(byId.get('antigravity')?.agentInstructions, undefined);
    assert.deepEqual(warnings, [
      'sunbeam.harnesses["codex"].agentInstructions: expected a string; ignored.',
    ]);
  });
});

function record(id: string): SessionRecord {
  return {
    id,
    harnessId: 'h',
    cwd: '/w',
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-12-09T00:00:00Z',
    lastSeenAt: '2026-12-09T00:00:00Z',
  };
}

suite('agent instructions (#55): Session Info row', () => {
  const node = (state?: AgentInstructionsState) =>
    new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 }).addSession(record('s'), {
      connected: true,
      ...(state ? { agentInstructions: state } : {}),
    });

  test('On / Not supported by agent / Off, with the text in the tooltip', () => {
    assert.deepEqual(agentInstructionsRow(node({ status: 'sent', text: TEXT })), {
      label: 'Agent Instructions',
      description: 'On',
      tooltip: `Appended to the agent's system prompt:\n${TEXT}`,
    });
    const unsupported = agentInstructionsRow(node({ status: 'unsupported', text: TEXT }));
    assert.equal(unsupported?.description, 'Not supported by agent');
    assert.match(unsupported.tooltip, /Keep a checklist/);
    assert.equal(agentInstructionsRow(node({ status: 'off' }))?.description, 'Off');
    assert.equal(agentInstructionsRow(node()), undefined, 'unknown until connected');
  });

  test('Other Settings appears for the row alone and counts it', () => {
    const other = fieldRows(node({ status: 'sent', text: TEXT })).find((r) => r.field === 'other');
    assert.equal(other?.description, '1');
    assert.equal(other.tooltip, 'Agent Instructions: On');
    assert.equal(
      fieldRows(node()).find((r) => r.field === 'other'),
      undefined,
    );
  });
});

interface Rig {
  service: SessionService;
  store: SessionStore;
  logger: MemoryLogger;
  connections: AcpConnection[];
}

/** A "window" over shared persistence; the harness id is the mock scenario name (`-v2` → ACP v2). */
function window(kv: Map<string, unknown>, cacheDir: string, instructions: string | undefined): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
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
    transcripts: new TranscriptCache(cacheDir, logger, 1),
    agentInstructions: () => instructions,
    connections: {
      connect: async (harnessId, cwd) => {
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
  return { service, store, logger, connections };
}

async function closeWindow(rig: Rig): Promise<void> {
  await rig.service.dispose();
  for (const c of rig.connections) await c.shutdown();
}

/** The mock's echoes of the `systemPrompt` it received with the last setup request (parsed, or `none`). */
function echoes(store: SessionStore, id: string): unknown[] {
  return (store.get(id)?.transcript ?? []).flatMap((t) => {
    if (t.kind !== 'message' || t.role !== 'agent' || !t.text.startsWith('system-prompt:'))
      return [];
    const value = t.text.slice('system-prompt:'.length);
    return [value === 'none' ? value : (JSON.parse(value) as unknown)];
  });
}

suite('agent instructions (#55): sent on new, load and resume (mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  let cacheDir: string;
  const rigs: Rig[] = [];

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-instr-')));
    cacheDir = path.join(dir, '.cache');
  });

  teardown(async () => {
    for (const r of rigs.splice(0)) await closeWindow(r);
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Starts a session, prompts, reloads, reconnects and prompts again; returns both echoes. */
  async function roundTrip(
    scenario: string,
    instructions: string | undefined,
    expectedOutcome: 'resumed' | 'loaded',
  ) {
    const kv = new Map<string, unknown>();
    const before = window(kv, cacheDir, instructions);
    rigs.push(before);
    const s = await before.service.startSession(scenario, dir);
    const state = before.store.getSession(s.id)?.agentInstructions;
    await before.service.prompt(s.id, 'go');
    const first = echoes(before.store, s.id);
    const logs = before.logger.lines.join('\n');
    await closeWindow(rigs.pop()!);
    const after = window(kv, cacheDir, instructions);
    rigs.push(after);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), expectedOutcome);
    const stateAfter = after.store.getSession(s.id)?.agentInstructions;
    // v2 resume replays the history (here: none), so count what the transcript has now.
    const seen = echoes(after.store, s.id).length;
    await after.service.prompt(s.id, 'again');
    return {
      state,
      stateAfter,
      first,
      second: echoes(after.store, s.id).slice(seen),
      logs: `${logs}\n${after.logger.lines.join('\n')}`,
    };
  }

  for (const v of ['v1', 'v2']) {
    test(`${v}: advertised → appended on session/new and again on session/resume`, async () => {
      const r = await roundTrip(`system-prompt-${v}`, TEXT, 'resumed');
      assert.deepEqual(r.state, { status: 'sent', text: TEXT });
      assert.deepEqual(r.stateAfter, { status: 'sent', text: TEXT });
      assert.deepEqual(r.first, [SENT]);
      assert.deepEqual(r.second, [SENT]);
    });

    test(`${v}: not advertised → not sent, logged at info, shown as unsupported`, async () => {
      const r = await roundTrip(`system-prompt-none-${v}`, TEXT, 'resumed');
      assert.deepEqual(r.state, { status: 'unsupported', text: TEXT });
      assert.deepEqual(r.first, ['none']);
      assert.deepEqual(r.second, ['none']);
      assert.match(r.logs, /^info .*agent instructions not sent/m);
    });
  }

  test('v1: appended again on session/load', async () => {
    const r = await roundTrip('system-prompt-load', TEXT, 'loaded');
    assert.deepEqual(r.first, [SENT]);
    assert.deepEqual(r.second, [SENT]);
  });

  test('turned off → nothing sent, shown as off', async () => {
    const r = await roundTrip('system-prompt-v1', undefined, 'resumed');
    assert.deepEqual(r.state, { status: 'off' });
    assert.deepEqual(r.first, ['none']);
    assert.deepEqual(r.second, ['none']);
  });
});
