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

/**
 * #84: Steer sends input into the running turn (button left of Send / Stop, Cmd/Ctrl+Enter, the prompt editor),
 * Enter still queues; an async question keeps the session running and survives Stop.
 */
suite('Chat mid-turn steering (integration, #84)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const row = () => rendered()?.composer;
  const state = () => api.store.getSession(sessionId)?.state;
  const users = () => (rendered()?.items ?? []).filter((i) => i.kind === 'user').map((i) => i.text);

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
    const launch = mockLaunch('steer-chat');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-steer',
          displayName: 'Mock steer',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-steer'), 5000, 'steer harness');
    sessionId = (await api.sessions.startSession('mock-steer', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('Steer appears left of Send / Stop only while a turn runs; it and Cmd/Ctrl+Enter steer, Enter queues', async () => {
    assert.equal(row()?.steer, undefined, 'no Steer while idle');
    await type('update the tests');
    api.chat.testClick(sessionId, '.send');
    await waitFor(() => row()?.steer !== undefined, 10_000, 'Steer while the turn runs');
    await waitFor(() => row()?.end?.action === 'stop', 5000, 'Stop while the input is empty');
    assert.equal(row()?.steer?.disabled, true, 'nothing to steer with yet');
    assert.equal(row()?.steerLeftOfEnd, true, 'directly left of Stop, on the same line');
    assert.equal(row()?.steer?.icon, 'steering-wheel', 'icon only (#101)');
    assert.match(row()?.steer?.title ?? '', /^Steer \((⌘|Ctrl\+)Enter\)/);

    await type('only update v2');
    await waitFor(() => row()?.steer?.disabled === false, 5000, 'Steer enabled');
    assert.equal(row()?.end?.action, 'send', 'Send (Queue) right of it');
    assert.equal(row()?.steerLeftOfEnd, true);
    api.chat.testClick(sessionId, '[data-action="steer"]');
    await waitFor(
      () => users().some((t) => t.includes('Steered') && t.includes('only update v2')),
      10_000,
      'steered message with its tag',
    );
    assert.equal(rendered()?.input, '', 'the composer emptied');

    await type('skip the docs');
    api.chat.testKey(sessionId, 'Enter', { mod: true });
    await waitFor(
      () => users().some((t) => t.includes('Steered') && t.includes('skip the docs')),
      10_000,
      'Cmd/Ctrl+Enter steers',
    );
    await type('later');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => rendered()?.queued.join() === 'later', 10_000, 'Enter still queues');
    assert.equal(state(), 'running', 'the turn goes on');
    assert.ok(
      (rendered()?.items ?? []).some(
        (i) => i.kind === 'agent' && i.text.includes('steered:only update v2'),
      ),
      'the agent got it',
    );
  });

  test('the prompt editor offers Steer left of Send while the turn runs', async () => {
    const editor = () => api.promptEditors.rendered(sessionId);
    await type('from the editor');
    api.chat.testClick(sessionId, '[data-action="edit-prompt"]');
    await waitFor(() => editor()?.text === 'from the editor', 10_000, 'prompt editor');
    await waitFor(() => editor()?.steer !== undefined, 5000, 'Steer in the editor');
    assert.deepEqual(
      {
        disabled: editor()?.steer?.disabled,
        icon: editor()?.steer?.icon,
        leftOfSend: editor()?.steer?.leftOfSend,
      },
      { disabled: false, icon: 'steering-wheel', leftOfSend: true },
    );
    api.promptEditors.testClick(sessionId, '[data-action="steer"]');
    await waitFor(() => api.promptEditors.panelFor(sessionId) === undefined, 5000, 'closed');
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'chat ready');
    await waitFor(
      () => users().some((t) => t.includes('Steered') && t.includes('from the editor')),
      10_000,
      'steered from the editor',
    );
    assert.equal(rendered()?.queued.join(), 'later', 'the queue is untouched');
  });

  test('an async question keeps the session running and stays open after Stop', async () => {
    const card = () => (rendered()?.items ?? []).find((i) => i.kind === 'elicitation');
    await waitFor(() => card() !== undefined, 10_000, 'question card');
    assert.equal(state(), 'running', 'not requires_action while the agent works');
    await type('');
    api.chat.testClick(sessionId, '.send');
    await waitFor(
      () => api.store.getSession(sessionId)?.promptInFlight === false,
      10_000,
      'stopped',
    );
    await waitFor(() => state() === 'requires_action', 10_000, 'needs you once the turn ended');
    assert.equal(api.store.getSession(sessionId)?.pendingRequests.length, 1, 'still open');
    await waitFor(() => row()?.steer === undefined, 5000, 'no Steer without a turn');
  });
});
