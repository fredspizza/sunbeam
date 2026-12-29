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
const HARNESS = 'mock-thinking';

/**
 * #293: thinking blocks like Claude.ai's: the latest finished sentence while the agent thinks, with a yellow bulb
 * rotating; `Thought for Ns` once it is done, the bulb still. On ACP v1 and v2.
 */
suite('Thinking blocks (integration)', function () {
  this.timeout(90_000);
  let api: SunbeamApi;
  let workspace: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const thought = (id: string) =>
    api.chat.rendered(id)?.items.find((i) => i.kind === 'thought')?.thought;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const launch = mockLaunch('thinking');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock thinking',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
  });

  teardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await config().update('experimental.protocolV2', undefined, vscode.ConfigurationTarget.Global);
  });

  suiteTeardown(async () => {
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
  });

  for (const version of [1, 2] as const) {
    test(`v${version}: live latest sentence and a rotating bulb, then "Thought for Ns"`, async () => {
      if (version === 2)
        await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
      const id = (await api.sessions.startSession(HARNESS, workspace)).id;
      api.chat.open(id);
      await waitFor(() => api.chat.rendered(id)?.composerEnabled === true, 10_000, 'composer');
      assert.equal(api.store.getSession(id)?.protocolVersion, version);
      api.chat.testInput(id, 'go');
      api.chat.testClick(id, '.send');
      // The unfinished "Now checking" is not shown yet; markdown is dropped.
      await waitFor(
        () => thought(id)?.label === 'Let me look at the code.',
        10_000,
        'the live line',
      );
      assert.equal(thought(id)?.spinning, true, 'the bulb rotates while thinking');
      const color = thought(id)?.bulbColor ?? '';
      // The theme's lightbulb color, not the muted text color the line (and the bulb before #293) has.
      assert.match(color, /^rgb/, 'a color');
      assert.notEqual(color, thought(id)?.labelColor, 'the bulb is not the text color');
      await waitFor(
        () => thought(id)?.label === 'Now checking the tests.',
        10_000,
        'the line follows the thinking',
      );
      await waitFor(
        () => /^Thought for [4-9]s$/.test(thought(id)?.label ?? ''),
        10_000,
        `"Thought for Ns" once done (was ${thought(id)?.label})`,
      );
      assert.equal(thought(id)?.spinning, false, 'still once done');
      assert.equal(thought(id)?.bulbColor, color, 'the same yellow');
    });
  }
});
