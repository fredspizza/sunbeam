/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { commitFile, git } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('IDE actions (integration, #61)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let base: string;
  let repo: string;
  let sessionId: string;
  const diagnostics = vscode.languages.createDiagnosticCollection('sunbeam-test');
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rel = (file: string) => vscode.workspace.asRelativePath(path.join(repo, file), false);

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('composer-row');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-ide',
          displayName: 'Mock IDE',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-ide'), 5000, 'IDE harness');
    // Inside the workspace folder (VS Code opens no repositories outside it through the API).
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    base = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'ide-')));
    repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    commitFile(repo, 'a.ts', 'export const a = 1;\nexport const b = 2;\n', 'base');
    commitFile(repo, 'c.ts', 'export const c = "base";\n', 'c');
    git(repo, 'checkout', '-q', '-b', 'other');
    commitFile(repo, 'c.ts', 'export const c = "other";\n', 'other side');
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'c.ts', 'export const c = "main";\n', 'main side');
    try {
      git(repo, 'merge', '-q', 'other');
    } catch {
      // The conflict is the point.
    }
    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a = 1;\nexport const b = 3;\n');
    await fs.writeFile(path.join(repo, 'new.ts'), 'export const n = 0;\n');

    sessionId = (await api.sessions.startSession('mock-ide', repo)).id;
    api.chat.open(sessionId);
    await waitFor(() => api.chat.rendered(sessionId)?.composerEnabled === true, 10_000, 'ready');
  });

  suiteTeardown(async () => {
    diagnostics.dispose();
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(base, { recursive: true, force: true });
  });

  const composer = () => api.chat.rendered(sessionId);
  /** Empties the composer: text and attachments. */
  async function clear(): Promise<void> {
    api.chat.open(sessionId);
    api.chat.setInput(sessionId, '');
    for (let left = composer()?.attachments.length ?? 0; left > 0; left--) {
      api.chat.testClick(sessionId, '.attachments .chip button');
      await waitFor(() => (composer()?.attachments.length ?? 0) < left, 5000, 'chip removed');
    }
    await waitFor(() => composer()?.input === '', 5000, 'composer emptied');
  }
  async function expectComposer(chips: string[], input: string): Promise<void> {
    await waitFor(
      () =>
        JSON.stringify(composer()?.attachments) === JSON.stringify(chips) &&
        composer()?.input === input,
      10_000,
      `composer ${JSON.stringify(chips)} / ${input}: got ${JSON.stringify(composer())}`,
    );
  }

  test('Fix with Sunbeam: a quick fix on errors and warnings, not on hints', async () => {
    const uri = vscode.Uri.file(path.join(repo, 'a.ts'));
    const error = new vscode.Diagnostic(
      new vscode.Range(1, 13, 1, 14),
      'Expected 2.',
      vscode.DiagnosticSeverity.Error,
    );
    error.source = 'lint';
    error.code = { value: 'no-three', target: vscode.Uri.parse('https://example.invalid') };
    const hint = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, 1),
      'Hint.',
      vscode.DiagnosticSeverity.Hint,
    );
    diagnostics.set(uri, [error, hint]);
    await vscode.workspace.openTextDocument(uri);
    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
      'vscode.executeCodeActionProvider',
      uri,
      new vscode.Range(0, 0, 1, 20),
    );
    const ours = actions.filter((a) => a.title.includes('Sunbeam'));
    assert.deepEqual(
      ours.map((a) => a.title),
      ['Fix with Sunbeam'],
      'one action: the hint gets none',
    );
    const command = ours[0]!.command!;
    await vscode.commands.executeCommand(
      command.command,
      ...((command.arguments ?? []) as unknown[]),
    );
    await expectComposer([`${rel('a.ts')}:2 (error)`], 'Fix this problem.');
  });

  test('Source Control Add to Chat: the diff of a changed file, the content of a new one', async () => {
    await clear();
    await vscode.commands.executeCommand(
      'sunbeam.scm.addToChat',
      { resourceUri: vscode.Uri.file(path.join(repo, 'a.ts')) },
      { resourceUri: vscode.Uri.file(path.join(repo, 'new.ts')) },
    );
    await expectComposer([`${rel('a.ts')} (diff)`, `${rel('new.ts')} (new file)`], '');
  });

  test('Resolve Merge Conflicts: from the Merge Changes group and from the editor', async () => {
    await clear();
    const conflicted = vscode.Uri.file(path.join(repo, 'c.ts'));
    await vscode.commands.executeCommand('sunbeam.scm.resolveConflicts', {
      id: 'merge',
      resourceStates: [{ resourceUri: conflicted }],
    });
    const draft =
      "Resolve the merge conflicts in these files, keeping both sides' intent. Explain any choice that isn't obvious.";
    await expectComposer([`${rel('c.ts')} (conflicts)`], draft);

    await clear();
    await vscode.window.showTextDocument(conflicted);
    await vscode.commands.executeCommand('sunbeam.editor.resolveConflicts');
    await expectComposer([`${rel('c.ts')} (conflicts)`], draft);
  });

  test('Fix Test with Sunbeam: the test name and location', async () => {
    await clear();
    const item = {
      id: 't1',
      label: 'adds numbers',
      uri: vscode.Uri.file(path.join(repo, 'a.ts')),
      range: new vscode.Range(0, 0, 1, 0),
    };
    await vscode.commands.executeCommand('sunbeam.test.fix', item);
    await expectComposer([`${rel('a.ts')}:1 (test)`], 'Fix the failing test "adds numbers".');
  });

  test('a draft the user is writing is kept; the chips are added', async () => {
    await clear();
    api.chat.setInput(sessionId, 'my own words');
    await waitFor(() => composer()?.input === 'my own words', 5000, 'typed');
    await vscode.commands.executeCommand('sunbeam.test.fix', {
      label: 't',
      uri: vscode.Uri.file(path.join(repo, 'a.ts')),
    });
    await expectComposer([`${rel('a.ts')} (test)`], 'my own words');
  });
});
