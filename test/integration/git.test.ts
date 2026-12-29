/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { closeRepositories } from '../support/gitClose';
import { type SunbeamApi } from '../../src/extension';
import { type SessionRecord, type SubagentNode } from '../../src/model/types';
import { infoFileUri } from '../../src/views/FileDecorations';
import { type InfoElement } from '../../src/views/InfoTreeProvider';
import { waitFor } from '../support/fakes';
import { commitFile, git } from '../support/gitRepo';

const EXTENSION_ID = 'soliscode.sunbeam';

function record(id: string, cwd: string, extra: Partial<SessionRecord>): SessionRecord {
  const at = new Date().toISOString();
  return {
    id,
    harnessId: 'git-test',
    cwd,
    additionalDirectories: [],
    archived: false,
    createdAt: at,
    lastSeenAt: at,
    ...extra,
  };
}

suite('Git integration and links (integration, temp repositories)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let base: string;
  let repo: string;
  let worktree: string;
  let m1: string;
  let featureTip: string;
  const S = `git-session-${Date.now()}`;

  const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    // Inside the workspace folder: VS Code 1.106's Git extension does not open repositories outside the
    // workspace through the API (they count as "parent folder" repositories). Outside worktrees: last test.
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    base = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'run-')));
    repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    await fs.writeFile(path.join(repo, 'c.txt'), 'c1\n');
    m1 = commitFile(repo, 'a.txt', 'a1\n', 'base');
    git(repo, 'checkout', '-q', '-b', 'feature');
    commitFile(repo, 'a.txt', 'a2\n', 'modify a');
    commitFile(repo, 'b.txt', 'b\n', 'add b');
    git(repo, 'rm', '-q', 'c.txt');
    git(repo, 'commit', '-q', '-m', 'delete c');
    featureTip = git(repo, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo, 'u.txt'), 'untracked\n');

    // A session that started on `feature` right after it branched from main.
    api.store.addSession(record(S, repo, { baseRef: 'main', startCommit: m1 }), {
      connected: false,
    });
    await waitFor(() => api.store.get(S)?.branch === 'feature', 15_000, 'branch from the Git API');
  });

  suiteTeardown(async () => {
    for (const id of api.store.topLevel().map((s) => s.id)) {
      if (id.startsWith('git-session-')) api.store.removeSession(id);
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await closeRepositories(base);
    await fs.rm(base, { recursive: true, force: true });
  });

  test('merge-base: baseRef vs HEAD; on the base branch → its upstream, else HEAD (#107); deleted base → default branch', async () => {
    assert.deepEqual(await api.git.mergeBase(S), {
      sha: m1,
      source: 'merge-base',
      against: 'main',
    });

    const onBase = path.join(base, 'on-base');
    await fs.mkdir(onBase);
    git(onBase, 'init', '-q', '-b', 'main');
    const first = commitFile(onBase, 'x.txt', '1\n', 'one');
    const second = commitFile(onBase, 'x.txt', '2\n', 'two');
    const S2 = `${S}-on-base`;
    api.store.addSession(record(S2, onBase, { baseRef: 'main', startCommit: first }), {
      connected: false,
    });
    // Polls an async value: the Git extension sees pushes and upstream changes after a moment.
    const until = async <T>(get: () => Promise<T>, ok: (v: T) => boolean, what: string) => {
      const start = Date.now();
      let v = await get();
      while (!ok(v)) {
        if (Date.now() - start > 15_000)
          assert.fail(`Timed out waiting for ${what}: ${JSON.stringify(v)}`);
        await new Promise((r) => setTimeout(r, 100));
        v = await get();
      }
      return v;
    };
    // No upstream: only uncommitted changes, never everything since the start commit.
    assert.deepEqual(await api.git.mergeBase(S2), { sha: second, source: 'head' });
    assert.deepEqual(await api.git.branchChanges(S2), [], 'clean tree, no upstream');

    // Upstream with `one` pushed: `two` is unpushed and shows up, with an uncommitted file.
    const remote = path.join(base, 'on-base-remote.git');
    git(base, 'init', '-q', '--bare', remote);
    git(onBase, 'remote', 'add', 'origin', remote);
    git(onBase, 'push', '-q', 'origin', `${first}:refs/heads/main`);
    git(onBase, 'fetch', '-q', 'origin');
    git(onBase, 'branch', '-q', '--set-upstream-to', 'origin/main');
    await fs.writeFile(path.join(onBase, 'new.txt'), 'new\n');
    await until(
      () => api.git.mergeBase(S2),
      (r) => r?.source === 'upstream',
      'the upstream merge-base',
    );
    assert.deepEqual(await api.git.mergeBase(S2), {
      sha: first,
      source: 'upstream',
      against: 'origin/main',
    });
    assert.equal((await api.git.branchInfo(S2))?.baseRef, 'origin/main', 'Branch row base');
    const unpushed = await until(
      () => api.git.branchChanges(S2),
      (c) => c?.length === 2,
      'unpushed and untracked changes',
    );
    assert.deepEqual(
      unpushed?.map((c) => [path.basename(c.path), c.status]),
      [
        ['new.txt', 'U'],
        ['x.txt', 'M'],
      ],
    );

    // Pushed and clean: the list is empty although the session started at `one`.
    await fs.rm(path.join(onBase, 'new.txt'));
    // At once, without polling: untracked files come from git, not from the Git extension's state, which
    // lags while the window has no focus or one of its operations runs (#109).
    assert.deepEqual(
      (await api.git.branchChanges(S2))?.map((c) => [path.basename(c.path), c.status]),
      [['x.txt', 'M']],
      'a deleted untracked file leaves the list immediately',
    );
    // Sunbeam's own ref watcher reports ref changes (#170); it does not depend on the window's focus the way the
    // Git extension's refresh does. Compared by real path: the temporary folder may sit behind a symlink (macOS).
    const onBaseReal = await fs.realpath(onBase);
    let refEvents = 0;
    const sub = api.git.onDidChangeRefs((root) => {
      void fs.realpath(root).then((r) => {
        if (r === onBaseReal) refEvents++;
      });
    });
    const refEventsAbove = (n: number, what: string) =>
      until(
        () => Promise.resolve(refEvents),
        (c) => c > n,
        what,
      );
    try {
      git(onBase, 'push', '-q', 'origin', 'main');
      // At once: the upstream commit comes from git, not from the Git extension's cached state (#170).
      assert.deepEqual(await api.git.branchChanges(S2), [], 'an empty list right after push');
      await refEventsAbove(0, 'a ref change event after push');
      // A ref-only change, once the push's events have settled: nothing but the remote-tracking ref moves, so only
      // the ref watcher can report it.
      await new Promise((r) => setTimeout(r, 500));
      const before = refEvents;
      git(onBase, 'update-ref', 'refs/remotes/origin/main', first);
      await refEventsAbove(before, 'a ref change event after update-ref');
      assert.deepEqual(
        (await api.git.branchChanges(S2))?.map((c) => [path.basename(c.path), c.status]),
        [['x.txt', 'M']],
        'unpushed again once the remote-tracking ref moved back',
      );
      git(onBase, 'update-ref', 'refs/remotes/origin/main', second);
    } finally {
      sub.dispose();
    }
    assert.deepEqual(await api.git.mergeBase(S2), {
      sha: second,
      source: 'upstream',
      against: 'origin/main',
    });

    const S3 = `${S}-gone`;
    api.store.addSession(record(S3, repo, { baseRef: 'deleted-branch', startCommit: m1 }), {
      connected: false,
    });
    assert.deepEqual(await api.git.mergeBase(S3), {
      sha: m1,
      source: 'default-branch',
      against: 'main',
    });
    assert.equal(
      (await api.git.branchInfo(S3))?.baseRef,
      'main',
      'the Branch row shows the base in use, not the deleted one (#44)',
    );
  });

  test('all branch changes: committed and uncommitted vs the merge-base, plus untracked', async () => {
    const changes = await api.git.branchChanges(S);
    assert.deepEqual(
      changes?.map((c) => [path.basename(c.path), c.status]),
      [
        ['a.txt', 'M'],
        ['b.txt', 'A'],
        ['c.txt', 'D'],
        ['u.txt', 'U'],
      ],
    );
  });

  test('file diff opens against the merge-base; added and deleted files get an empty side', async () => {
    assert.equal(await api.links.openFileDiff(S, path.join(repo, 'a.txt')), 'merge-base');
    let input = activeTab()?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff, 'a diff editor');
    assert.equal(input.original.scheme, 'git');
    assert.equal(
      (JSON.parse(input.original.query) as { ref: string }).ref,
      m1,
      'left side at the merge-base',
    );
    assert.equal(input.modified.fsPath, path.join(repo, 'a.txt'));
    assert.equal(activeTab()?.label, 'a.txt (merge-base ↔ working tree)');

    await api.links.openFileDiff(S, path.join(repo, 'b.txt'));
    input = activeTab()?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff);
    assert.equal(input.original.scheme, 'sunbeam-edit', 'added: empty left side');

    assert.equal(await api.links.openFileDiff(S, path.join(repo, 'c.txt')), 'merge-base');
    input = activeTab()?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff);
    assert.equal(input.original.scheme, 'git');
    assert.equal(input.modified.scheme, 'sunbeam-edit', 'deleted: empty right side');

    // #158: a file on neither side opens nothing (it used to open a diff of two empty documents).
    const tabsBefore = vscode.window.tabGroups.all.flatMap((g) => g.tabs).length;
    assert.equal(await api.links.openFileDiff(S, path.join(repo, 'never-existed.txt')), 'nothing');
    assert.equal(vscode.window.tabGroups.all.flatMap((g) => g.tabs).length, tabsBefore);

    await api.links.openChangesVsHead(path.join(repo, 'a.txt'));
    input = activeTab()?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff);
    assert.equal((JSON.parse(input.original.query) as { ref: string }).ref, 'HEAD');
  });

  test('Open All Changes opens a multi-diff titled with the branch and merge-base', async () => {
    await api.links.openAllChanges(S);
    await waitFor(
      () => activeTab()?.label.startsWith('feature vs merge-base') === true,
      5000,
      'multi-diff',
    );
    // VS Code appends the file count; `TabInputTextMultiDiff` is not in the 1.106 API, so the label is
    // the observable part: modified, added, deleted and untracked files.
    assert.equal(activeTab()?.label, `feature vs merge-base (${m1.slice(0, 7)}) (4 files)`);
  });

  test('Open All Changes with a filter (#158): refused changes are left out and counted', async () => {
    const seen: string[][] = [];
    const shown = await api.links.openAllChanges(S, (paths) => {
      seen.push([...paths]);
      return Promise.resolve(path.basename(paths[0]!) !== 'a.txt');
    });
    assert.deepEqual(shown, { shown: 3, hidden: 1 });
    assert.equal(seen.length, 4, 'every change is checked');
    await waitFor(
      () => activeTab()?.label === `feature vs merge-base (${m1.slice(0, 7)}) (3 files)`,
      5000,
      'multi-diff without the refused file',
    );
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    const nothing = await api.links.openAllChanges(S, () => Promise.resolve(false));
    assert.deepEqual(nothing, { shown: 0, hidden: 4 });
    assert.notEqual(
      activeTab()?.label.startsWith('feature vs merge-base'),
      true,
      'no empty multi-diff',
    );
  });

  test('a worktree subagent gets its own branch, base (parent branch) and merge-base', async () => {
    worktree = path.join(base, 'repo-wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', worktree);
    const child = `${S}-wt-child`;
    api.store.apply(S, [{ type: 'SubagentUpsert', childId: child, patch: { cwd: worktree } }]);
    await waitFor(
      () => (api.store.get(child) as SubagentNode | undefined)?.isWorktree === true,
      15_000,
      'isWorktree',
    );
    await waitFor(() => api.store.get(child)?.branch === 'wt-branch', 15_000, 'worktree branch');
    const info = await api.git.branchInfo(child);
    assert.deepEqual(info, { branch: 'wt-branch', baseRef: 'feature' });
    commitFile(worktree, 'w.txt', 'w\n', 'work in worktree');
    await waitFor(() => api.store.get(child)?.branch === 'wt-branch', 5000, 'still on wt-branch');
    const mb = await api.git.mergeBase(child);
    assert.deepEqual(mb, { sha: featureTip, source: 'merge-base', against: 'feature' });
  });

  test('Modified Files: all-branch-changes view with status letters, agent marker, per-session toggle', async () => {
    const files = async () => {
      const provider = api.infoPanel.provider;
      const sections = await provider.getChildren();
      const section = sections.find(
        (e: InfoElement) => e.type === 'section' && e.section === 'files',
      );
      assert.ok(section, 'Modified Files section');
      const out: [string, string][] = [];
      for (const row of await provider.getChildren(section)) {
        if (row.type !== 'file') continue;
        const item = await provider.getTreeItem(row);
        const label = typeof item.label === 'string' ? item.label : (item.label?.label ?? '');
        out.push([label, typeof item.description === 'string' ? item.description : '']);
      }
      return out;
    };
    api.store.recordFileWrite(S, path.join(repo, 'a.txt'));
    api.store.flush();
    await api.sessionsPanel.select(S);
    assert.equal(api.infoPanel.provider.showsBranchChanges, false, 'default view: agent');
    assert.deepEqual(
      (await files()).map(([label]) => label),
      ['a.txt'],
    );
    await vscode.commands.executeCommand('sunbeam.info.showBranchChanges');
    assert.deepEqual(await files(), [
      ['a.txt', 'agent'],
      ['b.txt', ''],
      ['c.txt', ''],
      ['u.txt', ''],
    ]);
    const letter = (name: string) =>
      api.infoPanel.decorations.provideFileDecoration(infoFileUri(S, path.join(repo, name)))?.badge;
    assert.deepEqual(['a.txt', 'b.txt', 'c.txt', 'u.txt'].map(letter), ['M', 'A', 'D', 'U']);
    assert.equal(
      api.infoPanel.decorations.provideFileDecoration(vscode.Uri.file(path.join(repo, 'a.txt'))),
      undefined,
      'Explorer and SCM URIs are never decorated',
    );

    // The toggle is remembered per session.
    await api.sessionsPanel.select(`${S}-on-base`);
    assert.equal(api.infoPanel.provider.showsBranchChanges, false);
    await api.sessionsPanel.select(S);
    assert.equal(api.infoPanel.provider.showsBranchChanges, true);
    await vscode.commands.executeCommand('sunbeam.info.showAgentChanges');
    // Back in the agent view, the branch view's letters go (#175): a.txt is committed, so clean in Source Control.
    assert.deepEqual(
      (await files()).map(([label]) => label),
      ['a.txt'],
    );
    assert.deepEqual(['a.txt', 'b.txt', 'c.txt', 'u.txt'].map(letter), [
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("Modified Files: a commit clears the committed files' status letters (#175)", async () => {
    // Its own repository: the commit leaves the other tests' repository alone.
    const dir = path.join(base, 'commit-clears');
    await fs.mkdir(dir);
    git(dir, 'init', '-q', '-b', 'main');
    commitFile(dir, 'x.txt', '1\n', 'one');
    const S3 = `${S}-commit`;
    api.store.addSession(record(S3, dir, { baseRef: 'main' }), { connected: false });
    await waitFor(() => api.store.get(S3)?.branch === 'main', 15_000, 'repository opened');
    const x = path.join(dir, 'x.txt');
    const y = path.join(dir, 'y.txt');
    await fs.writeFile(x, '2\n');
    await fs.writeFile(y, 'new\n');
    api.store.recordFileWrite(S3, x);
    api.store.recordFileWrite(S3, y);
    api.store.flush();
    await api.sessionsPanel.select(S3);
    assert.equal(api.infoPanel.provider.showsBranchChanges, false, 'agent view');

    // Reads the Modified Files rows as the tree does (which sets the letters), then the letters.
    const letters = async () => {
      const provider = api.infoPanel.provider;
      const section = (await provider.getChildren()).find(
        (e: InfoElement) => e.type === 'section' && e.section === 'files',
      );
      assert.ok(section, 'Modified Files section');
      await provider.getChildren(section);
      return [x, y].map(
        (f) => api.infoPanel.decorations.provideFileDecoration(infoFileUri(S3, f))?.badge,
      );
    };
    const until = async (want: (string | undefined)[], what: string) => {
      const start = Date.now();
      let got = await letters();
      while (JSON.stringify(got) !== JSON.stringify(want)) {
        if (Date.now() - start > 15_000)
          assert.fail(`Timed out waiting for ${what}: ${JSON.stringify(got)}`);
        await new Promise((r) => setTimeout(r, 100));
        got = await letters();
      }
    };
    await until(['M', 'U'], 'letters of the changed files');
    git(dir, 'add', 'x.txt');
    git(dir, 'commit', '-q', '-m', 'commit x');
    await until([undefined, 'U'], 'the committed file without a letter');
  });

  test('a branch switch in the repository updates the Info panel', async () => {
    await api.sessionsPanel.select(S);
    const branchRow = async () => {
      const sections = await api.infoPanel.provider.getChildren();
      const environment = sections.find(
        (e: InfoElement) => e.type === 'section' && e.section === 'environment',
      );
      if (!environment) return undefined;
      // The branch row comes first in Environment (#203).
      const row = (await api.infoPanel.provider.getChildren(environment)).find(
        (e) => e.type === 'branch',
      );
      return row ? (await api.infoPanel.provider.getTreeItem(row)).label : undefined;
    };
    assert.equal(await branchRow(), 'feature');
    git(repo, 'checkout', '-q', '-b', 'feature-2');
    await waitFor(
      () => api.store.get(S)?.branch === 'feature-2',
      20_000,
      'branch switch picked up',
    );
    assert.equal(await branchRow(), 'feature-2');
  });

  test('a worktree outside the workspace folders is watched for branch switches', async function () {
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-git-wt-')));
    try {
      const wt = path.join(outside, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'outside-branch', wt);
      if (!(await api.git.repositoryRoot(wt))) {
        // VS Code 1.106's Git extension refuses repositories outside the workspace: git sections hide.
        this.skip();
      }
      const child = `${S}-outside-child`;
      api.store.apply(S, [{ type: 'SubagentUpsert', childId: child, patch: { cwd: wt } }]);
      await waitFor(
        () => api.store.get(child)?.branch === 'outside-branch',
        15_000,
        'outside branch',
      );
      git(wt, 'checkout', '-q', '-b', 'outside-branch-2');
      await waitFor(
        () => api.store.get(child)?.branch === 'outside-branch-2',
        20_000,
        'branch switch in an outside worktree picked up',
      );
    } finally {
      // Nothing may reopen the worktree's repository once it is closed: forget the subagent first.
      api.store.removeSession(`${S}-outside-child`);
      await closeRepositories(outside);
      git(repo, 'worktree', 'remove', '--force', path.join(outside, 'wt'));
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  test('the built-in Source Control Graph command exists and opens', async () => {
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('workbench.scm.history.focus'));
    assert.equal(await api.links.openInBuiltInGraph(S), 'builtin');
  });

  test('a session outside any git repository gets no graph (#158)', async () => {
    const plain = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-158-plain-')));
    const id = `${S}-plain`;
    api.store.addSession(record(id, plain, {}), { connected: false });
    try {
      assert.equal(await api.links.openBranchGraph(id), 'no-repository');
      await fs.writeFile(path.join(plain, 'f.txt'), 'x');
      assert.equal(await api.links.openFileDiff(id, path.join(plain, 'f.txt')), 'file');
      assert.equal(await api.links.openFileDiff(id, path.join(plain, 'gone.txt')), 'nothing');
    } finally {
      api.store.removeSession(id);
      await fs.rm(plain, { recursive: true, force: true });
    }
  });
});
