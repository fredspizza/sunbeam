/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { temporaryOf } from '../../src/model/types';
import { type PickItem } from '../../src/views/sessionPresentation';
import { TEMPORARY_GROUP } from '../../src/views/SessionsTreeProvider';
import { waitFor } from '../support/fakes';
import { commitFile, git } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const TARGET_SEPARATOR = '\u0000';

/** #134: Prompt Library prompts run on another harness in a temporary session. */
suite('Temporary sessions (integration, #134)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let base: string;
  let repo: string;
  let mainTip: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    const harness = (id: string, scenario: string, extra: Record<string, unknown> = {}) => {
      const launch = mockLaunch(scenario);
      return {
        id,
        displayName: id,
        command: launch.command,
        args: launch.args,
        env: launch.env,
        ...extra,
      };
    };
    await config().update(
      'harnesses',
      [
        // The original sessions' harness: its own Improve answers with a <result>.
        harness('mock-temp-origin', 'temp-improve'),
        harness('mock-temp-codex', 'temp-review', { presets: [{ id: 'fast', label: 'Fast' }] }),
        harness('mock-temp-no-marker', 'temp-no-marker'),
        harness('mock-temp-slow', 'temp-slow'),
        { id: 'mock-temp-broken', displayName: 'Broken', command: '/definitely/missing/agent' },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () => !!api.registry.get('mock-temp-origin') && !!api.registry.get('mock-temp-broken'),
      5000,
      'harnesses',
    );
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    base = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'temp-')));
    repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    mainTip = commitFile(repo, 'math.ts', 'export const x = 1;\n', 'base');
    git(repo, 'checkout', '-q', '-b', 'feature');
    commitFile(repo, 'math.ts', 'export const x = 2;\n', 'Change x');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    for (const s of api.store.topLevel())
      if (s.record.temporary) await api.temporarySessions.delete(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(base, { recursive: true, force: true });
  });

  setup(() => {
    prompter.reset();
  });

  async function startOrigin(): Promise<string> {
    const id = (await api.sessions.startSession('mock-temp-origin', repo, [], { baseRef: 'main' }))
      .id;
    const deadline = Date.now() + 10_000;
    while ((await api.git.mergeBase(id))?.sha !== mainTip && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100));
    api.chat.open(id);
    await waitFor(() => api.chat.rendered(id)?.composerEnabled === true, 10_000, 'chat ready');
    return id;
  }

  const delegation = (id: string, index = 0) =>
    api.chat.rendered(id)?.items.filter((i) => i.kind === 'delegation')[index];
  const cards = (id: string) =>
    (api.store.getSession(id)?.transcript ?? []).flatMap((t) =>
      t.kind === 'delegation' ? [t] : [],
    );
  const userPrompts = (id: string) =>
    (api.store.getSession(id)?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
  /** Answers Run With… with `target` (`harness` or `harness␀preset`), then the review kind with `kind`. */
  const pickTargetThen = (target: string, next?: string) => (items: PickItem[]) =>
    items.find((i) => i.value === target) ?? items.find((i) => i.value === next);

  test('Run With… reviews on another harness + preset; findings come back to the original chat', async () => {
    const origin = await startOrigin();
    prompter.pickWith = pickTargetThen(`mock-temp-codex${TARGET_SEPARATOR}fast`, 'branch');
    // As the chat's Review button context menu calls it (`webview/context` passes the data-vscode-context).
    await vscode.commands.executeCommand('sunbeam.review.runWith', {
      webview: 'sunbeam.chat',
      webviewSection: 'review',
      sessionId: origin,
    });
    // The harness + preset list: every configured harness, the original's first, presets under their harness.
    const targets = prompter.picks[0]!.filter((i) => !i.separator).map((i) => i.value);
    assert.equal(targets[0], 'mock-temp-origin');
    assert.ok(targets.includes(`mock-temp-codex${TARGET_SEPARATOR}fast`));
    const card = cards(origin)[0]!;
    assert.equal(card.state, 'done');
    const temp = api.store.getSession(card.tempId!)!;
    const info = temporaryOf(temp.record)!;
    assert.equal(temp.record.harnessId, 'mock-temp-codex');
    assert.equal(temp.record.cwd, repo, "the original's working directory");
    assert.equal(info.presetLabel, 'Fast');
    assert.equal(info.result, '2 findings');
    assert.equal(temp.connected, false, 'closed after one turn');
    const sent = userPrompts(temp.id)[0] ?? '';
    assert.ok(
      sent.startsWith(
        `Review all changes on branch \`feature\` since it diverged from \`main\` at commit \`${mainTip.slice(0, 12)}\``,
      ),
      `variables from the original session: ${sent}`,
    );
    assert.deepEqual(userPrompts(origin), [], 'nothing sent to the original agent');

    // The card in the original chat, with finding cards; their fix buttons go to the original agent (#164).
    await waitFor(
      () => (delegation(origin)?.text ?? '').includes('Review from mock-temp-codex'),
      10_000,
      'review card',
    );
    assert.ok(delegation(origin)!.text.includes('Stop the average loop'));
    assert.deepEqual(delegation(origin)!.findings, {
      fixButtons: 2,
      checkboxes: 2,
      selected: [],
      batch: 'Fix All',
    });
    api.chat.testClick(origin, '[data-kind="delegation"] [data-finding="0"] .finding-fix');
    await waitFor(
      () => userPrompts(origin)[0]?.startsWith('Fix this review finding:') === true,
      10_000,
      'fix sent to the original agent',
    );
    // The temporary session's own chat takes no prompts: its finding cards have no fix actions (#164).
    api.chat.open(temp.id);
    await waitFor(
      () =>
        api.chat.rendered(temp.id)?.items.some((i) => i.kind === 'agent' && i.findings) === true,
      10_000,
      'cards in the temporary chat',
    );
    assert.deepEqual(api.chat.rendered(temp.id)!.items.find((i) => i.kind === 'agent')!.findings, {
      fixButtons: 0,
      checkboxes: 0,
      selected: [],
    });
    api.chat.open(origin);

    // The Temporary group: last, collapsed, the row as specified.
    const provider = api.sessionsPanel.provider;
    const roots = provider.getChildren();
    const group = roots.at(-1)!;
    assert.deepEqual(group, provider.groupElement(TEMPORARY_GROUP));
    const groupItem = provider.getTreeItem(group);
    assert.equal(groupItem.label, 'Temporary');
    assert.equal(groupItem.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.ok(
      provider.getChildren(group).some((e) => e.type !== 'group' && e.sessionId === temp.id),
    );
    const row = provider.getTreeItem(provider.sessionElement(temp.id));
    assert.equal(row.label, 'Review branch · mock-temp-codex');
    assert.match(String(row.description), /^for repo · \d+s · \$0\.04$/);
    assert.equal(row.contextValue, 'sunbeam.temporarySession');
    const tooltip = (row.tooltip as vscode.MarkdownString).value.replace(/&nbsp;/g, ' ');
    assert.ok(tooltip.includes('Fast') && tooltip.includes('2 findings'), tooltip);
    assert.ok(
      !roots.some((e) => e.type === 'session' && e.sessionId === temp.id),
      'not among the normal sessions',
    );
    assert.ok(!api.attention.summary.needsYou.some((n) => n.id === temp.id));
    await api.sessions.close(origin);
  });

  test('cancel from the card, and an agent that cannot start, show as cards', async () => {
    const origin = await startOrigin();
    prompter.pickWith = pickTargetThen('mock-temp-slow', 'uncommitted');
    const slow = vscode.commands.executeCommand('sunbeam.review.runWith', origin);
    await waitFor(
      () => (delegation(origin)?.text ?? '').includes('is reviewing'),
      10_000,
      'running card',
    );
    await waitFor(
      () => api.store.getSession(cards(origin)[0]?.tempId ?? '')?.state === 'running',
      10_000,
      'temporary session running',
    );
    const provider = api.sessionsPanel.provider;
    assert.equal(
      provider.getTreeItem(provider.groupElement(TEMPORARY_GROUP)).label,
      'Temporary (1 running)',
    );
    api.chat.testClick(origin, '[data-action="cancel-temporary"]');
    await slow;
    assert.equal(cards(origin)[0]?.state, 'cancelled');
    await waitFor(
      () => (delegation(origin)?.text ?? '').includes('was cancelled'),
      10_000,
      'cancelled card',
    );

    prompter.reset();
    prompter.pickWith = pickTargetThen('mock-temp-broken', 'uncommitted');
    await vscode.commands.executeCommand('sunbeam.review.runWith', origin);
    assert.equal(cards(origin)[1]?.state, 'failed');
    assert.equal(cards(origin)[1]?.tempId, undefined);
    await waitFor(
      () => (delegation(origin, 1)?.text ?? '').includes('failed'),
      10_000,
      'error card',
    );
    await api.sessions.close(origin);
  });

  test('Improve rewrites the prompt editor text in one undoable step; a missing marker leaves it', async () => {
    const origin = await startOrigin();
    const editor = () => api.promptEditors.rendered(origin);
    api.chat.testInput(origin, 'fix login');
    await waitFor(() => api.chat.rendered(origin)?.input === 'fix login', 10_000, 'typed');
    api.chat.testClick(origin, '[data-action="edit-prompt"]');
    await waitFor(() => editor()?.text === 'fix login', 10_000, 'prompt editor');
    assert.equal(editor()?.improve.hidden, false, 'Improve is offered (a transform prompt exists)');
    assert.equal(editor()?.improve.icon, 'sunbeam-prompt-wand', 'the badged wand (#140)');
    assert.deepEqual(JSON.parse(editor()!.improve.context), {
      webviewSection: 'improve',
      sessionId: origin,
      preventDefaultContextMenuItems: true,
    });

    // Default target: the session's own harness (which answers with a <result>).
    api.promptEditors.testClick(origin, '[data-action="improve"]');
    const improved = 'Improved: fix the login bug in `auth.ts`, keep the API, add a test.';
    await waitFor(() => editor()?.text === improved, 15_000, 'text replaced');
    await waitFor(() => editor()?.readOnly === false, 5000, 'unlocked');
    const first = cards(origin)[0]!;
    assert.equal(first.purpose, 'transform');
    assert.equal(first.outcome, 'Prompt replaced');
    const temp = api.store.getSession(first.tempId!)!;
    assert.equal(temp.record.harnessId, 'mock-temp-origin');
    assert.ok(userPrompts(temp.id)[0]?.includes('<prompt>\nfix login\n</prompt>'));
    assert.equal(temporaryOf(temp.record)?.result, 'Prompt replaced');
    api.promptEditors.testKey(origin, 'z', true);
    await waitFor(() => editor()?.text === 'fix login', 5000, 'one undo restores the text');

    // #139: the editor is locked while the pickers are open (nothing typed then can be replaced), and a
    // cancelled pick unlocks it without a run.
    let lockedDuringPick = false;
    prompter.pickWith = async () => {
      await waitFor(() => editor()?.readOnly === true, 5000, 'locked during the pick');
      await waitFor(
        () =>
          editor()
            ?.toolbar.filter((b) => b.action !== 'preview' && b.action !== 'dictate')
            .every((b) => b.disabled) === true,
        5000,
        'formatting buttons disabled during the pick',
      );
      lockedDuringPick = true;
      return undefined;
    };
    await vscode.commands.executeCommand('sunbeam.promptEditor.improveWith', {
      webview: 'sunbeam.promptEditor',
      webviewSection: 'improve',
      sessionId: origin,
    });
    await waitFor(() => lockedDuringPick, 10_000, 'target pick');
    await waitFor(() => editor()?.readOnly === false, 5000, 'unlocked after cancel');
    assert.ok(
      editor()?.toolbar.every((b) => !b.disabled),
      'formatting buttons enabled again',
    );
    assert.equal(editor()?.text, 'fix login');
    assert.equal(cards(origin).length, 1, 'no run');

    // #139: palette Rename and Archive refuse a temporary session; Close leaves an ended one alone; Delete is the
    // temporary row's own Delete (declined here).
    prompter.reset();
    prompter.inputValue = 'Renamed';
    prompter.confirmAnswer = false;
    const title = api.store.getSession(temp.id)?.record.titleOverride;
    await vscode.commands.executeCommand('sunbeam.renameSession', temp.id);
    await vscode.commands.executeCommand('sunbeam.archiveSession', temp.id);
    await vscode.commands.executeCommand('sunbeam.closeSession', temp.id);
    await vscode.commands.executeCommand('sunbeam.deleteSession', temp.id);
    const kept = api.store.getSession(temp.id);
    assert.ok(kept, 'not deleted');
    assert.equal(kept.record.titleOverride, title, 'not renamed');
    assert.ok(!kept.record.archived, 'not archived');
    assert.deepEqual(
      prompter.confirms.map((c) => c.detail),
      ['Sunbeam forgets this temporary session and its chat. The card in the original chat stays.'],
      "Delete asks with the temporary row's question",
    );

    // Run With… a harness whose answer has no marker: the text stays, an error card shows.
    prompter.pickWith = pickTargetThen('mock-temp-no-marker');
    await vscode.commands.executeCommand('sunbeam.promptEditor.improveWith', {
      webview: 'sunbeam.promptEditor',
      webviewSection: 'improve',
      sessionId: origin,
    });
    await waitFor(() => cards(origin)[1]?.state === 'failed', 15_000, 'failed run');
    await waitFor(() => editor()?.readOnly === false, 5000, 'unlocked again');
    assert.equal(editor()?.text, 'fix login');
    // The card is in the original chat (the prompt editor tab covers it).
    api.chat.open(origin);
    await waitFor(
      () => (delegation(origin, 1)?.text ?? '').includes('no <result>'),
      10_000,
      'error card',
    );
    assert.deepEqual(userPrompts(origin), [], 'nothing sent to the original agent');
    await api.sessions.close(origin);
  });
});
