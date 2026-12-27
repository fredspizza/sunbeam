/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type AcpConnection } from '../../src/acp/AcpConnection';
import { type SessionUpdateEvent } from '../../src/acp/types';
import { type SunbeamApi } from '../../src/extension';
import { dumpStore } from '../../src/model/serialize';
import { type SubagentNode } from '../../src/model/types';
import { MemorySink, ScriptedBroker, waitFor } from '../support/fakes';
import { ensureRepo, ensureWorktree } from '../support/gitRepo';
import { assertGolden, normalizeDump } from '../support/golden';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

function texts(updates: SessionUpdateEvent[]): string[] {
  return updates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => (u.update['content'] as { text: string }).text);
}

suite('Extension (integration)', () => {
  let api: SunbeamApi;
  let workspace: string;
  const broker = new ScriptedBroker();
  const sinks: MemorySink[] = [];
  const connections: AcpConnection[] = [];
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext, 'extension is installed');
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(broker);
    api.connections.setLogSinkFactory(() => {
      const sink = new MemorySink();
      sinks.push(sink);
      return sink;
    });
    const harness = (id: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return {
        id,
        displayName: `Mock ${id}`,
        command: launch.command,
        args: launch.args,
        env: launch.env,
      };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-v1', 'basic-v1'),
        harness('mock-v2', 'basic-v2'),
        harness('mock-crash', 'crash'),
        harness('mock-store', 'store-v1'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-v2'), 5000, 'settings harnesses');
  });

  teardown(async () => {
    for (const c of connections.splice(0)) await c.shutdown();
    await config().update('experimental.protocolV2', undefined, vscode.ConfigurationTarget.Global);
    await config().update('log.level', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  suiteTeardown(async () => {
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
  });

  test('contributes commands and the built-in harnesses', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      'sunbeam.showHarnesses',
      'sunbeam.showProtocolLog',
      'sunbeam.newSession',
      'sunbeam.dev.prompt',
      'sunbeam.dev.dumpStore',
    ]) {
      assert.ok(commands.includes(id), id);
    }
    const ids = api.registry.getAll().map((h) => h.id);
    assert.deepEqual(ids.slice(0, 3), ['claude-agent', 'codex', 'antigravity']);
    assert.equal(api.registry.get('mock-v1')?.source, 'custom');
  });

  test('v1 end to end through VS Code: unsaved buffers win, writes to open documents are undoable', async () => {
    // Unsaved editor content must be what the agent reads.
    const aDoc = await vscode.workspace.openTextDocument(path.join(workspace, 'a.txt'));
    const aEditor = await vscode.window.showTextDocument(aDoc);
    await aEditor.edit((e) => {
      e.replace(new vscode.Range(1, 0, 1, 5), 'UNSAVED');
    });
    assert.ok(aDoc.isDirty);

    // An open target document is edited through WorkspaceEdit (undo works) and saved.
    const bPath = path.join(workspace, 'out', 'b.txt');
    await fs.mkdir(path.dirname(bPath), { recursive: true });
    await fs.writeFile(bPath, 'original\n');
    const bDoc = await vscode.workspace.openTextDocument(bPath);
    await vscode.window.showTextDocument(bDoc, { preview: false });

    const c = await api.connections.connect('mock-v1', workspace);
    connections.push(c);
    const updates: SessionUpdateEvent[] = [];
    c.onSessionUpdate((u) => updates.push(u));
    const { sessionId } = await c.newSession({ cwd: workspace });
    const result = await c.prompt(sessionId, 'go');

    assert.equal(c.protocolVersion, 1);
    assert.equal(result.stopReason, 'end_turn');
    const t = texts(updates);
    assert.ok(t.includes('read:UNSAVED\n'), `read from the unsaved buffer: ${t.join(' | ')}`);
    assert.ok(t.includes('permission:allow'));
    assert.ok(t.includes('terminal:0:hello-terminal'));
    assert.ok(
      t.some((x) => x.startsWith('error:')),
      'outside-root read rejected',
    );
    assert.equal(bDoc.getText(), 'written by mock\n');
    assert.equal(bDoc.isDirty, false, 'saved after the WorkspaceEdit');
    assert.equal(await fs.readFile(bPath, 'utf8'), 'written by mock\n');

    await vscode.window.showTextDocument(bDoc);
    await vscode.commands.executeCommand('undo');
    if (bDoc.getText() !== 'original\n') {
      // VS Code 1.149 ignores `undo` from the extension host even for a user edit (window focus): only fail
      // when undo demonstrably works here (see docs/STATUS.md, Phase 5).
      const editor = vscode.window.activeTextEditor;
      assert.ok(editor?.document === bDoc);
      await editor.edit((e) => {
        e.insert(new vscode.Position(0, 0), 'probe');
      });
      await vscode.commands.executeCommand('undo');
      assert.notEqual(
        bDoc.getText(),
        'written by mock\n',
        'the agent edit can be undone (undo works for a user edit, but not for the agent edit)',
      );
      console.warn(
        'Skipped the agent-edit undo check: `undo` is not drivable from tests in this VS Code.',
      );
    }
    await vscode.commands.executeCommand('workbench.action.files.revert');
  });

  test('v2 is requested only when the setting is on', async () => {
    const off = await api.connections.connect('mock-v2', workspace);
    connections.push(off);
    assert.equal(off.protocolVersion, 1);

    await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
    const on = await api.connections.connect('mock-v2', workspace);
    connections.push(on);
    assert.equal(on.protocolVersion, 2);
    const updates: SessionUpdateEvent[] = [];
    on.onSessionUpdate((u) => updates.push(u));
    const { sessionId } = await on.newSession({ cwd: workspace });
    const result = await on.prompt(sessionId, 'go');
    assert.equal(result.stopReason, 'end_turn');
    assert.ok(
      updates.some(
        (u) => u.update.sessionUpdate === 'state_update' && u.update['state'] === 'idle',
      ),
    );
  });

  test('traffic log: named per session, redacted, level changes apply live', async () => {
    const c = await api.connections.connect('mock-v1', workspace);
    connections.push(c);
    const { sessionId } = await c.newSession({ cwd: workspace });
    const sink = sinks.at(-1)!;
    assert.equal(c.trafficLog.channelName, `ACP: Mock mock-v1 (${sessionId.slice(0, 8)})`);
    assert.match(sink.text, /→ #\d+ session\/new/);
    assert.match(sink.text, /token=«redacted»/);

    await config().update('log.level', 'trace', vscode.ConfigurationTarget.Global);
    let mark = sink.lines.length;
    await c.listSessions();
    assert.ok(
      sink.lines.slice(mark).some((l) => l.includes('"method": "session/list"')),
      'trace payloads',
    );

    await config().update('log.level', 'off', vscode.ConfigurationTarget.Global);
    mark = sink.lines.length;
    await c.listSessions();
    assert.equal(sink.lines.length, mark, 'off: nothing logged');

    await vscode.commands.executeCommand('sunbeam.showProtocolLog', sessionId);
    assert.equal(sink.shown, true);
  });

  test('agent crash is reported as a disconnect', async () => {
    const c = await api.connections.connect('mock-crash', workspace);
    let reason: string | undefined;
    c.onDisconnected((e) => (reason = e.reason));
    const { sessionId } = await c.newSession({ cwd: workspace });
    await assert.rejects(c.prompt(sessionId, 'boom'));
    await waitFor(() => !!reason, 5000, 'disconnect');
    assert.match(reason!, /code 3/);
    assert.ok(!api.connections.all.includes(c), 'manager forgets crashed connections');
  });

  test('unknown harness and missing command give clear errors', async () => {
    await assert.rejects(api.connections.connect('nope', workspace), /Unknown harness/);
    await config().update(
      'harnesses',
      [...(config().get<unknown[]>('harnesses') ?? []), { id: 'no-command' }],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('no-command'), 5000, 'no-command harness');
    await assert.rejects(api.connections.connect('no-command', workspace), /no command configured/);
  });

  test('session store: nested subagents, worktree child, plans, usage — dump matches the golden', async () => {
    // A repo with a linked worktree for the subagent (the phase-2 probe looks for `.git`).
    ensureRepo(workspace);
    ensureWorktree(workspace, '.worktrees/wt1', 'wt1');

    const session = await api.sessions.startSession('mock-store', workspace);
    await api.sessions.prompt(session.id, 'build the model');
    api.store.flush();
    await api.store.settled();
    assert.equal((api.store.get('child-wt') as SubagentNode).isWorktree, true);

    // Only this test's session: earlier sessions in the store are not part of the golden.
    const dump = dumpStore(api.store);
    dump.sessions = dump.sessions.filter((s) => s['id'] === session.id);
    // The workspace is a real git repository here: base branch and start commit (a per-run sha) are
    // covered by the git suite, not by the golden.
    for (const s of dump.sessions) {
      const record = s['record'] as Record<string, unknown>;
      delete record['baseRef'];
      delete record['startCommit'];
    }
    await assertGolden(
      'store-v1',
      normalizeDump(dump, [
        [session.id, '<session>'],
        [workspace, '<cwd>'],
      ]),
    );

    // The debug command renders the same store as JSON.
    await vscode.commands.executeCommand('sunbeam.dev.dumpStore');
    const doc = vscode.window.activeTextEditor?.document;
    assert.equal(doc?.languageId, 'json');
    assert.ok(doc.getText().includes('"child-wt"'));
    await api.sessions.close(session.id);
    assert.equal(api.store.get(session.id)?.state, 'unknown');
  });

  test('a launch spec for the mock is usable directly (sanity)', () => {
    assert.ok(mockLaunch('basic-v1').args[0]!.endsWith('mockAgent.js'));
  });
});
