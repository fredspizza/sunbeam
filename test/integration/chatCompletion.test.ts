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
 * #80: slash-command completion in the chat composer: matches anywhere in the name, a details pane that follows
 * the selection, argument completion for settings commands, and the agent's hint for the others.
 */
suite('Chat slash-command completion (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const popup = () => rendered()?.suggestions;

  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `completion for "${text}"`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('slash-completion');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-completion',
          displayName: 'Mock completion',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-completion'), 5000, 'completion harness');
    sessionId = (await api.sessions.startSession('mock-completion', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
    // `/` typed before the commands arrive: the list opens when they do.
    await type('/');
    await waitFor(() => popup()?.items.length === 5, 10_000, 'commands in the webview');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('/view finds /review and /pr-review; matched characters are highlighted', async () => {
    await type('/view');
    const p = popup()!;
    assert.equal(p.kind, 'command');
    assert.deepEqual(p.items, ['/pr-review', '/preview', '/review']);
    assert.deepEqual(p.highlighted, ['view', 'view', 'view']);
  });

  test('prefix matches rank above other matches', async () => {
    await type('/re');
    assert.deepEqual(popup()?.items, ['/review', '/pr-review', '/preview']);
  });

  test('the details pane follows the keyboard and the mouse', async () => {
    await type('/re');
    assert.equal(popup()?.selected, 0);
    assert.match(popup()!.details, /Review the changes on the current branch/);
    assert.match(popup()!.details, /\[base branch\]/, 'the argument hint');
    api.chat.testKey(sessionId, 'ArrowDown');
    await waitFor(() => popup()?.selected === 1, 5000, 'ArrowDown');
    assert.match(popup()!.details, /Review a pull request/);
    // A pointer resting where a row appears does not select it (#355): row 0 selected would make ArrowDown reach 1.
    api.chat.testHover(sessionId, '#suggest-0', true);
    api.chat.testKey(sessionId, 'ArrowDown');
    await waitFor(() => popup()?.selected === 2, 5000, 'ArrowDown after a resting pointer');
    api.chat.testKey(sessionId, 'ArrowUp');
    await waitFor(() => popup()?.selected === 1, 5000, 'back up');
    // Moving onto a row selects it; moving again within it does not undo the arrow keys (a nudge would reach 2).
    api.chat.testHover(sessionId, '#suggest-2');
    await waitFor(() => popup()?.selected === 2, 5000, 'hover');
    assert.match(popup()!.details, /Show a preview/);
    api.chat.testKey(sessionId, 'ArrowUp');
    api.chat.testHover(sessionId, '#suggest-2');
    api.chat.testKey(sessionId, 'ArrowUp');
    await waitFor(() => popup()?.selected === 0, 5000, 'ArrowUp twice despite a nudge');
  });

  test('the details pane is beside the list, and below it in a narrow tab', async () => {
    await type('/re');
    api.chat.testWidth(sessionId, 900);
    await waitFor(() => popup()?.stacked === false, 5000, 'side by side');
    api.chat.testWidth(sessionId, 360);
    await waitFor(() => popup()?.stacked === true, 5000, 'stacked');
    api.chat.testWidth(sessionId, undefined);
  });

  test('a command with only a hint shows it as a placeholder', async () => {
    await type('/review ');
    await waitFor(() => rendered()?.inputHint === '[base branch]', 5000, 'hint');
    assert.equal(popup(), undefined, 'no list');
    await type('/review main');
    await waitFor(() => rendered()?.inputHint === '', 5000, 'hint gone once typed');
  });

  test('/model lists the models, the current one marked; Enter applies one without a prompt', async () => {
    await type('/mod');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => popup()?.kind === 'argument', 5000, 'argument list after picking /model');
    const p = popup()!;
    assert.deepEqual(p.items, ['Default (recommended)', 'Haiku', 'Sonnet']);
    assert.match(p.details, /current Model/, 'the current one first, marked');
    await type('/model son');
    assert.deepEqual(popup()?.items, ['Sonnet']);
    assert.match(popup()!.details, /Fast everyday model/);
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(
      () => api.store.get(sessionId)?.configOptions[0]?.currentValue === 'sonnet',
      10_000,
      'model changed',
    );
    await new Promise((r) => setTimeout(r, 300));
    const texts =
      rendered()
        ?.items.map((i) => i.text)
        .join('\n') ?? '';
    assert.doesNotMatch(texts, /A prompt reached the agent/, 'no prompt was sent');
    assert.ok(!rendered()?.items.some((i) => i.kind === 'user'), 'no user message');
  });
});
