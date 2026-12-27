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
const ONE_PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/**
 * #180: the composer's Reset button. For any agent a new session takes this one's place (the #178 replacement):
 * same harness, folder, title and settings; no prompt sent; a running turn is stopped; queued prompts and the
 * composer's draft move to the new session; the tab shows the new session.
 */
suite('Chat: Reset session button (integration, #180)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = (id: string) => api.chat.rendered(id);
  const harness = (id: string, scenario: string) => {
    const launch = mockLaunch(scenario);
    return { id, displayName: id, command: launch.command, args: launch.args, env: launch.env };
  };

  async function open(harnessId: string, presetId?: string): Promise<string> {
    const id = (
      await api.sessions.startSession(
        harnessId,
        workspace,
        [],
        undefined,
        presetId ? { presetId } : {},
      )
    ).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    return id;
  }

  /** Clicks Reset in `oldId`'s tab and waits for the session that takes its place. */
  async function reset(oldId: string): Promise<string> {
    const before = new Set(api.store.topLevel().map((s) => s.id));
    api.chat.testClick(oldId, '[data-action="reset-session"]');
    await waitFor(
      () => api.store.getSession(oldId)?.record.archived === true,
      15_000,
      'old session archived',
    );
    const fresh = api.store.topLevel().filter((s) => !before.has(s.id));
    assert.equal(fresh.length, 1, 'one new session');
    return fresh[0]!.id;
  }

  const userTexts = (id: string) =>
    api.store
      .getSession(id)
      ?.transcript.flatMap((t) => (t.kind === 'message' && t.role === 'user' ? [t.text] : [])) ??
    [];

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setPrompter(prompter);
    api.setInteractionBroker(undefined);
    await config().update(
      'harnesses',
      [
        {
          ...harness('mock-reset', 'chat-settings'),
          presets: [
            {
              id: 'warm',
              label: 'Warm',
              startupCommands: [{ text: 'warm up', rerunOnReconnect: false }],
            },
          ],
        },
        harness('mock-reset-busy', 'images-busy'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () => !!api.registry.get('mock-reset') && !!api.registry.get('mock-reset-busy'),
      5000,
      'harnesses',
    );
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('idle: replaced with the same title and settings; nothing sent; the draft moves to the new tab', async () => {
    const oldId = await open('mock-reset');
    api.sessions.rename(oldId, 'Reset me');
    await api.sessions.setConfig(oldId, 'model', 'sonnet');
    api.chat.testInput(oldId, 'keep me');
    await waitFor(() => rendered(oldId)?.input === 'keep me', 10_000, 'typed');

    const newId = await reset(oldId);
    const next = api.store.getSession(newId)!;
    assert.equal(next.record.harnessId, 'mock-reset');
    assert.equal(next.record.cwd, workspace);
    assert.equal(next.record.titleOverride, 'Reset me');
    await waitFor(
      () =>
        api.store.getSession(newId)?.configOptions.find((o) => o.id === 'model')?.currentValue ===
        'sonnet',
      10_000,
      'model copied',
    );
    assert.equal(api.store.getSession(oldId)?.connected, false, 'old session closed');
    await waitFor(() => rendered(newId)?.input === 'keep me', 10_000, 'draft in the new composer');
    assert.equal(api.chat.isOpen(oldId), false, 'the old tab shows the new session');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(userTexts(newId), [], 'no prompt sent');
    assert.deepEqual(userTexts(oldId), [], 'nothing sent to the old session either');
  });

  test('startup commands of the preset are not sent again', async () => {
    const oldId = await open('mock-reset', 'warm');
    await api.sessions.runStartup(oldId);
    await waitFor(() => userTexts(oldId).includes('warm up'), 10_000, 'startup command sent');
    const newId = await reset(oldId);
    assert.equal(api.store.getSession(newId)?.record.startPresetId, 'warm', 'preset kept');
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(userTexts(newId), [], 'no startup command, no prompt');
  });

  test('busy: the turn is stopped; queued prompts and attached images move to the new session', async () => {
    const oldId = await open('mock-reset-busy');
    api.chat.testInput(oldId, 'start');
    await waitFor(() => rendered(oldId)?.input === 'start', 10_000, 'typed');
    api.chat.testKey(oldId, 'Enter');
    await waitFor(() => api.store.get(oldId)?.state === 'running', 10_000, 'turn running');
    await api.sessions.submit(oldId, 'queued next');
    assert.equal(api.store.getSession(oldId)?.queuedPrompts.length, 1);
    api.chat.testPaste(oldId, [{ name: 'image.png', mimeType: 'image/png', data: ONE_PIXEL }]);
    await waitFor(() => rendered(oldId)?.images?.thumbnails === 1, 10_000, 'image chip');

    // Cancel and close each ask the turn to stop; the agent's answer to the cancel may not arrive before the close.
    const stops: string[] = [];
    const listener = api.sessions.onDidRequestStop((id) => stops.push(id));
    let newId: string;
    try {
      newId = await reset(oldId);
    } finally {
      listener.dispose();
    }
    const old = api.store.getSession(oldId)!;
    assert.equal(old.connected, false);
    assert.equal(old.restoredDraft, undefined, 'the queue was not handed back to the old composer');
    assert.deepEqual(
      stops,
      [oldId, oldId],
      'the running turn was cancelled, then the session closed',
    );
    await waitFor(() => userTexts(newId).includes('queued next'), 10_000, 'queued prompt sent');
    await waitFor(
      () => rendered(newId)?.images?.thumbnails === 1,
      10_000,
      'image in the new composer',
    );
  });
});
