/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { DEFAULTS_PRESET } from '../../src/views/newSessionPresentation';
import { ScriptedBroker, waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Session start options (#28, integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const ids: string[] = [];

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    api.setInteractionBroker(new ScriptedBroker());
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const launch = mockLaunch('start-v1');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-start',
          displayName: 'Mock Start',
          command: launch.command,
          args: launch.args,
          env: launch.env,
          startOptions: { configOptions: { fast: true } },
          // #222: the Remote Control checkbox.
          remoteControlCommand: '/remote-control',
          presets: [
            {
              id: 'rc',
              label: 'Remote',
              configOptions: { model: 'sonnet' },
              meta: { claudeCode: { options: { settings: { remoteControlAtStartup: true } } } },
              startupCommands: [{ text: '/remote-control', rerunOnReconnect: true }],
            },
          ],
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () => api.registry.get('mock-start')?.startPresets?.length === 1,
      5000,
      'harness with a preset',
    );
  });

  suiteTeardown(async () => {
    for (const id of ids) {
      if (api.store.getSession(id)?.connected) await api.sessions.close(id);
      api.store.removeSession(id);
    }
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('New Session → Start Options preset: config options, startup command, then the initial prompt', async () => {
    const form = new FormDriver(api);
    await form.open();
    const rendered = await form.set('harness', 'mock-start');
    assert.equal(rendered.fields.preset.visible, true, 'start options for a harness with presets');
    assert.deepEqual(rendered.fields.preset.choices, [DEFAULTS_PRESET, 'rc'], 'defaults first');
    await form.set('preset', 'rc');
    await form.set('folder', workspace);
    await form.set('prompt', 'after start');
    const created = api.store.getSession(await form.create());
    assert.ok(created, 'a session was created');
    ids.push(created.id);

    assert.equal(created.record.startPresetId, 'rc');
    assert.equal(created.record.startRemoteControl, true, 'the preset ticked the checkbox');
    const value = (id: string) =>
      api.store.getSession(created.id)?.configOptions.find((o) => o.id === id)?.currentValue;
    assert.equal(value('model'), 'sonnet', 'preset option');
    assert.equal(value('fast'), true, 'harness default');
    await waitFor(
      () => {
        const users = (api.store.get(created.id)?.transcript ?? []).flatMap((t) =>
          t.kind === 'message' && t.role === 'user' ? [t.text] : [],
        );
        return users.join('|') === '/remote-control|after start';
      },
      10_000,
      'startup command, then the initial prompt',
    );
  });

  test('#222 Save as Start Option: pins the settings and Remote Control; the form then starts with it', async () => {
    await api.harnessProbes.sync(['mock-start']);
    assert.ok(api.harnessProbes.get('mock-start').result, 'probed');
    const userPresets = () => {
      const list =
        config().inspect<{ id: string; presets?: Record<string, unknown>[] }[]>(
          'harnesses',
        )?.globalValue;
      return list?.find((h) => h.id === 'mock-start')?.presets ?? [];
    };
    const form = new FormDriver(api);
    await form.open();
    await form.set('harness', 'mock-start');
    let r = await form.until(
      (f) => f.settings.length > 0 && f.canSaveStartOption,
      'settings and the save button',
    );
    assert.equal(r.fields.remoteControl.visible, true);
    assert.equal(r.fields.remoteControl.value, 'false', 'the defaults have no Remote Control');
    await form.set('remoteControl', 'true');
    const pinned = Object.fromEntries(r.settings.map((x) => [x.configId, x.value]));

    prompter.reset();
    // While the name is asked, the harness list changes elsewhere (Manage Harnesses, an agent, another window):
    // saving keeps that change (review of #222).
    const input = prompter.input.bind(prompter);
    prompter.input = async () => {
      const list = config().inspect<unknown[]>('harnesses')?.globalValue ?? [];
      await config().update(
        'harnesses',
        [...list, { id: 'mock-meanwhile', command: 'none' }],
        vscode.ConfigurationTarget.Global,
      );
      return 'Saved RC';
    };
    form.click('saveStartOption');
    r = await form.until((f) => f.fields.preset.value === 'saved-rc', 'the saved option chosen');
    prompter.input = input;
    assert.ok(
      config()
        .inspect<{ id: string }[]>('harnesses')
        ?.globalValue?.some((h) => h.id === 'mock-meanwhile'),
      'the change made meanwhile is kept',
    );
    const saved = userPresets().find((p) => p['id'] === 'saved-rc');
    assert.ok(saved, 'written to User settings');
    assert.equal(saved['label'], 'Saved RC');
    const options = saved['configOptions'] as Record<string, unknown>;
    for (const [id, value] of Object.entries(pinned))
      assert.equal(String(options[id]), value, `${id} pinned`);
    assert.deepEqual(saved['startupCommands'], [
      { text: '/remote-control', rerunOnReconnect: true },
    ]);
    assert.equal(r.fields.remoteControl.value, 'true', 'from the saved option');

    // Update it: Remote Control off.
    await form.set('remoteControl', 'false');
    prompter.reset();
    prompter.pickWith = (items) => items.find((i) => i.value === 'update');
    form.click('saveStartOption');
    await waitFor(
      () => userPresets().find((p) => p['id'] === 'saved-rc')?.['startupCommands'] === undefined,
      10_000,
      'the start option updated',
    );
    assert.equal(prompter.picks.length, 1, 'asked: update or save as new');
    assert.equal(
      userPresets().filter((p) => p['id'] === 'saved-rc').length,
      1,
      'replaced, not added',
    );

    await form.set('folder', workspace);
    await form.set('prompt', 'hi');
    const created = api.store.getSession(await form.create());
    assert.ok(created);
    ids.push(created.id);
    assert.equal(created.record.startPresetId, 'saved-rc');
    assert.equal(created.record.startRemoteControl, false);
    await waitFor(
      () =>
        (api.store.get(created.id)?.transcript ?? [])
          .flatMap((t) => (t.kind === 'message' && t.role === 'user' ? [t.text] : []))
          .join('|') === 'hi',
      10_000,
      'only the initial prompt',
    );
  });

  test('#222 review: a custom harness removed while the name is asked is not recreated without its launch', async () => {
    const launch = mockLaunch('start-v1');
    const entries = () => config().inspect<{ id: string }[]>('harnesses')?.globalValue ?? [];
    await config().update(
      'harnesses',
      [
        ...entries(),
        { id: 'mock-gone', command: launch.command, args: launch.args, env: launch.env },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-gone'), 5000, 'harness added');
    await api.harnessProbes.sync(['mock-start', 'mock-gone']);
    const form = new FormDriver(api);
    await form.open();
    await form.set('harness', 'mock-gone');
    await form.until((f) => f.canSaveStartOption, 'the save button');
    prompter.reset();
    const input = prompter.input.bind(prompter);
    prompter.input = async () => {
      await config().update(
        'harnesses',
        entries().filter((h) => h.id !== 'mock-gone'),
        vscode.ConfigurationTarget.Global,
      );
      return 'Gone';
    };
    form.click('saveStartOption');
    // The form follows the registry only after the save is handled (one message at a time).
    await form.until((f) => f.fields.harness.value !== 'mock-gone', 'the harness left the form');
    prompter.input = input;
    assert.ok(!entries().some((h) => h.id === 'mock-gone'), 'no entry with only an id and presets');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });
});
