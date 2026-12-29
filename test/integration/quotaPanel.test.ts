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
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/**
 * #183: the Quota panel below Session Info and the status bar items. Per harness: its pools and meters with the
 * percent left and the reset countdown; one status bar item per meter while the harness is connected; greyed out
 * after a disconnect; gone once the harness is disabled.
 */
suite('Quota panel and status bar (integration, #183)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const harness = (id: string, scenario: string, extra: Record<string, unknown> = {}) => {
    const launch = mockLaunch(scenario);
    return {
      id,
      displayName: 'Mock Quota',
      command: launch.command,
      args: launch.args,
      env: launch.env,
      icon: 'sparkle',
      ...extra,
    };
  };
  const rendered = () => api.quota.rendered();
  const statusTexts = () => api.quota.statusItems().map((i) => i.text);

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await config().update(
      'harnesses',
      [
        harness('mock-quota', 'quota'),
        harness('mock-quota-reset', 'quota-reset'),
        harness('mock-quota-unavailable', 'quota-unavailable'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () =>
        !!api.registry.get('mock-quota') &&
        !!api.registry.get('mock-quota-reset') &&
        !!api.registry.get('mock-quota-unavailable'),
      5000,
      'harnesses',
    );
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
  });

  test('panel, status bar, refresh after a turn, disconnect and disable', async () => {
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('sunbeam.quota.refresh'));
    await vscode.commands.executeCommand('sunbeam.quota.focus');
    await waitFor(() => rendered() !== undefined, 10_000, 'panel rendered');
    assert.match(rendered()?.empty ?? '', /No quota reported yet/);

    const id = (await api.sessions.startSession('mock-quota', workspace)).id;
    await waitFor(() => (rendered()?.harnesses.length ?? 0) === 1, 10_000, 'harness in the panel');
    const h = rendered()!.harnesses[0]!;
    assert.equal(h.name, 'Mock Quota');
    assert.equal(h.connected, true);
    assert.deepEqual(
      h.pools.map((p) => [p.label, p.meters.map((m) => [m.label, m.percent, m.bar])]),
      [
        [
          'Plan usage',
          [
            ['5-hour limit', '58% left', 42],
            ['7 days', '15% left', 85],
          ],
        ],
        ['Extra usage', [['Spend cap', '75% left', 25]]],
      ],
      'the spend cap percent is worked out from used / limit; unavailable and unknown-state pools are left out (#278)',
    );
    assert.equal(h.empty, '');
    assert.match(h.pools[0]!.meters[0]!.reset, /^resets in \d+d( \d+h)?$/);
    assert.deepEqual(statusTexts(), [
      '$(sparkle) 5h 58%',
      '$(sparkle) 7d 15%',
      '$(sparkle) Extra Spend cap 75%',
    ]);
    assert.match(api.quota.statusItems()[0]!.tooltip, /^Mock Quota\nPlan usage · 5-hour limit/);

    // The turn pushes a new snapshot; the refresh after the turn reads the same.
    await api.sessions.prompt(id, 'spend it all');
    await waitFor(() => statusTexts().length === 1, 10_000, 'the new snapshot replaced the old');
    assert.deepEqual(
      statusTexts(),
      ['$(sparkle) 5-hour limit 0%'],
      'no window reported: the label',
    );
    await waitFor(
      () => rendered()?.harnesses[0]?.pools[0]?.meters[0]?.percent === '0% left',
      10_000,
      'panel updated',
    );

    await api.sessions.close(id);
    await waitFor(() => rendered()?.harnesses[0]?.connected === false, 10_000, 'greyed out');
    assert.deepEqual(statusTexts(), [], 'no status bar items while disconnected');

    await config().update(
      'harnesses',
      [
        harness('mock-quota', 'quota', { enabled: false }),
        harness('mock-quota-reset', 'quota-reset'),
        harness('mock-quota-unavailable', 'quota-unavailable'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => rendered()?.harnesses.length === 0, 10_000, 'disabled harness removed');
  });

  test('#183 review: a window past its reset shows as reset, neutral, and is asked about once', async () => {
    let asked = 0;
    const refreshQuota = api.sessions.refreshQuota.bind(api.sessions);
    api.sessions.refreshQuota = (id: string) => {
      asked++;
      return refreshQuota(id);
    };
    try {
      await vscode.commands.executeCommand('sunbeam.quota.focus');
      const id = (await api.sessions.startSession('mock-quota-reset', workspace)).id;
      const mine = () => rendered()?.harnesses.find((h) => h.harnessId === 'mock-quota-reset');
      await waitFor(() => mine() !== undefined, 10_000, 'harness in the panel');
      assert.deepEqual(
        mine()!.pools[0]!.meters.map((m) => [m.label, m.percent, m.reset, m.bar]),
        [
          ['5-hour limit', 'reset', 'waiting for new data', null],
          ['7 days', '90% left', mine()!.pools[0]!.meters[1]!.reset, 10],
        ],
      );
      await waitFor(
        () => statusTexts().includes('$(sparkle) 5h reset'),
        10_000,
        'status bar shows the reset',
      );
      // The setup fetch, then one refresh for the passed reset; the agent keeps reporting it, so no more.
      await waitFor(() => asked >= 2, 10_000, 'asked after the reset');
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(asked, 2, 'the setup fetch and one refresh, not one on every update');
      await api.sessions.close(id);
    } finally {
      api.sessions.refreshQuota = refreshQuota;
    }
  });

  test('#278: a harness whose pools are all unavailable is listed with "No quota data"', async () => {
    await vscode.commands.executeCommand('sunbeam.quota.focus');
    const id = (await api.sessions.startSession('mock-quota-unavailable', workspace)).id;
    const mine = () => rendered()?.harnesses.find((h) => h.harnessId === 'mock-quota-unavailable');
    await waitFor(() => mine() !== undefined, 10_000, 'harness in the panel');
    assert.deepEqual(mine()!.pools, []);
    assert.equal(mine()!.empty, 'No quota data.');
    assert.deepEqual(statusTexts(), [], 'no status bar items (the other sessions are closed)');
    await api.sessions.close(id);
  });

  test('the harness icon image is shown beside its name', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-quota-icon-'));
    const svg = path.join(dir, 'logo.svg');
    await fs.writeFile(
      svg,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="currentColor"/></svg>',
    );
    const before = config().get<unknown[]>('harnesses') ?? [];
    await config().update(
      'harnesses',
      [...before, harness('mock-quota-icon', 'quota', { icon: svg })],
      vscode.ConfigurationTarget.Global,
    );
    try {
      await waitFor(() => !!api.registry.get('mock-quota-icon'), 5000, 'icon harness');
      await vscode.commands.executeCommand('sunbeam.quota.focus');
      const id = (await api.sessions.startSession('mock-quota-icon', workspace)).id;
      const mine = () => rendered()?.harnesses.find((h) => h.harnessId === 'mock-quota-icon');
      await waitFor(() => mine() !== undefined, 10_000, 'harness in the panel');
      await waitFor(
        () => mine()?.icon === 'loaded' || mine()?.icon === 'broken',
        10_000,
        `icon settled (now ${mine()?.icon})`,
      );
      assert.equal(mine()?.icon, 'loaded', 'the logo, not the codicon or a broken image');
      await api.sessions.close(id);
    } finally {
      await config().update('harnesses', before, vscode.ConfigurationTarget.Global);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
