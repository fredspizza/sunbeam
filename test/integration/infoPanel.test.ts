import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type ChangedFile, type GitService } from '../../src/git/GitService';
import { SessionStore } from '../../src/model/SessionStore';
import { type SessionRecord } from '../../src/model/types';
import { infoFileUri, InfoFileDecorations } from '../../src/views/FileDecorations';
import { type InfoElement, InfoTreeProvider } from '../../src/views/InfoTreeProvider';
import { SelectionService } from '../../src/views/SelectionService';
import { INTERNAL_CLICK, type SessionsElement } from '../../src/views/SessionsTreeProvider';
import { MemoryLogger, MemorySink, ScriptedBroker, waitFor } from '../support/fakes';
import { infoRows, infoSection, settingsRows } from '../support/infoTree';
import { codiconOf } from '../support/treeIcons';
import { ensureRepo, ensureWorktree } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

interface Row {
  label: string;
  description: string;
  icon?: string | undefined;
  contextValue?: string | undefined;
  collapsible?: vscode.TreeItemCollapsibleState | undefined;
  children: Row[];
}

suite('Session Info panel (integration)', () => {
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  /** Subagent ids are per session in the scenario (`child-wt-<sessionId>`), so suites never collide. */
  const wt = () => `child-wt-${sessionId}`;
  const plain = () => `child-plain-${sessionId}`;
  const sinks: MemorySink[] = [];
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const provider = () => api.infoPanel.provider;

  /** Renders the Info tree (or a subtree) as plain rows. */
  async function rows(element?: InfoElement): Promise<Row[]> {
    const out: Row[] = [];
    for (const child of await provider().getChildren(element)) {
      const item = await provider().getTreeItem(child);
      const label = typeof item.label === 'string' ? item.label : (item.label?.label ?? '');
      out.push({
        label,
        description: typeof item.description === 'string' ? item.description : '',
        icon: item.iconPath instanceof vscode.ThemeIcon ? item.iconPath.id : undefined,
        contextValue: item.contextValue,
        children: await rows(child),
      });
    }
    return out;
  }
  /** Renders the Sessions tree below a row (#103): Subagents, Delegates and subagent rows. */
  function sessionRows(element: SessionsElement): Row[] {
    const tree = api.sessionsPanel.provider;
    api.store.flush();
    return tree.getChildren(element).map((child) => {
      const item = tree.getTreeItem(child);
      return {
        label: typeof item.label === 'string' ? item.label : (item.label?.label ?? ''),
        description: typeof item.description === 'string' ? item.description : '',
        icon: codiconOf(item),
        contextValue: item.contextValue,
        collapsible: item.collapsibleState,
        children: sessionRows(child),
      };
    });
  }
  const section = (tree: Row[], label: string) => tree.find((r) => r.label === label);
  const labels = (list: Row[] | undefined) => (list ?? []).map((r) => r.label);

  async function settle(): Promise<void> {
    api.store.flush();
    await api.store.settled();
  }

  async function selectSession(id: string): Promise<void> {
    await api.sessionsPanel.select(id);
    await waitFor(() => api.selection.sessionId === id, 3000, `select ${id}`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    // A repository with a linked worktree for the worktree subagent.
    ensureRepo(workspace);
    ensureWorktree(workspace, '.worktrees/wt1', 'wt1');
    api.setInteractionBroker(new ScriptedBroker());
    api.connections.setLogSinkFactory(() => {
      const sink = new MemorySink();
      sinks.push(sink);
      return sink;
    });
    await config().update('log.level', 'trace', vscode.ConfigurationTarget.Global);
    const launch = mockLaunch('info-v1');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-info',
          displayName: 'Mock info',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-info'), 5000, 'info harness');

    const session = await api.sessions.startSession('mock-info', workspace);
    sessionId = session.id;
    await api.sessions.prompt(sessionId, 'go');
    await settle();
    await selectSession(sessionId);
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('log.level', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('lives in its own view container (secondary side bar) and follows the selection', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.sunbeamInfo');
    assert.equal(api.selection.focusedId, sessionId);
    const tree = await rows();
    // Environment first (#203); the workspace is a git repository on `main`, so it has the branch row from the
    // start. Subagents are in the Sessions panel (#103).
    assert.deepEqual(labels(tree), ['Environment', 'Settings', 'Plan', 'Modified Files']);
    assert.deepEqual(
      section(tree, 'Environment')?.children.map((r) => [
        r.label,
        r.description,
        r.icon,
        r.contextValue,
      ]),
      [
        ['main', 'base: main', 'git-branch', 'sunbeam.info.branch'],
        [workspace, '', 'folder', 'sunbeam.info.directory.cwd'],
      ],
      'the branch, then the working directory',
    );
    assert.equal(
      section(tree, 'Environment')?.contextValue,
      'sunbeam.info.section.environment branch',
      'the branch review actions apply',
    );
  });

  test('the latest plan of each kind shows; it updates live; removing it leaves "No plan" (#43, #49)', async () => {
    // The scenario sends a checklist, a markdown plan and a temporary checklist, then removes the temporary one.
    let plan = section(await rows(), 'Plan')!;
    assert.deepEqual(
      labels(plan.children),
      ['Plan document'],
      'the markdown plan (no parsed steps); the newest checklist was removed',
    );
    api.store.apply(sessionId, [{ type: 'PlanRemoved', planId: 'plan-md' }]);
    await settle();
    plan = section(await rows(), 'Plan')!;
    assert.deepEqual(labels(plan.children), ['No plan'], 'every shown plan was removed');

    api.store.apply(sessionId, [
      {
        type: 'PlanUpsert',
        plan: { planId: 'plan-md', type: 'markdown', content: '# Rollout\n\n- staged' },
      },
    ]);
    await settle();
    plan = section(await rows(), 'Plan')!;
    assert.deepEqual(
      labels(plan.children),
      ['Plan document'],
      'a single markdown plan: its document only',
    );

    // The markdown plan has no path: a read-only virtual document, shown in the Markdown preview.
    await vscode.commands.executeCommand('sunbeam.info.openPlan', sessionId, 'plan-md');
    const planDoc = () =>
      vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'sunbeam-plan');
    await waitFor(() => planDoc() !== undefined, 5000, 'plan document loaded by the preview');
    assert.match(planDoc()?.getText() ?? '', /# Rollout/);
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(tab?.input instanceof vscode.TabInputWebview, 'rendered in the Markdown preview');
    assert.match(tab.input.viewType, /markdown\.preview/);

    api.store.apply(sessionId, [
      {
        type: 'PlanUpsert',
        plan: {
          planId: 'plan-items',
          type: 'items',
          entries: [
            { content: 'Design the panel', priority: 'high', status: 'completed' },
            { content: 'Write the tests', priority: 'medium', status: 'in_progress' },
          ],
        },
      },
    ]);
    await settle();
    plan = section(await rows(), 'Plan')!;
    const flat = (r: Row) => [r.label, r.icon, r.description];
    assert.deepEqual(
      plan.children.map(flat),
      [
        ['Rollout', 'markdown', ''],
        ['Checklist', 'checklist', '1/2 done'],
      ],
      'the checklist shows next to the markdown plan',
    );
    assert.deepEqual(plan.children[1]?.children.map(flat), [
      ['Design the panel', 'pass-filled', 'high'],
      ['Write the tests', 'loading~spin', 'medium'],
    ]);
  });

  test('modified files come from diff content and from completed edit tool-call locations', async () => {
    const files = section(await rows(), 'Modified Files')!;
    assert.deepEqual(
      files.children.map((r) => [r.label, r.description, r.contextValue]),
      [
        ['a.txt', '1 edit', 'sunbeam.info.file'],
        ['src/loc.ts', '1 edit', 'sunbeam.info.file'],
      ],
    );
  });

  test('Sessions panel (#103): Subagents nodes; nested subagents with states and settings', async () => {
    const session = sessionRows(api.sessionsPanel.provider.sessionElement(sessionId));
    assert.deepEqual(
      session.map((r) => [r.label, r.icon, r.collapsible]),
      [['Subagents', 'type-hierarchy-sub', vscode.TreeItemCollapsibleState.Expanded]],
      'no Config node: settings are in Session Info (#203)',
    );
    const subagents = section(session, 'Subagents')!;
    assert.equal(subagents.description, '2', 'direct children only');
    const [worker, explorer] = subagents.children;
    assert.equal(worker?.label, 'Worktree worker');
    assert.equal(worker.icon, 'loading', 'the colored status SVG, like a session row');
    assert.match(
      worker.description,
      /^worktree · Implements the feature in its own w.*…$/,
      'role truncated',
    );
    assert.equal(worker.contextValue, 'sunbeam.subagent worktree cancellable');
    assert.equal(worker.collapsible, vscode.TreeItemCollapsibleState.Collapsed);
    assert.deepEqual(labels(worker.children), ['Subagents']);
    assert.deepEqual(
      (await settingsRows(provider(), wt())).map((r) => [r.item.label, r.item.contextValue]),
      [
        ['Small Model', 'sunbeam.readOnlyField.model'],
        ['3k / 100k (3%) · —', 'sunbeam.readOnlyField.usage'],
      ],
      'its own settings in Session Info, read-only (no sunbeam.field.* menus)',
    );
    const grandchild = section(worker.children, 'Subagents')?.children ?? [];
    assert.deepEqual(
      grandchild.map((r) => [r.label, r.icon, r.contextValue]),
      [['Test runner', 'ellipsis', 'sunbeam.subagent finished']],
      'grandchild without state',
    );
    assert.deepEqual(labels(grandchild[0]?.children), [], 'no Subagents node without children');
    assert.deepEqual(
      (await infoRows(provider(), infoSection(`grandchild-${sessionId}`, 'environment')))
        .filter((r) => r.element.type === 'directory')
        .map((r) => r.item.label),
      [path.join(workspace, '.worktrees/wt1')],
      'the working directory inherited from its parent, under Environment',
    );
    assert.deepEqual(
      await settingsRows(provider(), `grandchild-${sessionId}`),
      [],
      'nothing reported: no Settings rows',
    );
    assert.equal(explorer?.label, 'Explorer');
    assert.equal(explorer.icon, 'pass-filled', 'finished with end_turn, not viewed yet (§6.4)');
    assert.equal(
      explorer.contextValue,
      'sunbeam.subagent finished',
      'finished: Remove instead of Cancel (#106)',
    );

    // Parents resolve for reveal().
    const tree = api.sessionsPanel.provider;
    const wtRow = tree.subagentElement(wt());
    assert.equal(tree.getParent(wtRow), tree.subagentsElement(sessionId));
    assert.equal(tree.getParent(tree.subagentsElement(sessionId)), tree.sessionElement(sessionId));
  });

  test('Cancel is offered only when allowed and sends session/cancel with the child id', async () => {
    const mark = sinks.map((s) => s.lines.length);
    await vscode.commands.executeCommand(
      'sunbeam.cancelSubagent',
      api.sessionsPanel.provider.subagentElement(wt()),
    );
    await waitFor(
      () =>
        sinks.some((s, i) => s.lines.slice(mark[i] ?? 0).some((l) => l.includes('session/cancel'))),
      3000,
      'cancel traffic',
    );
    const traffic = sinks.map((s, i) => s.lines.slice(mark[i] ?? 0).join('\n')).join('\n');
    assert.ok(
      new RegExp(`"method": "session/cancel"[\\s\\S]*?"sessionId": "${wt()}"`).test(traffic),
      'cancel names the child',
    );
    await assert.rejects(api.sessions.cancel(plain()), /cannot be cancelled/);
  });

  test('clicking a subagent opens its chat and drills the Info Panel in; Back, reset and removal', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    // A single click: the chat opens, the Info Panel shows the subagent (#103).
    await vscode.commands.executeCommand(INTERNAL_CLICK, wt());
    await waitFor(() => api.chat.isOpen(wt()), 3000, 'subagent chat opened');
    assert.deepEqual(api.selection.path, [sessionId, wt()]);
    // The session keeps its folder name; the agent's title ("Info session") is not used (#34).
    assert.equal(
      api.infoPanel.treeView.description,
      `${path.basename(workspace)} › Worktree worker`,
    );
    const tree = await rows();
    assert.deepEqual(labels(tree), ['Environment', 'Settings', 'Plan', 'Modified Files']);
    assert.deepEqual(
      section(tree, 'Environment')?.children.map((r) => [r.label, r.description]),
      [
        ['wt1', 'base: main'],
        [path.join(workspace, '.worktrees/wt1'), ''],
      ],
      'the worktree branch, based on the parent branch, and the worktree folder',
    );
    assert.equal(section(tree, 'Settings')?.description, 'read-only', 'subagent settings (#103)');
    assert.deepEqual(labels(section(tree, 'Plan')?.children), ['child step']);
    assert.deepEqual(
      labels(section(tree, 'Modified Files')?.children),
      ['x.ts'],
      'relative to the worktree',
    );

    // Back restores the parent; clicking the (still selected) row again drills in again.
    await vscode.commands.executeCommand('sunbeam.info.back');
    assert.equal(api.selection.focusedId, sessionId);
    assert.equal(api.infoPanel.treeView.description, '');
    await new Promise((r) => setTimeout(r, 500));
    await vscode.commands.executeCommand(INTERNAL_CLICK, wt());
    assert.deepEqual(api.selection.path, [sessionId, wt()]);

    // A grandchild: the whole path, so Back walks up one level at a time.
    await vscode.commands.executeCommand(INTERNAL_CLICK, `grandchild-${sessionId}`);
    assert.deepEqual(api.selection.path, [sessionId, wt(), `grandchild-${sessionId}`]);
    await vscode.commands.executeCommand('sunbeam.info.back');
    assert.equal(api.selection.focusedId, wt());

    // Selecting the subagent row in the tree also drills in; selecting the session resets.
    await vscode.commands.executeCommand('workbench.view.extension.sunbeam');
    await api.sessionsPanel.select(plain());
    assert.deepEqual(api.selection.path, [sessionId, plain()]);
    assert.deepEqual(api.sessionsPanel.treeView.selection, [
      api.sessionsPanel.provider.subagentElement(plain()),
    ]);
    await selectSession(sessionId);
    assert.deepEqual(api.selection.path, [sessionId]);

    // Show in Session Info selects the row and drills in.
    await vscode.commands.executeCommand(
      'sunbeam.showInSessionInfo',
      api.sessionsPanel.provider.subagentElement(wt()),
    );
    assert.deepEqual(api.selection.path, [sessionId, wt()]);

    // Selecting another session resets the stack.
    const other = await api.sessions.startSession('mock-info', workspace);
    await selectSession(other.id);
    assert.deepEqual(api.selection.path, [other.id]);

    // A drilled subagent that disappears pops to the nearest existing ancestor.
    await api.sessionsPanel.select(wt());
    assert.deepEqual(api.selection.path, [sessionId, wt()]);
    api.store.removeSession(wt());
    await settle();
    await waitFor(() => api.selection.path.length === 1, 3000, 'pop after removal');
    assert.equal(api.selection.focusedId, sessionId);
    const subagents = section(
      sessionRows(api.sessionsPanel.provider.sessionElement(sessionId)),
      'Subagents',
    );
    assert.deepEqual(labels(subagents?.children), ['Explorer']);
  });

  test('Remove hides a finished subagent (#106); its chat still opens; it reappears when it runs again', async () => {
    const tree = api.sessionsPanel.provider;
    const subagents = () => section(sessionRows(tree.sessionElement(sessionId)), 'Subagents');
    assert.deepEqual(labels(subagents()?.children), ['Explorer']);
    // The Info Panel drilled into it pops back to the session on Remove.
    await api.sessionsPanel.select(plain());
    assert.deepEqual(api.selection.path, [sessionId, plain()]);

    await vscode.commands.executeCommand('sunbeam.removeSubagent', tree.subagentElement(plain()));
    assert.equal(subagents(), undefined, 'no Subagents node without remaining rows');
    assert.equal(tree.isShown(plain()), false);
    assert.ok(api.store.get(plain()), 'still in memory');
    await waitFor(() => api.selection.path.length === 1, 3000, 'pop after Remove');
    assert.equal(api.selection.focusedId, sessionId);

    // The parent chat's subagent card opens the transcript the same way.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    api.chat.open(plain());
    await waitFor(() => api.chat.isOpen(plain()), 3000, 'removed subagent chat opens');

    // A running subagent is not removed.
    api.store.apply(sessionId, [
      { type: 'SubagentUpsert', childId: plain(), patch: { state: { state: 'running' } } },
    ]);
    await settle();
    assert.ok(tree.isShown(plain()), 'reappears when it runs again');
    const [explorer] = subagents()?.children ?? [];
    assert.equal(explorer?.label, 'Explorer');
    assert.equal(subagents()?.description, '1');
    assert.doesNotMatch(String(explorer.contextValue), /\bfinished\b/);
    await vscode.commands.executeCommand('sunbeam.removeSubagent', tree.subagentElement(plain()));
    assert.ok(tree.isShown(plain()), 'Remove ignores a running subagent');

    // Finished again: it stays until removed again.
    api.store.apply(sessionId, [
      {
        type: 'SubagentUpsert',
        childId: plain(),
        patch: { state: { state: 'idle', stopReason: 'end_turn' } },
      },
    ]);
    await settle();
    assert.ok(tree.isShown(plain()));
    assert.match(String(subagents()?.children[0]?.contextValue), /\bfinished\b/);
  });

  test('ACP v2 subagents show in the Sessions panel too (#103)', async () => {
    await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
    const launch = mockLaunch('basic-v2');
    const harnesses = config().get<unknown[]>('harnesses') ?? [];
    await config().update(
      'harnesses',
      [
        ...harnesses,
        {
          id: 'mock-info-v2',
          displayName: 'Mock info v2',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    try {
      await waitFor(() => !!api.registry.get('mock-info-v2'), 5000, 'v2 harness');
      const v2 = await api.sessions.startSession('mock-info-v2', workspace);
      assert.equal(api.store.getSession(v2.id)?.protocolVersion, 2);
      await api.sessions.prompt(v2.id, 'go');
      await settle();
      const session = sessionRows(api.sessionsPanel.provider.sessionElement(v2.id));
      assert.deepEqual(labels(session), ['Subagents']);
      const [explorer] = section(session, 'Subagents')?.children ?? [];
      assert.equal(explorer?.label, 'Explorer');
      assert.match(String(explorer.contextValue), /^sunbeam\.subagent\b.*\bcancellable\b/);
      assert.deepEqual(
        section(explorer.children, 'Subagents')?.children.map((r) => [r.label, r.icon]),
        [['Nested helper', 'debug-disconnect']],
        'a nested child with state unknown',
      );
      await vscode.commands.executeCommand(INTERNAL_CLICK, 'child-1');
      await waitFor(() => api.chat.isOpen('child-1'), 3000, 'v2 subagent chat');
      assert.deepEqual(api.selection.path, [v2.id, 'child-1']);
      await api.sessions.close(v2.id);
    } finally {
      await config().update(
        'experimental.protocolV2',
        undefined,
        vscode.ConfigurationTarget.Global,
      );
      await config().update('harnesses', harnesses, vscode.ConfigurationTarget.Global);
      await selectSession(sessionId);
    }
  });

  test('Environment shows the git branch and the base captured at session start', async () => {
    assert.equal(api.store.getSession(sessionId)?.record.baseRef, 'main');
    const environment = section(await rows(), 'Environment');
    assert.deepEqual(
      environment?.children[0] && [
        environment.children[0].label,
        environment.children[0].description,
        environment.children[0].contextValue,
      ],
      ['main', 'base: main', 'sunbeam.info.branch'],
    );
  });
});

suite('Modified Files letters (integration, #175)', () => {
  /** A promise resolved from outside: one git read the test finishes when it wants. */
  interface Pending {
    resolve(changes: ChangedFile[]): void;
  }

  test('only the newest read sets the letters, and a removed session loses them', async () => {
    const cwd = await fs.realpath(os.tmpdir());
    const file = path.join(cwd, 'sunbeam-175.txt');
    const id = `letters-${Date.now()}`;
    const at = new Date().toISOString();
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    store.addSession(
      {
        id,
        harnessId: 'mock',
        cwd,
        additionalDirectories: [],
        archived: false,
        createdAt: at,
        lastSeenAt: at,
      },
      { connected: false },
    );
    store.recordFileWrite(id, file);
    store.flush();
    const selection = new SelectionService();
    selection.set(id);
    // Git reads finish in the order the test chooses.
    const reads: Pending[] = [];
    const git = {
      branchInfo: () => Promise.resolve(undefined),
      workingChanges: () =>
        new Promise<ChangedFile[]>((resolve) => {
          reads.push({ resolve });
        }),
    };
    const decorations = new InfoFileDecorations();
    const provider = new InfoTreeProvider(
      store,
      selection,
      // A stub with only the methods the agent view reads; the provider's type is the whole service.
      git as unknown as GitService,
      decorations,
      () => false,
    );
    const letter = () => decorations.provideFileDecoration(infoFileUri(id, file))?.badge;
    const section: InfoElement = { type: 'section', nodeId: id, section: 'files' };
    try {
      // Two overlapping reads: the older one (before a commit) finishes last. Each awaits a folder check before
      // git, so the newer one starts once the older one waits on git: `reads` is then in call order.
      const older = provider.getChildren(section);
      await waitFor(() => reads.length === 1, 5_000, 'older read waits on git');
      const newer = provider.getChildren(section);
      await waitFor(() => reads.length === 2, 5_000, 'newer read waits on git');
      reads[1]!.resolve([]);
      await newer;
      assert.equal(letter(), undefined, 'the newest read: clean');
      reads[0]!.resolve([{ path: file, status: 'M' }]);
      await older;
      assert.equal(letter(), undefined, 'the older read finishing last sets nothing');

      // A read sets the letter; removing the session drops it, and a read still running sets nothing.
      const current = provider.getChildren(section);
      await waitFor(() => reads.length === 3, 5_000, 'third read started');
      reads[2]!.resolve([{ path: file, status: 'M' }]);
      await current;
      assert.equal(letter(), 'M');
      const late = provider.getChildren(section);
      await waitFor(() => reads.length === 4, 5_000, 'fourth read started');
      store.removeSession(id);
      store.flush();
      await waitFor(() => letter() === undefined, 5_000, 'letters of the removed session dropped');
      reads[3]!.resolve([{ path: file, status: 'M' }]);
      await late;
      assert.equal(letter(), undefined, 'a read finishing after the removal sets nothing');
    } finally {
      provider.dispose();
      decorations.dispose();
    }
  });
});

suite('Environment directories (integration, #203)', () => {
  test('working and additional directories (repeats once), missing ones flagged; copy actions use the row', async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    await ext.activate();
    const cwd = await fs.realpath(os.tmpdir());
    const extra = await fs.mkdtemp(path.join(cwd, 'sunbeam-203-'));
    const gone = path.join(cwd, `sunbeam-203-gone-${Date.now()}`);
    const id = `env-${Date.now()}`;
    const at = new Date().toISOString();
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    store.addSession(
      {
        id,
        harnessId: 'mock',
        cwd,
        // A repeated path (imported sessions, subagent updates) gets one row: tree item ids must be unique.
        additionalDirectories: [extra, gone, extra],
        archived: false,
        createdAt: at,
        lastSeenAt: at,
      },
      { connected: false },
    );
    store.flush();
    const selection = new SelectionService();
    selection.set(id);
    const git = { branchInfo: () => Promise.resolve(undefined) };
    const decorations = new InfoFileDecorations();
    const provider = new InfoTreeProvider(
      store,
      selection,
      // A stub with only the method Environment reads; the provider's type is the whole service.
      git as unknown as GitService,
      decorations,
      () => false,
    );
    try {
      const top = await provider.getChildren();
      assert.deepEqual(
        top.map((e) => (e.type === 'section' ? e.section : e.type)),
        ['environment', 'files'],
        'Environment without git; no Settings before the agent reports any',
      );
      const env = await infoRows(provider, infoSection(id, 'environment'));
      assert.deepEqual(
        env.map((r) => [r.item.label, r.item.description, r.item.contextValue, r.item.id]),
        [
          [cwd, '', 'sunbeam.info.directory.cwd', `${id}/environment/cwd`],
          [
            extra,
            'additional',
            'sunbeam.info.directory.additional',
            `${id}/environment/dir/${extra}`,
          ],
          [
            gone,
            'additional · not found',
            'sunbeam.info.directory.additional',
            `${id}/environment/dir/${gone}`,
          ],
        ],
        'no branch row outside git',
      );
      assert.equal(
        (await provider.getTreeItem(top[0]!)).contextValue,
        'sunbeam.info.section.environment',
        'no branch review actions without a branch',
      );

      await vscode.commands.executeCommand('sunbeam.info.copyDirectoryPath', env[1]!.element);
      assert.equal(await vscode.env.clipboard.readText(), extra, 'the additional row');
      await vscode.commands.executeCommand('sunbeam.copyWorkingDirectory', env[2]!.element);
      assert.equal(
        await vscode.env.clipboard.readText(),
        gone,
        'a directory row names its own path',
      );
    } finally {
      provider.dispose();
      decorations.dispose();
      await fs.rm(extra, { recursive: true, force: true });
    }
  });
  /** A provider over a plain store, focused on `focus`. */
  function standalone(store: SessionStore, focus: string[]) {
    const selection = new SelectionService();
    selection.set(focus[0]);
    for (const id of focus.slice(1)) selection.drill(id);
    const decorations = new InfoFileDecorations();
    const git = { branchInfo: () => Promise.resolve(undefined) };
    const provider = new InfoTreeProvider(
      store,
      selection,
      // A stub with only the method Environment reads; the provider's type is the whole service.
      git as unknown as GitService,
      decorations,
      () => false,
    );
    return {
      provider,
      dispose: () => {
        provider.dispose();
        decorations.dispose();
      },
    };
  }

  function record(id: string, cwd: string, extra: Partial<SessionRecord> = {}): SessionRecord {
    const at = new Date().toISOString();
    return {
      id,
      harnessId: 'mock',
      cwd,
      additionalDirectories: [],
      archived: false,
      createdAt: at,
      lastSeenAt: at,
      ...extra,
    };
  }

  test('a drilled-in subagent follows the directories its parent changes', async () => {
    const cwd = await fs.realpath(os.tmpdir());
    const id = `inherit-${Date.now()}`;
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    store.addSession(record(id, cwd), { connected: true });
    store.apply(id, [
      { type: 'SubagentUpsert', childId: `${id}-p`, patch: { additionalDirectories: ['/a'] } },
    ]);
    store.apply(`${id}-p`, [{ type: 'SubagentUpsert', childId: `${id}-c`, patch: {} }]);
    store.flush();
    const { provider, dispose } = standalone(store, [id, `${id}-p`, `${id}-c`]);
    let refreshes = 0;
    provider.onDidChangeTreeData(() => refreshes++);
    const dirs = async () =>
      (await infoRows(provider, infoSection(`${id}-c`, 'environment')))
        .filter((r) => r.element.type === 'directory')
        .map((r) => r.item.label);
    try {
      await provider.getChildren();
      assert.deepEqual(await dirs(), [cwd, '/a'], 'inherited from the parent subagent');
      store.apply(id, [{ type: 'SubagentUpsert', childId: `${id}-p`, patch: { title: 'Parent' } }]);
      store.flush();
      assert.equal(refreshes, 0, "an ancestor's other changes do not refresh");
      store.apply(id, [
        { type: 'SubagentUpsert', childId: `${id}-p`, patch: { additionalDirectories: ['/b'] } },
      ]);
      store.flush();
      await waitFor(() => refreshes > 0, 2000, 'refresh after the inherited roots changed');
      await provider.getChildren();
      assert.deepEqual(await dirs(), [cwd, '/b']);
    } finally {
      dispose();
    }
  });

  test('read-only Settings: Agent Instructions does not open the setting for a delegate', async () => {
    const cwd = await fs.realpath(os.tmpdir());
    const caller = `caller-${Date.now()}`;
    const id = `delegate-${Date.now()}`;
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    store.addSession(record(caller, cwd), { connected: true });
    store.addSession(record(id, cwd, { delegate: { callerId: caller } }), {
      connected: true,
      agentInstructions: { status: 'sent', text: 'Keep a checklist' },
    });
    store.flush();
    const { provider, dispose } = standalone(store, [id]);
    try {
      const [other] = await settingsRows(provider, id);
      assert.equal(other?.item.contextValue, 'sunbeam.readOnlyField.other');
      const [instructions] = await infoRows(provider, other.element);
      assert.equal(instructions?.item.label, 'Agent Instructions');
      assert.equal(instructions.item.contextValue, 'sunbeam.readOnlyField.agentInstructions');
      assert.equal(instructions.item.command, undefined, 'no link to the editable setting');
    } finally {
      dispose();
    }
  });
});
