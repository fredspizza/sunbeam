/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const HARNESS = 'mock-clear-refused';

/**
 * #178: Claude Agent ACP (0.117+) refuses a typed `/clear`. Sunbeam never sends it: a session with the same
 * harness, folder, settings and title takes the old one's place, and the text after the command is its first
 * prompt.
 */
suite('/clear starts a new session for agents that refuse it (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setPrompter(prompter);
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('clear-refused');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock Claude Agent',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('/clear with text: replaced by a new session that gets the text as its first prompt', async () => {
    const oldId = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.sessions.rename(oldId, 'Clear me');
    api.sessions.setGroup(oldId, 'Group A');
    await api.sessions.setConfig(oldId, 'model', 'sonnet');
    api.chat.open(oldId);
    await waitFor(() => api.chat.rendered(oldId)?.composerEnabled === true, 10_000, 'composer');

    api.chat.testInput(oldId, '/clear now fix the tests');
    api.chat.testClick(oldId, '.send');

    const replacement = () =>
      api.store
        .topLevel()
        .find((s) => s.id !== oldId && s.record.harnessId === HARNESS && !s.record.archived);
    await waitFor(() => replacement() !== undefined, 15_000, 'replacement session');
    const next = replacement()!;
    await waitFor(
      () => api.store.getSession(oldId)?.record.archived === true,
      10_000,
      'old session archived',
    );
    const old = api.store.getSession(oldId)!;
    assert.equal(old.connected, false, 'the old session is closed');
    assert.equal(
      old.transcript.some((t) => t.kind === 'message' && t.role === 'user'),
      false,
      '/clear was never sent to the old session',
    );

    assert.equal(next.record.cwd, workspace);
    assert.equal(next.record.titleOverride, 'Clear me');
    assert.equal(next.record.group, 'Group A');
    await waitFor(
      () =>
        api.store.getSession(next.id)?.configOptions.find((o) => o.id === 'model')?.currentValue ===
        'sonnet',
      10_000,
      'model copied',
    );
    await waitFor(
      () =>
        api.store
          .getSession(next.id)
          ?.transcript.some(
            (t) => t.kind === 'message' && t.role === 'user' && t.text === 'now fix the tests',
          ) === true,
      10_000,
      'first prompt sent',
    );
    await waitFor(() => api.chat.rendered(next.id) !== undefined, 10_000, 'chat opened');
  });

  test('prompts sent during the replacement follow the first prompt; the chat tab shows the new session', async () => {
    const oldId = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(oldId);
    await waitFor(() => api.chat.rendered(oldId)?.composerEnabled === true, 10_000, 'composer');
    const before = new Set(api.store.topLevel().map((s) => s.id));
    const clearing = api.sessions.submit(oldId, '/clear first');
    // Typed while the new session starts: waits, then goes to the new session after its first prompt.
    await api.sessions.submit(oldId, 'second');
    await api.sessions.submit(oldId, '/clear twice');
    await clearing;
    const fresh = api.store.topLevel().filter((s) => !before.has(s.id));
    assert.equal(fresh.length, 1, 'one replacement, the second /clear ignored');
    const next = fresh[0]!;
    const userTexts = () =>
      api.store
        .getSession(next.id)
        ?.transcript.filter((t) => t.kind === 'message' && t.role === 'user')
        .map((t) => (t.kind === 'message' ? t.text : '')) ?? [];
    await waitFor(() => userTexts().length === 2, 15_000, 'both prompts sent');
    assert.deepEqual(userTexts(), ['first', 'second']);
    const old = api.store.getSession(oldId)!;
    assert.equal(
      old.transcript.some((t) => t.kind === 'message' && t.role === 'user'),
      false,
      'nothing reached the old session',
    );
    assert.equal(old.restoredDraft, undefined, 'nothing handed back to the old composer');
    await waitFor(() => api.chat.isOpen(next.id), 10_000, 'new tab');
    assert.equal(api.chat.isOpen(oldId), false, "the old session's tab was replaced");
  });

  test('/reset alone: replaced, no prompt sent', async () => {
    const oldId = (await api.sessions.startSession(HARNESS, workspace)).id;
    const before = new Set(api.store.topLevel().map((s) => s.id));
    await api.sessions.submit(oldId, '/reset');
    await waitFor(
      () => api.store.getSession(oldId)?.record.archived === true,
      15_000,
      'old session archived',
    );
    const next = api.store.topLevel().find((s) => !before.has(s.id));
    assert.ok(next, 'a replacement session');
    api.store.flush();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(api.store.getSession(next.id)?.transcript.length, 0, 'no first prompt');
  });
});
