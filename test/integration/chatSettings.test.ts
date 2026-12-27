/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { settingsRows } from '../support/infoTree';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

/**
 * #37: Model, Thought Level and Mode in the chat header. A change made in the chat, or reported by the agent,
 * shows in both the chat header and the Session Info Settings rows (#203).
 */
suite('Chat header settings (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  /** Session Info's Model and Mode rows, as `Name: value` (#98: the effort is part of the Model row; #203). */
  const panelRows = async () => {
    api.store.flush();
    return (await settingsRows(api.infoPanel.provider, sessionId))
      .map((r) => r.item.accessibilityInformation?.label ?? '')
      .filter((label) => /^(Model|Mode): /.test(label));
  };
  /** The chat header's `Model`, `Thought Level`, `Mode` as Session Info shows them. */
  const asPanel = (chat: string[]) => {
    const value = (name: string) =>
      chat.find((c) => c.startsWith(`${name}: `))?.slice(name.length + 2);
    return [`Model: ${value('Model')} (${value('Thought Level')})`, `Mode: ${value('Mode')}`];
  };
  const chatSettings = () => rendered()?.settings.join(' | ') ?? '';

  async function both(expected: string[], what: string): Promise<void> {
    await waitFor(() => chatSettings() === expected.join(' | '), 10_000, `chat: ${what}`);
    assert.deepEqual(await panelRows(), asPanel(expected), `Session Info: ${what}`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setPrompter(prompter);
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('chat-settings');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-chat-settings',
          displayName: 'Mock chat settings',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-chat-settings'), 5000, 'settings harness');
    sessionId = (await api.sessions.startSession('mock-chat-settings', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('the header shows the values in use, like Session Info', async () => {
    await both(['Model: Opus 5.5', 'Thought Level: High', 'Mode: Ask'], 'initial values');
  });

  test('a change made in the chat header updates both views', async () => {
    prompter.pickWith = (items) => items.find((i) => i.label === 'Low');
    api.chat.testClick(sessionId, '[data-setting="Thought Level"]');
    await both(['Model: Opus 5.5', 'Thought Level: Low', 'Mode: Ask'], 'effort set in the chat');
    const shown = prompter.picks.at(-1)!;
    assert.deepEqual(
      shown.map((i) => i.label),
      ['High', 'Low'],
      "the Sessions panel's QuickPick",
    );
  });

  test('a change the agent reports during a turn updates both views', async () => {
    api.chat.testInput(sessionId, 'switch');
    api.chat.testClick(sessionId, '.send');
    await both(['Model: Sonnet', 'Thought Level: Low', 'Mode: Plan'], 'config_option_update');
  });

  test("the header's context bar shows the usage the agent reported", async () => {
    // The turn above reported 50k of 200k.
    await waitFor(() => rendered()?.usage?.text.startsWith('50k / 200k') === true, 10_000, 'usage');
    const usage = rendered()!.usage!;
    assert.ok(Math.abs(usage.fillPercent - 25) < 2, `fill at 25%, got ${usage.fillPercent}`);
    // The fill was once the track's color under the track's opacity, so the bar looked the same at every usage.
    assert.notEqual(usage.fillColor, usage.trackColor, 'the fill stands out from the track');
  });

  test('read-only while disconnected', async () => {
    await api.sessions.close(sessionId);
    await waitFor(() => rendered()?.composerEnabled === false, 10_000, 'disconnected');
    const before = prompter.picks.length;
    api.chat.testClick(sessionId, '[data-setting="Model"]');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(prompter.picks.length, before, 'no QuickPick: the chips are plain text');
  });
});
