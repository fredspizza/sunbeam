/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { platformKey } from '../../src/harness/resolve';
import { type ImportResult } from '../../src/views/ImportSessions';
import { type InfoElement } from '../../src/views/InfoTreeProvider';
import { ScriptedBroker, waitFor } from '../support/fakes';
import { codiconOf } from '../support/treeIcons';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Phase 8: reconnect and hardening (integration)', function () {
  this.timeout(120_000);
  let api: SunbeamApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = (id: string) => api.chat.rendered(id);
  const chatText = (id: string) => (rendered(id)?.items ?? []).map((i) => i.text).join('\n');
  const sessionsProvider = () => api.sessionsPanel.provider;
  const sessionItem = (id: string) =>
    sessionsProvider().getTreeItem(sessionsProvider().sessionElement(id));
  const iconOf = codiconOf;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setPrompter(prompter);
    const harness = (id: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return {
        id,
        displayName: `Mock ${id}`,
        command: launch.command,
        args: launch.args,
        env: launch.env,
      };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-resume', 'reconnect-resume'),
        harness('mock-load', 'reconnect-load'),
        harness('mock-none', 'reconnect-none'),
        harness('mock-crash-mid', 'crash-mid-turn'),
        harness('mock-stop', 'stop-mid-turn'),
        harness('mock-stream', 'stream'),
        harness('mock-no-rollout', 'reconnect-no-rollout'),
        harness('mock-terminal-reuse', 'terminal-reuse-v2'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-stream'), 5000, 'harnesses');
  });

  teardown(async () => {
    api.setInteractionBroker(undefined);
    api.errors.setShow(undefined);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('reconnectOnStartup', undefined, vscode.ConfigurationTarget.Global);
  });

  test('reload: resume / load / neither / missing cwd — panel icons, chat banner and history', async () => {
    const missingDir = path.join(workspace, 'p8-missing');
    await fs.mkdir(missingDir, { recursive: true });
    const resume = await api.sessions.startSession('mock-resume', workspace);
    const load = await api.sessions.startSession('mock-load', workspace);
    const none = await api.sessions.startSession('mock-none', workspace);
    const missing = await api.sessions.startSession('mock-resume', missingDir);
    for (const s of [resume, load, none, missing]) await api.sessions.prompt(s.id, `hi ${s.id}`);
    await fs.rm(missingDir, { recursive: true });

    // Without auto-reconnect: everything shows disconnected (or missing folder) with the cache.
    await config().update('reconnectOnStartup', false, vscode.ConfigurationTarget.Global);
    await (
      await api.simulateReload()
    ).reconnected;
    api.store.flush();
    assert.equal(iconOf(sessionItem(resume.id)), 'debug-disconnect');
    assert.match(
      sessionItem(missing.id).accessibilityInformation?.label ?? '',
      /working directory missing/,
    );
    assert.equal(api.store.getSession(none.id)?.history, 'cache');

    // First Open Chat reconnects a restored session (no auto-reconnect).
    api.chat.open(resume.id);
    await waitFor(
      () => api.store.getSession(resume.id)?.connected === true,
      10_000,
      'resumed on open',
    );
    await waitFor(() => chatText(resume.id).includes('Reconnected'), 10_000, 'divider rendered');
    assert.match(chatText(resume.id), /Earlier history from local cache/);
    assert.equal(rendered(resume.id)?.banner, '');
    assert.equal(rendered(resume.id)?.composerEnabled, true);

    // With auto-reconnect: the rest follow their paths.
    await config().update('reconnectOnStartup', true, vscode.ConfigurationTarget.Global);
    await (
      await api.simulateReload()
    ).reconnected;
    api.store.flush();
    assert.equal(api.store.getSession(resume.id)?.connected, true);
    assert.equal(api.store.getSession(load.id)?.connected, true);
    assert.equal(api.store.getSession(load.id)?.history, 'replay');
    assert.equal(api.store.getSession(none.id)?.issue?.kind, 'cannotReconnect');
    assert.equal(api.store.getSession(missing.id)?.issue?.kind, 'missingFolder');
    await waitFor(
      () => api.store.get(`kept-${resume.id}`)?.kind === 'subagent',
      5000,
      'subagent re-announced',
    );
    assert.equal(api.store.get(`gone-${resume.id}`), undefined);

    api.chat.open(none.id);
    await waitFor(
      () => (rendered(none.id)?.banner ?? '').includes('cannot resume or load'),
      10_000,
      'banner',
    );
    assert.equal(rendered(none.id)?.composerEnabled, false);
    assert.match(chatText(none.id), /Earlier history from local cache/);
    assert.match(chatText(none.id), /live answer/);

    // Session Info flags the missing folder on its Working Directory row, without a branch row (#203).
    await api.sessionsPanel.select(missing.id);
    await waitFor(() => api.selection.sessionId === missing.id, 3000, 'selected');
    const top = await api.infoPanel.provider.getChildren();
    const environment = top.find(
      (e): e is Extract<InfoElement, { type: 'section' }> =>
        e.type === 'section' && e.section === 'environment',
    );
    assert.ok(environment, 'Environment section');
    const envRows = await api.infoPanel.provider.getChildren(environment);
    assert.deepEqual(
      envRows.map((e) => e.type),
      ['directory', 'lastTurn'],
      'the working directory, no branch row; the cached last turn (#114)',
    );
    const cwdItem = await api.infoPanel.provider.getTreeItem(envRows[0]!);
    assert.equal(cwdItem.description, 'not found');
    assert.match(cwdItem.tooltip as string, /Working Directory not found/);
    assert.equal(
      cwdItem.iconPath instanceof vscode.ThemeIcon ? cwdItem.iconPath.id : undefined,
      'warning',
    );
  });

  test('#352: a v2 agent that reuses a terminal ID after a resume leaves the replayed card alone', async () => {
    await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
    await config().update('reconnectOnStartup', true, vscode.ConfigurationTarget.Global);
    let s;
    try {
      s = await api.sessions.startSession('mock-terminal-reuse', workspace);
      // An empty session is started fresh, not resumed (#152).
      await api.sessions.prompt(s.id, 'run the tests');
      await (
        await api.simulateReload()
      ).reconnected;
    } finally {
      await config().update('reconnectOnStartup', undefined, vscode.ConfigurationTarget.Global);
      await config().update(
        'experimental.protocolV2',
        undefined,
        vscode.ConfigurationTarget.Global,
      );
    }
    await waitFor(() => api.store.getSession(s.id)?.connected === true, 10_000, 'resumed');
    assert.equal(api.store.getSession(s.id)?.history, 'replay');
    await api.sessions.prompt(s.id, 'run the tests');
    api.store.flush();
    const node = api.store.getSession(s.id);
    assert.ok(node);
    const terminalOf = (toolCallId: string) => {
      const c = node.toolCalls.get(toolCallId)?.content[0] as { terminalId?: string } | undefined;
      return c?.terminalId === undefined ? undefined : node.terminals.get(c.terminalId);
    };
    assert.equal(terminalOf('call-old')?.command, 'make');
    assert.equal(terminalOf('call-old')?.output, 'old output\n');
    assert.equal(terminalOf('call-old')?.exitStatus?.exitCode, 2);
    assert.equal(terminalOf('call-new')?.command, 'npm test');
    assert.equal(terminalOf('call-new')?.output, 'new output\n');
    assert.equal(terminalOf('call-new')?.exitStatus?.exitCode, 0);
    await api.sessions.close(s.id);
  });

  test('crash mid-turn: banner, cancelled card, Reconnect from the chat', async () => {
    const broker = new ScriptedBroker();
    broker.permissionAnswer = 'wait';
    api.setInteractionBroker(broker);
    const toasts: string[] = [];
    api.errors.setShow((m) => toasts.push(m));
    const s = await api.sessions.startSession('mock-crash-mid', workspace);
    api.chat.open(s.id);
    await waitFor(() => rendered(s.id) !== undefined, 10_000, 'chat rendered');
    await assert.rejects(api.sessions.prompt(s.id, 'build'));
    await waitFor(() => api.store.get(s.id)?.state === 'unknown', 5000, 'unknown');
    await waitFor(
      () => (rendered(s.id)?.banner ?? '').includes('Agent exited (code 3)'),
      10_000,
      'banner',
    );
    assert.equal(api.store.get(s.id)?.toolCalls.get('call-run')?.status, 'in_progress');
    const card = [...(api.store.get(s.id)?.interactions.values() ?? [])][0];
    assert.equal(card?.outcome, 'Cancelled');
    await waitFor(() => toasts.length === 1, 3000, 'one crash toast');
    assert.match(toasts[0] ?? '', /agent exited/i);

    api.chat.testClick(s.id, '[data-action="reconnect"]');
    await waitFor(() => api.store.getSession(s.id)?.connected === true, 10_000, 'reconnected');
    await waitFor(() => rendered(s.id)?.banner === '', 10_000, 'banner gone');
    assert.equal(rendered(s.id)?.composerEnabled, true);
  });

  for (const v2 of [false, true])
    test(`#303 v${v2 ? 2 : 1}: archiving mid-turn ends the turn as cancelled, with no error toast`, async () => {
      await config().update(
        'experimental.protocolV2',
        v2 || undefined,
        vscode.ConfigurationTarget.Global,
      );
      try {
        const toasts: string[] = [];
        api.errors.setShow((m) => toasts.push(m));
        const s = await api.sessions.startSession('mock-stop', workspace);
        assert.equal(api.store.getSession(s.id)?.protocolVersion, v2 ? 2 : 1);
        api.chat.open(s.id);
        await waitFor(() => rendered(s.id) !== undefined, 10_000, 'chat rendered');
        // Sent as the chat's composer sends it: a failure would reach the error toast.
        const sent = api.chat.testReceive(s.id, { type: 'send', text: 'build', attachmentIds: [] });
        await waitFor(
          () => api.store.get(s.id)?.toolCalls.get('call-build')?.status === 'in_progress',
          10_000,
          'tool call running',
        );
        assert.equal(api.store.get(s.id)?.state, 'running');
        prompter.reset();
        await vscode.commands.executeCommand('sunbeam.archiveSession', s.id);
        assert.match(prompter.confirms[0]?.detail ?? '', /still working/, 'confirmed first');
        await sent;
        const node = api.store.getSession(s.id)!;
        assert.equal(node.record.archived, true);
        assert.equal(node.connected, false);
        assert.equal(node.issue, undefined, 'not a crash');
        assert.equal(node.toolCalls.get('call-build')?.status, 'cancelled');
        const ends = node.transcript.filter((t) => t.kind === 'turnEnd');
        assert.deepEqual(
          ends.map((t) => t.stopReason),
          ['cancelled'],
        );
        await waitFor(
          () => (rendered(s.id)?.items ?? []).some((i) => i.kind === 'turnEnd'),
          10_000,
          'cancelled turn end rendered',
        );
        await waitFor(
          () => !(rendered(s.id)?.toolGroups ?? []).some((g) => g.running),
          10_000,
          'no tool line still running',
        );
        assert.notEqual(api.store.get(s.id)?.state, 'running');
        // Give a stray rejection time to surface as a toast.
        await new Promise((res) => setTimeout(res, 300));
        assert.deepEqual(toasts, []);
      } finally {
        await config().update(
          'experimental.protocolV2',
          undefined,
          vscode.ConfigurationTarget.Global,
        );
      }
    });

  test('Import Sessions from Harness… adds a listed session and reconnects it', async () => {
    prompter.reset();
    prompter.pickWith = (items) => items.find((i) => i.value === 'mock-resume');
    prompter.pickManyWith = (items) => items.filter((i) => i.value === 'cli-session-1');
    const result = await vscode.commands.executeCommand<ImportResult | undefined>(
      'sunbeam.importSessions',
    );
    assert.deepEqual(result?.imported, [{ sessionId: 'cli-session-1', outcome: 'resumed' }]);
    const imported = api.store.getSession('cli-session-1');
    assert.ok(imported);
    assert.equal(imported.connected, true);
    assert.equal(imported.record.cwd, workspace);
    assert.equal(imported.title, 'Started in a CLI');
    assert.equal(imported.record.titleOverride, 'Started in a CLI', 'kept as its title (#34)');
    assert.equal(imported.record.fixedTitle, true);
  });

  test('performance: 20 concurrent streaming sessions keep tree refreshes debounced', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++)
      ids.push((await api.sessions.startSession('mock-stream', workspace)).id);
    let sessionsRefreshes = 0;
    let infoRefreshes = 0;
    const subs = [
      api.sessionsPanel.provider.onDidChangeTreeData(() => sessionsRefreshes++),
      api.infoPanel.provider.onDidChangeTreeData(() => infoRefreshes++),
    ];
    await api.sessionsPanel.select(ids[0]!);
    const cpu = process.cpuUsage();
    const start = Date.now();
    try {
      await Promise.all(ids.map((id) => api.sessions.prompt(id, 'stream')));
    } finally {
      for (const s of subs) s.dispose();
    }
    const ms = Date.now() - start;
    const used = process.cpuUsage(cpu);
    const cpuMs = (used.user + used.system) / 1000;
    const chunks = api.store
      .get(ids[0]!)
      ?.transcript.find((t) => t.kind === 'message' && t.role === 'agent');
    assert.match(chunks?.kind === 'message' ? chunks.text : '', /chunk 149 $/);
    // Store events are coalesced every 50 ms: refreshes are bounded by time, not by the ~4000 updates.
    const bound = Math.ceil(ms / 50) * 2 + 20;
    const report =
      `20 sessions × 150 chunks (+30 usage/plan updates): ${ms} ms wall, ${Math.round(cpuMs)} ms extension-host CPU ` +
      `(${Math.round((cpuMs / ms) * 100)}%), ${sessionsRefreshes} Sessions-tree refreshes, ${infoRefreshes} Info-tree refreshes`;
    console.log(`[perf] ${report}`);
    api.log.info(`[perf] ${report}`);
    assert.ok(
      sessionsRefreshes <= bound,
      `Sessions tree refreshed ${sessionsRefreshes} times (bound ${bound})`,
    );
    assert.ok(
      infoRefreshes <= bound,
      `Info tree refreshed ${infoRefreshes} times (bound ${bound})`,
    );
    for (const id of ids) await api.sessions.close(id);
  });

  test('#152: an empty session is started fresh in its chat tab; a failed resume offers Archive', async () => {
    const empty = await api.sessions.startSession('mock-no-rollout', workspace);
    const used = await api.sessions.startSession('mock-no-rollout', workspace);
    await api.sessions.prompt(used.id, 'hi');
    api.chat.open(empty.id);
    await waitFor(() => rendered(empty.id) !== undefined, 10_000, 'chat rendered');
    await config().update('reconnectOnStartup', false, vscode.ConfigurationTarget.Global);
    await (
      await api.simulateReload()
    ).reconnected;
    await waitFor(
      () => (rendered(empty.id)?.banner ?? '').includes('Disconnected'),
      10_000,
      'disconnected banner',
    );

    // Reconnect from the chat: a new session takes the old one's place, and the tab follows it.
    const replaced: string[] = [];
    const sub = api.sessions.onDidReplaceSession((e) => {
      if (e.oldId === empty.id) replaced.push(e.newId);
    });
    try {
      api.chat.testClick(empty.id, '[data-action="reconnect"]');
      await waitFor(() => replaced.length === 1, 10_000, 'replaced');
    } finally {
      sub.dispose();
    }
    const freshId = replaced[0]!;
    assert.equal(api.store.get(empty.id), undefined);
    assert.equal(api.store.getSession(freshId)?.connected, true);
    await waitFor(() => api.chat.isOpen(freshId), 10_000, 'the tab shows the new session');
    assert.equal(api.chat.isOpen(empty.id), false);
    await waitFor(
      () => rendered(freshId)?.composerEnabled === true,
      10_000,
      'the new session can be prompted',
    );

    // A prompted session whose resume fails: the reason, no automatic retry, and Archive in the banner.
    api.chat.open(used.id);
    await waitFor(
      () => (rendered(used.id)?.banner ?? '').includes('Sunbeam will not retry automatically'),
      10_000,
      'failure banner',
    );
    assert.match(rendered(used.id)?.banner ?? '', /no rollout found for thread id/);
    api.chat.testClick(used.id, '[data-action="archive"]');
    await waitFor(
      () => api.store.getSession(used.id)?.record.archived === true,
      10_000,
      'archived',
    );
  });

  test('#182: startup reconnect uses cached registry while network fetch is pending and bounds cold waits', async () => {
    const platform = platformKey(process.platform, process.arch);
    assert.ok(platform, 'supported test platform');

    // Close any earlier sessions so this test only observes its own reconnect outcomes.
    for (const s of api.store.topLevel()) {
      if (s.connected) await api.sessions.close(s.id);
      if (!s.record.archived) await api.sessions.setArchived(s.id, true);
    }

    // Pre-install a registry `binary` agent that runs the mock ACP agent (no real network download).
    const storageDir = api.registry.storageDir;
    const agentDir = path.join(storageDir, 'agents', 'reg-mock', '1.0.0');
    const runner = process.platform === 'win32' ? 'run-mock.cmd' : 'run-mock.sh';
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(
      path.join(agentDir, runner),
      process.platform === 'win32' ? '@echo off\r\n%*\r\n' : '#!/bin/sh\nexec "$@"\n',
      'utf8',
    );
    if (process.platform !== 'win32') await fs.chmod(path.join(agentDir, runner), 0o755);
    await fs.writeFile(path.join(agentDir, '.installed'), new Date().toISOString(), 'utf8');

    const launch = mockLaunch('reconnect-resume');
    const registryJson = JSON.stringify({
      version: '1.0.0',
      agents: [
        {
          id: 'reg-mock',
          name: 'Registry Mock',
          version: '1.0.0',
          distribution: {
            binary: {
              [platform]: {
                archive: 'https://example.invalid/reg-mock.tar.gz',
                cmd: `./${runner}`,
                args: [launch.command, ...launch.args],
                env: launch.env,
              },
            },
          },
        },
      ],
    });

    // Local HTTP server serving the registry JSON with controllable response modes.
    let mode: 'ok' | 'hold' | 'error' | 'delay' = 'ok';
    const held: http.ServerResponse[] = [];
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests++;
      if (mode === 'hold') {
        held.push(res);
        return;
      }
      if (mode === 'error') {
        res.writeHead(503);
        res.end('unavailable');
        return;
      }
      if (mode === 'delay') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(registryJson);
        }, 80);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(registryJson);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const urlV1 = `http://127.0.0.1:${port}/v1/registry.json`;
    const urlV2 = `http://127.0.0.1:${port}/v2/registry.json`;

    const savedHarnesses = config().inspect<unknown[]>('harnesses')?.globalValue;
    const regFile = path.join(storageDir, 'registry.json');
    const metaFile = path.join(storageDir, 'registry.meta.json');
    const releaseHeld = () => {
      for (const res of held.splice(0)) {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(registryJson);
        }
      }
    };

    try {
      await config().update('registryUrl', urlV1, vscode.ConfigurationTarget.Global);
      await config().update(
        'harnesses',
        [...(savedHarnesses ?? []), { id: 'reg-mock', registryId: 'reg-mock' }],
        vscode.ConfigurationTarget.Global,
      );
      await config().update('reconnectOnStartup', true, vscode.ConfigurationTarget.Global);
      await api.registry.refresh(true);
      await waitFor(() => !!api.registry.get('reg-mock')?.install, 5000, 'reg-mock resolved');

      const regSession = await api.sessions.startSession('reg-mock', workspace);
      const customSession = await api.sessions.startSession('mock-resume', workspace);
      await api.sessions.prompt(regSession.id, 'hi registry');
      await api.sessions.prompt(customSession.id, 'hi custom');

      // 1. Stale on-disk cache for the same URL + pending network fetch: reconnect uses the cache at once
      //    without warning while the HTTP request is still unanswered.
      await fs.writeFile(regFile, registryJson, 'utf8');
      await fs.writeFile(metaFile, JSON.stringify({ url: urlV1, fetchedAt: 0 }), 'utf8');
      requests = 0;
      mode = 'hold';
      const reloadCached = await api.simulateReload({ resetRegistry: true });
      const cachedOutcomes = await reloadCached.reconnected;
      assert.deepEqual(cachedOutcomes, ['resumed', 'resumed'], 'no failed reconnects or warning');
      assert.equal(api.store.getSession(regSession.id)?.connected, true);
      assert.equal(api.store.getSession(customSession.id)?.connected, true);
      await waitFor(
        () => held.length === 1,
        5000,
        'network fetch reached server and is still pending',
      );
      assert.equal(held.length, 1, 'reconnected while network fetch was still pending');
      releaseHeld();
      await reloadCached.registryRefreshed;
      assert.equal(
        api.registry.registryStatus?.fromCache,
        false,
        'background fetch updated registry',
      );

      // 2. Cold start (no cache) + hanging fetch at concurrency 1: non-registry session reconnects without
      //    waiting for the registry (no slot held), and the registry session waits once up to the bound (not
      //    doubled inside `connect`) before failing with the existing unavailable message.
      await fs.rm(regFile, { force: true });
      await fs.rm(metaFile, { force: true });
      await config().update('reconnectConcurrency', 1, vscode.ConfigurationTarget.Global);
      api.registry.setWaitTimeoutForTests(450);
      mode = 'hold';
      const reloadCold = await api.simulateReload({ resetRegistry: true });
      const startedCold = Date.now();
      await waitFor(
        () => api.store.getSession(customSession.id)?.connected === true,
        5000,
        'custom session reconnected immediately',
      );
      assert.equal(
        api.store.getSession(regSession.id)?.issue?.kind,
        'reconnecting',
        'custom session finished while registry session was still waiting on the registry',
      );
      const coldOutcomes = await reloadCold.reconnected;
      const coldElapsed = Date.now() - startedCold;
      assert.ok(coldElapsed >= 350, `registry session waited for the bound (${coldElapsed}ms)`);
      assert.ok(coldElapsed < 800, `registry session waited once, not twice (${coldElapsed}ms)`);
      assert.equal(coldOutcomes.filter((o) => o === 'resumed').length, 1);
      assert.equal(coldOutcomes.filter((o) => o === 'failed').length, 1);
      const regIssue = api.store.getSession(regSession.id)?.issue;
      assert.equal(regIssue?.kind, 'failed');
      assert.match(
        regIssue.message,
        /The ACP Registry is not available yet \(offline and no cached copy\)\./,
      );
      releaseHeld();
      await reloadCold.registryRefreshed;
      await config().update('reconnectConcurrency', undefined, vscode.ConfigurationTarget.Global);

      // 3. Changed registryUrl: stale cache from urlV1 is ignored; waits (bounded) for urlV2 and succeeds.
      api.registry.setWaitTimeoutForTests(3000);
      mode = 'delay';
      const beforeConfigChange = requests;
      await config().update('registryUrl', urlV2, vscode.ConfigurationTarget.Global);
      // Let the config-change refresh settle, then overwrite the cache back to urlV1 to simulate a cold start
      // after a URL change.
      await waitFor(() => requests > beforeConfigChange, 5000, 'urlV2 config refresh');
      await api.registry.refresh();
      await fs.writeFile(regFile, registryJson, 'utf8');
      await fs.writeFile(metaFile, JSON.stringify({ url: urlV1, fetchedAt: Date.now() }), 'utf8');
      const beforeUrlV2 = requests;
      const reloadNewUrl = await api.simulateReload({ resetRegistry: true });
      const newUrlOutcomes = await reloadNewUrl.reconnected;
      assert.deepEqual(newUrlOutcomes, ['resumed', 'resumed']);
      assert.ok(requests > beforeUrlV2, 'fetched the new URL instead of reusing urlV1 cache');
      await reloadNewUrl.registryRefreshed;

      // 4. Offline (no cache, immediate HTTP error): fails promptly with the existing message.
      await fs.rm(regFile, { force: true });
      await fs.rm(metaFile, { force: true });
      mode = 'error';
      const reloadOffline = await api.simulateReload({ resetRegistry: true });
      const offlineOutcomes = await reloadOffline.reconnected;
      assert.equal(offlineOutcomes.filter((o) => o === 'failed').length, 1);
      const offlineIssue = api.store.getSession(regSession.id)?.issue;
      assert.equal(offlineIssue?.kind, 'failed');
      assert.match(
        offlineIssue.message,
        /The ACP Registry is not available yet \(offline and no cached copy\)\./,
      );
      await reloadOffline.registryRefreshed;
    } finally {
      releaseHeld();
      api.registry.setWaitTimeoutForTests(undefined);
      for (const s of api.store.topLevel()) {
        if (s.connected) await api.sessions.close(s.id);
        if (!s.record.archived) await api.sessions.setArchived(s.id, true);
      }
      await config().update('reconnectConcurrency', undefined, vscode.ConfigurationTarget.Global);
      await config().update('harnesses', savedHarnesses, vscode.ConfigurationTarget.Global);
      await config().update('registryUrl', undefined, vscode.ConfigurationTarget.Global);
      await fs.rm(regFile, { force: true });
      await fs.rm(metaFile, { force: true });
      await fs.rm(agentDir, { recursive: true, force: true });
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
