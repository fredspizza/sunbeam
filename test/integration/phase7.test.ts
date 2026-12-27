/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { closeRepositories } from '../support/gitClose';
import { type AttentionNotification } from '../../src/attention/AttentionService';
import { type SunbeamApi } from '../../src/extension';
import { RECORDS_KEY } from '../../src/model/persistence';
import { type SessionRecord } from '../../src/model/types';
import { type PickItem } from '../../src/views/sessionPresentation';
import { defaultViewState, VIEW_STATE_KEY } from '../../src/views/sessionFilters';
import { type SessionsElement } from '../../src/views/SessionsTreeProvider';
import {
  INCLUDE_DIRTY,
  REMOVE,
  REMOVE_AND_BRANCHES,
  SKIP_DIRTY,
  type CleanupResult,
} from '../../src/views/WorktreeCleanup';
import { ScriptedBroker, waitFor } from '../support/fakes';
import { codiconOf } from '../support/treeIcons';
import { commitFile, git } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

function record(id: string, cwd: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  const at = new Date().toISOString();
  return {
    id,
    harnessId: 'mock-p7',
    cwd,
    additionalDirectories: [],
    archived: false,
    createdAt: at,
    lastSeenAt: at,
    ...extra,
  };
}

suite('Phase 7: new session, worktrees, management, attention (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let base: string;
  let repo: string;
  let mainTip: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const ids: string[] = [];
  /** The session the New Session test created in a new worktree (replaced at the end, #33). */
  let worktreeSessionId: string | undefined;
  const provider = () => api.sessionsPanel.provider;
  const idOf = (e: SessionsElement | undefined) =>
    e && e.type !== 'group' ? e.sessionId : undefined;

  /** Adds a store-only session (no agent process) that the suite cleans up. */
  function addSession(r: SessionRecord, connected = false): string {
    api.store.addSession(r, { connected, protocolVersion: 1 });
    ids.push(r.id);
    return r.id;
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    api.setInteractionBroker(new ScriptedBroker());
    const launch = mockLaunch('panel-v1');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-p7',
          displayName: 'Mock P7',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-p7'), 5000, 'phase 7 harness');
    // Inside the workspace folder (VS Code 1.106 opens no repositories outside it through the API).
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    base = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'p7-')));
    repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    mainTip = commitFile(repo, 'a.txt', 'a\n', 'base');
    // The repository is on `feature`; the new worktree starts from `main`.
    git(repo, 'checkout', '-q', '-b', 'feature');
    commitFile(repo, 'f.txt', 'f\n', 'feature work');
  });

  setup(() => {
    prompter.reset();
  });

  suiteTeardown(async () => {
    for (const id of ids) {
      const s = api.store.getSession(id);
      if (s?.connected) await api.sessions.close(id).catch(() => undefined);
      api.store.removeSession(id);
    }
    api.attention.setTestHooks({ windowFocused: undefined, show: undefined });
    await api.workspaceState.update(VIEW_STATE_KEY, undefined);
    api.sessionsPanel.restoreViewState();
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('notifications', undefined, vscode.ConfigurationTarget.Global);
    await config().update('notifyOnTurnEnd', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    try {
      git(repo, 'worktree', 'prune');
    } catch {
      // already gone
    }
    await closeRepositories(base);
    await fs.rm(base, { recursive: true, force: true });
  });

  test('New Session form → New worktree: branch, worktree, baseRef = source, cwd, merge-base, initial prompt', async () => {
    const form = new FormDriver(api);
    prompter.browseValue = repo;
    await form.open();
    await form.set('harness', 'mock-p7');
    form.click('browse');
    await form.until((f) => f.fields.folder.value === repo, 'folder from Browse…');
    let r = await form.until((f) => f.fields.isolation.visible, 'isolation for a git folder');
    assert.deepEqual(r.fields.isolation.choices, ['current', 'worktree']);
    assert.equal(r.fields.branch.visible, false, 'worktree fields only for a new worktree');
    r = await form.set('isolation', 'worktree');
    assert.ok(r.fields.branch.visible && r.fields.source.visible && r.fields.location.visible);
    assert.equal(r.fields.source.value, 'feature', 'source defaults to the current branch');
    assert.deepEqual(r.fields.source.choices.slice(0, 2), ['feature', 'main']);

    // An existing branch is an error at the field; Create is refused.
    await form.set('branch', 'main');
    await form.until((f) => f.fields.branch.error.includes('already exists'), 'branch error');
    form.click('create');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(api.sessionsPanel.newSessionForms.isOpen, 'not created with errors');

    await form.set('branch', 'agent/p7-test');
    const expected = path.join(base, 'repo.worktrees', 'agent-p7-test');
    r = await form.until((f) => f.fields.location.value === expected, 'location from the setting');
    assert.equal(r.fields.branch.error, '', 'error cleared');
    await form.set('source', 'main');
    await form.set('prompt', 'hello from phase 7');
    const created = api.store.getSession(await form.create());
    assert.ok(created, 'a session was created');
    ids.push(created.id);
    worktreeSessionId = created.id;

    const wt = await fs.realpath(expected);
    assert.ok(existsSync(path.join(wt, '.git')), 'worktree created');
    assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'agent/p7-test', 'new branch');
    assert.equal(git(wt, 'rev-parse', 'HEAD'), mainTip, 'branched from the source tip');
    assert.match(git(repo, 'worktree', 'list'), /agent\/p7-test/);
    const r2 = created.record;
    assert.equal(r2.cwd, wt, 'session cwd = worktree');
    assert.equal(r2.baseRef, 'main', 'baseRef = source branch, not the folder branch');
    assert.equal(r2.startCommit, mainTip);
    assert.equal(r2.createdWorktree, wt);
    assert.equal(r2.createdBranch, 'agent/p7-test');
    assert.equal(await fs.realpath(r2.worktreeRepo!), repo);
    assert.equal(api.selection.sessionId, created.id, 'selected');
    assert.ok(api.chat.isOpen(created.id), 'chat opened');

    let mergeBase: string | undefined;
    for (let i = 0; i < 150 && mergeBase !== mainTip; i++) {
      mergeBase = (await api.git.mergeBase(created.id))?.sha;
      if (mergeBase !== mainTip) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(mergeBase, mainTip, 'merge-base equals the source tip');
    await waitFor(
      () => !!api.store.get(created.id)?.lastTurnEndedAt,
      10_000,
      'initial prompt turn',
    );
    const sent = api.store
      .get(created.id)!
      .transcript.find((t) => t.kind === 'message' && t.role === 'user');
    assert.ok(sent?.kind === 'message' && sent.text === 'hello from phase 7');

    // The harness is remembered as last used; Cancel closes the form without creating anything.
    const count = api.store.topLevel().length;
    r = await form.open();
    assert.equal(r.fields.harness.choices[0], 'mock-p7', 'last used harness first');
    assert.equal(r.fields.harness.value, 'mock-p7');
    form.click('cancel');
    await waitFor(() => !api.sessionsPanel.newSessionForms.isOpen, 5000, 'form closed');
    assert.equal(api.store.topLevel().length, count);
  });

  test('worktree cleanup: only our worktrees, default selection, dirty refusal and second confirm, branches', async () => {
    const make = async (branch: string) => {
      const created = await api.worktrees.create({
        repoRoot: repo,
        branch,
        source: 'main',
        path: path.join(base, 'wts', branch),
      });
      return {
        cwd: created.path,
        baseRef: 'main',
        startCommit: created.startCommit,
        createdWorktree: created.path,
        createdBranch: created.branch,
        worktreeRepo: created.repoRoot,
      };
    };
    const clean = addSession(record(`p7-clean-${Date.now()}`, '', await make('p7/clean')));
    const dirtyOrigin = await make('p7/dirty');
    const dirty = addSession(record(`p7-dirty-${Date.now()}`, '', dirtyOrigin), false);
    commitFile(dirtyOrigin.cwd, 'work.txt', 'committed\n', 'unmerged work');
    await fs.writeFile(path.join(dirtyOrigin.cwd, 'scratch.txt'), 'uncommitted\n');
    const active = addSession(record(`p7-active-${Date.now()}`, '', await make('p7/active')), true);
    const archived = addSession(
      record(`p7-arch-${Date.now()}`, '', { ...(await make('p7/archived')), archived: true }),
    );
    // A worktree we did not create, and a record pointing at the main worktree: never touched.
    const foreign = path.join(base, 'foreign');
    git(repo, 'worktree', 'add', '-q', '-b', 'p7/foreign', foreign, 'main');
    const bogus = addSession(
      record(`p7-bogus-${Date.now()}`, repo, { createdWorktree: repo, worktreeRepo: repo }),
    );
    for (const id of [clean, dirty, active, archived, bogus]) {
      const r = api.store.getSession(id)!.record;
      api.store.updateRecord(id, { cwd: r.createdWorktree ?? r.cwd });
    }

    // The service refuses a dirty worktree without force, and the main worktree always.
    await assert.rejects(
      api.worktrees.remove(api.store.getSession(dirty)!.record, { force: false }),
      /modified or untracked|contains modified|untracked/i,
    );
    await assert.rejects(
      api.worktrees.remove(api.store.getSession(bogus)!.record, { force: true }),
      /main worktree/,
    );
    api.store.removeSession(bogus);

    // 1) Defaults; remove the preselected ones with their merged branches.
    const ours = api.store
      .topLevel()
      .filter((x) => x.record.createdWorktree)
      .map((x) => x.id);
    let listed: PickItem[] = [];
    prompter.pickManyWith = (items) => {
      listed = items;
      return items.filter((i) => i.picked);
    };
    prompter.chooseWith = (_m, actions) =>
      actions.includes(REMOVE_AND_BRANCHES) ? REMOVE_AND_BRANCHES : undefined;
    let result = (await vscode.commands.executeCommand<CleanupResult | undefined>(
      'sunbeam.cleanupWorktrees',
    ))!;
    const listedIds = listed.map((i) => i.value);
    assert.deepEqual(
      new Set(listedIds),
      new Set(ours),
      'only worktrees recorded as created by us (no foreign or main worktree)',
    );
    for (const id of [clean, dirty, active, archived]) assert.ok(listedIds.includes(id));
    assert.ok(!listed.some((i) => i.description === foreign || i.description === repo));
    assert.deepEqual(
      listed
        .filter((i) => i.picked)
        .map((i) => i.value)
        .sort(),
      [archived, clean].sort(),
      'preselected: closed or archived AND clean',
    );
    assert.match(
      listed.find((i) => i.value === dirty)?.detail ?? '',
      /1 uncommitted change · ↑1 ↓0 vs main/,
    );
    assert.equal(result.removed.length, 2);
    assert.ok(!existsSync(api.store.getSession(clean)!.record.cwd));
    assert.equal(api.store.getSession(clean)!.record.createdWorktree, undefined, 'forgotten');
    assert.deepEqual(
      Object.values(result.branches),
      ['deleted', 'deleted'],
      'merged branches deleted',
    );
    assert.throws(() => git(repo, 'rev-parse', '--verify', 'refs/heads/p7/clean'));
    assert.ok(existsSync(foreign), 'foreign worktree untouched');

    // 2) The dirty one: skipped at the second confirm, then also when that confirm is cancelled.
    prompter.reset();
    prompter.pickManyWith = (items) => items.filter((i) => i.value === dirty);
    prompter.chooseWith = (_m, actions) => (actions.includes(REMOVE) ? REMOVE : SKIP_DIRTY);
    result = (await vscode.commands.executeCommand<CleanupResult | undefined>(
      'sunbeam.cleanupWorktrees',
    ))!;
    assert.deepEqual(result.removed, []);
    assert.equal(result.skipped.length, 1);
    assert.equal(prompter.choices[1]?.actions[0], INCLUDE_DIRTY, 'second explicit confirm');
    prompter.chooseWith = (_m, actions) => (actions.includes(REMOVE) ? REMOVE : undefined);
    assert.equal(await vscode.commands.executeCommand('sunbeam.cleanupWorktrees'), undefined);
    assert.ok(existsSync(path.join(dirtyOrigin.cwd, 'scratch.txt')), 'dirty worktree kept');

    // 3) Included at the second confirm: removed with --force; its unmerged branch is kept.
    prompter.chooseWith = (_m, actions) =>
      actions.includes(REMOVE_AND_BRANCHES) ? REMOVE_AND_BRANCHES : INCLUDE_DIRTY;
    result = (await vscode.commands.executeCommand<CleanupResult | undefined>(
      'sunbeam.cleanupWorktrees',
    ))!;
    assert.equal(result.removed.length, 1);
    assert.ok(!existsSync(dirtyOrigin.cwd));
    assert.deepEqual(Object.values(result.branches), ['notMerged']);
    assert.ok(git(repo, 'rev-parse', '--verify', 'refs/heads/p7/dirty'), 'unmerged branch kept');

    // 4) Archiving a session that owns a clean worktree offers to remove it.
    prompter.reset();
    prompter.chooseWith = (_m, actions) => actions[0];
    await vscode.commands.executeCommand('sunbeam.archiveSession', active);
    assert.match(prompter.choices[0]?.message ?? '', /Remove the worktree/);
    assert.equal(api.store.getSession(active)!.record.archived, true);
    assert.equal(api.store.getSession(active)!.connected, false, 'archive closes the session');
    assert.equal(api.store.getSession(active)!.record.createdWorktree, undefined);
  });

  test('Delete Session with Remove Worktree: the agent deletes the session first, then the worktree goes', async () => {
    const created = await api.worktrees.create({
      repoRoot: repo,
      branch: 'p7/delete',
      source: 'main',
      path: path.join(base, 'wts', 'p7-delete'),
    });
    const session = await api.sessions.startSession('mock-p7', created.path);
    api.store.updateRecord(session.id, {
      baseRef: 'main',
      startCommit: created.startCommit,
      createdWorktree: created.path,
      createdBranch: created.branch,
      worktreeRepo: created.repoRoot,
    });
    assert.ok(api.store.getSession(session.id)?.capabilities?.delete, 'the agent supports delete');
    prompter.reset();
    prompter.chooseWith = (_m, actions) => actions[0];
    await vscode.commands.executeCommand('sunbeam.deleteSession', session.id);
    assert.match(prompter.choices[0]?.message ?? '', /Remove the worktree/);
    // #236 review: removing the worktree first closed the connection, and the agent's delete then failed.
    assert.equal(api.store.get(session.id), undefined, 'the session is deleted');
    assert.ok(!existsSync(created.path), 'and its worktree removed');
  });

  test('group, filter and archive persist across a reload and render', async () => {
    const a = addSession(record(`p7-g-a-${Date.now()}`, repo, { titleOverride: 'Alpha task' }));
    const b = addSession(
      record(`p7-g-b-${Date.now()}`, repo, { harnessId: 'other', titleOverride: 'Beta task' }),
    );
    api.store.flush();
    prompter.pickWith = (items) => items.find((i) => i.value === '$new');
    prompter.inputValue = 'Reviews';
    await vscode.commands.executeCommand('sunbeam.moveToGroup', a);
    await vscode.commands.executeCommand('sunbeam.groupBy.custom');
    prompter.inputValue = 'task';
    await vscode.commands.executeCommand('sunbeam.filter.text');
    prompter.pickManyWith = (items) =>
      items.filter((i) => i.value === 'mock-p7' || i.value === 'other');
    await vscode.commands.executeCommand('sunbeam.filter.harness');
    await vscode.commands.executeCommand('sunbeam.archiveSession', b);
    api.store.flush();

    const render = () => {
      api.store.flush();
      return provider()
        .getChildren()
        .map((g) => {
          const item = provider().getTreeItem(g);
          return [
            item.label,
            item.description,
            provider()
              .getChildren(g)
              .map((e) => idOf(e)),
          ];
        });
    };
    const expected = [['Reviews', '1', [a]]];
    assert.deepEqual(render(), expected, 'custom group with count; archived hidden');
    assert.equal(api.sessionsPanel.treeView.description, 'Filtered: Mock P7, other · "task"');

    // Persisted: view state and records survive a reload.
    await waitFor(
      () => {
        const stored = api.workspaceState.get<SessionRecord[]>(RECORDS_KEY) ?? [];
        const sa = stored.find((r) => r.id === a);
        const sb = stored.find((r) => r.id === b);
        return sa?.group === 'Reviews' && sb?.archived === true;
      },
      5000,
      'records persisted',
    );
    assert.deepEqual(api.workspaceState.get(VIEW_STATE_KEY), {
      groupBy: 'custom',
      filter: { states: [], harnesses: ['mock-p7', 'other'], needsAttention: false, text: 'task' },
    });
    provider().setViewState(defaultViewState());
    api.sessionsPanel.treeView.description = '';
    api.sessionsPanel.restoreViewState();
    assert.deepEqual(render(), expected, 'same rendering after reload');

    await vscode.commands.executeCommand('sunbeam.showArchived');
    const withArchived = render();
    assert.deepEqual(withArchived[0], ['Reviews', '1', [a]]);
    assert.deepEqual(withArchived[1]?.[2], [b]);
    const bItem = provider().getTreeItem(provider().sessionElement(b));
    assert.match(String(bItem.description), /^archived · /, 'dimmed: "archived"');
    assert.equal(codiconOf(bItem), 'archive');
    await vscode.commands.executeCommand('sunbeam.hideArchived');
    await vscode.commands.executeCommand('sunbeam.filter.clear');
    await vscode.commands.executeCommand('sunbeam.groupBy.none');
    assert.equal(api.sessionsPanel.treeView.description, '');
  });

  test('attention: badge, status bar and notification policy with fake window focus', async () => {
    const shown: AttentionNotification[] = [];
    let focused = true;
    let now = 1_000_000;
    api.attention.setTestHooks({
      windowFocused: () => focused,
      show: (n) => {
        shown.push(n);
        return Promise.resolve(undefined);
      },
      now: () => now,
    });
    // Only this test's sessions count: archive leftovers from other suites would skew the numbers.
    const s = addSession(
      record(`p7-att-${Date.now()}`, repo, { titleOverride: 'Attentive' }),
      true,
    );
    api.store.flush();
    api.attention.refresh();
    const base = api.attention.summary;
    await config().update('notifications', 'whenUnfocused', vscode.ConfigurationTarget.Global);

    // Focused, chat not visible → notify (whenUnfocused = window unfocused OR chat not visible).
    api.store.addPending({
      key: 'p7-k1',
      sessionId: s,
      kind: 'permission',
      title: 'Edit a.txt',
      createdAt: new Date().toISOString(),
    });
    await waitFor(() => shown.length === 1, 3000, 'notification');
    assert.equal(shown[0]?.message, 'Attentive needs your input: Edit a.txt');
    assert.deepEqual(shown[0].actions, ['Open', 'Dismiss']);
    const badge = api.sessionsPanel.treeView.badge;
    assert.equal(badge?.value, base.needsYou.length + 1);
    assert.match(badge.tooltip, /Attentive: Edit a\.txt/);
    assert.match(api.attention.statusBar.text, /needs you$/);
    assert.ok(api.attention.statusBar.backgroundColor, 'warning background');

    // A burst within 10 s is coalesced.
    api.store.removePending('p7-k1');
    api.store.flush();
    api.store.addPending({
      key: 'p7-k2',
      sessionId: s,
      kind: 'permission',
      title: 'Again',
      createdAt: '',
    });
    api.store.flush();
    api.attention.refresh();
    assert.equal(shown.length, 1, 'coalesced');

    // Chat visible and window focused → no notification; the tab title carries "● ".
    api.chat.open(s);
    await waitFor(() => api.chat.isVisible(s), 3000, 'chat visible');
    await waitFor(() => api.chat.panelFor(s)?.title.startsWith('● ') === true, 3000, 'tab prefix');
    api.store.removePending('p7-k2');
    api.store.flush();
    api.attention.refresh();
    now += 20_000;
    api.store.addPending({
      key: 'p7-k3',
      sessionId: s,
      kind: 'permission',
      title: 'Seen',
      createdAt: '',
    });
    api.store.flush();
    api.attention.refresh();
    assert.equal(shown.length, 1, 'chat visible and window focused');

    // Window not focused → notify even with the chat visible; "never" silences everything.
    api.store.removePending('p7-k3');
    api.store.flush();
    api.attention.refresh();
    now += 20_000;
    focused = false;
    api.store.addPending({
      key: 'p7-k4',
      sessionId: s,
      kind: 'permission',
      title: 'Away',
      createdAt: '',
    });
    await waitFor(() => shown.length === 2, 3000, 'unfocused notification');
    api.store.removePending('p7-k4');
    await config().update('notifications', 'never', vscode.ConfigurationTarget.Global);
    api.store.flush();
    api.attention.refresh();
    now += 20_000;
    api.store.addPending({
      key: 'p7-k5',
      sessionId: s,
      kind: 'permission',
      title: 'Never',
      createdAt: '',
    });
    api.store.flush();
    api.attention.refresh();
    assert.equal(shown.length, 2, 'policy never');

    // Status bar click opens the chat of the first session needing input.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('sunbeam.focusAttention');
    assert.ok(api.chat.isOpen(api.attention.summary.needsYou[0]!.id));
    api.store.removePending('p7-k5');
    api.store.flush();
    api.attention.refresh();
    assert.equal(api.chat.panelFor(s)?.title.startsWith('● ') ?? false, false);

    // Turn-end notices are opt-in.
    await config().update('notifications', 'always', vscode.ConfigurationTarget.Global);
    api.store.recordTurnEnd(s, 'end_turn');
    api.store.flush();
    api.attention.refresh();
    assert.equal(shown.length, 2, 'onTurnEnd off by default');
    await config().update('notifyOnTurnEnd', true, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    now += 20_000;
    api.store.recordTurnEnd(s, 'end_turn');
    api.store.flush();
    api.attention.refresh();
    assert.equal(shown.at(-1)?.message, 'Attentive finished its turn');
  });
  test('New Session from This One (#33): prefilled form; the new session replaces the closed one', async () => {
    const oldId = worktreeSessionId;
    assert.ok(oldId, 'the worktree session of the New Session test');
    const old = api.store.getSession(oldId)!;
    const wt = old.record.createdWorktree!;
    api.sessions.rename(oldId, 'Fix the plans');
    api.sessions.setGroup(oldId, 'Team A');
    await api.sessions.close(oldId);

    const form = new FormDriver(api);
    const r = await form.open('sunbeam.newSessionFromSession', oldId);
    assert.equal(r.fields.harness.value, 'mock-p7', 'harness from the old session');
    assert.equal(r.fields.folder.value, old.record.cwd, 'its folder');
    assert.equal(r.fields.isolation.value, 'current', 'its checkout as is');
    assert.match(r.replaces, /archives "Fix the plans"/);
    assert.equal(r.fields.title.value, 'Fix the plans', 'its title (#34)');
    await form.set('prompt', 'carry on');
    const newId = await form.create();
    ids.push(newId);

    const before = api.store.getSession(oldId)!.record;
    const after = api.store.getSession(newId)!.record;
    assert.equal(before.archived, true, 'the old session is archived');
    assert.equal(before.createdWorktree, undefined, 'it no longer owns the worktree');
    assert.equal(after.cwd, old.record.cwd);
    assert.equal(after.titleOverride, 'Fix the plans', 'the new one takes its place');
    assert.equal(after.group, 'Team A');
    assert.equal(after.createdWorktree, wt, 'and owns the worktree now');
    assert.equal(after.createdBranch, 'agent/p7-test');
    assert.equal(after.baseRef, 'main', 'same base for diffs');
    assert.equal(after.startCommit, mainTip);
    assert.equal(api.selection.sessionId, newId, 'selected');
    assert.ok(api.chat.isOpen(newId), 'chat opened');

    // A connected session is not replaced.
    await vscode.commands.executeCommand('sunbeam.newSessionFromSession', newId);
    assert.equal(api.sessionsPanel.newSessionForms.isOpen, false);
  });
});
