/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { ScriptedBroker, waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Harness probes and New Session settings (#212, integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const created: string[] = [];

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(new ScriptedBroker());
    const launch = mockLaunch('probe-models');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-probe',
          displayName: 'Mock Probe',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
        { id: 'mock-missing', displayName: 'Mock Missing', command: '/nonexistent/agent-acp' },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-missing'), 5000, 'probe harnesses');
  });

  suiteTeardown(async () => {
    for (const id of created) {
      await api.sessions.close(id).catch(() => undefined);
      api.store.removeSession(id);
    }
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('the probe session never shows; the form offers Model / Effort / Mode per model and the session starts with them', async () => {
    const before = api.store.topLevel().length;
    await api.harnessProbes.sync(['mock-probe', 'mock-missing']);
    assert.equal(api.store.topLevel().length, before, 'no probe session in the Sessions panel');
    assert.ok(api.harnessProbes.get('mock-probe').result, 'probed');
    assert.ok(api.harnessProbes.get('mock-missing').error, 'a missing agent fails quietly');

    const form = new FormDriver(api);
    await form.open();
    await form.set('harness', 'mock-probe');
    let r = await form.until((f) => f.settings.length === 4, 'settings shown');
    assert.deepEqual(
      r.settings.map((s) => [s.label, s.value]),
      [
        ['Model', 'default'],
        ['Effort', 'high'],
        ['Mode', 'default'],
        ['Fast mode', 'false'],
      ],
    );
    assert.deepEqual(r.settings[1]?.choices, ['max', 'high', 'low']);
    assert.equal(r.settingsNote, '');

    await form.setting('model', 'sonnet');
    r = await form.until((f) => f.settings[1]?.choices.join() === 'high,low', 'Sonnet efforts');
    assert.equal(r.settings[1]?.value, 'low', "the model's own effort");
    r = await form.setting('model', 'haiku');
    assert.deepEqual(
      r.settings.map((s) => s.label),
      ['Model', 'Mode', 'Fast mode'],
      'Haiku has no effort',
    );
    await form.setting('model', 'sonnet');
    await form.setting('effort', 'high');
    await form.setting('mode', 'plan');
    await form.set('folder', vscode.workspace.workspaceFolders![0]!.uri.fsPath);
    const id = await form.create();
    created.push(id);
    const current = (option: string) =>
      api.store.getSession(id)?.configOptions.find((o) => o.id === option)?.currentValue;
    await waitFor(() => current('mode') === 'plan', 10_000, 'settings applied');
    assert.equal(current('model'), 'sonnet');
    assert.equal(current('effort'), 'high');
  });

  test('a harness without probe data: no settings, a note with Retry', async () => {
    const form = new FormDriver(api);
    await form.open();
    await form.set('harness', 'mock-missing');
    const r = await form.until((f) => f.settingsNote.startsWith('Settings unavailable'), 'note');
    assert.deepEqual(r.settings, []);
    let changes = 0;
    const sub = api.harnessProbes.onDidChange((id) => {
      if (id === 'mock-missing') changes++;
    });
    form.click('retryProbe');
    await waitFor(() => changes >= 2, 10_000, 'Retry probed again (started, finished)');
    sub.dispose();
    assert.ok(api.harnessProbes.get('mock-missing').error, 'still failing');
    form.click('cancel');
    await waitFor(() => !api.sessionsPanel.newSessionForms.isOpen, 5000, 'form closed');
  });
});
