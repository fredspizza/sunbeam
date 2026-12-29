/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { ensureRepo, ensureWorktree } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/**
 * #62: keyboard shortcuts. Prompt history on ArrowUp / ArrowDown, Shift+Tab cycling the mode, Escape cancelling
 * the turn (after closing the completion list), Cmd/Ctrl+Esc toggling focus, and Alt+K adding the selection to the
 * last active chat without a picker.
 */
suite('Chat keyboard shortcuts (integration, #62)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const session = () => api.store.getSession(sessionId);
  const window = vscode.window as unknown as Record<
    'showQuickPick' | 'showInformationMessage',
    unknown
  >;
  const { showQuickPick, showInformationMessage } = window;

  /** The session ids each picker offered (it picks the last one), and the notices shown, in the current test. */
  let offered: string[][];
  let notices: unknown[];
  setup(() => {
    offered = [];
    notices = [];
    window.showQuickPick = (items: { id: string }[]) => {
      offered.push(items.map((i) => i.id));
      return Promise.resolve(items.at(-1));
    };
    window.showInformationMessage = (message: unknown) => {
      notices.push(message);
      return Promise.resolve(undefined);
    };
  });
  teardown(() => {
    Object.assign(window, { showQuickPick, showInformationMessage });
  });

  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `typed "${text}"`);
  }

  async function key(name: string, expectInput: string, options: { shift?: boolean } = {}) {
    api.chat.testKey(sessionId, name, options);
    await waitFor(() => rendered()?.input === expectInput, 5000, `${name} → "${expectInput}"`);
  }

  async function sendAndWait(text: string): Promise<void> {
    await type(text);
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(
      () =>
        rendered()?.items.some((i) => i.kind === 'agent' && i.text.includes(`Done ${text}.`)) ===
          true && session()?.state === 'idle',
      10_000,
      `reply to "${text}"`,
    );
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('keyboard');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-keyboard',
          displayName: 'Mock keyboard',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-keyboard'), 5000, 'keyboard harness');
    sessionId = (await api.sessions.startSession('mock-keyboard', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('ArrowUp / ArrowDown recall the prompts sent and bring the draft back', async () => {
    await sendAndWait('first');
    await sendAndWait('second');
    await type('my draft');
    await key('ArrowUp', 'second');
    await key('ArrowUp', 'first');
    api.chat.testKey(sessionId, 'ArrowUp');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(rendered()?.input, 'first', 'nothing older: stays');
    await key('ArrowDown', 'second');
    await key('ArrowDown', 'my draft');
    await type('');
  });

  test('the history button lists the prompts, filtered by the input; picking one replaces the text', async () => {
    const popup = () => rendered()?.suggestions;
    const users = () => rendered()?.items.filter((i) => i.kind === 'user').length ?? 0;
    // Five lines; the mock answers it like "first".
    const long = 'first line 1\nline 2\nline 3\nline 4\nline 5';
    await type(long);
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => users() === 3 && session()?.state === 'idle', 10_000, 'long prompt sent');
    await type('');
    api.chat.testClick(sessionId, '[data-action="history"]');
    await waitFor(() => popup()?.kind === 'history', 5000, 'history list');
    const p = popup()!;
    assert.deepEqual(p.items, [long, 'second', 'first'], 'newest first');
    assert.equal(p.selected, 0);
    assert.equal(p.detailsShown, false, 'no details pane');
    assert.deepEqual(p.lines, [3, 1, 1], 'up to three lines per prompt');

    await type('sec');
    await waitFor(() => popup()?.items.length === 1, 5000, 'filtered');
    assert.deepEqual(popup()?.items, ['second']);
    assert.deepEqual(popup()?.highlighted, ['sec']);
    await type('zzz');
    await waitFor(() => popup()?.empty === 'No matching prompts', 5000, 'nothing matches');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => popup() === undefined, 5000, 'Enter closes the empty list');
    assert.equal(rendered()?.input, 'zzz', 'nothing picked or sent');

    await type('');
    api.chat.testClick(sessionId, '[data-action="history"]');
    await waitFor(() => popup()?.kind === 'history', 5000, 'history list again');
    api.chat.testKey(sessionId, 'ArrowDown');
    await waitFor(() => popup()?.selected === 1, 5000, 'second row');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => rendered()?.input === 'second', 5000, 'picked into the input');
    assert.equal(popup(), undefined, 'list closed');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(users(), 3, 'not sent');

    api.chat.testClick(sessionId, '[data-action="history"]');
    await waitFor(() => popup()?.kind === 'history', 5000, 'opened by the button');
    api.chat.testClick(sessionId, '[data-action="history"]');
    await waitFor(() => popup() === undefined, 5000, 'closed by the button');
    await type('');
  });

  test('Shift+Tab switches to the next mode, wrapping around', async () => {
    assert.equal(session()?.modes?.current, 'default');
    api.chat.testKey(sessionId, 'Tab', { shift: true });
    await waitFor(() => session()?.modes?.current === 'plan', 5000, 'plan mode');
    api.chat.testKey(sessionId, 'Tab', { shift: true });
    await waitFor(() => session()?.modes?.current === 'default', 5000, 'back to default');
  });

  test('Escape closes the completion list first, then cancels the running turn', async () => {
    await type('long task');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => session()?.state === 'running', 10_000, 'turn running');
    await type('/rev');
    await waitFor(() => rendered()?.suggestions !== undefined, 5000, 'completion list');
    api.chat.testKey(sessionId, 'Escape');
    await waitFor(() => rendered()?.suggestions === undefined, 5000, 'list closed');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(session()?.state, 'running', 'the first Escape only closed the list');
    api.chat.testKey(sessionId, 'Escape');
    await waitFor(
      () => session()?.state === 'idle' && session()?.stopReason === 'cancelled',
      10_000,
      'turn cancelled',
    );
    await type('');
  });

  test('Cmd/Ctrl+Esc goes from the editor to the last active chat and back', async () => {
    const doc = await vscode.workspace.openTextDocument({ content: 'hello\nworld' });
    await vscode.window.showTextDocument(doc);
    await waitFor(() => api.chat.activeChat() === undefined, 5000, 'editor active');
    await vscode.commands.executeCommand('sunbeam.toggleChatFocus');
    await waitFor(() => api.chat.activeChat() === sessionId, 5000, 'chat active');
    await vscode.commands.executeCommand('sunbeam.toggleChatFocus');
    await waitFor(
      () => api.chat.activeChat() === undefined && vscode.window.activeTextEditor?.document === doc,
      5000,
      'back in the editor',
    );
  });

  test('Alt+K adds the selection to the last active chat without asking which session', async () => {
    // A second connected session: without a target the command would show a picker.
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const other = (await api.sessions.startSession('mock-keyboard', workspace)).id;
    const doc = await vscode.workspace.openTextDocument({ content: 'alpha\nbeta\ngamma' });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(1, 0, 2, 5);
    const picked = await Promise.race([
      Promise.resolve(vscode.commands.executeCommand('sunbeam.addSelectionToChat')).then(
        () => 'done',
      ),
      new Promise((r) => {
        setTimeout(() => {
          r('picker shown');
        }, 5000);
      }),
    ]);
    if (picked !== 'done') await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    assert.equal(picked, 'done', 'no session picker');
    await waitFor(() => rendered()?.attachments.length === 1, 10_000, 'attachment chip');
    assert.match(rendered()!.attachments[0]!, /:2-3$/);
    assert.equal(api.chat.isOpen(other), false, 'the other session was not used');
    assert.deepEqual(offered, [], 'no picker');
  });

  test('Alt+K follows the file across sibling worktrees, asks only among matches, else goes to the last active chat (#314)', async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-selection-')));
    const repo = path.join(base, 'repo');
    const opened: string[] = [];
    try {
      await fs.mkdir(repo);
      await fs.writeFile(path.join(repo, 'shared.txt'), 'from A');
      ensureRepo(repo);
      const sibling = ensureWorktree(repo, '../sibling', 'sibling');
      const a = (await api.sessions.startSession('mock-keyboard', repo)).id;
      opened.push(a);
      const b = (await api.sessions.startSession('mock-keyboard', sibling)).id;
      opened.push(b);
      api.chat.open(b);
      await waitFor(() => api.chat.rendered(b)?.composerEnabled === true, 10_000, 'chat B');
      const doc = await vscode.workspace.openTextDocument(
        vscode.Uri.file(path.join(repo, 'shared.txt')),
      );
      const editor = await vscode.window.showTextDocument(doc);
      editor.selection = new vscode.Selection(0, 0, 0, 6);
      await vscode.commands.executeCommand('sunbeam.addSelectionToChat');
      await waitFor(
        () => api.chat.activeChat() === a || !!api.chat.rendered(b)?.attachments.length,
        5000,
        'target',
      );
      assert.equal(api.chat.activeChat(), a, 'attach to the session working in A');
      await waitFor(
        () => api.chat.rendered(a)?.attachments.length === 1,
        10_000,
        'attachment in A',
      );
      assert.match(api.chat.rendered(a)!.attachments[0]!, /shared\.txt:1-1$/);
      assert.equal(api.chat.rendered(b)?.attachments.length ?? 0, 0);

      // A file no session works on: the last active chat takes it, without a picker.
      const outside = path.join(base, 'outside.txt');
      await fs.writeFile(outside, 'elsewhere');
      api.chat.open(b);
      await waitFor(() => api.chat.activeChat() === b, 5000, 'chat B active again');
      const other = await vscode.window.showTextDocument(vscode.Uri.file(outside));
      other.selection = new vscode.Selection(0, 0, 0, 4);
      await vscode.commands.executeCommand('sunbeam.addSelectionToChat');
      await waitFor(
        () => api.chat.rendered(b)?.attachments.length === 1,
        10_000,
        'attachment in B',
      );
      assert.match(api.chat.rendered(b)!.attachments[0]!, /outside\.txt:1-1$/);
      assert.deepEqual(offered, [], 'nothing to ask so far');

      // Two sessions work on the file and neither is the last active chat or the selection: ask between those two.
      const a2 = (await api.sessions.startSession('mock-keyboard', repo)).id;
      opened.push(a2);
      api.chat.open(b);
      await waitFor(() => api.chat.activeChat() === b, 5000, 'chat B active before asking');
      const shared = await vscode.window.showTextDocument(doc);
      shared.selection = new vscode.Selection(0, 0, 0, 6);
      await vscode.commands.executeCommand('sunbeam.addSelectionToChat');
      assert.deepEqual(offered, [[a, a2]], 'only the matching sessions');
      await waitFor(
        () => api.chat.rendered(a2)?.attachments.length === 1,
        10_000,
        'attachment in the picked session',
      );
      assert.deepEqual(notices, [], 'no notice on any path');
    } finally {
      for (const id of opened) await api.sessions.close(id);
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
