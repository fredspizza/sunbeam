/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/** The ACP v2 paths of the chat view (#25): git-patch diffs, agent terminals, turns ending in `state_update`. */
suite('Chat view, ACP v2 (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const items = () => rendered()?.items ?? [];
  const text = () =>
    items()
      .map((i) => i.text)
      .join('\n');
  const toolItem = (title: string) =>
    items().find((i) => i.kind === 'tool' && i.text.includes(title));
  const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;

  /** Clicks `selector` inside the tool-call item titled `title`. */
  async function clickInTool(title: string, selector: string): Promise<void> {
    await waitFor(() => toolItem(title) !== undefined, 10_000, `tool call "${title}" rendered`);
    const id = toolItem(title)!.id;
    api.chat.testClick(sessionId, `[data-id=${JSON.stringify(id)}] ${selector}`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    // v2.txt matches the patch (reverse-applies); stale.txt changed since the edit (it does not).
    await fs.writeFile(path.join(workspace, 'v2.txt'), 'one\nTWO\nthree\n');
    await fs.writeFile(path.join(workspace, 'stale.txt'), 'rewritten since\n');
    api.setInteractionBroker(undefined);
    await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
    const launch = mockLaunch('chat-v2');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-chat-v2',
          displayName: 'Mock chat v2',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-chat-v2'), 5000, 'v2 chat harness');
    sessionId = (await api.sessions.startSession('mock-chat-v2', workspace)).id;
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('experimental.protocolV2', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await Promise.all(
      ['v2.txt', 'stale.txt'].map((f) => fs.rm(path.join(workspace, f), { force: true })),
    );
  });

  test('a v2 turn: streamed terminal output; a prompt typed meanwhile is queued until the idle state_update', async () => {
    const session = api.store.get(sessionId);
    assert.ok(session?.kind === 'session');
    assert.equal(session.protocolVersion, 2, 'the session negotiated ACP v2');
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');

    const composer: boolean[] = [];
    const terminal: string[] = [];
    const watch = setInterval(() => {
      const enabled = rendered()?.composerEnabled;
      if (enabled !== undefined && composer.at(-1) !== enabled) composer.push(enabled);
      const t = toolItem('Run npm test')?.text;
      if (t !== undefined && terminal.at(-1) !== t) terminal.push(t);
    }, 20);
    // What the session looked like when the queued prompt left the queue.
    let dequeued: { stopReason?: string | undefined; finished: boolean } | undefined;
    let wasQueued = false;
    const sub = api.store.onDidChangeSession((c) => {
      const node = api.store.getSession(sessionId);
      // Any event: the queue can empty while an earlier change event is still being delivered.
      if (c.sessionId !== sessionId || !node || dequeued) return;
      if (node.queuedPrompts.length > 0) wasQueued = true;
      else if (wasQueued)
        dequeued = {
          stopReason: node.stopReason,
          finished: node.transcript.some(
            (t) => t.kind === 'message' && t.text.includes('All done in v2.'),
          ),
        };
    });
    try {
      api.chat.testInput(sessionId, 'go v2');
      api.chat.testClick(sessionId, '.send');
      await waitFor(() => text().includes('go v2'), 10_000, 'user_message rendered');
      // Mid-turn: the composer stays open and a slash command is queued, not sent.
      await waitFor(() => toolItem('Run npm test') !== undefined, 10_000, 'turn in progress');
      api.chat.testInput(sessionId, '/status');
      api.chat.testClick(sessionId, '.send');
      await waitFor(
        () => rendered()?.queued.includes('/status') === true,
        10_000,
        'prompt shown as queued',
      );
      assert.notEqual(api.store.get(sessionId)?.state, 'idle', 'queued while the turn runs');
      await waitFor(() => text().includes('All done in v2.'), 10_000, 'final agent message');
      await waitFor(() => text().includes('Status: all good.'), 10_000, 'queued prompt answered');
      await waitFor(() => api.store.get(sessionId)?.state === 'idle', 10_000, 'idle state');
      await waitFor(() => rendered()?.queued.length === 0, 10_000, 'queue empty');
    } finally {
      clearInterval(watch);
      sub.dispose();
    }

    assert.deepEqual(composer, [true], 'the composer stays enabled during the turn');
    assert.ok(dequeued, 'the queued prompt was sent');
    assert.equal(dequeued.stopReason, 'end_turn', 'sent only after the idle state_update');
    assert.ok(dequeued.finished, 'sent after the first turn finished');
    assert.equal(api.store.get(sessionId)?.stopReason, 'end_turn');

    // The first chunks (a multi-byte character split across two of them) show before the rest arrives.
    const early = terminal.find((t) => t.includes('first line') && !t.includes('second line'));
    assert.ok(early, `output streamed (saw ${JSON.stringify(terminal)})`);
    assert.match(early, /price €5/, 'UTF-8 decoded across chunks');
    const final = toolItem('Run npm test')?.text ?? '';
    assert.match(final, /first line[\s\S]*second line/);
    assert.match(final, /exit 0/);
  });

  test('the edit-diff link reconstructs the left side from the git patch', async () => {
    await clickInTool('Edit v2.txt', '[data-action="open-diff"]');
    await waitFor(() => activeTab()?.input instanceof vscode.TabInputTextDiff, 5000, 'diff tab');
    const input = activeTab()?.input as vscode.TabInputTextDiff;
    assert.equal(input.original.scheme, 'sunbeam-edit', 'left side reconstructed');
    assert.equal(input.modified.scheme, 'file', 'right side is the file itself');
    assert.equal(input.modified.fsPath, path.join(workspace, 'v2.txt'));
    const left = await vscode.workspace.openTextDocument(input.original);
    assert.equal(left.getText(), 'one\ntwo\nthree\n');
    assert.match(activeTab()?.label ?? '', /^v2\.txt \(edit/);
  });

  test('a stale patch opens the patch document instead', async () => {
    api.chat.open(sessionId);
    await clickInTool('Edit stale.txt', '[data-action="open-diff"]');
    await waitFor(
      () => vscode.window.activeTextEditor?.document.uri.path.endsWith('/stale.txt.diff') === true,
      5000,
      'patch document',
    );
    const doc = vscode.window.activeTextEditor!.document;
    assert.equal(doc.uri.scheme, 'sunbeam-edit');
    assert.equal(doc.languageId, 'diff');
    assert.match(doc.getText(), /-before\n\+after/);
  });
});
