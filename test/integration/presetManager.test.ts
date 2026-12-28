/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type RenderedPresets } from '../../src/chat/webview/presetManagerProtocol';
import { ScriptedBroker, waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

interface RawPreset {
  id: string;
  label?: string;
  description?: string;
  configOptions?: Record<string, unknown>;
  mcpServers?: unknown;
}

/**
 * #237: Manage Presets — the Sessions panel menu entry, add / edit / delete a preset (settings from the harness
 * probe), the default, harness default and review designations, and what New Session and Run With… do with them.
 * #240: the master-detail layout — selection, unsaved changes, drag and drop, Start Session.
 */
suite('Manage Presets (integration, #237)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const manager = () => api.presetManager;
  const userPresets = (harness: string): RawPreset[] =>
    config()
      .inspect<{ id: string; presets?: RawPreset[] }[]>('harnesses')
      ?.globalValue?.find((h) => h.id === harness)?.presets ?? [];
  const until = async (check: (r: RenderedPresets) => boolean, what: string) => {
    await waitFor(
      () => {
        const r = manager().rendered();
        return !!r && check(r);
      },
      10_000,
      what,
    );
    return manager().rendered()!;
  };
  const click = (selector: string) => {
    manager().test({ type: 'testClick', selector });
  };
  const type = (selector: string, value: string) => {
    manager().test({ type: 'testInput', selector, value });
  };
  const row = (r: RenderedPresets, key: string) => r.rows.find((x) => x.key === key);
  const clearDesignations = async () => {
    for (const key of ['defaultPreset', 'harnessDefaultPresets', 'reviewPresets'])
      await config().update(key, undefined, vscode.ConfigurationTarget.Global);
  };

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    api.setInteractionBroker(new ScriptedBroker());
    const launch = mockLaunch('start-v1');
    const plain = mockLaunch('start-v1-plain');
    await clearDesignations();
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-presets',
          displayName: 'Mock Presets',
          command: launch.command,
          args: launch.args,
          env: launch.env,
          remoteControlCommand: '/remote-control',
          presets: [
            { id: 'keep', label: 'Keep', meta: { a: 1 }, extra: 'kept' },
            {
              id: 'rc',
              label: 'RC',
              startupCommands: [
                { text: '/remote-control laptop', rerunOnReconnect: false },
                'First line\nsecond line',
              ],
            },
          ],
        },
        {
          id: 'mock-other',
          displayName: 'Mock Other',
          command: plain.command,
          args: plain.args,
          env: plain.env,
        },
        {
          id: 'mock-off',
          displayName: 'Mock Off',
          enabled: false,
          command: plain.command,
          args: plain.args,
          env: plain.env,
          presets: [{ id: 'p', label: 'Off preset' }],
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => api.registry.get('mock-other') !== undefined, 5000, 'harnesses registered');
    await api.harnessProbes.sync(['mock-presets']);
    assert.ok(api.harnessProbes.get('mock-presets').result, 'probed');
  });

  suiteTeardown(async () => {
    manager().dispose();
    api.sessionsPanel.newSessionForms.dispose();
    await clearDesignations();
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  setup(() => {
    prompter.reset();
  });

  const E = (key: string) => `[data-form="${key}"]`;
  const select = (key: string) => {
    click(`.item[data-row="${key}"]`);
  };
  /** Selects a preset and waits for its editor (with the probe's settings when `fields`). */
  const open = async (key: string, fields = true) => {
    select(key);
    return until(
      (x) => x.editing === key && !x.dirty && (!fields || 'model' in x.fields),
      `editor of ${key}`,
    );
  };
  const refValue = (harness: string, preset?: string) => JSON.stringify([harness, preset ?? null]);

  test('the Sessions panel ... menu has Manage Presets right below Manage Harnesses', async () => {
    const pkg = vscode.extensions.getExtension(EXTENSION_ID)!.packageJSON as {
      contributes: { menus: Record<string, { command: string; group?: string; when?: string }[]> };
    };
    const title = pkg.contributes.menus['view/title'] ?? [];
    const entry = (command: string) => title.find((m) => m.command === command);
    assert.equal(entry('sunbeam.manageHarnesses')?.group, '4_harnesses@1');
    assert.equal(entry('sunbeam.managePresets')?.group, '4_harnesses@2');
    assert.equal(entry('sunbeam.managePresets')?.when, 'view == sunbeam.sessions');

    await vscode.commands.executeCommand('sunbeam.managePresets');
    const r = await until((x) => !!row(x, 'mock-presets/keep'), 'preset rows');
    assert.ok(manager().isOpen());
    // #240: one list in settings order, a subtitle for each preset; user presets can be dragged.
    assert.deepEqual(
      r.rows.filter((x) => x.key.startsWith('mock-presets/')).map((x) => x.key),
      ['mock-presets/keep', 'mock-presets/rc'],
    );
    assert.equal(row(r, 'mock-presets/keep')?.subtitle, 'Agent defaults');
    assert.equal(row(r, 'mock-presets/rc')?.subtitle, 'Remote Control · 1 command');
    assert.equal(row(r, 'mock-presets/keep')?.movable, true);
    assert.equal(r.editing, '', 'nothing selected yet');
    assert.deepEqual(r.untitledButtons, [], 'every button has a tooltip');

    // The filter narrows the list.
    type('input[name="filter"]', 'remote');
    const filtered = await until(
      (x) => x.rows.length === 1 && x.rows[0]?.key === 'mock-presets/rc',
      'filtered',
    );
    assert.equal(filtered.rows[0]?.movable, false, 'no dragging while filtered (#240 review)');
    type('input[name="filter"]', '');
    const all = await until((x) => x.rows.length === 3, 'filter cleared');
    assert.equal(row(all, 'mock-presets/rc')?.movable, true);
  });

  test('add a preset: settings from the probe, saved to the user list, stays selected', async () => {
    click('[data-harness="mock-presets"] button[data-action="add"]');
    await until((x) => x.editing === 'mock-presets/+new' && 'model' in x.fields, 'form fields');
    type(`${E('mock-presets/+new')} input[name="label"]`, 'Sonnet fast');
    type(`${E('mock-presets/+new')} select[name="setting-model"]`, 'sonnet');
    await until((x) => x.fields['model'] === 'sonnet' && x.dirty, 'model chosen');
    type(`${E('mock-presets/+new')} select[name="setting-fast"]`, 'true');
    await until((x) => x.fields['fast'] === 'true', 'fast chosen');
    click(`${E('mock-presets/+new')} button[data-action="save"]`);
    await waitFor(
      () => userPresets('mock-presets').some((p) => p.id === 'sonnet-fast'),
      10_000,
      'preset written',
    );
    const saved = userPresets('mock-presets').find((p) => p.id === 'sonnet-fast');
    assert.deepEqual(saved, {
      id: 'sonnet-fast',
      label: 'Sonnet fast',
      configOptions: { model: 'sonnet', fast: true },
    });
    const r = await until(
      (x) => x.editing === 'mock-presets/sonnet-fast' && !x.dirty,
      'the new preset is selected',
    );
    assert.match(row(r, 'mock-presets/sonnet-fast')?.subtitle ?? '', /sonnet/i);
    assert.equal(
      r.rows.filter((x) => x.key.startsWith('mock-presets/')).at(-1)?.key,
      'mock-presets/sonnet-fast',
      'added at the end',
    );
  });

  test('edit keeps the id, _meta and unknown keys; secret-looking commands are refused', async () => {
    await open('mock-presets/keep');
    type(`${E('mock-presets/keep')} input[name="label"]`, 'Kept');
    click(`${E('mock-presets/keep')} button[data-action="add-command"]`);
    type(
      `${E('mock-presets/keep')} .command-row textarea[name="command"]`,
      `/login ghp_${'a'.repeat(36)}`,
    );
    click(`${E('mock-presets/keep')} button[data-action="save"]`);
    await until((x) => x.error.includes('secret'), 'secret refused');
    assert.equal(userPresets('mock-presets').find((p) => p.id === 'keep')?.label, 'Keep');
    type(`${E('mock-presets/keep')} .command-row textarea[name="command"]`, '/hello');
    click(`${E('mock-presets/keep')} button[data-action="save"]`);
    await waitFor(
      () => userPresets('mock-presets').find((p) => p.id === 'keep')?.label === 'Kept',
      10_000,
      'edit written',
    );
    assert.deepEqual(
      userPresets('mock-presets').find((p) => p.id === 'keep'),
      { extra: 'kept', id: 'keep', label: 'Kept', meta: { a: 1 }, startupCommands: ['/hello'] },
      'nothing pinned that the user did not change',
    );
    const r = await until((x) => row(x, 'mock-presets/keep')?.label === 'Kept' && !x.dirty, 'row');
    assert.equal(r.error, '');
    assert.equal(r.editing, 'mock-presets/keep', 'still selected');
  });

  test('unsaved changes: switching asks Save / Discard / Cancel; Revert discards', async () => {
    await open('mock-presets/keep');
    type(`${E('mock-presets/keep')} input[name="description"]`, 'Draft');
    await until((x) => x.dirty, 'dirty');
    // Cancel: stays.
    prompter.chooseWith = () => undefined;
    select('mock-presets/rc');
    await waitFor(() => prompter.choices.length === 1, 5000, 'asked');
    assert.match(prompter.choices[0]!.message, /Save the changes to "Kept"/);
    await until((x) => x.editing === 'mock-presets/keep' && x.dirty, 'kept open');
    // Discard: switches, nothing written.
    prompter.chooseWith = () => 'Discard';
    select('mock-presets/rc');
    await until((x) => x.editing === 'mock-presets/rc' && !x.dirty, 'switched');
    assert.equal(userPresets('mock-presets').find((p) => p.id === 'keep')?.description, undefined);
    // Save: written, then switches.
    await open('mock-presets/keep');
    type(`${E('mock-presets/keep')} input[name="description"]`, 'Saved on leave');
    await until((x) => x.dirty, 'dirty again');
    prompter.chooseWith = () => 'Save';
    select('mock-presets/rc');
    await until((x) => x.editing === 'mock-presets/rc', 'switched after saving');
    assert.equal(
      userPresets('mock-presets').find((p) => p.id === 'keep')?.description,
      'Saved on leave',
    );
    // Revert.
    type(`${E('mock-presets/rc')} input[name="label"]`, 'Changed');
    await until((x) => x.dirty, 'dirty rc');
    click(`${E('mock-presets/rc')} button[data-action="revert"]`);
    const r = await until((x) => x.editing === 'mock-presets/rc' && !x.dirty, 'reverted');
    assert.equal(row(r, 'mock-presets/rc')?.label, 'RC');
  });

  test('drag and drop reorders user presets', async () => {
    manager().test({
      type: 'testDrag',
      from: '.item[data-row="mock-presets/sonnet-fast"]',
      to: '.item[data-row="mock-presets/keep"]',
      after: false,
    });
    await waitFor(
      () =>
        userPresets('mock-presets')
          .map((p) => p.id)
          .join() === 'sonnet-fast,keep,rc',
      10_000,
      'moved first',
    );
    manager().test({
      type: 'testDrag',
      from: '.item[data-row="mock-presets/sonnet-fast"]',
      to: '.item[data-row="mock-presets/rc"]',
      after: true,
    });
    await waitFor(
      () =>
        userPresets('mock-presets')
          .map((p) => p.id)
          .join() === 'keep,rc,sonnet-fast',
      10_000,
      'moved last',
    );
    const r = await until(
      (x) =>
        x.rows.filter((y) => y.key.startsWith('mock-presets/')).at(-1)?.key ===
        'mock-presets/sonnet-fast',
      'list follows',
    );
    assert.equal(r.error, '');
    // #240 review: dropped on the lower half of the row right above it, it stays where it is.
    manager().test({
      type: 'testDrag',
      from: '.item[data-row="mock-presets/sonnet-fast"]',
      to: '.item[data-row="mock-presets/rc"]',
      after: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(
      userPresets('mock-presets')
        .map((p) => p.id)
        .join(),
      'keep,rc,sonnet-fast',
      'not swapped',
    );
  });

  test('designations: written to the settings; New Session and Run With… follow them', async () => {
    await open('mock-presets/sonnet-fast');
    type(`${E('mock-presets/sonnet-fast')} input[name="use-default"]`, 'true');
    type(`${E('mock-presets/sonnet-fast')} input[name="use-review"]`, 'true');
    type(`select[name="harness-default"][data-harness="mock-presets"]`, 'keep');
    const r = await until(
      (x) =>
        !!row(x, 'mock-presets/sonnet-fast')?.isDefault &&
        !!row(x, 'mock-presets/keep')?.isHarnessDefault &&
        !!row(x, 'mock-presets/sonnet-fast')?.isReview,
      'marks',
    );
    assert.equal(r.defaultLabel, 'Mock Presets · Sonnet fast');
    assert.deepEqual(r.reviewLabels, ['Mock Presets · Sonnet fast']);
    assert.equal(r.dirty, false, 'designations are not form edits');
    assert.deepEqual(config().get('defaultPreset'), {
      harness: 'mock-presets',
      preset: 'sonnet-fast',
    });
    assert.deepEqual(config().get('harnessDefaultPresets'), { 'mock-presets': 'keep' });
    assert.deepEqual(config().get('reviewPresets'), [
      { harness: 'mock-presets', preset: 'sonnet-fast' },
    ]);

    // New Session opens with the default; choosing the harness again selects its default preset.
    const form = new FormDriver(api);
    let f = await form.open();
    assert.equal(f.fields.harness.value, 'mock-presets');
    assert.equal(f.fields.preset.value, 'sonnet-fast');
    await form.set('harness', 'mock-other');
    f = await form.set('harness', 'mock-presets');
    assert.equal(f.fields.preset.value, 'keep');
    api.sessionsPanel.newSessionForms.dispose();

    // One review preset: Run With… uses it without asking.
    const target = await api.temporaryRuns.pickTarget('no-session', 'Review', { review: true });
    assert.deepEqual(target, {
      harnessId: 'mock-presets',
      harnessName: 'Mock Presets',
      presetId: 'sonnet-fast',
      presetLabel: 'Sonnet fast',
    });
    assert.equal(prompter.picks.length, 0, 'not asked');
    // Two (one of them a harness with its defaults, added at the top): they are listed first.
    type('select[name="add-review"]', refValue('mock-other'));
    await until((x) => x.reviewLabels.length === 2, 'second review preset');
    await api.temporaryRuns.pickTarget('no-session', 'Review', { review: true });
    assert.deepEqual(
      prompter.picks[0]!.slice(0, 2).map((i) => i.description),
      ['review preset', 'review preset'],
    );
    // The default picker at the top writes the same setting.
    type('select[name="default-preset"]', refValue('mock-presets', 'keep'));
    await waitFor(
      () => config().get<{ preset?: string }>('defaultPreset')?.preset === 'keep',
      10_000,
      'default from the picker',
    );
    type('select[name="default-preset"]', refValue('mock-presets', 'sonnet-fast'));
    await until((x) => !!row(x, 'mock-presets/sonnet-fast')?.isDefault, 'default back');
  });

  test('Start Session opens New Session filled in with the preset', async () => {
    await open('mock-presets/rc', false);
    click(`${E('mock-presets/rc')} button[data-action="start-session"]`);
    const form = new FormDriver(api);
    const f = await form.until(
      (x) => x.fields.harness.value === 'mock-presets' && x.fields.preset.value === 'rc',
      'New Session filled in',
    );
    assert.equal(f.fields.harness.value, 'mock-presets');

    // #240 review: an open New Session form is replaced only when the user agrees.
    await form.set('harness', 'mock-other');
    prompter.confirmAnswer = false;
    click(`${E('mock-presets/rc')} button[data-action="start-session"]`);
    await waitFor(() => prompter.confirms.length === 1, 5000, 'asked');
    assert.match(prompter.confirms[0]!.message, /Replace the open New Session form/);
    assert.equal(form.rendered()?.fields.harness.value, 'mock-other', 'kept');
    prompter.confirmAnswer = true;
    click(`${E('mock-presets/rc')} button[data-action="start-session"]`);
    await form.until(
      (x) => x.fields.harness.value === 'mock-presets' && x.fields.preset.value === 'rc',
      'replaced',
    );
    api.sessionsPanel.newSessionForms.dispose();
  });

  test('a disabled harness: its presets cannot be designated (#240 review)', async () => {
    await open('mock-off/p', false);
    // The checkbox is disabled; a message sent anyway is refused by the host.
    type(`${E('mock-off/p')} input[name="use-default"]`, 'true');
    await until((x) => x.error.includes('disabled'), 'refused');
    assert.notDeepEqual(config().get('defaultPreset'), { harness: 'mock-off', preset: 'p' });
    type(`${E('mock-off/p')} input[name="use-review"]`, 'true');
    await waitFor(
      () => manager().rendered()?.error.includes('disabled') === true,
      5000,
      'review refused',
    );
    assert.ok(
      !(config().get<{ harness: string }[]>('reviewPresets') ?? []).some(
        (r) => r.harness === 'mock-off',
      ),
    );
  });

  test('unsaved changes survive closing the panel (#240 review)', async () => {
    await open('mock-presets/keep', false);
    type(`${E('mock-presets/keep')} input[name="description"]`, 'Draft');
    await waitFor(
      () => manager().pendingDraft()?.values.description === 'Draft',
      5000,
      'draft kept by the host',
    );
    manager().closePanel();
    await waitFor(() => !manager().isOpen(), 5000, 'closed');
    await vscode.commands.executeCommand('sunbeam.managePresets');
    const r = await until(
      (x) => x.editing === 'mock-presets/keep' && x.dirty && x.values?.description === 'Draft',
      'restored',
    );
    assert.equal(r.values?.label, 'Kept');
    click(`${E('mock-presets/keep')} button[data-action="revert"]`);
    await until((x) => !x.dirty, 'reverted');
    // Sent at once, not debounced: the host is up to date as soon as the panel shows the change.
    assert.equal(manager().pendingDraft(), undefined, 'draft dropped');

    // Closing right after an edit keeps it; closing right after Revert does not bring it back.
    type(`${E('mock-presets/keep')} input[name="description"]`, 'Quick');
    await until((x) => x.dirty, 'edited');
    manager().closePanel();
    await vscode.commands.executeCommand('sunbeam.managePresets');
    await until((x) => x.dirty && x.values?.description === 'Quick', 'restored at once');
    click(`${E('mock-presets/keep')} button[data-action="revert"]`);
    await until((x) => !x.dirty, 'reverted again');
    manager().closePanel();
    await vscode.commands.executeCommand('sunbeam.managePresets');
    const again = await until((x) => !!row(x, 'mock-presets/keep'), 'reopened');
    assert.equal(again.dirty, false, 'nothing restored');
  });

  test('Start Session checks the harness list New Session uses (#240 review)', async () => {
    await open('mock-presets/rc', false);
    const all =
      config().inspect<{ id: string; presets?: RawPreset[] }[]>('harnesses')!.globalValue!;
    const mine = all.find((h) => h.id === 'mock-presets')!;
    try {
      // A workspace list without the preset: refused with the reason, no form.
      await config().update(
        'harnesses',
        [{ ...mine, presets: (mine.presets ?? []).filter((p) => p.id !== 'rc') }],
        vscode.ConfigurationTarget.Workspace,
      );
      await waitFor(
        () => !api.registry.get('mock-presets')?.startPresets?.some((p) => p.id === 'rc'),
        5000,
        'shadowed',
      );
      await until((x) => x.shadowed, 'banner');
      click(`${E('mock-presets/rc')} button[data-action="start-session"]`);
      await until((x) => x.error.includes('has no preset'), 'refused');
      assert.equal(api.sessionsPanel.newSessionForms.isOpen, false);
      // A workspace version that differs: asked first.
      await config().update(
        'harnesses',
        [
          {
            ...mine,
            presets: (mine.presets ?? []).map((p) =>
              p.id === 'rc' ? { ...p, label: 'Workspace RC' } : p,
            ),
          },
        ],
        vscode.ConfigurationTarget.Workspace,
      );
      await waitFor(
        () =>
          api.registry
            .get('mock-presets')
            ?.startPresets?.some((p) => p.label === 'Workspace RC') === true,
        5000,
        'workspace version',
      );
      prompter.confirmAnswer = false;
      click(`${E('mock-presets/rc')} button[data-action="start-session"]`);
      await waitFor(() => prompter.confirms.length === 1, 5000, 'asked');
      assert.match(prompter.confirms[0]!.message, /this workspace's "Workspace RC"/);
      assert.equal(api.sessionsPanel.newSessionForms.isOpen, false);
    } finally {
      await config().update('harnesses', undefined, vscode.ConfigurationTarget.Workspace);
      await waitFor(() => api.registry.get('mock-other') !== undefined, 5000, 'user list back');
    }
  });

  test('delete asks first and clears the designations of the preset', async () => {
    await open('mock-presets/sonnet-fast', false);
    prompter.confirmAnswer = false;
    click(`${E('mock-presets/sonnet-fast')} button[data-action="delete"]`);
    await waitFor(() => prompter.confirms.length === 1, 5000, 'asked');
    assert.match(prompter.confirms[0]!.detail, /default preset and a review preset/);
    assert.ok(
      userPresets('mock-presets').some((p) => p.id === 'sonnet-fast'),
      'kept',
    );

    prompter.confirmAnswer = true;
    click(`${E('mock-presets/sonnet-fast')} button[data-action="delete"]`);
    await waitFor(
      () => !userPresets('mock-presets').some((p) => p.id === 'sonnet-fast'),
      10_000,
      'deleted',
    );
    // The designations are written after the preset (#355): the panel already hides the stale review entry then.
    await waitFor(
      () =>
        config().get('defaultPreset') === null &&
        JSON.stringify(config().get('reviewPresets')) ===
          JSON.stringify([{ harness: 'mock-other' }]),
      10_000,
      'designations cleared in the settings',
    );
    const r = await until(
      (x) =>
        !row(x, 'mock-presets/sonnet-fast') &&
        x.reviewLabels.length === 1 &&
        x.defaultLabel.startsWith('None'),
      'row gone, designations cleared',
    );
    assert.equal(r.editing, '', 'its editor closed');
    assert.equal(config().get('defaultPreset'), null, 'default cleared');
    assert.deepEqual(config().get('reviewPresets'), [{ harness: 'mock-other' }]);
    assert.deepEqual(config().get('harnessDefaultPresets'), { 'mock-presets': 'keep' }, 'kept');
    assert.match(r.defaultLabel, /^None/);
    // New Session: the most recently used harness again, with its default preset when it is that harness.
    const form = new FormDriver(api);
    const f = await form.open();
    assert.notEqual(f.fields.harness.value, '');
    api.sessionsPanel.newSessionForms.dispose();
  });

  test('review fixes: Remote Control in place, multi-line commands, edit conflicts, one save per double click, stale harness default, changed preset not deleted', async () => {
    type RawCommand = string | { text: string; rerunOnReconnect?: boolean };
    const commands = () =>
      (
        userPresets('mock-presets').find((p) => p.id === 'rc') as
          (RawPreset & { startupCommands?: RawCommand[] }) | undefined
      )?.startupCommands;
    const rc = E('mock-presets/rc');
    // An edit keeps `/remote-control laptop` and its re-run choice.
    await open('mock-presets/rc');
    type(`${rc} input[name="label"]`, 'RC laptop');
    click(`${rc} button[data-action="save"]`);
    await waitFor(
      () => userPresets('mock-presets').find((p) => p.id === 'rc')?.label === 'RC laptop',
      10_000,
      'renamed',
    );
    assert.deepEqual(
      commands(),
      ['/remote-control laptop', 'First line\nsecond line'],
      'Remote Control as written and where it was; line breaks kept',
    );
    // Clearing the box removes it.
    await until((x) => !x.dirty && row(x, 'mock-presets/rc')?.label === 'RC laptop', 'saved');
    type(`${rc} input[name="remoteControl"]`, 'false');
    click(`${rc} button[data-action="save"]`);
    await waitFor(() => commands()?.length === 1, 10_000, 'Remote Control removed');
    assert.deepEqual(commands(), ['First line\nsecond line']);

    // The preset changes elsewhere while it has unsaved changes here: Save refuses instead of overwriting it.
    await until(
      (x) => !x.dirty && row(x, 'mock-presets/rc')?.subtitle === '1 command',
      'saved again',
    );
    type(`${rc} input[name="label"]`, 'Mine');
    await until((x) => x.dirty, 'edited');
    const list =
      config().inspect<{ id: string; presets?: RawPreset[] }[]>('harnesses')!.globalValue!;
    await config().update(
      'harnesses',
      list.map((h) =>
        h.id === 'mock-presets'
          ? {
              ...h,
              presets: h.presets?.map((p) => (p.id === 'rc' ? { ...p, label: 'Elsewhere' } : p)),
            }
          : h,
      ),
      vscode.ConfigurationTarget.Global,
    );
    await until((x) => row(x, 'mock-presets/rc')?.label === 'Elsewhere' && x.dirty, 'edits kept');
    click(`${rc} button[data-action="save"]`);
    await until((x) => x.error.includes('changed elsewhere'), 'conflict refused');
    assert.equal(userPresets('mock-presets').find((p) => p.id === 'rc')?.label, 'Elsewhere');
    click(`${rc} button[data-action="revert"]`);
    await until((x) => !x.dirty, 'reverted');

    // A double click on Save saves one new preset.
    click('[data-harness="mock-other"] button[data-action="add"]');
    await until((x) => x.editing === 'mock-other/+new', 'new form');
    type(`${E('mock-other/+new')} input[name="label"]`, 'Twice');
    click(`${E('mock-other/+new')} button[data-action="save"]`);
    click(`${E('mock-other/+new')} button[data-action="save"]`);
    await waitFor(
      () => userPresets('mock-other').some((p) => p.label === 'Twice'),
      10_000,
      'saved',
    );
    await until(
      (x) => x.editing.startsWith('mock-other/twice') && !x.dirty,
      'selected after saving',
    );
    assert.equal(userPresets('mock-other').filter((p) => p.label === 'Twice').length, 1);

    // A harness default that points to a deleted preset: a warning that clears it.
    await config().update(
      'harnessDefaultPresets',
      { 'mock-presets': 'gone' },
      vscode.ConfigurationTarget.Global,
    );
    await until((x) => !x.rows.some((y) => y.isHarnessDefault), 'stale not marked');
    click('button[data-action="clear-stale"]');
    await waitFor(
      () =>
        config().get('harnessDefaultPresets') !== undefined &&
        JSON.stringify(config().get('harnessDefaultPresets')) === '{}',
      10_000,
      'stale default cleared',
    );

    // The preset changes elsewhere while Delete asks: nothing is deleted.
    await open('mock-presets/rc', false);
    prompter.confirm = async (message: string, detail: string) => {
      prompter.confirms.push({ message, detail });
      const list =
        config().inspect<{ id: string; presets?: RawPreset[] }[]>('harnesses')!.globalValue!;
      await config().update(
        'harnesses',
        list.map((h) =>
          h.id === 'mock-presets'
            ? {
                ...h,
                presets: h.presets?.map((p) => (p.id === 'rc' ? { ...p, label: 'Changed' } : p)),
              }
            : h,
        ),
        vscode.ConfigurationTarget.Global,
      );
      return true;
    };
    try {
      click(`${rc} button[data-action="delete"]`);
      const r = await until(
        (x) => x.error.includes('changed while you were confirming'),
        'refused',
      );
      assert.ok(r.error);
      assert.equal(userPresets('mock-presets').find((p) => p.id === 'rc')?.label, 'Changed');
    } finally {
      prompter.confirm = ScriptedPrompter.prototype.confirm.bind(prompter);
    }
  });

  test('a preset deleted elsewhere keeps the unsaved changes as a new preset (#240 review)', async () => {
    await open('mock-presets/rc', false);
    type(`${E('mock-presets/rc')} input[name="description"]`, 'Mine');
    await until((x) => x.dirty, 'edited');
    const list =
      config().inspect<{ id: string; presets?: RawPreset[] }[]>('harnesses')!.globalValue!;
    await config().update(
      'harnesses',
      list.map((h) =>
        h.id === 'mock-presets' ? { ...h, presets: h.presets?.filter((p) => p.id !== 'rc') } : h,
      ),
      vscode.ConfigurationTarget.Global,
    );
    await until(
      (x) =>
        !row(x, 'mock-presets/rc') &&
        x.editing === 'mock-presets/+new' &&
        x.dirty &&
        x.values?.description === 'Mine',
      'kept as a new preset',
    );
    click(`${E('mock-presets/+new')} button[data-action="save"]`);
    await waitFor(
      () => userPresets('mock-presets').some((p) => p.description === 'Mine'),
      10_000,
      'saved as new',
    );
    const saved = userPresets('mock-presets').find((p) => p.description === 'Mine')!;
    assert.equal(saved.label, 'Changed');
    await until((x) => x.editing === `mock-presets/${saved.id}` && !x.dirty, 'selected');

    // Discard drops them instead.
    await open(`mock-presets/${saved.id}`, false);
    type(`${E(`mock-presets/${saved.id}`)} input[name="description"]`, 'Again');
    await until((x) => x.dirty, 'edited again');
    const now =
      config().inspect<{ id: string; presets?: RawPreset[] }[]>('harnesses')!.globalValue!;
    await config().update(
      'harnesses',
      now.map((h) =>
        h.id === 'mock-presets'
          ? { ...h, presets: h.presets?.filter((p) => p.id !== saved.id) }
          : h,
      ),
      vscode.ConfigurationTarget.Global,
    );
    await until((x) => x.editing === 'mock-presets/+new' && x.dirty, 'kept again');
    click('button[data-action="discard"]');
    await until((x) => x.editing === '' && !x.dirty, 'discarded');
  });
  test('#159: MCP servers: a Custom list in the preset, Reset to the default set, New Session overrides it once', async () => {
    const json = (v: unknown) => JSON.stringify(v);
    await config().update(
      'mcpServers',
      {
        github: { url: 'https://gh.test/mcp' },
        docs: { url: 'https://docs.test/mcp', default: false },
      },
      vscode.ConfigurationTarget.Global,
    );
    // Only its own managed server: VS Code can bring back an older globalState value of an earlier suite (#184).
    for (const name of Object.keys(api.managedMcpServers.all()))
      await api.managedMcpServers.remove(name);
    await api.managedMcpServers.set('figma', { url: 'https://figma.test/mcp' });
    let sessionId: string | undefined;
    try {
      // Its own preset: earlier tests rename and delete the others.
      const list =
        config().inspect<{ id: string; presets?: RawPreset[] }[]>('harnesses')!.globalValue!;
      await config().update(
        'harnesses',
        list.map((h) =>
          h.id === 'mock-presets'
            ? { ...h, presets: [...(h.presets ?? []), { id: 'mcp', label: 'MCP' }] }
            : h,
        ),
        vscode.ConfigurationTarget.Global,
      );
      await vscode.commands.executeCommand('sunbeam.managePresets');
      await until((x) => x.rows.some((r) => r.key === 'mock-presets/mcp'), 'panel open');
      const r0 = await open('mock-presets/mcp', false);
      assert.equal(r0.values?.mcpServers, null, 'Default until chosen');
      manager().test({ type: 'testMcp', value: ['docs', 'figma'] });
      await until(
        (x) => x.dirty && json(x.values?.mcpServers) === json(['docs', 'figma']),
        'Custom',
      );
      manager().test({ type: 'testMcpReset' });
      await until(
        (x) => json(x.values?.mcpServers) === json(['figma', 'github']),
        'Reset: the default set as it is now (user and managed; docs is opt-in)',
      );
      manager().test({ type: 'testMcp', value: ['docs'] });
      await until((x) => json(x.values?.mcpServers) === json(['docs']), 'docs only');
      click(`${E('mock-presets/mcp')} button[data-action="save"]`);
      await waitFor(
        () =>
          json(userPresets('mock-presets').find((p) => p.id === 'mcp')?.mcpServers) ===
          json(['docs']),
        10_000,
        'the Custom list written as names',
      );
      assert.equal(
        json(
          Object.keys(config().inspect<Record<string, unknown>>('mcpServers')?.globalValue ?? {}),
        ),
        json(['github', 'docs']),
        'the managed server is never written to settings',
      );

      await until((x) => !x.dirty, 'saved');
      click(`${E('mock-presets/mcp')} button[data-action="start-session"]`);
      const form = new FormDriver(api);
      await form.until(
        (x) =>
          x.fields.preset.value === 'mcp' && json(x.mcp) === json(['docs']) && !x.mcpOverridden,
        "New Session starts with the preset's list",
      );
      const forms = api.sessionsPanel.newSessionForms;
      forms.testMcp(null);
      await form.until((x) => x.mcp === null && x.mcpOverridden, 'Default for this session');
      forms.testMcpReset();
      await form.until(
        (x) => json(x.mcp) === json(['docs']) && !x.mcpOverridden,
        "Reset: the preset's list again",
      );
      forms.testMcp(['github']);
      await form.until((x) => json(x.mcp) === json(['github']) && x.mcpOverridden, 'override');
      sessionId = await form.create();
      assert.deepEqual(api.store.getSession(sessionId)?.record.startMcpServers, ['github']);
      assert.equal(
        json(userPresets('mock-presets').find((p) => p.id === 'mcp')?.mcpServers),
        json(['docs']),
        'the preset is not changed',
      );
    } finally {
      if (sessionId) await api.sessions.close(sessionId).catch(() => undefined);
      await api.managedMcpServers.remove('figma');
      await config().update('mcpServers', undefined, vscode.ConfigurationTarget.Global);
    }
  });
});
