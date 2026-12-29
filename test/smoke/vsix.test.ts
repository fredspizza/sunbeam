/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/**
 * Runs against the extension installed from the `.vsix` (not the development folder): the three panels work
 * with the mock agent.
 */
suite('VSIX smoke test', () => {
  let api: SunbeamApi;
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext, 'the packaged extension is installed');
    const expected = process.env['SUNBEAM_SMOKE_EXTENSION_PATH'];
    if (expected) assert.equal(ext.extensionPath, expected, 'running the installed copy');
    api = await ext.activate();
    const launch = mockLaunch('info-v1');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock',
          displayName: 'Mock',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock'), 5000, 'mock harness');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
  });

  test('Sessions panel, Session Info panel and chat work against the mock agent', async () => {
    await vscode.commands.executeCommand('sunbeam.sessions.focus');
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const session = await api.sessions.startSession('mock', workspace);
    await api.sessions.prompt(session.id, 'smoke');
    api.store.flush();

    // Sessions panel: the row.
    const provider = api.sessionsPanel.provider;
    const roots = provider.getChildren();
    assert.ok(
      roots.some((r) => r.type === 'session' && r.sessionId === session.id),
      'session row',
    );
    const item = provider.getTreeItem(provider.sessionElement(session.id));
    assert.ok(item.label, 'row label');

    // Session Info panel: sections of the selected session.
    await api.sessionsPanel.select(session.id);
    await waitFor(() => api.selection.sessionId === session.id, 5000, 'selected');
    const sections = await api.infoPanel.provider.getChildren();
    assert.ok(
      sections.some((s) => s.type === 'section' && s.section === 'files'),
      'Modified Files',
    );

    // Chat: the webview loads the packaged bundle and renders the transcript.
    api.chat.open(session.id);
    await waitFor(
      () => (api.chat.rendered(session.id)?.items.length ?? 0) > 0,
      20_000,
      'chat rendered',
    );
    assert.equal(api.chat.rendered(session.id)?.composerVisible, true);
  });
});
