import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';
const TOGGLE = '[data-action="toggle-tool-calls"]';

suite('Chat view, hidden tool calls (integration, #81)', function () {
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

  test('shown by default: cards, no group lines; the toggle says so', async () => {
    assert.equal(showToolCalls(), true, 'default');
    api.chat.testInput(sessionId, 'run the tools');
    await click('.send');
    await waitFor(() => items().some((i) => i.kind === 'permission'), 10_000, 'permission card');
    assert.equal(tool('Read alpha.txt')?.hidden, false);
    assert.equal(tool('--mode production')?.hidden, false);
    assert.equal(permission()?.hidden, false);
    assert.deepEqual(groups(), []);
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: true,
      title: 'Hide tool calls',
      icon: 'eye',
    });
  });

  test('the toggle hides them: one line with the running tool, cut to fit', async () => {
    await click(TOGGLE);
    await waitFor(() => showToolCalls() === false, 5000, 'setting turned off');
    await waitFor(() => rendered()?.toolToggle?.pressed === false, 5000, 'toggle state');
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: false,
      title: 'Show tool calls',
      icon: 'eye-closed',
    });
    assert.equal(tool('Read alpha.txt')?.hidden, true);
    assert.equal(tool('--mode production')?.hidden, true);
    const [line] = groups();
    assert.ok(line, 'a group line');
    assert.equal(groups().length, 1);
    assert.equal(line.running, true);
    assert.match(line.text, /^npm run build -- --mode production/, 'the running tool');
    assert.equal(line.oneLine, true, 'one line');
    assert.equal(line.truncated, true, 'cut to fit');
    assert.equal(line.before, tool('Read alpha.txt')?.id, 'placed before the run');
    assert.equal(line.expanded, false, 'collapsed at first');
    assert.equal(permission()?.hidden, false, 'a pending permission keeps its card (#162)');
    assert.match(permission()?.text ?? '', /Allow.*Reject/, 'with its buttons');
  });

  test('a running line expands too (#118): its cards show, compact', async () => {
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
      assert.equal(tool(title)?.expanded, false, `${title} stays compact`);
    }
  });

  test('each run ends as a count; failures are counted and their cards stay', async () => {
    await click('[data-kind="permission"] [data-option="allow"]');
    await waitFor(() => !!tool('Read zeta.txt'), 10_000, 'turn finished');
    await waitFor(() => groups().every((g) => !g.running), 5000, 'nothing running');
    assert.deepEqual(
      groups().map((g) => g.text),
      ['2 tool calls, 1 permission', '4 tool calls, 1 failure', '1 tool call'],
      'the answered permission joins its run (#162)',
    );
    assert.equal(tool('Grep gamma')?.hidden, false, 'the failed card stays');
    for (const title of ['Read beta.txt', 'Read delta.txt', 'Read epsilon.txt', 'Read zeta.txt'])
      assert.equal(tool(title)?.hidden, true, title);
    assert.equal(groups()[0]?.expanded, true, 'the first run stays expanded after it finished');
    assert.equal(tool('--mode production')?.hidden, false);
    assert.equal(permission()?.hidden, false, 'shown in its expanded run (#162)');
    assert.equal(permission()?.expanded, false, 'answered: compact (#162)');
  });

  test('lines expand and collapse one by one; a failed card moves inside its run (#118)', async () => {
    const second = `.tool-group[data-group="${tool('Read beta.txt')?.id ?? ''}"]`;
    await click(second);
    await waitFor(() => groups()[1]?.expanded === true, 5000, 'second expanded');
    for (const title of ['Read beta.txt', 'Grep gamma', 'Read delta.txt', 'Read epsilon.txt'])
      assert.equal(tool(title)?.hidden, false, title);
    assert.equal(groups()[2]?.expanded, false, 'other lines unaffected');
    assert.equal(tool('Read zeta.txt')?.hidden, true);
    // The failed card sits inside the run, once, right after the line's earlier cards.
    const ids = items().map((i) => i.id);
    assert.ok(
      ids.indexOf(tool('Read beta.txt')?.id ?? '') < ids.indexOf(tool('Grep gamma')?.id ?? ''),
    );
    // A card inside opens on its own; the line stays expanded.
    await click(`[data-id=${JSON.stringify(tool('Read delta.txt')?.id ?? '')}] summary`);
    await waitFor(() => tool('Read delta.txt')?.expanded === true, 5000, 'card opened');
    assert.equal(groups()[1]?.expanded, true);
    assert.equal(tool('Read beta.txt')?.expanded, false);
    // Collapsed again: back to the line, the failed card on its own.
    await click(second);
    await waitFor(() => groups()[1]?.expanded === false, 5000, 'second collapsed');
    for (const title of ['Read beta.txt', 'Read delta.txt', 'Read epsilon.txt'])
      assert.equal(tool(title)?.hidden, true, title);
    assert.equal(tool('Grep gamma')?.hidden, false, 'the failed card stays');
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

  test('revealing a hidden card opens its group and shows the card (#118)', async () => {
    // The first run (with the build command) was opened earlier: close it again.
    await click(`.tool-group[data-group="${tool('Read alpha.txt')?.id ?? ''}"]`);
    await waitFor(() => groups()[0]?.expanded === false, 5000, 'first collapsed');
    assert.equal(permission()?.hidden, true, 'the answered permission folds with its run (#162)');
    const build = tool('--mode production');
    assert.ok(build);
    assert.equal(build.hidden, true);
    // The walkthrough's command links to its tool card.
    await click('[data-kind="walkthrough"] [data-action="reveal-tool"]');
    await waitFor(() => rendered()?.scroll.highlighted?.id === build.id, 5000, 'card highlighted');
    assert.equal(groups()[0]?.expanded, true, 'its group opened');
    assert.equal(tool('--mode production')?.hidden, false, 'the card shows');
    assert.equal(rendered()?.scroll.highlighted?.inView, true);
  });

  test('turned on in Settings: every card is back and the toggle follows', async () => {
    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => groups().length === 0, 5000, 'group lines gone');
    assert.ok(
      items()
        .filter((i) => i.kind === 'tool')
        .every((i) => i.hidden === false),
    );
    assert.equal(rendered()?.toolToggle?.pressed, true);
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
    await waitFor(() => groups().length === 3, 5000, 'group lines');
    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => groups().length === 0, 5000, 'cards shown again');
    assert.equal(permission()?.hidden, false);
    assert.equal(permission()?.expanded, true, 'still expanded');
    await click('[data-kind="permission"] summary');
    await waitFor(() => permission()?.expanded === false, 5000, 'permission collapsed');
  });

  test('pending-only group is non-interactive, empty outcome answers with fallback, expanded card wraps unbroken text (#162 review)', async () => {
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
      // Clicking a non-interactive line must not toggle aria-expanded or add a chevron.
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
      await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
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
