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
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Chat view, shell tool calls (integration, #112)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let base: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    base = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'shell-')));
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('shell-changes');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-shell',
          displayName: 'Mock shell',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-shell'), 5000, 'shell harness');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('chat.trackShellChanges', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(base, { recursive: true, force: true });
  });

  /** How often a wait found the session's chat tab hidden and showed it again (#137). */
  const reopened = new Map<string, number>();

  /** Why a wait timed out: the session, its shell tool call, the chat tab and its rendered report (#137). */
  function diagnose(sessionId: string): string {
    const node = api.store.get(sessionId);
    const r = api.chat.rendered(sessionId);
    return JSON.stringify({
      state: node?.state,
      transcriptItems: node?.transcript.length,
      toolCall: node?.toolCalls.get('call-sh')?.status ?? 'none',
      chatOpen: api.chat.isOpen(sessionId),
      chatVisible: api.chat.isVisible(sessionId),
      chatReopened: reopened.get(sessionId) ?? 0,
      renderedItems: r ? r.items.map((i) => i.kind) : 'none',
    });
  }

  async function waitOrExplain(
    sessionId: string,
    predicate: () => boolean,
    timeoutMs: number,
    what: string,
  ): Promise<void> {
    try {
      await waitFor(predicate, timeoutMs, what);
    } catch (e) {
      throw new Error(`${(e as Error).message}: ${diagnose(sessionId)}`, { cause: e });
    }
  }

  /**
   * Waits for the chat's rendered report. A hidden chat tab has none (its webview is destroyed and the report
   * cleared), so the wait shows the tab again whenever it finds it hidden, and counts that for the diagnostics.
   */
  function waitForChat(
    sessionId: string,
    predicate: () => boolean,
    timeoutMs: number,
    what: string,
  ): Promise<void> {
    return waitOrExplain(
      sessionId,
      () => {
        if (api.chat.isVisible(sessionId)) return predicate();
        reopened.set(sessionId, (reopened.get(sessionId) ?? 0) + 1);
        api.chat.open(sessionId);
        return false;
      },
      timeoutMs,
      what,
    );
  }

  /**
   * Runs the scripted command in `cwd` and returns the chat's tool card once the turn ended. #137: the prompt goes
   * through the API, not the composer. The tests check the tool card, and the turn-end wait timed out once in a
   * full run, most likely for the same reasons as #143: a hidden chat tab (destroyed webview, no rendered report)
   * or a dropped test click.
   */
  async function run(cwd: string): Promise<{ sessionId: string; text: () => string }> {
    const sessionId = (await api.sessions.startSession('mock-shell', cwd)).id;
    // Bounded: a prompt that never gets its response fails here with the diagnostics, not at Mocha's timeout.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for the prompt: ${diagnose(sessionId)}`));
      }, 15_000);
    });
    try {
      await Promise.race([api.sessions.prompt(sessionId, 'write it'), deadline]);
    } finally {
      clearTimeout(timer);
    }
    await waitOrExplain(
      sessionId,
      () => api.store.get(sessionId)?.state === 'idle',
      10_000,
      'idle',
    );
    api.chat.open(sessionId);
    const rendered = () => api.chat.rendered(sessionId);
    await waitForChat(
      sessionId,
      () => rendered()?.items.some((i) => i.kind === 'walkthrough') === true,
      10_000,
      'the chat shows the turn end',
    );
    const text = () => rendered()?.items.find((i) => i.kind === 'tool')?.text ?? '';
    return { sessionId, text };
  }

  test('git: the card shows the description, the command and the exact change, with its diff', async () => {
    const repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    await fs.writeFile(path.join(repo, 'keep.txt'), 'k\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    // Changed before the command: not credited to it.
    await fs.writeFile(path.join(repo, 'keep.txt'), 'edited by the user\n');

    const { sessionId, text } = await run(repo);
    await waitForChat(sessionId, () => text().includes('Changed 1 file'), 10_000, 'changed files');
    assert.match(text(), /^\s*Write made\.py/);
    assert.match(text(), /python3 - <<'EOF'\s*open\('made\.py'/);
    assert.match(text(), /A\s*made\.py\s*Open diff/);
    assert.doesNotMatch(text(), /keep\.txt/);
    assert.doesNotMatch(
      text(),
      /Write made\.py.*Write made\.py/s,
      'the description is not repeated',
    );
    const file = api.store.get(sessionId)?.modifiedFiles.get(path.join(repo, 'made.py'));
    assert.deepEqual(file?.sources, ['shell']);
    assert.equal(file.kind, 'added');

    api.chat.testClick(sessionId, '[data-action="open-shell-change"]');
    await waitFor(
      () =>
        vscode.window.tabGroups.activeTabGroup.activeTab?.label.includes('shell command') === true,
      10_000,
      'shell diff tab',
    );
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff);
    assert.equal(
      input.modified.fsPath,
      path.join(repo, 'made.py'),
      'the working file, unchanged since',
    );
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  test('outside git: a file watcher lists the changed file, without a diff', async () => {
    const plain = path.join(base, 'plain');
    await fs.mkdir(plain);
    const { sessionId, text } = await run(plain);
    await waitForChat(sessionId, () => text().includes('Changed 1 file'), 10_000, 'changed files');
    assert.match(text(), /A\s*made\.py\s*Open\b/);
    assert.doesNotMatch(text(), /Open diff/);
  });

  test('setting off: no changed files, the title and command stay', async () => {
    await config().update('chat.trackShellChanges', false, vscode.ConfigurationTarget.Global);
    const off = path.join(base, 'off');
    await fs.mkdir(off);
    const { sessionId, text } = await run(off);
    await new Promise((r) => setTimeout(r, 1000));
    // The tab may have been hidden during the second: read the card from a shown chat.
    await waitForChat(sessionId, () => /^\s*Write made\.py/.test(text()), 10_000, 'tool card');
    assert.match(text(), /^\s*Write made\.py/);
    assert.doesNotMatch(text(), /Changed/);
    assert.equal(api.store.get(sessionId)?.modifiedFiles.size, 0);
    await config().update('chat.trackShellChanges', undefined, vscode.ConfigurationTarget.Global);
  });
});
