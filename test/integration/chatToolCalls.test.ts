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
const TOGGLE = '[data-action="toggle-tool-calls"]';

suite('Chat view, hidden tool calls (integration, #81, #231)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const showToolCalls = () => config().get<boolean>('chat.showToolCalls');
  const rendered = () => api.chat.rendered(sessionId);
  const items = () => rendered()?.items ?? [];
  const tool = (title: string) => items().find((i) => i.kind === 'tool' && i.text.includes(title));
  const groups = () => rendered()?.toolGroups ?? [];
  const permission = () => items().find((i) => i.kind === 'permission');

  async function click(selector: string): Promise<void> {
    await waitFor(() => rendered() !== undefined, 10_000, 'chat rendered');
    api.chat.testClick(sessionId, selector);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('chat-tool-groups');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-tool-groups',
          displayName: 'Mock tool groups',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-tool-groups'), 5000, 'tool-groups harness');
    sessionId = (await api.sessions.startSession('mock-tool-groups', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('chat.showToolCalls', undefined, vscode.ConfigurationTarget.Global);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('shown by default: one line with the running tool, cut to fit; the toggle says so (#233)', async () => {
    assert.equal(showToolCalls(), true, 'default');
    api.chat.testInput(sessionId, 'run the tools');
    await click('.send');
    await waitFor(() => items().some((i) => i.kind === 'permission'), 10_000, 'permission card');
    await waitFor(() => groups().length === 1, 5000, 'a group line');
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: true,
      title: 'Hide tool calls',
      icon: 'eye',
    });
    assert.equal(tool('Read alpha.txt')?.hidden, true, 'folded into the line');
    assert.equal(tool('--mode production')?.hidden, true);
    const [line] = groups();
    assert.ok(line);
    assert.equal(line.running, true);
    assert.match(line.text, /^npm run build -- --mode production/, 'the running tool');
    assert.equal(line.oneLine, true, 'one line');
    assert.equal(line.truncated, true, 'cut to fit');
    assert.equal(line.before, tool('Read alpha.txt')?.id, 'placed before the run');
    assert.equal(line.expanded, false, 'collapsed at first');
    assert.equal(permission()?.hidden, false, 'a pending permission keeps its card (#162)');
    assert.match(permission()?.text ?? '', /Allow.*Reject/, 'with its buttons');
  });

  test('a running line expands (#118): its cards show, collapsed; a card expands on its own', async () => {
    const builds = groups()[0]?.builds;
    assert.equal(groups()[0]?.chevron, 'right');
    await click(`.tool-group[data-group="${tool('Read alpha.txt')?.id ?? ''}"]`);
    await waitFor(() => groups()[0]?.expanded === true, 5000, 'expanded');
    assert.equal(groups()[0]?.running, true);
    assert.equal(groups()[0]?.chevron, 'down');
    assert.equal(
      groups()[0]?.builds,
      builds,
      'only the chevron changed: the spinner keeps turning',
    );
    for (const title of ['Read alpha.txt', '--mode production']) {
      assert.equal(tool(title)?.hidden, false, title);
      assert.equal(tool(title)?.expanded, false, `${title} stays collapsed`);
    }
    await click(`[data-id=${JSON.stringify(tool('Read alpha.txt')?.id ?? '')}] summary`);
    await waitFor(() => tool('Read alpha.txt')?.expanded === true, 5000, 'card expanded');
    assert.equal(groups()[0]?.expanded, true, 'the line stays expanded');
    await click(`[data-id=${JSON.stringify(tool('Read alpha.txt')?.id ?? '')}] summary`);
    await waitFor(() => tool('Read alpha.txt')?.expanded === false, 5000, 'card collapsed');
  });

  test('each run ends as a count; failures fold into their line (#233)', async () => {
    await click('[data-kind="permission"] [data-option="allow"]');
    await waitFor(() => !!tool('Read zeta.txt'), 10_000, 'turn finished');
    await waitFor(() => groups().every((g) => !g.running), 5000, 'nothing running');
    assert.deepEqual(
      groups().map((g) => g.text),
      ['2 tool calls, 1 permission', '4 tool calls, 1 failure', '1 tool call'],
      'the answered permission joins its run (#162)',
    );
    for (const title of [
      'Read beta.txt',
      'Grep gamma',
      'Read delta.txt',
      'Read epsilon.txt',
      'Read zeta.txt',
    ])
      assert.equal(tool(title)?.hidden, true, title);
    assert.equal(groups()[0]?.expanded, true, 'the first run stays expanded after it finished');
    assert.equal(tool('--mode production')?.hidden, false);
    assert.equal(permission()?.hidden, false, 'shown in its expanded run (#162)');
    assert.equal(permission()?.expanded, false, 'answered: compact (#162)');
  });

  test('lines expand and collapse one by one (#118)', async () => {
    const second = `.tool-group[data-group="${tool('Read beta.txt')?.id ?? ''}"]`;
    await click(second);
    await waitFor(() => groups()[1]?.expanded === true, 5000, 'second expanded');
    for (const title of ['Read beta.txt', 'Grep gamma', 'Read delta.txt', 'Read epsilon.txt'])
      assert.equal(tool(title)?.hidden, false, title);
    assert.equal(groups()[2]?.expanded, false, 'other lines unaffected');
    assert.equal(tool('Read zeta.txt')?.hidden, true);
    await click(second);
    await waitFor(() => groups()[1]?.expanded === false, 5000, 'second collapsed');
    for (const title of ['Read beta.txt', 'Grep gamma', 'Read delta.txt', 'Read epsilon.txt'])
      assert.equal(tool(title)?.hidden, true, title);
  });

  test('opening the last line at the bottom keeps following when its run fits (#118)', async () => {
    api.chat.testScroll(sessionId, 'bottom');
    await waitFor(() => rendered()?.scroll.pinned === true, 5000, 'following the bottom');
    const last = `.tool-group[data-group="${tool('Read zeta.txt')?.id ?? ''}"]`;
    await click(last);
    await waitFor(() => groups()[2]?.expanded === true, 5000, 'last expanded');
    assert.equal(tool('Read zeta.txt')?.hidden, false);
    assert.equal(rendered()?.scroll.pinned, true, 'a short run does not stop following');
    await click(last);
    await waitFor(() => groups()[2]?.expanded === false, 5000, 'last collapsed');
  });

  test('revealing a folded card opens its group and shows the card (#118)', async () => {
    await click(`.tool-group[data-group="${tool('Read alpha.txt')?.id ?? ''}"]`);
    await waitFor(() => groups()[0]?.expanded === false, 5000, 'first collapsed');
    assert.equal(permission()?.hidden, true, 'the answered permission folds with its run (#162)');
    const build = tool('--mode production');
    assert.ok(build);
    assert.equal(build.hidden, true);
    await click('[data-kind="walkthrough"] [data-action="reveal-tool"]');
    await waitFor(() => rendered()?.scroll.highlighted?.id === build.id, 5000, 'card highlighted');
    assert.equal(groups()[0]?.expanded, true, 'its group opened');
    assert.equal(tool('--mode production')?.hidden, false, 'the card shows');
    assert.equal(rendered()?.scroll.highlighted?.inView, true);
  });

  test('the toggle hides them without a trace; a walkthrough reveals just its card (#231)', async () => {
    await click(TOGGLE);
    await waitFor(() => showToolCalls() === false, 5000, 'setting turned off');
    await waitFor(() => rendered()?.toolToggle?.pressed === false, 5000, 'toggle state');
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: false,
      title: 'Show tool calls',
      icon: 'eye-closed',
    });
    await waitFor(() => groups().length === 0, 5000, 'no lines');
    assert.ok(
      items().every((i) => (i.kind !== 'tool' && i.kind !== 'permission') || i.hidden === true),
      'no tool call or answered permission left in view',
    );
    const build = tool('--mode production');
    assert.ok(build);
    await click('[data-kind="walkthrough"] [data-action="reveal-tool"]');
    await waitFor(() => tool('--mode production')?.hidden === false, 5000, 'the card shows');
    assert.equal(tool('Read alpha.txt')?.hidden, true, 'the others stay hidden');
    assert.equal(groups().length, 0);
  });

  test('turned back on: the lines return as they were left, and the toggle follows', async () => {
    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => groups().length === 3, 5000, 'lines back');
    assert.equal(rendered()?.toolToggle?.pressed, true);
    assert.deepEqual(
      groups().map((g) => g.expanded),
      [true, false, false],
    );
    assert.equal(tool('Read beta.txt')?.hidden, true, 'folded again');
  });

  test('an answered permission is a compact card like a tool call; it opens to its details (#162)', async () => {
    assert.equal(permission()?.hidden, false);
    assert.equal(permission()?.expanded, false, 'collapsed by default');
    assert.equal(permission()?.oneLine, true, 'one line, the long title cut to fit');
    assert.match(permission()?.text ?? '', /Allow/, 'the outcome');
    // The agent's long option label is cut to fit and stays in the card; the title keeps room (#162 review).
    const fit = permission()?.permissionFit;
    assert.ok(fit, 'fit reported');
    assert.ok(fit.titleWidth >= 20, `the title keeps room: ${fit.titleWidth}px`);
    assert.equal(fit.outcomeInside, true, 'the outcome ends inside the card');
    assert.equal(fit.outcomeTruncated, true, 'the long outcome is cut to fit');
    assert.match(
      fit.outcomeTooltip,
      /^Allow this build command,.*grep pattern$/,
      'in full on hover',
    );
    const style = permission()?.cardStyle;
    const theme = rendered()?.theme;
    assert.ok(style && theme);
    assert.deepEqual(
      style,
      { background: theme.background, borderColor: theme.panelBorder },
      'drawn like a tool card',
    );
    await click('[data-kind="permission"] summary');
    await waitFor(() => permission()?.expanded === true, 5000, 'permission expanded');
    // The open state survives a re-render: hide and show the tool calls again.
    await config().update('chat.showToolCalls', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => permission()?.hidden === true, 5000, 'hidden');
    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => permission()?.hidden === false, 5000, 'cards shown again');
    assert.equal(permission()?.hidden, false);
    assert.equal(permission()?.expanded, true, 'still expanded');
    await click('[data-kind="permission"] summary');
    await waitFor(() => permission()?.expanded === false, 5000, 'permission collapsed');
  });

  test('pending-only line is non-interactive, empty outcome answers with fallback, hidden hides answered ones, expanded card wraps unbroken text (#162 review, #231)', async () => {
    const id = 'perm-edge-cases';
    const now = new Date().toISOString();
    api.store.addSession(
      {
        id,
        harnessId: 'mock-tool-groups',
        cwd: workspace,
        additionalDirectories: [],
        archived: false,
        createdAt: now,
        lastSeenAt: now,
      },
      { connected: true },
    );
    const renderedOf = () => api.chat.rendered(id);
    const itemsOf = () => renderedOf()?.items ?? [];
    const groupsOf = () => renderedOf()?.toolGroups ?? [];
    const permByText = (part: string) =>
      itemsOf().find((i) => i.kind === 'permission' && i.text.includes(part));
    try {
      api.store.addPending(
        {
          key: 'p-empty',
          sessionId: id,
          kind: 'permission',
          title: 'Allow unlabeled option?',
          createdAt: now,
        },
        {
          kind: 'permission',
          title: 'Allow unlabeled option?',
          description: 'Details for empty-outcome permission',
          options: [{ optionId: 'blank', name: '', kind: 'allow_once' }],
        },
      );
      api.chat.open(id);
      await waitFor(() => groupsOf().length === 1, 10_000, 'pending-only group rendered');

      // Pending-only permission group: status line only, not a toggle.
      const pendingGroup = groupsOf()[0];
      assert.ok(pendingGroup);
      assert.equal(pendingGroup.text, 'Allow unlabeled option?');
      assert.equal(pendingGroup.interactive, false);
      assert.equal(pendingGroup.chevron, 'none');
      assert.equal(pendingGroup.expanded, false);
      assert.equal(pendingGroup.tooltip, 'Allow unlabeled option?');
      assert.equal(permByText('Allow unlabeled option?')?.hidden, false);
      api.chat.testClick(id, `.tool-group[data-group="${pendingGroup.before}"]`);
      assert.equal(groupsOf()[0]?.expanded, false);
      assert.equal(groupsOf()[0]?.chevron, 'none');

      // Answering with an empty option name marks it answered (not pending) with a fallback label.
      api.store.removePending('p-empty', '');
      await waitFor(() => groupsOf()[0]?.interactive === true, 5000, 'group becomes foldable');
      assert.equal(groupsOf()[0]?.text, '1 permission');
      assert.equal(groupsOf()[0]?.chevron, 'right');
      assert.equal(groupsOf()[0]?.tooltip, '1 permission (show the tool calls)');
      assert.equal(permByText('Allow unlabeled option?')?.hidden, true, 'folded once answered');
      api.chat.testClick(id, `.tool-group[data-group="${groupsOf()[0]?.before ?? ''}"]`);
      await waitFor(
        () => permByText('Allow unlabeled option?')?.hidden === false,
        5000,
        'expanded answered card',
      );
      const answered = permByText('Allow unlabeled option?');
      assert.ok(answered, 'answered permission rendered');
      assert.equal(answered.expanded, false, 'compact answered card');
      assert.match(answered.text, /Answered/);
      assert.equal(answered.permissionFit?.outcomeTooltip, 'Answered');

      // Hidden (#231): the answered card and its line go; shown again, as left.
      await config().update('chat.showToolCalls', false, vscode.ConfigurationTarget.Global);
      await waitFor(() => groupsOf().length === 0, 5000, 'no line');
      assert.equal(permByText('Allow unlabeled option?')?.hidden, true);
      await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
      await waitFor(
        () => permByText('Allow unlabeled option?')?.hidden === false,
        5000,
        'shown in its expanded run again',
      );

      // Long unbroken title and outcome stay inside an expanded permission card.
      const longTitle = `Allow_${'/very_long_unbroken_segment'.repeat(10)}`;
      const longOutcome = `allow_${'unbroken_option_label_'.repeat(10)}`;
      api.store.addPending(
        { key: 'p-long', sessionId: id, kind: 'permission', title: longTitle, createdAt: now },
        {
          kind: 'permission',
          title: longTitle,
          description: 'Details so the card expands',
          options: [{ optionId: 'long', name: longOutcome, kind: 'allow_once' }],
        },
      );
      api.store.removePending('p-long', longOutcome);
      await waitFor(() => permByText(longTitle)?.hidden === false, 5000, 'long card shown');
      api.chat.testClick(id, '[data-key="p-long"] summary');
      await waitFor(() => permByText(longTitle)?.expanded === true, 5000, 'long card expanded');
      const expandedFit = permByText(longTitle)?.permissionFit;
      assert.ok(expandedFit, 'fit reported on expanded card');
      assert.equal(expandedFit.titleInside, true, 'long unbroken title wraps inside card');
      assert.equal(expandedFit.outcomeInside, true, 'long unbroken outcome wraps inside card');
    } finally {
      await config().update('chat.showToolCalls', undefined, vscode.ConfigurationTarget.Global);
      api.chat.panelFor(id)?.dispose();
      api.store.removeSession(id);
    }
  });
});
