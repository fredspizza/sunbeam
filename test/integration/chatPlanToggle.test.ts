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

suite('Chat view, hidden plans and tool call lines (integration, #122, #233)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const items = () => rendered()?.items ?? [];
  const groupTexts = () => (rendered()?.toolGroups ?? []).map((g) => g.text);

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

  test("a hidden plan card does not split a run's tool call line (#122, #233)", async () => {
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

    // Tool calls shown (the default, #233): one line per run.
    await waitFor(() => groupTexts().length === 2, 5000, 'plans shown: the plan ends the run');
    assert.deepEqual(groupTexts(), ['1 tool call', '1 tool call']);

    await config().update('chat.showPlans', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => groupTexts().length === 1, 5000, 'plans hidden: one run across the plan');
    assert.deepEqual(groupTexts(), ['2 tool calls']);
    assert.ok(
      items().every((i) => i.kind !== 'plan' || i.hidden === true),
      'the plan card is hidden',
    );

    // Expanded, the run shows both cards; the plan between them stays hidden.
    api.chat.testClick(sessionId, '.tool-group');
    await waitFor(() => rendered()?.toolGroups[0]?.expanded === true, 5000, 'run expanded');
    assert.ok(items().every((i) => i.kind !== 'tool' || i.hidden === false));
    assert.ok(items().every((i) => i.kind !== 'plan' || i.hidden === true));

    await config().update('chat.showPlans', undefined, vscode.ConfigurationTarget.Global);
    await waitFor(() => groupTexts().length === 2, 5000, 'plans shown again: split again');

    // Tool calls hidden (#231): no lines, no cards; the plan stays.
    await config().update('chat.showToolCalls', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => groupTexts().length === 0, 5000, 'no lines');
    assert.ok(items().every((i) => i.kind !== 'tool' || i.hidden === true));
    assert.ok(items().every((i) => i.kind !== 'plan' || i.hidden === false));
  });
});
