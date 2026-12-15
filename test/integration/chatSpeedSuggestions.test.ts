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
 * suggestions as chips above the composer, on ACP v1 and v2, and nothing when `chat.promptSuggestions` is off.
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
    test(`suggestions (v${version}): chips after a turn, a click fills the input, hidden while typing`, async () => {
      if (version === 2)
        await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
      const id = await start();
      assert.equal(api.store.getSession(id)?.protocolVersion, version);
      assert.deepEqual(rendered(id)?.promptSuggestions, [], 'none before the first turn');
      await turn(id);
      await waitFor(
        () => rendered(id)?.promptSuggestions.join('|') === SUGGESTIONS.join('|'),
        10_000,
        'chips',
      );
      api.chat.testClick(id, '.prompt-suggestion:nth-child(2)');
      await waitFor(() => rendered(id)?.input === 'Review the diff', 10_000, 'filled');
      assert.deepEqual(rendered(id)?.promptSuggestions, [], 'hidden once the input has text');
      assert.equal(api.store.getSession(id)?.promptInFlight, false, 'not sent');
      // Sending answers them: hidden at once (also through the attachments reset that follows Send), and the
      // agent's next list shows again even when it is the same (#88 review).
      const turns = api.store.getSession(id)!.promptSuggestionsSeq;
      api.chat.testClick(id, '.send');
      await waitFor(() => rendered(id)?.input === '', 10_000, 'sent');
      assert.deepEqual(rendered(id)?.promptSuggestions, [], 'hidden after Send');
      await waitFor(
        () =>
          (api.store.getSession(id)?.promptSuggestionsSeq ?? 0) > (turns ?? 0) &&
          rendered(id)?.promptSuggestions.join('|') === SUGGESTIONS.join('|'),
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
    assert.deepEqual(rendered(id)?.promptSuggestions, []);
  });
});
