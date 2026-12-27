/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Chat view, generated prompts shown collapsed (integration, #231)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  const id = 'prompt-title';

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
  });

  suiteTeardown(async () => {
    api.chat.panelFor(id)?.dispose();
    api.store.removeSession(id);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('a named prompt is collapsed under its name; a click toggles its text', async () => {
    const now = new Date().toISOString();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.store.addSession(
      {
        id,
        harnessId: 'none',
        cwd: workspace,
        additionalDirectories: [],
        archived: false,
        createdAt: now,
        lastSeenAt: now,
      },
      { connected: true },
    );
    api.store.apply(id, [
      { type: 'MessageUpsert', role: 'user', messageId: 'u1', text: 'typed by hand' },
      {
        type: 'MessageUpsert',
        role: 'user',
        messageId: 'u2',
        text: 'Review the changes on this branch in detail.',
        title: 'Review changes',
      },
    ]);
    api.chat.open(id);
    const users = () => (api.chat.rendered(id)?.items ?? []).filter((i) => i.kind === 'user');
    await waitFor(() => users().length === 2, 10_000, 'both prompts rendered');
    assert.equal(users()[0]?.expanded, undefined, 'a typed prompt is not foldable');
    assert.equal(users()[1]?.expanded, false, 'collapsed');
    assert.match(users()[1]?.text ?? '', /^Review changes/, 'under its name');
    api.chat.testClick(id, '.prompt-fold > summary');
    await waitFor(() => users()[1]?.expanded === true, 5000, 'expanded');
    // The open state survives a re-render of the item.
    api.store.apply(id, [{ type: 'MessageUpsert', role: 'agent', messageId: 'a1', text: 'ok' }]);
    await waitFor(
      () => (api.chat.rendered(id)?.items ?? []).some((i) => i.kind === 'agent'),
      5000,
      'answer rendered',
    );
    assert.equal(users()[1]?.expanded, true, 'still expanded');
    api.chat.testClick(id, '.prompt-fold > summary');
    await waitFor(() => users()[1]?.expanded === false, 5000, 'collapsed again');
    // Jumping to it (search) opens it.
    const item = api.store
      .get(id)
      ?.transcript.find((t) => t.kind === 'message' && t.messageId === 'u2');
    assert.ok(item);
    api.chat.open(id, { scrollToItem: { item, fromEnd: 0 } });
    await waitFor(() => users()[1]?.expanded === true, 5000, 'opened by the jump');
  });
});
