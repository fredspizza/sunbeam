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

  test('shown by default: cards, each collapsed or expanded; the toggle says so', async () => {
    assert.equal(showToolCalls(), true, 'default');
    api.chat.testInput(sessionId, 'run the tools');
    await click('.send');
    await waitFor(() => items().some((i) => i.kind === 'permission'), 10_000, 'permission card');
    assert.equal(tool('Read alpha.txt')?.hidden, false);
    assert.equal(tool('--mode production')?.hidden, false);
    assert.equal(permission()?.hidden, false);
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: true,
      title: 'Hide tool calls',
      icon: 'eye',
    });
    await click(`[data-id=${JSON.stringify(tool('Read alpha.txt')?.id ?? '')}] summary`);
    await waitFor(() => tool('Read alpha.txt')?.expanded === true, 5000, 'card opened');
  });

  test('the toggle hides them without a trace; a pending permission keeps its card (#231)', async () => {
    await click(TOGGLE);
    await waitFor(() => showToolCalls() === false, 5000, 'setting turned off');
    await waitFor(() => rendered()?.toolToggle?.pressed === false, 5000, 'toggle state');
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: false,
      title: 'Show tool calls',
      icon: 'eye-closed',
    });
    assert.equal(tool('Read alpha.txt')?.hidden, true);
    assert.equal(tool('--mode production')?.hidden, true, 'the running tool too');
    assert.ok(
      items().every((i) => i.kind !== 'tool' || i.hidden === true),
      'no tool call left in view',
    );
    assert.equal(permission()?.hidden, false, 'a pending permission keeps its card (#162)');
    assert.match(permission()?.text ?? '', /Allow.*Reject/, 'with its buttons');
  });

  test('once answered, the permission hides too; failed tool calls hide (#231)', async () => {
    await click('[data-kind="permission"] [data-option="allow"]');
    await waitFor(() => !!tool('Read zeta.txt'), 10_000, 'turn finished');
    await waitFor(() => permission()?.hidden === true, 5000, 'answered permission hidden');
    for (const title of [
      'Read beta.txt',
      'Grep gamma',
      'Read delta.txt',
      'Read epsilon.txt',
      'Read zeta.txt',
    ])
      assert.equal(tool(title)?.hidden, true, title);
  });

  test('revealing a hidden card shows that card only (#73, #231)', async () => {
    const build = tool('--mode production');
    assert.ok(build);
    assert.equal(build.hidden, true);
    // The walkthrough's command links to its tool card.
    await click('[data-kind="walkthrough"] [data-action="reveal-tool"]');
    await waitFor(() => rendered()?.scroll.highlighted?.id === build.id, 5000, 'card highlighted');
    assert.equal(tool('--mode production')?.hidden, false, 'the card shows');
    assert.equal(tool('Read alpha.txt')?.hidden, true, 'the others stay hidden');
    assert.equal(rendered()?.scroll.highlighted?.inView, true);
  });

  test('turned on in Settings: every card is back as it was left, and the toggle follows', async () => {
    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => rendered()?.toolToggle?.pressed === true, 5000, 'toggle state');
    assert.ok(
      items()
        .filter((i) => i.kind === 'tool' || i.kind === 'permission')
        .every((i) => i.hidden === false),
    );
    assert.equal(tool('Read alpha.txt')?.expanded, true, 'still expanded');
    assert.equal(tool('Read beta.txt')?.expanded, false, 'still collapsed');
    // Hidden again, the card the walkthrough revealed hides too.
    await config().update('chat.showToolCalls', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => tool('--mode production')?.hidden === true, 5000, 'reveal forgotten');
    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => tool('--mode production')?.hidden === false, 5000, 'shown again');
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

  test('hidden: a pending permission shows, an answered one hides; empty outcome answers with fallback, expanded card wraps unbroken text (#162 review, #231)', async () => {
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
    const permByText = (part: string) =>
      itemsOf().find((i) => i.kind === 'permission' && i.text.includes(part));
    try {
      await config().update('chat.showToolCalls', false, vscode.ConfigurationTarget.Global);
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
      await waitFor(() => !!permByText('Allow unlabeled option?'), 10_000, 'pending card rendered');
      assert.equal(permByText('Allow unlabeled option?')?.hidden, false, 'pending: shown');

      // Answering with an empty option name marks it answered (not pending) with a fallback label.
      api.store.removePending('p-empty', '');
      await waitFor(
        () => permByText('Allow unlabeled option?')?.hidden === true,
        5000,
        'hidden once answered',
      );
      await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
      await waitFor(
        () => permByText('Allow unlabeled option?')?.hidden === false,
        5000,
        'answered card shown',
      );
      const answered = permByText('Allow unlabeled option?');
      assert.ok(answered, 'answered permission rendered');
      assert.equal(answered.expanded, false, 'compact answered card');
      assert.match(answered.text, /Answered/);
      assert.equal(answered.permissionFit?.outcomeTooltip, 'Answered');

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
