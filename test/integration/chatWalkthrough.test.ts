/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';
const CARD = '[data-kind="walkthrough"]';

suite('Chat view, turn walkthrough (integration, #73)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const items = () => rendered()?.items ?? [];
  const walkthrough = () => items().find((i) => i.kind === 'walkthrough');
  const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;
  const walkthroughs = () => items().filter((i) => i.kind === 'walkthrough');
  const showWalkthroughs = () => config().get<boolean>('chat.showWalkthroughs');
  const buttons = () => rendered()?.buttons ?? [];

  async function click(selector: string): Promise<void> {
    await waitFor(() => rendered() !== undefined, 10_000, 'chat rendered');
    api.chat.testClick(sessionId, selector);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    // The file as the scripted edit left it.
    await fs.writeFile(path.join(workspace, 'walk.txt'), 'two\n');
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('walkthrough');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-walkthrough',
          displayName: 'Mock walkthrough',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-walkthrough'), 5000, 'walkthrough harness');
    sessionId = (await api.sessions.startSession('mock-walkthrough', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
    // Usage and the plan arrive right after session/new: the turn starts from them.
    await waitFor(() => api.store.get(sessionId)?.usage?.used === 40_000, 5000, 'usage');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('chat.showWalkthroughs', undefined, vscode.ConfigurationTarget.Global);
    await config().update('chat.showPlans', undefined, vscode.ConfigurationTarget.Global);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(path.join(workspace, 'walk.txt'), { force: true });
  });

  test('the turn ends with a walkthrough: files, commands, steps, cost and context', async () => {
    api.chat.testInput(sessionId, 'edit and check');
    await click('.send');
    await waitFor(() => !!walkthrough(), 10_000, 'walkthrough card');
    const card = walkthrough()!;
    assert.equal(card.expanded, true, 'short walkthroughs start open');
    assert.match(
      card.text,
      /Walkthrough · 1 file changed · 1 command \(1 failed\) · 1 step done · \+\$0\.12/,
    );
    assert.match(card.text, /Files changed\s*walk\.txt M/);
    // A v1 client terminal: its command line, not the tool title (#115).
    assert.match(card.text, /Commands\s*node -e 'process\.exit\(2\)' exit 2/);
    assert.match(card.text, /Steps completed\s*Edit walk\.txt/);
    assert.doesNotMatch(card.text, /Run the checks/, 'only steps completed in this turn');
    assert.match(card.text, /Cost \+\$0\.12 · Context 54k \/ 200k \(\+14k\)/);
    // Right after the turn's last item.
    const kinds = items().map((i) => i.kind);
    assert.equal(kinds.at(-1), 'walkthrough');
  });

  test('a changed file opens its diff; a command reveals its tool card', async () => {
    await click(`${CARD} [data-action="open-turn-file"]`);
    await waitFor(() => activeTab()?.input instanceof vscode.TabInputTextDiff, 5000, 'diff tab');
    // Merge-base when the workspace is a repository, else the agent's previous text.
    assert.match(
      activeTab()?.label ?? '',
      /^walk\.txt \((merge-base|agent's previous text) ↔ working tree\)$/,
    );
    const input = activeTab()?.input as vscode.TabInputTextDiff;
    assert.equal(input.modified.fsPath, path.join(workspace, 'walk.txt'));

    // The diff hid the chat, whose webview was destroyed: wait until the reopened one has rendered.
    api.chat.open(sessionId);
    await waitFor(
      () => items().some((i) => i.kind === 'tool' && i.text.includes('node')),
      10_000,
      'the reopened chat',
    );
    const tool = items().find((i) => i.kind === 'tool' && i.text.includes('node'));
    assert.ok(tool, 'the command tool card');
    await click(`${CARD} [data-action="reveal-tool"]`);
    await waitFor(
      () => rendered()?.scroll.highlighted?.id === tool.id,
      5000,
      'the tool card is highlighted',
    );
  });

  test('the header toggle hides every walkthrough, with no placeholder; Settings brings them back (#120)', async () => {
    assert.equal(showWalkthroughs(), true, 'default');
    assert.deepEqual(rendered()?.walkthroughToggle, {
      pressed: true,
      title: 'Hide walkthroughs',
      icon: 'sunbeam-walk',
    });
    const names = buttons().map((b) => b.name);
    assert.equal(
      names.indexOf('toggle-walkthroughs'),
      names.indexOf('toggle-tool-calls') + 1,
      'next to the tool-calls toggle',
    );
    assert.equal(walkthrough()?.hidden, false);
    const before = items().map((i) => i.id);

    await click('[data-action="toggle-walkthroughs"]');
    await waitFor(() => showWalkthroughs() === false, 5000, 'setting turned off');
    await waitFor(() => walkthrough()?.hidden === true, 5000, 'walkthrough hidden');
    assert.deepEqual(rendered()?.walkthroughToggle, {
      pressed: false,
      title: 'Show walkthroughs',
      icon: 'sunbeam-walk-off',
    });
    assert.deepEqual(
      items().map((i) => i.id),
      before,
      'no placeholder item',
    );

    await config().update('chat.showWalkthroughs', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => walkthrough()?.hidden === false, 5000, 'shown again from Settings');
    assert.equal(rendered()?.walkthroughToggle?.pressed, true);
    assert.equal(walkthrough()?.expanded, false, 'shown again collapsed (#122)');
  });

  test('the Session Info "Last turn" row opens the walkthrough, also while walkthroughs are hidden (#114)', async () => {
    const card = walkthrough();
    assert.ok(card);
    assert.equal(card.expanded, false, 'left collapsed by the previous test');
    await vscode.commands.executeCommand('sunbeam.info.openLastTurn', sessionId);
    await waitFor(
      () => rendered()?.scroll.highlighted?.id === card.id && walkthrough()?.expanded === true,
      5000,
      'highlighted and opened',
    );

    await config().update('chat.showWalkthroughs', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => walkthrough()?.hidden === true, 5000, 'walkthroughs hidden');
    await vscode.commands.executeCommand('sunbeam.info.openLastTurn', sessionId);
    await waitFor(
      () =>
        walkthrough()?.hidden === false &&
        rendered()?.scroll.highlighted?.id === card.id &&
        rendered()?.scroll.highlighted?.inView === true,
      5000,
      'this walkthrough shown and in view while the others stay hidden',
    );

    // A change of the setting forgets it.
    // The revealed card looks the same either way: wait for the webview to have the setting.
    await config().update('chat.showWalkthroughs', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => rendered()?.walkthroughToggle?.pressed === true, 5000, 'shown');
    await config().update('chat.showWalkthroughs', false, vscode.ConfigurationTarget.Global);
    await waitFor(
      () => rendered()?.walkthroughToggle?.pressed === false && walkthrough()?.hidden === true,
      5000,
      'hidden again',
    );
    await config().update('chat.showWalkthroughs', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => walkthrough()?.hidden === false, 5000, 'shown for the next test');
  });

  test('buttons keep their element and tooltip while a turn streams; walkthroughs stay hidden (#120)', async () => {
    await click('[data-action="toggle-walkthroughs"]');
    await waitFor(() => walkthrough()?.hidden === true, 5000, 'hidden');
    const before = buttons();
    assert.ok(before.length >= 8, `${before.length} buttons`);
    for (const b of before) assert.notEqual(b.title.trim(), '', `${b.name} has a tooltip`);
    assert.deepEqual(rendered()?.untitledButtons, []);

    api.chat.testInput(sessionId, 'edit and check again');
    await click('.send');
    // The scripted turn reuses its tool call ids: it updates the cards and walkthrough rather than adding new ones.
    await waitFor(
      () => items().filter((i) => i.kind === 'user').length === 2,
      10_000,
      'second prompt shown',
    );
    await waitFor(() => api.store.get(sessionId)?.state === 'idle', 10_000, 'turn ended');
    // The store goes idle before the webview renders the turn's last item, its reply: wait for it, or the next
    // test's snapshot of the item ids misses it under a slow run (#353).
    await waitFor(
      () => {
        const list = items();
        return list
          .slice(list.findLastIndex((i) => i.kind === 'user') + 1)
          .some((i) => i.kind === 'agent');
      },
      10_000,
      'second reply shown',
    );
    assert.ok(walkthroughs().length > 0);
    assert.ok(
      walkthroughs().every((w) => w.hidden === true),
      'walkthroughs re-rendered by the turn stay hidden',
    );
    const serial = (list: typeof before) => list.map((b) => `${b.name}#${String(b.serial)}`);
    assert.deepEqual(serial(buttons()), serial(before), 'no button was recreated');
    assert.deepEqual(rendered()?.untitledButtons, []);
  });

  test('the plan toggle hides every plan card, Session Info keeps the plan; shown again collapsed (#122)', async () => {
    const plans = () => items().filter((i) => i.kind === 'plan');
    const showPlans = () => config().get<boolean>('chat.showPlans');
    assert.equal(showPlans(), true, 'default');
    assert.ok(plans().length > 0, 'the scenario has plan cards');
    assert.ok(
      plans().some((p) => p.expanded === true),
      'the latest plan starts open',
    );
    assert.deepEqual(rendered()?.planToggle, {
      pressed: true,
      title: 'Hide plans',
      icon: 'sunbeam-checklist',
    });
    const names = buttons().map((b) => b.name);
    assert.equal(
      names.indexOf('toggle-plans'),
      names.indexOf('toggle-walkthroughs') + 1,
      'next to the walkthrough toggle',
    );
    const before = items().map((i) => i.id);

    await click('[data-action="toggle-plans"]');
    await waitFor(() => showPlans() === false, 5000, 'setting turned off');
    await waitFor(() => plans().every((p) => p.hidden === true), 5000, 'plan cards hidden');
    assert.deepEqual(rendered()?.planToggle, {
      pressed: false,
      title: 'Show plans',
      icon: 'sunbeam-checklist-off',
    });
    assert.deepEqual(
      items().map((i) => i.id),
      before,
      'no placeholder item',
    );
    assert.ok(
      (api.store.get(sessionId)?.plans.size ?? 0) > 0,
      'the plan itself stays (Session Info)',
    );

    await click('[data-action="toggle-plans"]');
    await waitFor(() => plans().every((p) => p.hidden === false), 5000, 'shown again');
    assert.ok(
      plans().every((p) => p.expanded === false),
      'all plan cards collapsed when shown again',
    );
  });

  test('buttons show drawn tooltips: below in the header, above at the bottom, following the button (#125)', async () => {
    const tooltip = () => rendered()?.tooltip;
    // A window blur or a stray pointer event during the 500 ms delay drops a pending tooltip, as for a user (#276):
    // hover again. Hovering a button that is pending or shown changes nothing.
    const hover = async (selector: string, what: string) => {
      for (let attempt = 1; ; attempt++) {
        api.chat.testHover(sessionId, selector);
        try {
          await waitFor(() => tooltip() !== undefined, 2000, what);
          return;
        } catch (e) {
          if (attempt === 3) throw e;
        }
      }
    };
    const noNativeTitles = (when: string) => {
      assert.deepEqual(
        buttons()
          .filter((b) => b.nativeTitle)
          .map((b) => b.name),
        [],
        `no native title left to double the drawn tooltip (${when})`,
      );
    };
    assert.ok(buttons().length > 0);
    noNativeTitles('at rest');

    // An update sets titles in the same task as its report, before the observer moves them (#276): the report
    // still sees none, also with no tooltip shown to send a later one.
    await config().update('chat.showPlans', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => rendered()?.planToggle?.title === 'Show plans', 5000, 'plans hidden');
    noNativeTitles('after an update');
    await config().update('chat.showPlans', undefined, vscode.ConfigurationTarget.Global);
    await waitFor(() => rendered()?.planToggle?.title === 'Hide plans', 5000, 'plans shown');
    noNativeTitles('after another update');

    await hover('[data-action="toggle-plans"]', 'tooltip shown');
    assert.deepEqual(tooltip(), {
      text: 'Hide plans',
      anchor: 'toggle-plans',
      inView: true,
      below: true,
    });

    // An update keeps the button, so the tooltip stays and follows its text.
    await config().update('chat.showPlans', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => tooltip()?.text === 'Show plans', 5000, 'tooltip follows the button');
    assert.equal(tooltip()?.anchor, 'toggle-plans');
    await config().update('chat.showPlans', undefined, vscode.ConfigurationTarget.Global);
    await waitFor(() => tooltip()?.text === 'Hide plans', 5000, 'and back');

    // Escape hides it.
    api.chat.testKey(sessionId, 'Escape');
    await waitFor(() => tooltip() === undefined, 5000, 'hidden by Escape');

    // The composer's Send button sits at the bottom: the tooltip goes above it, inside the window.
    await hover('.send', 'send tooltip');
    assert.equal(tooltip()?.below, false, 'above the button near the bottom edge');
    assert.equal(tooltip()?.inView, true);
    assert.equal(tooltip()?.anchor, 'send');
    assert.equal(tooltip()?.text, buttons().find((b) => b.name === 'send')?.title);
    api.chat.testKey(sessionId, 'Escape');
    await waitFor(() => tooltip() === undefined, 5000, 'hidden');
  });
});
