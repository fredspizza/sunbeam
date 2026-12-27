/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { delegateOf, type SessionRecord } from '../../src/model/types';
import { type SessionsElement } from '../../src/views/SessionsTreeProvider';
import { waitFor } from '../support/fakes';
import { infoRows, infoSection, settingsRows } from '../support/infoTree';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

/** #29: delegate sessions nest under their caller, are read-only in the chat and end with it. */
suite('Delegate sessions (integration, #29)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let dir: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    const harness = (id: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return { id, displayName: id, command: launch.command, args: launch.args, env: launch.env };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-delegate-caller', 'temp-no-marker'),
        harness('mock-delegate-codex', 'delegate-edit'),
        harness('mock-delegate-slow', 'temp-slow'),
        harness('mock-delegate-live', 'delegate-no-resume'),
        // An agent that cannot launch.
        {
          id: 'mock-delegate-broken',
          displayName: 'Broken',
          command: '/nonexistent/sunbeam-agent',
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-delegate-slow'), 5000, 'harnesses');
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    dir = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'delegate-')));
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    // Every session this suite started (callers in subfolders, delegates in worktrees too): later suites list
    // the worktrees Sunbeam created.
    const ours = (cwd: string) => cwd === dir || cwd.startsWith(`${dir}${path.sep}`);
    // Callers first: forgetting one forgets its delegates in the background, so those are only waited for.
    for (const s of api.store.topLevel())
      if (ours(s.record.cwd) && !delegateOf(s.record)) await api.sessions.forget(s.id);
    // #236: a delegate that owns a worktree Sunbeam created is archived instead (Worktree Cleanup needs its record).
    const keptOwner = (s: { record: SessionRecord }) =>
      s.record.createdWorktree !== undefined && s.record.archived;
    await waitFor(
      () => api.store.topLevel().every((s) => !ours(s.record.cwd) || keptOwner(s)),
      10_000,
      "the suite's delegates forgotten with their callers, or archived as worktree owners",
    );
    for (const s of api.store.topLevel()) if (ours(s.record.cwd)) await api.sessions.forget(s.id);
    assert.ok(!api.store.topLevel().some((s) => ours(s.record.cwd)), "the suite's sessions gone");
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const start = (callerId: string, harnessId: string) =>
    api.delegateSessions.start({
      callerId,
      harnessId,
      cwd: dir,
      additionalDirectories: [],
      title: `Write it · ${harnessId}`,
      prompt: 'Write delegated.txt.',
    });

  test('a delegate shows directly under its caller (#215), with its own menus, and a read-only chat', async () => {
    const caller = (await api.sessions.startSession('mock-delegate-caller', dir)).id;
    const { delegateId, done } = await start(caller, 'mock-delegate-codex');
    const result = await done;
    assert.equal(result.state, 'done', result.error);
    assert.deepEqual(result.changedFiles, ['delegated.txt']);

    const provider = api.sessionsPanel.provider;
    await waitFor(
      () =>
        provider
          .getChildren(provider.sessionElement(caller))
          .some((e) => e.type === 'session' && e.sessionId === delegateId),
      5000,
      'delegate row under its caller',
    );
    const roots = provider.getChildren();
    assert.ok(
      !roots.some((e) => e.type === 'session' && e.sessionId === delegateId),
      'not a root row',
    );
    const node = provider.sessionElement(caller);
    assert.deepEqual(provider.getChildren(node), [provider.sessionElement(delegateId)]);
    assert.equal(provider.getParent(provider.sessionElement(delegateId)), node);
    const row = provider.getTreeItem(provider.sessionElement(delegateId));
    assert.match(String(row.contextValue), /^sunbeam\.delegateSession\b/);
    assert.match(String(row.description), /^Mock Delegate · finished$/);
    assert.ok(
      !provider.getChildren(provider.sessionElement(delegateId)).some((e) => e.type !== 'subagent'),
      'no Config node (#203: settings are in Session Info)',
    );
    // Session Info shows its settings read-only (#203): they are not the user's to change (#29).
    api.store.flush();
    for (const { item } of await settingsRows(api.infoPanel.provider, delegateId)) {
      assert.match(String(item.contextValue), /^sunbeam\.readOnlyField\./);
      assert.equal(item.command, undefined, 'no Change QuickPick');
    }
    const environment = await infoRows(
      api.infoPanel.provider,
      infoSection(delegateId, 'environment'),
    );
    assert.ok(
      environment.some((r) => r.element.type === 'directory' && r.element.role === 'cwd'),
      'its working directory under Environment',
    );
    // Reveal works through getParent: the caller's row expands to the delegate.
    await api.sessionsPanel.treeView.reveal(provider.sessionElement(delegateId), { select: true });

    api.chat.open(delegateId);
    await waitFor(() => api.chat.rendered(delegateId) !== undefined, 10_000, 'chat');
    await waitFor(
      () =>
        /Delegate of .* — finished, read-only/.test(api.chat.rendered(delegateId)?.banner ?? ''),
      10_000,
      'banner',
    );
    assert.equal(api.chat.rendered(delegateId)?.composerVisible, false);
  });

  test('an archived delegate shows under its caller only with the archived toggle on (#236)', () => {
    const at = (m: number) => `2026-12-15T10:0${m}:00.000Z`;
    const add = (id: string, minute: number, extra: Partial<SessionRecord> = {}) =>
      api.store.addSession(
        {
          id,
          harnessId: 'mock-delegate-codex',
          cwd: dir,
          additionalDirectories: [],
          archived: false,
          createdAt: at(minute),
          lastSeenAt: at(minute),
          ...extra,
        },
        { connected: false },
      );
    const caller = 'tree-caller-236';
    const delegate = { callerId: caller, turn: { state: 'done' as const, startedAt: at(1) } };
    add(caller, 0);
    add('tree-archived-236', 1, { archived: true, delegate });
    add('tree-shown-236', 2, { delegate });
    api.store.flush();
    const provider = api.sessionsPanel.provider;
    const ids = (elements: SessionsElement[]) =>
      elements.flatMap((e) => (e.type === 'session' ? [e.sessionId] : []));
    const under = () => ids(provider.getChildren(provider.sessionElement(caller)));
    const before = provider.archivedVisible;
    try {
      provider.setShowArchived(false);
      assert.deepEqual(under(), ['tree-shown-236'], 'the archived delegate is hidden');
      provider.setShowArchived(true);
      assert.deepEqual(under(), ['tree-archived-236', 'tree-shown-236'], 'both, oldest first');
      const roots = ids(provider.getChildren());
      assert.ok(
        !roots.includes('tree-archived-236') && !roots.includes('tree-shown-236'),
        'never root rows while the caller is shown',
      );
    } finally {
      provider.setShowArchived(before);
    }
  });

  test('the host refuses messages from a delegate chat that would prompt or reconfigure it', async () => {
    const caller = (await api.sessions.startSession('mock-delegate-caller', dir)).id;
    // This harness cannot resume, so the delegate stays connected: a prompt would reach the agent.
    const { delegateId, done } = await start(caller, 'mock-delegate-live');
    assert.equal((await done).state, 'done');
    assert.equal(api.store.getSession(delegateId)?.connected, true);
    api.chat.open(delegateId);
    await waitFor(() => api.chat.rendered(delegateId) !== undefined, 10_000, 'chat');
    // The webview is untrusted: these come from it whatever it shows.
    await api.chat.testReceive(delegateId, {
      type: 'send',
      text: 'from the user',
      attachmentIds: [],
    });
    await api.chat.testReceive(delegateId, { type: 'applySetting', text: '/compact' });
    await new Promise((res) => setTimeout(res, 300));
    const prompts = (api.store.getSession(delegateId)?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.deepEqual(prompts, ['Write delegated.txt.']);
    await api.sessions.close(caller);
  });

  test('closing the caller cancels a running delegate turn; deleting it removes the delegate', async () => {
    const caller = (await api.sessions.startSession('mock-delegate-caller', dir)).id;
    const { delegateId, done } = await start(caller, 'mock-delegate-slow');
    await waitFor(() => api.store.getSession(delegateId)?.state === 'running', 10_000, 'running');
    assert.equal(api.delegateSessions.runningFor(caller), 1);
    await api.sessions.close(caller);
    assert.equal((await done).state, 'cancelled');
    assert.equal(delegateOf(api.store.getSession(delegateId)!.record)?.turn?.state, 'cancelled');
    await api.sessions.forget(caller);
    await waitFor(() => !api.store.getSession(delegateId), 10_000, 'delegate removed');
  });
  test("the delegation tools' port: in the caller's folder, or in a new worktree off its branch", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const repo = path.join(dir, 'repo');
    await fs.mkdir(path.join(repo, 'sub'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'feature');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    await fs.writeFile(path.join(repo, 'sub', 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'one');
    const caller = (await api.sessions.startSession('mock-delegate-caller', path.join(repo, 'sub')))
      .id;
    const port = api.delegation;
    assert.ok(port.agents().some((a) => a.id === 'mock-delegate-codex'));
    assert.equal(port.isDelegate(caller), false);

    const here = await port.start(caller, {
      harnessId: 'mock-delegate-codex',
      prompt: 'Write delegated.txt.',
      title: 'In place · Mock Delegate',
      worktree: false,
    });
    assert.equal((await here.done).state, 'done');
    assert.equal(api.store.getSession(here.delegateId)?.record.cwd, path.join(repo, 'sub'));
    assert.equal(port.isDelegate(here.delegateId), true);
    // Resume is known now: the mock delegate's agent can load sessions.
    assert.equal(
      port.agents().find((a) => a.id === 'mock-delegate-codex')?.keepsDelegateAlive,
      false,
    );

    const isolated = await port.start(caller, {
      harnessId: 'mock-delegate-codex',
      prompt: 'Write delegated.txt.',
      title: 'Isolated · Mock Delegate',
      worktree: true,
    });
    assert.equal((await isolated.done).state, 'done');
    const [first, second] = port.delegates(caller);
    assert.equal(first?.id, here.delegateId);
    assert.equal(second?.id, isolated.delegateId);
    assert.ok(second.worktree, 'the worktree is recorded for cleanup');
    const record = api.store.getSession(isolated.delegateId)!.record;
    assert.equal(record.cwd, path.join(second.worktree.path, 'sub'), "the caller's subfolder");
    assert.equal(record.baseRef, 'feature');
    assert.match(second.worktree.branch, /^agent\/mock-delegate-codex-/);
    assert.equal(
      git(second.worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD'),
      second.worktree.branch,
    );
    await fs.access(path.join(second.worktree.path, 'sub', 'delegated.txt'));

    await port.end(isolated.delegateId);
    assert.equal(api.store.getSession(isolated.delegateId)?.connected, false);
    await api.sessions.close(caller);
  });

  test('the port under parallel calls: one slot per maxRunning, distinct worktree branches, untracked folders', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const repo = path.join(dir, 'repo2');
    await fs.mkdir(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'one');
    // Not committed: the worktree has no such folder.
    const untracked = path.join(repo, 'scratch');
    await fs.mkdir(untracked);
    const caller = (await api.sessions.startSession('mock-delegate-caller', untracked)).id;
    const port = api.delegation;
    const request = (harnessId: string, worktree: boolean) => ({
      harnessId,
      prompt: 'Write delegated.txt.',
      title: 'Parallel · Mock',
      worktree,
    });

    await config().update('delegation.maxRunning', 1, vscode.ConfigurationTarget.Global);
    try {
      const both = await Promise.allSettled([
        port.start(caller, request('mock-delegate-slow', false)),
        port.start(caller, request('mock-delegate-slow', false)),
      ]);
      const started = both.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      const refused = both.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []));
      assert.equal(started.length, 1, 'one slot');
      assert.match(refused[0] ?? '', /sunbeam\.delegation\.maxRunning/);
      const running = port.delegates(caller).find((d) => d.id === started[0]!.delegateId);
      assert.equal(running?.turnRunning, true, 'its turn runs');
      await port.end(started[0]!.delegateId);
      assert.equal(
        port.delegates(caller).find((d) => d.id === started[0]!.delegateId)?.turnRunning,
        false,
        'ended',
      );
      assert.equal((await started[0]!.done).state, 'cancelled');
    } finally {
      await config().update('delegation.maxRunning', undefined, vscode.ConfigurationTarget.Global);
    }

    // Same harness, same minute: two worktrees, two branches.
    const [a, b] = await Promise.all([
      port.start(caller, request('mock-delegate-codex', true)),
      port.start(caller, request('mock-delegate-codex', true)),
    ]);
    assert.equal((await a.done).state, 'done');
    assert.equal((await b.done).state, 'done');
    const trees = port.delegates(caller).flatMap((d) => (d.worktree ? [d.worktree] : []));
    assert.equal(trees.length, 2);
    assert.notEqual(trees[0]?.branch, trees[1]?.branch);
    for (const t of trees)
      assert.equal(
        api.store.topLevel().find((s) => s.record.createdWorktree === t.path)?.record.cwd,
        t.path,
        "the caller's untracked folder is not in the worktree: its root",
      );
    await api.sessions.close(caller);
  });

  test('a worktree delegate that fails to launch: the user is asked to remove the worktree', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const repo = path.join(dir, 'repo3');
    await fs.mkdir(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'one');
    const caller = (await api.sessions.startSession('mock-delegate-caller', repo)).id;
    const broken = {
      harnessId: 'mock-delegate-broken',
      prompt: 'Anything.',
      title: 'Broken',
      worktree: true,
    };
    const worktrees = () =>
      git(repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
        .slice(1);
    const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n');
    try {
      prompter.reset();
      prompter.confirmAnswer = false;
      await assert.rejects(api.delegation.start(caller, broken), /The user kept the worktree/);
      assert.equal(prompter.confirms.length, 1);
      assert.match(prompter.confirms[0]?.message ?? '', /did not start/);
      assert.equal(worktrees().length, 1, 'kept');

      prompter.reset();
      prompter.confirmAnswer = true;
      await assert.rejects(api.delegation.start(caller, broken), /was removed/);
      assert.equal(worktrees().length, 1, 'only the first, kept one is left');
      assert.equal(
        branches().filter((b) => b.startsWith('agent/')).length,
        1,
        "the removed worktree's branch is gone too",
      );
    } finally {
      prompter.reset();
      await api.sessions.close(caller);
    }
  });

  test("a caller closed while its delegate's worktree is created gets no delegate", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const repo = path.join(dir, 'repo4');
    await fs.mkdir(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'one');
    const caller = (await api.sessions.startSession('mock-delegate-caller', repo)).id;
    // The user closes the caller while git creates the worktree.
    const create = api.worktrees.create.bind(api.worktrees);
    api.worktrees.create = async (options) => {
      await api.sessions.close(caller);
      return create(options);
    };
    prompter.reset();
    prompter.confirmAnswer = true;
    try {
      await assert.rejects(
        api.delegation.start(caller, {
          harnessId: 'mock-delegate-codex',
          prompt: 'Write delegated.txt.',
          title: 'Late',
          worktree: true,
        }),
        /caller session was closed; the delegate was not started.*was removed/s,
      );
    } finally {
      api.worktrees.create = create;
      prompter.reset();
    }
    assert.deepEqual(api.delegation.delegates(caller), [], 'no delegate');
    assert.equal(
      git(repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ')).length,
      1,
      'the worktree was removed after the user agreed',
    );
  });

  test('callers in linked worktrees of one repository get distinct branches in parallel', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const repo = path.join(dir, 'repo5');
    await fs.mkdir(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'one');
    // A second checkout of the same repository: its own root, the same branch names.
    const linked = path.join(dir, 'repo5-linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked);
    const inMain = (await api.sessions.startSession('mock-delegate-caller', repo)).id;
    const inLinked = (await api.sessions.startSession('mock-delegate-caller', linked)).id;
    const request = {
      harnessId: 'mock-delegate-codex',
      prompt: 'Write delegated.txt.',
      title: 'Linked',
      worktree: true,
    };
    const [a, b] = await Promise.all([
      api.delegation.start(inMain, request),
      api.delegation.start(inLinked, request),
    ]);
    assert.equal((await a.done).state, 'done');
    assert.equal((await b.done).state, 'done');
    const branchA = api.delegation.delegates(inMain)[0]?.worktree?.branch;
    const branchB = api.delegation.delegates(inLinked)[0]?.worktree?.branch;
    assert.ok(branchA && branchB);
    assert.notEqual(branchA, branchB);
    await api.sessions.close(inMain);
    await api.sessions.close(inLinked);
  });
});
