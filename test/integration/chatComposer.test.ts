/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/** #91: the composer's buttons in one row under the input; the slash button; Send turning into Stop. */
suite('Chat composer button row (integration, #91)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const row = () => rendered()?.composer;

  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `typed "${text}"`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('composer-row');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-composer',
          displayName: 'Mock composer',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-composer'), 5000, 'composer harness');
    sessionId = (await api.sessions.startSession('mock-composer', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('one row under the input: attach and slash on the left, Send at the right end', async () => {
    await waitFor(
      () => row()?.tools.some((b) => b.action === 'slash-commands' && !b.disabled) === true,
      10_000,
      'slash button enabled once the commands arrive',
    );
    const r = row()!;
    assert.deepEqual(
      r.tools.map((b) => [b.action, b.icon, b.title]),
      [
        ['attach', 'attach', 'Attach a file (@)'],
        ['slash-commands', '/', 'Slash commands (/)'],
        ['prompt-library', 'book', 'Prompt library (//)'],
        ['history', 'history', 'Previous prompts'],
        ['edit-prompt', 'edit', 'Edit the prompt in an editor'],
        [
          'dictate',
          'mic',
          "Dictate: starts your system's dictation (macOS Dictation, Windows voice typing), which types here",
        ],
        ['reset-session', 'refresh', "Reset session: a new session takes this one's place"],
        ['review', 'sunbeam-prompt-code-review', 'Review branch'],
        // #248: off without review presets, saying why.
        [
          'review-committee',
          'sunbeam-prompt-organization',
          'Review branch with committee: No review presets are available. Choose the presets code reviews run on in Manage Presets.',
        ],
      ],
    );
    assert.deepEqual(
      { action: r.end?.action, icon: r.end?.icon, title: r.end?.title },
      { action: 'send', icon: 'send', title: 'Send (Enter)' },
    );
    assert.equal(r.rowBelowInput, true, 'the row is under the input');
    assert.equal(r.endAtRight, true, 'Send at the right end');
    assert.equal(r.others, 0, 'no "@" or Cancel button beside the input');
  });

  test('the slash button replaces the text with "/" and opens the full command list', async () => {
    await type('some draft');
    api.chat.testClick(sessionId, '[data-action="slash-commands"]');
    await waitFor(() => rendered()?.input === '/', 10_000, 'input replaced');
    await waitFor(() => rendered()?.suggestions?.items.length === 2, 10_000, 'full list');
    assert.equal(rendered()?.suggestions?.kind, 'command');
    await type('');
  });

  test('while a turn runs, Send turns into Stop when nothing is typed, and Stop cancels the turn', async () => {
    await type('start');
    api.chat.testClick(sessionId, '.send');
    const state = () => api.store.getSession(sessionId)?.state;
    await waitFor(() => state() === 'running', 10_000, 'turn running');
    await waitFor(() => row()?.end?.action === 'stop', 10_000, 'Stop while the input is empty');
    assert.deepEqual(
      { icon: row()?.end?.icon, title: row()?.end?.title, disabled: row()?.end?.disabled },
      { icon: 'debug-stop', title: 'Stop the turn (Esc)', disabled: false },
    );
    assert.equal(row()?.steer, undefined, 'no Steer: the agent cannot steer (#84)');
    await type('a follow-up');
    await waitFor(() => row()?.end?.action === 'send', 5000, 'Send again once text is typed');
    assert.match(row()?.end?.title ?? '', /^Queue/, 'it queues while the turn runs');
    await type('');
    await waitFor(() => row()?.end?.action === 'stop', 5000, 'Stop again');
    api.chat.testClick(sessionId, '.send');
    await waitFor(() => state() === 'idle', 10_000, 'turn cancelled');
    assert.equal(api.store.getSession(sessionId)?.stopReason, 'cancelled');
    await waitFor(() => row()?.end?.action === 'send', 5000, 'Send after the turn');
  });
});
