/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { GITHUB_COMMANDS } from '../../src/links/githubActions';
import { FINDING_FORMAT_INTRO } from '../../src/prompts/variables';
import { waitFor } from '../support/fakes';
import { commitFile, git } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const GITHUB_URL = 'https://github.com/soliscode/sunbeam.git';

/** Shaped like the GitHub Pull Requests extension's `IssueModel` (0.188.0). */
function issueModel(): Record<string, unknown> {
  return {
    number: 154,
    title: 'GitHub Pull Requests integration',
    body: 'Add Sunbeam actions.',
    html_url: 'https://github.com/soliscode/sunbeam/issues/154',
    remote: { owner: 'soliscode', repositoryName: 'sunbeam' },
  };
}

/** Shaped like a `PRNode` with its `PullRequestModel`. */
function prNode(repo = 'sunbeam'): Record<string, unknown> {
  const ref = (name: string) => ({ ref: name, owner: 'soliscode', name: repo });
  return {
    pullRequestModel: {
      number: 7,
      title: 'Fix it',
      body: 'Fixes the thing.',
      html_url: `https://github.com/soliscode/${repo}/pull/7`,
      base: ref('main'),
      head: ref('fix/it'),
    },
  };
}

suite('GitHub Pull Requests actions (integration, #154)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let base: string;
  let bare: string;
  let repo: string;
  let sessionId: string;
  let fixTip: string;
  let pullTip: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const form = () => new FormDriver(api);
  const forms = () => api.sessionsPanel.newSessionForms;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    const launch = mockLaunch('composer-row');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-gh',
          displayName: 'Mock GitHub',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-gh'), 5000, 'GitHub harness');
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    base = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'gh-')));

    // A bare "GitHub" repository: main, the pull request's branch, and refs/pull/7/head (a fork's commit).
    const seed = path.join(base, 'seed');
    await fs.mkdir(seed);
    git(seed, 'init', '-q', '-b', 'main');
    commitFile(seed, 'a.txt', 'base\n', 'base');
    git(seed, 'checkout', '-q', '-b', 'fix/it');
    fixTip = commitFile(seed, 'a.txt', 'fixed\n', 'fix it');
    git(seed, 'checkout', '-q', '-b', 'fork', 'main');
    pullTip = commitFile(seed, 'b.txt', 'fork\n', 'from a fork');
    git(seed, 'checkout', '-q', 'main');
    bare = path.join(base, 'remote.git');
    git(base, 'clone', '-q', '--bare', seed, bare);
    git(bare, 'update-ref', 'refs/pull/7/head', pullTip);
    git(bare, 'branch', '-D', 'fork');

    // The clone: `origin` names the GitHub repository (never fetched here), `local` is the bare one.
    repo = path.join(base, 'repo');
    git(base, 'clone', '-q', bare, repo);
    git(repo, 'remote', 'rename', 'origin', 'local');
    git(repo, 'remote', 'add', 'origin', GITHUB_URL);

    // The session works in a linked worktree: the forms must still use the main clone (#154 review).
    const linked = path.join(base, 'linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'session', linked);
    sessionId = (await api.sessions.startSession('mock-gh', linked)).id;
    api.chat.open(sessionId);
    await waitFor(() => api.chat.rendered(sessionId)?.composerEnabled === true, 10_000, 'ready');
  });

  suiteTeardown(async () => {
    if (forms().isOpen) form().click('cancel');
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(base, { recursive: true, force: true });
  });

  async function cancelForm(): Promise<void> {
    form().click('cancel');
    await waitFor(() => !forms().isOpen, 5000, 'form closed');
  }

  test('commands are contributed to issue and pull request rows only', () => {
    const pkg = ext().packageJSON as {
      contributes: { menus: Record<string, { command: string; when?: string }[]> };
    };
    const rows = pkg.contributes.menus['view/item/context']!.filter((m) =>
      m.command.startsWith('sunbeam.github.'),
    );
    assert.deepEqual(rows.map((m) => m.command).sort(), Object.values(GITHUB_COMMANDS).sort());
    for (const m of rows) assert.match(m.when ?? '', /^view == (issues|pr):github && viewItem =~/);
    const palette = pkg.contributes.menus['commandPalette']!;
    for (const id of Object.values(GITHUB_COMMANDS))
      assert.ok(
        palette.some((m) => m.command === id && m.when === 'false'),
        id,
      );
  });

  test('Start Session for Issue: the form on a new worktree of the clone, with the issue prompt', async () => {
    await vscode.commands.executeCommand(GITHUB_COMMANDS.startIssue, issueModel());
    const r = await form().until(
      (f) => f.fields.branch.visible && f.fields.prompt.value !== '',
      'issue form',
    );
    assert.equal(r.fields.folder.value, repo);
    assert.equal(r.fields.isolation.value, 'worktree');
    assert.equal(r.fields.branch.value, 'issue-154-github-pull-requests-integration');
    assert.equal(r.fields.title.value, 'GitHub Pull Requests integration');
    assert.match(r.fields.prompt.value, /^Work on this GitHub issue:/);
    assert.match(r.fields.prompt.value, /#154: GitHub Pull Requests integration\n.*issues\/154/);
    assert.match(r.fields.prompt.value, /Add Sunbeam actions\./);
    await cancelForm();
  });

  test('Review Pull Request: the form with the pull request as Source and a review prompt', async () => {
    await vscode.commands.executeCommand(GITHUB_COMMANDS.reviewPullRequest, prNode());
    const r = await form().until((f) => f.fields.source.value === ':pull-request', 'PR form');
    assert.equal(r.fields.branch.value, 'fix/it');
    assert.equal(r.fields.title.value, 'Review #7: Fix it');
    assert.ok(r.fields.prompt.value.includes(FINDING_FORMAT_INTRO), 'a review turn');
    assert.ok(
      r.fields.prompt.value.includes('`refs/remotes/origin/main`'),
      'base filled, a full ref',
    );
    await cancelForm();

    // An open form is replaced only after the user agrees.
    await vscode.commands.executeCommand(GITHUB_COMMANDS.startIssue, issueModel());
    await form().until((f) => f.fields.branch.visible, 'issue form');
    prompter.confirmAnswer = false;
    await vscode.commands.executeCommand(GITHUB_COMMANDS.startPullRequest, prNode());
    prompter.confirmAnswer = true;
    assert.equal(prompter.confirms.at(-1)?.message, 'Replace the open New Session form?');
    assert.match(prompter.confirms.at(-1)?.detail ?? '', /pull request #7/);
    assert.match(form().rendered()!.fields.branch.value, /^issue-154/);
    await cancelForm();
  });

  test('a pull request without a clone, or a row it cannot read: a message, no form, no error', async () => {
    await vscode.commands.executeCommand(GITHUB_COMMANDS.startPullRequest, prNode('elsewhere'));
    for (const id of Object.values(GITHUB_COMMANDS))
      await vscode.commands.executeCommand(id, { label: 'All Open' });
    await vscode.commands.executeCommand(GITHUB_COMMANDS.startIssue, undefined);
    assert.equal(forms().isOpen, false);
  });

  test('Add Issue to Chat: never a read-only delegate chat, even the last one used (review)', async () => {
    const at = new Date().toISOString();
    const delegateId = `gh-delegate-${Date.now()}`;
    api.store.addSession(
      {
        id: delegateId,
        harnessId: 'mock-gh',
        cwd: repo,
        additionalDirectories: [],
        archived: false,
        createdAt: at,
        lastSeenAt: at,
        delegate: { callerId: sessionId },
      },
      { connected: true, protocolVersion: 1 },
    );
    try {
      api.chat.open(delegateId);
      await waitFor(() => api.chat.lastActiveChat() === delegateId, 10_000, 'delegate chat in use');
      await vscode.commands.executeCommand(GITHUB_COMMANDS.addIssue, issueModel());
      await waitFor(
        () =>
          !!api.chat
            .rendered(sessionId)
            ?.attachments.some((a) => a.includes('#154 GitHub Pull Requests integration')),
        10_000,
        `issue chip on the user's session: ${JSON.stringify(api.chat.rendered(sessionId)?.attachments)}`,
      );
      assert.equal(prompter.picks.length, 0, 'no session pick');
    } finally {
      api.store.removeSession(delegateId);
      api.chat.open(sessionId);
    }
  });

  test('Add Issue to Chat: the issue as a chip in the chat in use', async () => {
    await vscode.commands.executeCommand(GITHUB_COMMANDS.addIssue, issueModel());
    await waitFor(
      () =>
        !!api.chat
          .rendered(sessionId)
          ?.attachments.some((a) => a.includes('#154 GitHub Pull Requests integration')),
      10_000,
      `issue chip: ${JSON.stringify(api.chat.rendered(sessionId)?.attachments)}`,
    );
  });

  test('worktree from a pull request: fetches, tracks the head branch, or starts from pull/<N>/head', async () => {
    const tracked = await api.worktrees.create({
      repoRoot: repo,
      branch: 'fix/it',
      source: 'refs/remotes/local/fix/it',
      path: path.join(base, 'wts', 'tracked'),
      fetches: [
        { remote: 'local', refspec: '+refs/heads/main:refs/remotes/local/main' },
        { remote: 'local', refspec: '+refs/heads/fix/it:refs/remotes/local/fix/it' },
      ],
      upstream: 'refs/remotes/local/fix/it',
    });
    assert.equal(tracked.startCommit, fixTip);
    assert.equal(git(tracked.path, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'local/fix/it');

    const fork = await api.worktrees.create({
      repoRoot: repo,
      branch: 'pr-7-fix-it',
      source: 'refs/sunbeam/pr/7',
      path: path.join(base, 'wts', 'fork'),
      fetches: [
        { remote: 'local', refspec: '+refs/heads/main:refs/remotes/local/main' },
        { remote: 'local', refspec: '+refs/pull/7/head:refs/sunbeam/pr/7' },
      ],
    });
    assert.equal(fork.startCommit, pullTip);
    assert.equal(git(fork.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'pr-7-fix-it');
    // No upstream: a fork's pull/<N>/head is not a branch to pull from or push to (review). The scratch ref is gone.
    assert.throws(() => git(fork.path, 'rev-parse', '--abbrev-ref', '@{upstream}'));
    assert.throws(() => git(repo, 'rev-parse', '--verify', 'refs/sunbeam/pr/7'));
    for (const p of [tracked.path, fork.path]) git(repo, 'worktree', 'remove', '--force', p);

    // A fetch that fails names the remote.
    await assert.rejects(
      api.worktrees.create({
        repoRoot: repo,
        branch: 'pr-8',
        source: 'refs/sunbeam/pr/8',
        path: path.join(base, 'wts', 'missing'),
        fetches: [{ remote: 'local', refspec: '+refs/pull/8/head:refs/sunbeam/pr/8' }],
      }),
      /Fetching from local failed/,
    );
  });

  test('rolling back a pull request worktree deletes its unmerged, unchanged branch (review)', async () => {
    const created = await api.worktrees.create({
      repoRoot: repo,
      branch: 'rollback/it',
      source: 'refs/remotes/local/fix/it',
      path: path.join(base, 'wts', 'rollback'),
      fetches: [{ remote: 'local', refspec: '+refs/heads/fix/it:refs/remotes/local/fix/it' }],
      upstream: 'refs/remotes/local/fix/it',
    });
    await api.worktrees.rollBackNew({
      createdWorktree: created.path,
      createdBranch: created.branch,
      worktreeRepo: created.repoRoot,
      baseRef: 'refs/remotes/local/main',
      startCommit: created.startCommit,
    });
    assert.equal(await api.worktrees.branchExists(repo, 'rollback/it'), false);
    // Committed on since: kept.
    const kept = await api.worktrees.create({
      repoRoot: repo,
      branch: 'rollback/kept',
      source: 'refs/remotes/local/fix/it',
      path: path.join(base, 'wts', 'kept'),
    });
    commitFile(kept.path, 'c.txt', 'work\n', 'work');
    await api.worktrees.rollBackNew({
      createdWorktree: kept.path,
      createdBranch: kept.branch,
      worktreeRepo: kept.repoRoot,
      baseRef: 'refs/remotes/local/main',
      startCommit: kept.startCommit,
    });
    assert.equal(await api.worktrees.branchExists(repo, 'rollback/kept'), true);
  });

  function ext(): vscode.Extension<SunbeamApi> {
    return vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID)!;
  }
});
