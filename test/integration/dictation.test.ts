/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type DictationFailure } from '../../src/chat/osDictation';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Dictation (integration, #89, #128)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');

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
          id: 'mock-dictation',
          displayName: 'Mock dictation',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-dictation'), 5000, 'dictation harness');
    sessionId = (await api.sessions.startSession('mock-dictation', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => api.chat.rendered(sessionId)?.composerEnabled === true, 10_000, 'ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  /** The test VS Code has no microphone and no OS dictation: a fake starter records the calls. */
  let calls = 0;
  let result: DictationFailure | undefined;
  const rendered = () => api.chat.rendered(sessionId);
  const mic = () => rendered()?.composer?.tools.find((b) => b.action === 'dictate');
  const tabCount = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).length;
  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `typed "${text}"`);
  }

  setup(() => {
    calls = 0;
    result = undefined;
    api.dictation.starter = () => {
      calls++;
      return Promise.resolve(result);
    };
  });

  teardown(async () => {
    api.chat.open(sessionId);
    const connected = api.store.topLevel().some((s) => s.id === sessionId && s.connected);
    await waitFor(() => rendered()?.composerEnabled === connected, 10_000, 'chat shown again');
  });

  test("the mic button sits after Edit and says it uses the system's dictation", () => {
    const tools = rendered()?.composer?.tools.map((b) => b.action) ?? [];
    assert.equal(tools[tools.indexOf('edit-prompt') + 1], 'dictate');
    assert.equal(mic()?.icon, 'mic');
    assert.match(mic()?.title ?? '', /system's dictation/);
  });

  test('the mic focuses the input and starts the OS dictation; no editor opens, the draft stays (#128)', async () => {
    await type('Please');
    const tabs = tabCount();
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => calls === 1, 5000, 'OS dictation started');
    await waitFor(() => rendered()?.inputFocused === true, 5000, 'the input has the focus');
    assert.equal(tabCount(), tabs, 'no scratch editor');
    assert.equal(rendered()?.input, 'Please', 'nothing inserted or sent');
    assert.equal(api.dictation.lastFailure, undefined);
    assert.equal(
      api.store.getSession(sessionId)?.state,
      'idle',
      'the draft is not sent by the mic',
    );
  });

  test('a failed start is reported, and the mic works again', async () => {
    result = 'permission';
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => api.dictation.lastFailure === 'permission', 5000, 'failure noted');
    result = undefined;
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => calls === 2, 5000, 'started again');
    await waitFor(() => api.dictation.lastFailure === undefined, 5000, 'no failure this time');
  });

  test('a click while a start is under way joins it instead of starting a second run (#130 review)', async () => {
    let finish: (failure: DictationFailure | undefined) => void = () => undefined;
    api.dictation.starter = () => {
      calls++;
      return new Promise((resolve) => (finish = resolve));
    };
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => calls === 1, 5000, 'OS dictation started');
    const joined = api.dictation.start();
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(calls, 1, 'no second run while the first one waits');
    finish(undefined);
    await joined;
    assert.equal(api.dictation.lastFailure, undefined);
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => calls === 2, 5000, 'a later click starts again');
    finish(undefined);
  });

  test('a typed draft and its cursor survive the chat tab being hidden', async () => {
    await type('keep this draft');
    const column = api.chat.chatColumn(sessionId);
    const other = await vscode.workspace.openTextDocument({ content: 'covers the chat' });
    await vscode.window.showTextDocument(other, {
      viewColumn: column ?? vscode.ViewColumn.Active,
      preview: false,
    });
    await waitFor(() => rendered() === undefined, 5000, 'chat hidden (its webview is destroyed)');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.input === 'keep this draft', 10_000, 'draft restored');
  });

  test('the prompt editor has a mic too: it focuses the editor and starts the OS dictation', async () => {
    await type('Draft');
    api.chat.testClick(sessionId, '[data-action="edit-prompt"]');
    const editor = () => api.promptEditors.rendered(sessionId);
    await waitFor(() => editor()?.text === 'Draft', 10_000, 'prompt editor');
    const button = editor()?.toolbar.find((b) => b.action === 'dictate');
    assert.ok(button && !button.hidden);
    assert.match(button.title, /system's dictation/);
    const tabs = tabCount();
    api.promptEditors.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => calls === 1, 5000, 'OS dictation started');
    await waitFor(() => editor()?.focused === true, 5000, 'the editor has the focus');
    assert.equal(tabCount(), tabs, 'no scratch editor');
    assert.equal(editor()?.text, 'Draft');
    api.promptEditors.testClick(sessionId, '[data-action="cancel"]');
    await waitFor(() => !api.promptEditors.panelFor(sessionId), 5000, 'closed');
    await waitFor(() => rendered()?.input === 'Draft', 10_000, 'the composer is untouched');
  });

  // Last: it disconnects the session.
  test('the mic is disabled with the composer: dictation would have no input to type into', async () => {
    assert.equal(mic()?.disabled, false, 'enabled while connected');
    await api.sessions.close(sessionId);
    await waitFor(() => rendered()?.composerEnabled === false, 10_000, 'disconnected');
    await waitFor(() => mic()?.disabled === true, 5000, 'mic disabled');
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(calls, 0, 'no OS dictation started');
  });
});
