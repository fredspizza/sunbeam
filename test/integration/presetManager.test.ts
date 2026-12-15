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
  configOptions?: Record<string, unknown>;
}

/**
 * #237: Manage Presets — the Sessions panel menu entry, add / edit / delete a preset (grouped by model, settings from
 * the harness probe), the default, harness default and review designations, and what New Session and Run With… do
 * with them.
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
    assert.equal(row(r, 'mock-presets/keep')?.group, 'Agent’s default model');
    assert.deepEqual(row(r, 'mock-presets/keep')?.actions, [
      'edit',
      'delete',
      'default',
      'harness-default',
      'review',
    ]);
    assert.ok(row(r, 'mock-other/'), 'the harness defaults row of a harness without presets');
    assert.deepEqual(r.untitledButtons, [], 'every button has a tooltip');
  });

  test('add a preset: settings from the probe, saved to the user list, grouped by its model', async () => {
    click('[data-harness="mock-presets"] button[data-action="add"]');
    await until((x) => x.editing === 'mock-presets/+new' && 'model' in x.fields, 'form fields');
    type('[data-form="mock-presets/+new"] input[name="label"]', 'Sonnet fast');
    type('[data-form="mock-presets/+new"] select[name="setting-model"]', 'sonnet');
    await until((x) => x.fields['model'] === 'sonnet', 'model chosen');
    type('[data-form="mock-presets/+new"] select[name="setting-fast"]', 'true');
    await until((x) => x.fields['fast'] === 'true', 'fast chosen');
    click('[data-form="mock-presets/+new"] button[data-action="save"]');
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
    const r = await until((x) => !!row(x, 'mock-presets/sonnet-fast') && !x.editing, 'row');
    assert.equal(row(r, 'mock-presets/sonnet-fast')?.group, 'Sonnet');
  });

  test('edit keeps the id, _meta and unknown keys; secret-looking commands are refused', async () => {
    click('[data-row="mock-presets/keep"] button[data-action="edit"]');
    await until((x) => x.editing === 'mock-presets/keep' && 'model' in x.fields, 'edit form');
    type('[data-form="mock-presets/keep"] input[name="label"]', 'Kept');
    click('[data-form="mock-presets/keep"] button[data-action="add-command"]');
    type(
      '[data-form="mock-presets/keep"] .command-row textarea[name="command"]',
      `/login ghp_${'a'.repeat(36)}`,
    );
    click('[data-form="mock-presets/keep"] button[data-action="save"]');
    await until((x) => x.error.includes('secret'), 'secret refused');
    assert.equal(userPresets('mock-presets').find((p) => p.id === 'keep')?.label, 'Keep');
    type('[data-form="mock-presets/keep"] .command-row textarea[name="command"]', '/hello');
    click('[data-form="mock-presets/keep"] button[data-action="save"]');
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
    const r = await until(
      (x) => row(x, 'mock-presets/keep')?.label === 'Kept' && !x.editing,
      'row',
    );
    assert.equal(r.error, '');
  });

  test('designations: written to the settings; New Session and Run With… follow them', async () => {
    click('[data-row="mock-presets/sonnet-fast"] button[data-action="default"]');
    click('[data-row="mock-presets/keep"] button[data-action="harness-default"]');
    click('[data-row="mock-presets/sonnet-fast"] button[data-action="review"]');
    const r = await until(
      (x) =>
        !!row(x, 'mock-presets/sonnet-fast')?.isDefault &&
        !!row(x, 'mock-presets/keep')?.isHarnessDefault &&
        !!row(x, 'mock-presets/sonnet-fast')?.isReview,
      'marks',
    );
    assert.equal(r.defaultLabel, 'Mock Presets · Sonnet fast');
    assert.deepEqual(r.reviewLabels, ['Mock Presets · Sonnet fast']);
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
    // Two: they are listed first.
    click('[data-row="mock-other/"] button[data-action="review"]');
    await until((x) => x.reviewLabels.length === 2, 'second review preset');
    await api.temporaryRuns.pickTarget('no-session', 'Review', { review: true });
    assert.deepEqual(
      prompter.picks[0]!.slice(0, 2).map((i) => i.description),
      ['review preset', 'review preset'],
    );
  });

  test('delete asks first and clears the designations of the preset', async () => {
    prompter.confirmAnswer = false;
    click('[data-row="mock-presets/sonnet-fast"] button[data-action="delete"]');
    await waitFor(() => prompter.confirms.length === 1, 5000, 'asked');
    assert.match(prompter.confirms[0]!.detail, /default preset and a review preset/);
    assert.ok(
      userPresets('mock-presets').some((p) => p.id === 'sonnet-fast'),
      'kept',
    );

    prompter.confirmAnswer = true;
    click('[data-row="mock-presets/sonnet-fast"] button[data-action="delete"]');
    await waitFor(
      () => !userPresets('mock-presets').some((p) => p.id === 'sonnet-fast'),
      10_000,
      'deleted',
    );
    const r = await until(
      (x) => !row(x, 'mock-presets/sonnet-fast') && x.reviewLabels.length === 1,
      'row gone, designations cleared',
    );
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
    // An edit keeps `/remote-control laptop` and its re-run choice.
    click('[data-row="mock-presets/rc"] button[data-action="edit"]');
    await until((x) => x.editing === 'mock-presets/rc' && 'model' in x.fields, 'edit form');
    type('[data-form="mock-presets/rc"] input[name="label"]', 'RC laptop');
    click('[data-form="mock-presets/rc"] button[data-action="save"]');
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
    await until((x) => !x.editing, 'form closed');
    click('[data-row="mock-presets/rc"] button[data-action="edit"]');
    await until((x) => x.editing === 'mock-presets/rc', 'edit form again');
    type('[data-form="mock-presets/rc"] input[name="remoteControl"]', 'false');
    click('[data-form="mock-presets/rc"] button[data-action="save"]');
    await waitFor(() => commands()?.length === 1, 10_000, 'Remote Control removed');
    assert.deepEqual(commands(), ['First line\nsecond line']);

    // The preset changes elsewhere while its form is open: Save refuses instead of overwriting it.
    await until((x) => !x.editing, 'form closed after the second save');
    click('[data-row="mock-presets/rc"] button[data-action="edit"]');
    await until((x) => x.editing === 'mock-presets/rc', 'edit form, third time');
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
    type('[data-form="mock-presets/rc"] input[name="label"]', 'Mine');
    click('[data-form="mock-presets/rc"] button[data-action="save"]');
    await until((x) => x.error.includes('changed elsewhere'), 'conflict refused');
    assert.equal(userPresets('mock-presets').find((p) => p.id === 'rc')?.label, 'Elsewhere');
    click('[data-form="mock-presets/rc"] button[data-action="cancel-edit"]');
    await until((x) => !x.editing, 'cancelled');

    // A double click on Save saves one new preset.
    click('[data-harness="mock-other"] button[data-action="add"]');
    await until((x) => x.editing === 'mock-other/+new', 'new form');
    type('[data-form="mock-other/+new"] input[name="label"]', 'Twice');
    click('[data-form="mock-other/+new"] button[data-action="save"]');
    click('[data-form="mock-other/+new"] button[data-action="save"]');
    await waitFor(
      () => userPresets('mock-other').some((p) => p.label === 'Twice'),
      10_000,
      'saved',
    );
    await until((x) => !x.editing, 'form closed after saving');
    assert.equal(userPresets('mock-other').filter((p) => p.label === 'Twice').length, 1);

    // A harness default that points to a deleted preset: the defaults row is not marked, so it can be chosen.
    await config().update(
      'harnessDefaultPresets',
      { 'mock-presets': 'gone' },
      vscode.ConfigurationTarget.Global,
    );
    await until((x) => row(x, 'mock-presets/')?.isHarnessDefault === false, 'stale not marked');
    click('[data-row="mock-presets/"] button[data-action="harness-default"]');
    await waitFor(
      () =>
        config().get('harnessDefaultPresets') !== undefined &&
        JSON.stringify(config().get('harnessDefaultPresets')) === '{}',
      10_000,
      'stale default cleared',
    );

    // The preset changes elsewhere while Delete asks: nothing is deleted.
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
      click('[data-row="mock-presets/rc"] button[data-action="delete"]');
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
});
