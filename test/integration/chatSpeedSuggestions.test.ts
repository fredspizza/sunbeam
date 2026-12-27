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
const HARNESS = 'mock-speed-suggestions';
const SUGGESTIONS = ['Run the tests', 'Review the diff'];

/**
 * #88: the Speed header button (a boolean flips with one click) and the Sessions row tag; follow-up prompt
 * suggestions as grey text in the empty composer (#291), on ACP v1 and v2, and nothing when `chat.promptSuggestions` is off.
 */
suite('Speed and prompt suggestions (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = (id: string) => api.chat.rendered(id);
  const rowDescription = (id: string) => {
    api.store.flush();
    const p = api.sessionsPanel.provider;
    return p.getTreeItem(p.sessionElement(id)).description;
  };

  async function start(): Promise<string> {
    const id = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    return id;
  }

  async function turn(id: string): Promise<void> {
    const before = api.store.getSession(id)?.transcript.length ?? 0;
    api.chat.testInput(id, 'go');
    api.chat.testClick(id, '.send');
    await waitFor(
      () => {
        const s = api.store.getSession(id);
        return !!s && s.transcript.length > before && s.state === 'idle' && !s.promptInFlight;
      },
      10_000,
      'turn ended',
    );
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setPrompter(prompter);
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('speed-suggestions');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock speed',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
  });

  teardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await config().update('chat.promptSuggestions', undefined, vscode.ConfigurationTarget.Global);
    await config().update('experimental.protocolV2', undefined, vscode.ConfigurationTarget.Global);
  });

  suiteTeardown(async () => {
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
  });

  test('Speed: a header button that flips a boolean in one click; the row shows Fast', async () => {
    const id = await start();
    await waitFor(
      () => rendered(id)?.settings.includes('Speed: Off') === true,
      10_000,
      'Speed in the header',
    );
    assert.doesNotMatch(String(rowDescription(id)), /Fast/, 'no tag while off');
    const picks = prompter.picks.length;
    api.chat.testClick(id, '[data-setting="Speed"]');
    await waitFor(
      () => rendered(id)?.settings.includes('Speed: On') === true,
      10_000,
      'flipped on',
    );
    assert.equal(prompter.picks.length, picks, 'no QuickPick for a boolean');
    assert.match(String(rowDescription(id)), / · Fast$/, 'the row tag');
  });

  for (const version of [1, 2] as const) {
    test(`suggestions (v${version}): grey text in the empty input, Tab takes it, Alt+] / Alt+[ cycle`, async () => {
      if (version === 2)
        await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
      const id = await start();
      assert.equal(api.store.getSession(id)?.protocolVersion, version);
      assert.equal(rendered(id)?.promptSuggestion, '', 'none before the first turn');
      await turn(id);
      const shows = (text: string, what: string) =>
        waitFor(() => rendered(id)?.promptSuggestion === text, 10_000, what);
      await shows(SUGGESTIONS[0]!, 'the first suggestion');
      assert.equal(rendered(id)?.input, '', 'grey text only: the input stays empty');
      // #291: Alt+] / Alt+[ (by key position) cycle, wrapping around.
      api.chat.testKey(id, ']', { alt: true, code: 'BracketRight' });
      await shows(SUGGESTIONS[1]!, 'the next one');
      api.chat.testKey(id, ']', { alt: true, code: 'BracketRight' });
      await shows(SUGGESTIONS[0]!, 'wraps around');
      api.chat.testKey(id, '[', { alt: true, code: 'BracketLeft' });
      await shows(SUGGESTIONS[1]!, 'the previous one');
      // Enter on the empty input sends nothing: only Tab takes it.
      const items = api.store.getSession(id)!.transcript.length;
      api.chat.testKey(id, 'Enter');
      api.chat.testKey(id, 'Tab');
      await waitFor(() => rendered(id)?.input === SUGGESTIONS[1], 10_000, 'Tab filled the input');
      assert.equal(rendered(id)?.inputCaret, SUGGESTIONS[1]!.length, 'the caret at the end');
      assert.equal(rendered(id)?.promptSuggestion, '', 'no grey text once the input has text');
      assert.equal(api.store.getSession(id)?.promptInFlight, false, 'not sent');
      assert.equal(api.store.getSession(id)?.transcript.length, items, 'Enter sent nothing');
      // Emptied again, it shows again (still current); typing replaces it.
      api.chat.testInput(id, '');
      await shows(SUGGESTIONS[1]!, 'back when emptied');
      api.chat.testInput(id, 'x');
      await shows('', 'typing replaces it');
      // Sending answers them: hidden at once (also through the attachments reset that follows Send), and the
      // agent's next list shows again, from its first, even when it is the same (#88 review). The scenario's turn
      // starts with a 500 ms sleep, so the snapshot that cleared the input is read before the next list can
      // replace it (#272). The store's seq only labels a failure: it moves before the snapshot shows the new list,
      // so asserting on it would fail a valid snapshot after a host stall.
      const seq = api.store.getSession(id)!.promptSuggestionsSeq;
      api.chat.testClick(id, '.send');
      await waitFor(() => rendered(id)?.input === '', 10_000, 'sent');
      assert.equal(
        rendered(id)?.promptSuggestion,
        '',
        `hidden after Send (store seq ${api.store.getSession(id)?.promptSuggestionsSeq} vs ${seq} at Send)`,
      );
      await waitFor(
        () =>
          (api.store.getSession(id)?.promptSuggestionsSeq ?? 0) > (seq ?? 0) &&
          rendered(id)?.promptSuggestion === SUGGESTIONS[0],
        10_000,
        'the next list shows',
      );
    });
  }

  test('suggestions off: not advertised, so the agent sends none', async () => {
    await config().update('chat.promptSuggestions', false, vscode.ConfigurationTarget.Global);
    const id = await start();
    await turn(id);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(api.store.getSession(id)?.promptSuggestions, undefined, 'nothing received');
    assert.equal(rendered(id)?.promptSuggestion, '');
  });
});
