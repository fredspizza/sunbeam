/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { FINDING_FORMAT_INTRO } from '../../src/prompts/variables';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const HARNESS = 'mock-prompts';
const BUILTIN_NAMES = [
  'Code review',
  'Debug',
  'Deep research',
  'Grill me',
  'Init',
  'Learn',
  'Recap',
  'Review branch',
  'Review branch committee',
  'Review commit',
  'Review file',
  'Review project',
  'Review uncommitted changes',
  'Security review',
  'Simplify',
  'Ultra review',
  'Verify',
];

/**
 * #131: the Prompt Library — `//` in the composer (Enter sends, Tab inserts, variables asked for), the toolbar
 * button, the editor (new prompt with a harness override, name clash, edit and reset a built-in), the view
 * (required prompts stay, Delete with confirmation) and repository prompts in `.sunbeam/prompts/`.
 */
suite('Prompt Library (integration, #131)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const popup = () => rendered()?.suggestions;
  const userPrompts = () =>
    api.store
      .getSession(sessionId)!
      .transcript.flatMap((t) => (t.kind === 'message' && t.role === 'user' ? [t.text] : []));
  const idle = (count: number) =>
    waitFor(
      () => userPrompts().length >= count && api.store.getSession(sessionId)!.state === 'idle',
      10_000,
      `${count} prompt(s) answered`,
    );

  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `input "${text}"`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    // #184: start from an empty user library, whatever earlier suites left behind.
    await api.promptLibrary.clearUserLibrary();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const launch = mockLaunch('review-plain');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock prompts',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
    sessionId = (await api.sessions.startSession(HARNESS, workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(path.join(workspace, '.sunbeam'), { recursive: true, force: true });
    await api.promptLibrary.reloadWorkspace();
  });

  setup(() => {
    prompter.reset();
  });

  test('`//` at the start lists the library; anywhere else it does not', async () => {
    await type('//');
    await waitFor(() => popup()?.kind === 'prompt', 5000, 'prompt list');
    assert.deepEqual(popup()!.items, BUILTIN_NAMES);
    // The first row, whatever the pointer rests on (#355).
    assert.equal(popup()!.selected, 0);
    assert.match(popup()!.details, /Review the current changes for correctness bugs/);
    assert.match(popup()!.details, /From: Built-in/);
    await type('  //rev');
    await waitFor(() => popup()?.highlighted[0] === 'Rev', 5000, 'after spaces');
    for (const name of BUILTIN_NAMES.filter((n) => n.startsWith('Review')))
      assert.ok(popup()!.items.includes(name), name);
    await type('//file');
    // A name match ranks first; Init (#223) matches by its description ("instructions file").
    await waitFor(() => popup()?.items[0] === 'Review file', 5000, 'by name');
    assert.deepEqual(popup()!.highlighted, ['file', '']);
    await type('see //file');
    await waitFor(() => popup() === undefined, 5000, 'no list after other text');
    await type('//zzz');
    await waitFor(() => popup()?.empty === 'No matching prompts', 5000, 'empty row');
  });

  test('the toolbar button opens the list', async () => {
    await type('');
    const button = rendered()?.composer?.tools.find((b) => b.action === 'prompt-library');
    assert.deepEqual([button?.icon, button?.title], ['book', 'Prompt library (//)']);
    api.chat.testClick(sessionId, '[data-action="prompt-library"]');
    await waitFor(() => popup()?.kind === 'prompt', 5000, 'list from the button');
    assert.equal(rendered()?.input, '//');
  });

  test('Enter sends the prompt; Tab puts its text into the input', async () => {
    await type('//project');
    await waitFor(() => popup()?.items[0] === 'Review project', 5000, 'match');
    api.chat.testKey(sessionId, 'Enter');
    await idle(1);
    assert.ok(userPrompts()[0]?.startsWith('Review this project as a whole'), userPrompts()[0]);
    assert.ok(userPrompts()[0]?.includes(FINDING_FORMAT_INTRO), '{{findings}} expanded');
    await waitFor(() => rendered()?.input === '', 5000, 'input emptied');

    await type('//uncommitted');
    await waitFor(() => popup()?.items[0] === 'Review uncommitted changes', 5000, 'match');
    api.chat.testKey(sessionId, 'Tab');
    await waitFor(
      () => (rendered()?.input ?? '').startsWith('Review the uncommitted changes'),
      5000,
      'inserted',
    );
    assert.equal(popup(), undefined, 'the list stays closed');
    assert.equal(userPrompts().length, 1, 'not sent');
    await type('');
  });

  test('a missing variable is asked for; a cancel leaves the typed text and reopens the list', async () => {
    const before = userPrompts().length;
    // The workspace is not a git repository: only "Enter a SHA…" is offered.
    prompter.pickWith = (items) => items.find((i) => i.value === 'enter-sha');
    prompter.inputValue = 'abcdef12';
    await type('//review commit');
    await waitFor(() => popup()?.items[0] === 'Review commit', 5000, 'match');
    api.chat.testKey(sessionId, 'Enter');
    await idle(before + 1);
    assert.ok(userPrompts()[before]?.startsWith('Review commit `abcdef12`'), userPrompts()[before]);
    await waitFor(() => rendered()?.input === '', 5000, 'input emptied once sent');

    prompter.reset();
    await type('//review commit');
    await waitFor(() => popup()?.items[0] === 'Review commit', 5000, 'match');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => prompter.picks.length === 1, 5000, 'commit asked for');
    // The list opens again, so a second Enter picks the prompt instead of sending `//commit`.
    await waitFor(() => popup()?.items[0] === 'Review commit', 5000, 'list open again');
    assert.equal(rendered()?.input, '//review commit', 'typed text left');
    assert.equal(userPrompts().length, before + 1, 'nothing sent');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => prompter.picks.length === 2, 5000, 'asked again, not sent');
    await waitFor(
      () => popup()?.items[0] === 'Review commit',
      5000,
      'list open after a second cancel',
    );
    assert.equal(userPrompts().length, before + 1, 'still nothing sent');
    await type('');
  });

  test('the editor adds a prompt with a harness override; the session uses the override', async () => {
    api.promptLibraryEditors.open();
    await waitFor(() => api.promptLibraryEditors.rendered() !== undefined, 10_000, 'editor');
    assert.equal(api.promptLibraryEditors.rendered()!.targetShown, true, 'User or Repository');
    assert.deepEqual(api.promptLibraryEditors.rendered()!.untitledButtons, []);
    api.promptLibraryEditors.test(undefined, { type: 'testField', field: 'name', value: 'Greet' });
    api.promptLibraryEditors.test(undefined, {
      type: 'testBody',
      tab: 'default',
      text: 'Say hello.',
    });
    api.promptLibraryEditors.test(undefined, { type: 'testAddOverride', harnessId: HARNESS });
    api.promptLibraryEditors.test(undefined, {
      type: 'testBody',
      tab: HARNESS,
      text: 'Hello from the override.',
    });
    await waitFor(
      () => api.promptLibraryEditors.rendered()?.tabs.join() === 'Default,Mock prompts',
      5000,
      'override tab',
    );
    api.promptLibraryEditors.test(undefined, {
      type: 'testClick',
      selector: '[data-action="save"]',
    });
    await waitFor(() => !api.promptLibraryEditors.isOpen(), 5000, 'closed after Save');
    const greet = api.promptLibrary.current().prompts.find((p) => p.name === 'Greet')!;
    assert.equal(greet.source, 'user');
    assert.deepEqual(greet.overrides, { [HARNESS]: 'Hello from the override.' });

    const before = userPrompts().length;
    await type('//greet');
    await waitFor(() => popup()?.items[0] === 'Greet', 5000, 'new prompt in the list');
    assert.match(popup()!.details, /Say hello\./, 'the body stands in for the description');
    api.chat.testKey(sessionId, 'Enter');
    await idle(before + 1);
    assert.equal(userPrompts()[before], 'Hello from the override.');
  });

  test('a name already used is refused', async () => {
    api.promptLibraryEditors.open();
    await waitFor(() => api.promptLibraryEditors.rendered() !== undefined, 10_000, 'editor');
    api.promptLibraryEditors.test(undefined, {
      type: 'testField',
      field: 'name',
      value: 'review BRANCH',
    });
    api.promptLibraryEditors.test(undefined, { type: 'testBody', tab: 'default', text: 'x' });
    api.promptLibraryEditors.test(undefined, {
      type: 'testClick',
      selector: '[data-action="save"]',
    });
    await waitFor(
      () => (api.promptLibraryEditors.rendered()?.error ?? '').includes('already exists'),
      5000,
      'error shown',
    );
    api.promptLibraryEditors.test(undefined, {
      type: 'testClick',
      selector: '[data-action="cancel"]',
    });
    await waitFor(() => !api.promptLibraryEditors.isOpen(), 5000, 'closed after Cancel');
  });

  test('Enter during IME composition in Name or Description does not save (#133)', async () => {
    const named = (name: string) =>
      api.promptLibrary.current().prompts.find((p) => p.name === name);
    try {
      api.promptLibraryEditors.open();
      await waitFor(() => api.promptLibraryEditors.rendered() !== undefined, 10_000, 'editor');
      api.promptLibraryEditors.test(undefined, { type: 'testBody', tab: 'default', text: 'x' });
      // A valid name first, so a Save would succeed (and close the editor).
      api.promptLibraryEditors.test(undefined, { type: 'testField', field: 'name', value: 'IME' });
      for (const field of ['name', 'description'] as const) {
        api.promptLibraryEditors.test(undefined, {
          type: 'testKey',
          field,
          key: 'Enter',
          isComposing: true,
        });
      }
      // Test messages run in order: once this field shows, both composing Enters were handled.
      api.promptLibraryEditors.test(undefined, {
        type: 'testField',
        field: 'description',
        value: 'marker',
      });
      await waitFor(
        () => api.promptLibraryEditors.rendered()?.description === 'marker',
        5000,
        'keys handled',
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(api.promptLibraryEditors.isOpen(), 'still open');
      assert.equal(named('IME'), undefined, 'nothing saved');

      api.promptLibraryEditors.test(undefined, {
        type: 'testKey',
        field: 'name',
        key: 'Enter',
        isComposing: false,
      });
      await waitFor(() => !api.promptLibraryEditors.isOpen(), 5000, 'saved by a plain Enter');
      await waitFor(() => named('IME') !== undefined, 5000, 'prompt saved');
    } finally {
      // #133 review: a failed step must not leave the editor or the prompt to later tests.
      if (api.promptLibraryEditors.isOpen())
        api.promptLibraryEditors.test(undefined, {
          type: 'testClick',
          selector: '[data-action="cancel"]',
        });
      const left = named('IME');
      if (left) await api.promptLibrary.delete(left.id);
    }
  });

  test('a built-in can be edited and reset to its default', async () => {
    const id = 'review-project';
    const shipped = api.promptLibrary.get(id)!.body;
    api.promptLibraryEditors.open(id);
    await waitFor(() => api.promptLibraryEditors.rendered(id) !== undefined, 10_000, 'editor');
    assert.deepEqual(api.promptLibraryEditors.rendered(id)!.reset, { disabled: true });
    api.promptLibraryEditors.test(id, { type: 'testBody', tab: 'default', text: 'Mine.' });
    api.promptLibraryEditors.test(id, { type: 'testClick', selector: '[data-action="save"]' });
    await waitFor(() => !api.promptLibraryEditors.isOpen(id), 5000, 'saved');
    assert.equal(api.promptLibrary.get(id)!.body, 'Mine.');
    assert.equal(api.promptLibrary.get(id)!.edited, true);

    api.promptLibraryEditors.open(id);
    await waitFor(
      () => api.promptLibraryEditors.rendered(id)?.reset?.disabled === false,
      10_000,
      'Reset enabled',
    );
    api.promptLibraryEditors.test(id, { type: 'testClick', selector: '[data-action="reset"]' });
    await waitFor(() => api.promptLibrary.get(id)?.edited === false, 5000, 'reset');
    assert.equal(api.promptLibrary.get(id)!.body, shipped);
    assert.equal(prompter.confirms.length, 1, 'asked first');
    await waitFor(
      () => api.promptLibraryEditors.rendered(id)?.body === shipped,
      5000,
      'editor shows the default',
    );
    api.promptLibraryEditors.test(id, { type: 'testClick', selector: '[data-action="cancel"]' });
  });

  test('the view: required prompts cannot be deleted; others after confirmation', async () => {
    const rows = api.promptLibraryPanel.elements().map((e) => e.row);
    const branch = rows.find((r) => r.id === 'review-branch')!;
    assert.equal(branch.icon, 'lock');
    assert.match(branch.description, /required/);
    assert.ok(!branch.contextValue.includes('deletable'));
    await vscode.commands.executeCommand('sunbeam.prompts.delete', 'review-branch');
    assert.ok(api.promptLibrary.get('review-branch'), 'still there');
    assert.equal(prompter.confirms.length, 0);

    const greet = api.promptLibrary.current().prompts.find((p) => p.name === 'Greet')!;
    prompter.confirmAnswer = false;
    await vscode.commands.executeCommand('sunbeam.prompts.delete', greet.id);
    assert.ok(api.promptLibrary.get(greet.id), 'kept when not confirmed');
    prompter.confirmAnswer = true;
    await vscode.commands.executeCommand('sunbeam.prompts.delete', greet.id);
    assert.equal(api.promptLibrary.get(greet.id), undefined);
    assert.equal(prompter.confirms.length, 2);
  });

  test('the view is grouped by source by default; the toggle switches to a list and is remembered (#146)', async () => {
    const panel = api.promptLibraryPanel;
    assert.equal(panel.grouped, true);
    const labels = () =>
      panel.roots().map((e) => ('group' in e ? `group:${e.group.label}` : e.row.label));
    assert.equal(labels()[0], 'group:Built-in');
    assert.ok(labels().every((l) => l.startsWith('group:')));
    const builtin = panel.roots()[0]!;
    const children = panel.getChildren(builtin);
    assert.ok(children.length > 0 && children.every((c) => !('group' in c)));
    assert.equal(panel.getTreeItem(builtin).id, 'group:builtin');

    await vscode.commands.executeCommand('sunbeam.prompts.showAsList');
    assert.equal(panel.grouped, false);
    assert.ok(labels().every((l) => !l.startsWith('group:')));
    assert.equal(api.workspaceState.get('sunbeam.prompts.grouped'), false);

    await vscode.commands.executeCommand('sunbeam.prompts.groupBySource');
    assert.equal(panel.grouped, true);
    assert.equal(api.workspaceState.get('sunbeam.prompts.grouped'), true);
  });

  test('repository prompts: added from .sunbeam/prompts, replacing a built-in by name', async () => {
    const dir = path.join(workspace, '.sunbeam', 'prompts');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'team-branch.md'),
      '---\nname: Review branch\ndescription: Our rules\n---\nUse the team checklist on {{branch}}.\n',
    );
    await fs.writeFile(path.join(dir, 'broken.md'), 'no front matter\n');
    await waitFor(
      () => api.promptLibrary.forBuiltin('review-branch')?.source === 'workspace',
      10_000,
      'repository prompt read',
    );
    const rows = api.promptLibraryPanel.elements().map((e) => e.row);
    assert.ok(rows.some((r) => r.id === 'review-branch' && r.icon === 'circle-slash'));
    assert.ok(
      rows.some((r) => r.contextValue === 'sunbeam.prompt.ignored' && r.icon === 'warning'),
    );
    assert.deepEqual(
      api.promptLibraryPanel
        .roots()
        .map((e) => ('group' in e ? e.group.label : ''))
        .slice(-2),
      ['Repository', 'Not used'],
    );
    await type('//branch');
    await waitFor(
      () => (popup()?.details ?? '').includes('Our rules'),
      5000,
      'repository prompt listed',
    );
    // Ultra review (#223) and the committee (#248) also mention the branch; the repository prompt replaced the
    // built-in's entry.
    assert.deepEqual(popup()!.items, ['Review branch', 'Review branch committee', 'Ultra review']);
    assert.match(popup()!.details, /Repository/);
    await type('');

    // Deleted: the built-in is back.
    await fs.rm(path.join(dir, 'team-branch.md'));
    await waitFor(
      () => api.promptLibrary.forBuiltin('review-branch')?.source === 'builtin',
      10_000,
      'built-in back',
    );
  });

  test('a user prompt hidden by a repository prompt needs a confirmation; removing the folder reloads (#133)', async () => {
    const dir = path.join(workspace, '.sunbeam', 'prompts');
    const teamPrompts = () =>
      api.promptLibrary
        .current()
        .prompts.filter((p) => p.source === 'user' && p.name.toLowerCase() === 'team prompt');
    const mine = () => teamPrompts().find((p) => p.name === 'team PROMPT');
    const editors = () => api.promptLibraryEditors;
    const click = (key: string | undefined, action: string) => {
      editors().test(key, { type: 'testClick', selector: `[data-action="${action}"]` });
    };
    let id: string | undefined;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'team.md'), '---\nname: Team prompt\n---\nOurs.\n');
      await fs.writeFile(
        path.join(dir, 'team-branch.md'),
        '---\nname: Review branch\n---\nTeam review of {{branch}}.\n',
      );
      await waitFor(
        () =>
          api.promptLibrary.forBuiltin('review-branch')?.source === 'workspace' &&
          api.promptLibrary.current().prompts.some((p) => p.name === 'Team prompt'),
        10_000,
        'repository prompts read',
      );

      editors().open();
      await waitFor(() => editors().rendered() !== undefined, 10_000, 'editor');
      // An error from an earlier Save goes away with the next one (#133 review).
      click(undefined, 'save');
      await waitFor(
        () => (editors().rendered()?.error ?? '').includes('Enter a name'),
        5000,
        'empty name refused',
      );
      editors().test(undefined, { type: 'testField', field: 'name', value: 'team PROMPT' });
      editors().test(undefined, { type: 'testBody', tab: 'default', text: 'Mine.' });
      prompter.confirmAnswer = false;
      click(undefined, 'save');
      await waitFor(() => prompter.confirms.length === 1, 5000, 'asked');
      assert.match(prompter.confirms[0]!.message, /repository prompt "Team prompt" replaces/);
      await waitFor(() => editors().rendered()?.error === '', 5000, 'old error cleared');
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(editors().isOpen(), 'kept open when not confirmed');
      assert.equal(mine(), undefined, 'not saved');

      // Another prompt takes the name while the user is asked: the Save checks again (#133 review).
      prompter.confirmWith = async () => {
        await api.promptLibrary.save(undefined, {
          name: 'Team prompt',
          description: '',
          body: 'Other.',
          overrides: {},
        });
        return true;
      };
      click(undefined, 'save');
      await waitFor(
        () => (editors().rendered()?.error ?? '').includes('already exists'),
        5000,
        'refused after the confirmation',
      );
      assert.ok(editors().isOpen());
      assert.equal(mine(), undefined, 'not saved');
      for (const p of teamPrompts()) await api.promptLibrary.delete(p.id);

      prompter.confirmWith = undefined;
      prompter.confirmAnswer = true;
      click(undefined, 'save');
      await waitFor(() => !editors().isOpen(), 5000, 'saved after confirmation');
      assert.equal(prompter.confirms.length, 3);
      await waitFor(() => mine()?.shadowedBy !== undefined, 5000, 'saved, hidden here');

      // Re-saving it under the same name asks nothing.
      id = mine()!.id;
      editors().open(id);
      await waitFor(() => editors().rendered(id) !== undefined, 10_000, 'editor');
      editors().test(id, { type: 'testBody', tab: 'default', text: 'Mine too.' });
      click(id, 'save');
      await waitFor(() => !editors().isOpen(id), 5000, 're-saved');
      assert.equal(prompter.confirms.length, 3, 'no new confirmation');

      // The whole folder goes (`rm -r`, a branch switch): the built-in and the user prompt are back.
      await fs.rm(dir, { recursive: true });
      await waitFor(
        () =>
          api.promptLibrary.forBuiltin('review-branch')?.source === 'builtin' &&
          mine()?.shadowedBy === undefined,
        10_000,
        'library reloaded',
      );
    } finally {
      // #133 review: a failed step must not leave the repository prompts or the user prompt to later tests.
      prompter.confirmWith = undefined;
      if (editors().isOpen()) click(undefined, 'cancel');
      if (id !== undefined && editors().isOpen(id)) click(id, 'cancel');
      for (const p of teamPrompts()) await api.promptLibrary.delete(p.id);
      await fs.rm(dir, { recursive: true, force: true });
      await api.promptLibrary.reloadWorkspace();
    }
  });

  test('overlapping saves and deletes are all kept (#184)', async () => {
    // VS Code's globalState can lose a write that overlaps the echo of an earlier one; a deleted prompt came back.
    const library = api.promptLibrary;
    const content = (name: string) => ({ name, description: '', body: name, overrides: {} });
    const back: number[] = [];
    for (let i = 0; i < 40; i++) {
      const victim = await library.save(undefined, content(`Victim ${i}`));
      const other = library.save(undefined, content(`Other ${i}`));
      await new Promise((resolve) => setTimeout(resolve, i % 4));
      await library.delete(victim);
      const otherId = await other;
      await new Promise((resolve) => setTimeout(resolve, 10));
      library.refresh(); // Recomputes from the stored library.
      if (library.get(victim)) back.push(i);
      assert.ok(library.get(otherId), `"Other ${i}" kept`);
    }
    await library.clearUserLibrary();
    assert.deepEqual(back, [], 'deleted prompts that came back');
  });

  test('a picked prompt is sent as resolved, even when it starts with a slash command (#223 review)', async () => {
    const id = await api.promptLibrary.save(undefined, {
      name: 'Literal debug',
      description: '',
      body: '/debug exactly as written',
      overrides: {},
    });
    try {
      const before = userPrompts().length;
      await type('//literal debug');
      await waitFor(() => popup()?.items[0] === 'Literal debug', 5000, 'match');
      api.chat.testKey(sessionId, 'Enter');
      await idle(before + 1);
      assert.equal(userPrompts()[before], '/debug exactly as written');
    } finally {
      await api.promptLibrary.delete(id);
    }
  });
});
