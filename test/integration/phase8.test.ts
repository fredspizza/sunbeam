import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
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
        harness('mock-stream', 'stream'),
        harness('mock-no-rollout', 'reconnect-no-rollout'),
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
      ['directory'],
      'the working directory, no branch row',
    );
    const cwdItem = await api.infoPanel.provider.getTreeItem(envRows[0]!);
    assert.equal(cwdItem.description, 'not found');
    assert.match(cwdItem.tooltip as string, /Working Directory not found/);
    assert.equal(
      cwdItem.iconPath instanceof vscode.ThemeIcon ? cwdItem.iconPath.id : undefined,
      'warning',
    );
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
});
