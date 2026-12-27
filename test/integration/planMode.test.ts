/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type InfoElement } from '../../src/views/InfoTreeProvider';
import { ScriptedBroker, waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

interface Row {
  label: string;
  description: string;
  icon?: string | undefined;
  children: Row[];
}

/** #31: a plan-mode plan shows in Session Info while it awaits approval (mock of Claude Agent ACP 0.115.1). */
suite('Session Info, proposed plan in plan mode (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  const broker = new ScriptedBroker();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const provider = () => api.infoPanel.provider;

  async function rows(element?: InfoElement): Promise<Row[]> {
    const out: Row[] = [];
    for (const child of await provider().getChildren(element)) {
      const item = await provider().getTreeItem(child);
      out.push({
        label: typeof item.label === 'string' ? item.label : (item.label?.label ?? ''),
        description: typeof item.description === 'string' ? item.description : '',
        icon: item.iconPath instanceof vscode.ThemeIcon ? item.iconPath.id : undefined,
        children: await rows(child),
      });
    }
    return out;
  }
  const planRows = async () =>
    ((await rows()).find((r) => r.label === 'Plan')?.children ?? []).map((r) => [
      r.label,
      r.description,
      r.icon,
    ]);

  async function settle(): Promise<void> {
    api.store.flush();
    await api.store.settled();
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    broker.permissionAnswer = 'wait';
    api.setInteractionBroker(broker);
    const launch = mockLaunch('plan-mode');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-plan-mode',
          displayName: 'Mock plan mode',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-plan-mode'), 5000, 'plan-mode harness');
    sessionId = (await api.sessions.startSession('mock-plan-mode', workspace)).id;
    await api.sessionsPanel.select(sessionId);
    await waitFor(() => api.selection.sessionId === sessionId, 3000, 'session selected');
  });

  suiteTeardown(async () => {
    api.setInteractionBroker(undefined);
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('the plan awaiting approval shows as a proposed plan; approval replaces it with the agent plan', async () => {
    const turn = api.sessions.prompt(sessionId, 'plan a refactor');
    await waitFor(() => broker.permissions.length === 1, 10_000, '"Ready to code?" request');
    await settle();
    assert.equal(api.store.get(sessionId)?.state, 'requires_action');
    assert.deepEqual(await planRows(), [['Proposed plan', 'awaiting approval', 'question']]);

    // It opens like a markdown plan, as a read-only document.
    await vscode.commands.executeCommand('sunbeam.info.openPlan', sessionId, 'proposed:exit-plan');
    const planDoc = () =>
      vscode.workspace.textDocuments.find(
        (d) =>
          d.uri.scheme === 'sunbeam-plan' &&
          decodeURIComponent(d.uri.path).includes('proposed:exit-plan'),
      );
    await waitFor(() => planDoc() !== undefined, 5000, 'proposed plan document');
    assert.match(planDoc()!.getText(), /# Refactor plan[\s\S]*Split the module/);

    broker.answerWaiting('default');
    await turn;
    await settle();
    // The approved plan's document, and next to it the ACP checklist with live statuses (#49).
    const plan = (await rows()).find((r) => r.label === 'Plan')?.children ?? [];
    const flat = (r: Row) => [r.label, r.description, r.icon];
    assert.deepEqual(
      plan.map(flat),
      [
        ['Refactor plan', '', 'markdown'],
        ['Checklist', '1/2 done', 'checklist'],
      ],
      'the approved plan the agent published, and its checklist',
    );
    assert.deepEqual(plan[0]?.children.map(flat), [['Plan document', '', 'markdown']]);
    assert.deepEqual(plan[1]?.children.map(flat), [
      ['Split the module', 'high', 'pass-filled'],
      ['Add tests', 'medium', 'loading~spin'],
    ]);
    assert.match(
      (api.store.get(sessionId)?.plans.get('plan-mode') as { content?: string }).content ?? '',
      /Split the module/,
    );
  });
});
