import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Chat view, hidden plans and hidden tool calls (integration, #122, #231)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const items = () => rendered()?.items ?? [];

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('chat-plan-split');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-plan-split',
          displayName: 'Mock plan split',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-plan-split'), 5000, 'plan-split harness');
    sessionId = (await api.sessions.startSession('mock-plan-split', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('chat.showToolCalls', undefined, vscode.ConfigurationTarget.Global);
    await config().update('chat.showPlans', undefined, vscode.ConfigurationTarget.Global);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('hidden plans and hidden tool calls hide independently (#122, #231)', async () => {
    api.chat.testInput(sessionId, 'read, plan, search');
    api.chat.testClick(sessionId, '.send');
    await waitFor(
      () => items().filter((i) => i.kind === 'tool').length === 2,
      10_000,
      'both tool calls',
    );
    assert.deepEqual(
      items()
        .filter((i) => i.kind === 'tool' || i.kind === 'plan')
        .map((i) => i.kind),
      ['tool', 'plan', 'tool'],
      'the plan arrives between the tool calls',
    );
    const shown = (kind: string) =>
      items()
        .filter((i) => i.kind === kind)
        .every((i) => i.hidden === false);
    const hidden = (kind: string) =>
      items()
        .filter((i) => i.kind === kind)
        .every((i) => i.hidden === true);

    await config().update('chat.showToolCalls', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => hidden('tool'), 5000, 'tool calls hidden');
    assert.ok(shown('plan'), 'the plan stays');

    await config().update('chat.showPlans', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => hidden('plan'), 5000, 'plans hidden');
    assert.ok(hidden('tool'));

    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => shown('tool'), 5000, 'tool calls shown');
    assert.ok(hidden('plan'), 'the plan stays hidden');
  });
});
