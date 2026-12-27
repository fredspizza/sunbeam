/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type PermissionOutcome, type PermissionRequest } from '../../src/acp/types';
import { type InfoElement } from '../../src/views/InfoTreeProvider';
import { ScriptedBroker, waitFor } from '../support/fakes';

const EXTENSION_ID = 'soliscode.sunbeam';

/** Records permission requests and never grants one. */
class CancellingBroker extends ScriptedBroker {
  override requestPermission(request: PermissionRequest): Promise<PermissionOutcome> {
    this.permissions.push(request);
    return Promise.resolve({ outcome: 'cancelled' });
  }
}

/**
 * Drives the real built-in Claude Agent (ACP Registry launch, the user's own Claude login) through the
 * extension. Opt-in only (`npm run test:real-agent`), so normal test runs never call a real agent (#53).
 */
suite('Real agent: Claude Agent (opt-in)', function () {
  if (process.env['SUNBEAM_REAL_AGENT'] !== '1') return;
  this.timeout(300_000);
  let api: SunbeamApi;
  let workspace: string;

  async function labelsUnder(element?: InfoElement, depth = 0): Promise<string[]> {
    const out: string[] = [];
    for (const child of await api.infoPanel.provider.getChildren(element)) {
      const item = await api.infoPanel.provider.getTreeItem(child);
      const label = typeof item.label === 'string' ? item.label : (item.label?.label ?? '');
      out.push(`${'  '.repeat(depth)}${label}`, ...(await labelsUnder(child, depth + 1)));
    }
    return out;
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(new CancellingBroker());
    await waitFor(
      () => !!api.registry.get('claude-agent')?.launch,
      60_000,
      'Claude Agent resolved from the ACP Registry',
    );
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
  });

  test('a checklist made by the agent shows its steps under Plan in Session Info', async () => {
    const session = await api.sessions.startSession('claude-agent', workspace);
    await api.sessions.prompt(
      session.id,
      'Use your task list tool (TodoWrite or TaskCreate; load it with ToolSearch if it is deferred) to ' +
        'create a 3-item checklist with the items "alpha", "beta" and "gamma", then mark "alpha" in ' +
        'progress. Use no other tools, then reply "done".',
    );
    api.store.flush();
    await api.store.settled();
    await api.sessionsPanel.select(session.id);
    await waitFor(() => api.selection.sessionId === session.id, 5000, 'select session');

    // Session Info renders asynchronously (git lookups), so poll the rendered tree.
    const hasSteps = (t: string[]) =>
      ['alpha', 'beta', 'gamma'].every((s) => t.some((l) => l.trim().endsWith(s)));
    let tree: string[] = [];
    for (const start = Date.now(); Date.now() - start < 30_000;) {
      tree = await labelsUnder();
      if (hasSteps(tree)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log(`Session Info:\n${tree.join('\n')}`);
    assert.ok(hasSteps(tree), 'plan steps alpha, beta and gamma show in Session Info');
    const plan = tree.indexOf('Plan');
    assert.ok(plan >= 0, 'Plan section');
    const steps = tree.filter((l) => /^ {2,}\S/.test(l) && /alpha|beta|gamma/.test(l));
    assert.equal(steps.length, 3, 'three steps under Plan');
    assert.ok(
      steps.every((l) => tree.indexOf(l) > plan),
      'steps are listed under the Plan section',
    );
  });

  test('agent instructions: an ordinary multi-step prompt produces plan steps (#55)', async () => {
    // A read-only coding task on this repository: chat-only tasks (e.g. three poems) never got a checklist in
    // trials, with any wording.
    const repo = path.resolve(__dirname, '../../..');
    const session = await api.sessions.startSession('claude-agent', repo);
    const node = () => api.store.getSession(session.id)!;
    assert.equal(node().agentInstructions?.status, 'sent', 'the agent accepts systemPrompt');
    // No word about checklists or task tools: the default agent instructions must bring them in.
    await api.sessions.prompt(
      session.id,
      'In this repository, trace how a session is reconnected after a window reload: find the entry point, ' +
        'follow the calls through the model and ACP layers, and explain each step with file references. ' +
        'Then list three risks in that flow. Read only; do not edit or run anything.',
    );
    api.store.flush();
    await api.store.settled();
    const raw = node().currentChecklistId
      ? node().plans.get(node().currentChecklistId!)
      : undefined;
    console.log(`Checklist as sent: ${JSON.stringify(raw)}`);
    assert.ok(
      raw && 'entries' in raw && raw.entries.length >= 3,
      'the agent kept a checklist with the steps',
    );
    await api.sessionsPanel.select(session.id);
    await waitFor(() => api.selection.sessionId === session.id, 5000, 'select session');
    let tree: string[] = [];
    for (const start = Date.now(); Date.now() - start < 30_000;) {
      tree = await labelsUnder();
      if (tree.includes('Plan')) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log(`Session Info:\n${tree.join('\n')}`);
    assert.ok(tree.includes('Plan'), 'plan steps show in Session Info');
  });

  test('a second checklist replaces the finished first one in Session Info (#58)', async () => {
    const session = await api.sessions.startSession('claude-agent', workspace);
    const tool =
      // TaskCreate/TaskUpdate keep finished tasks in the list (the case #58 is about); TodoWrite replaces it.
      'Use the TaskCreate and TaskUpdate tools, not TodoWrite (load them with ToolSearch if they are ' +
      'deferred). Use no other tools, then reply "done".';
    await api.sessions.prompt(
      session.id,
      `${tool} Create a checklist with the items "alpha" and "beta", then mark both completed.`,
    );
    await api.sessions.prompt(
      session.id,
      `${tool} Now start a new checklist with the items "delta" and "epsilon", and mark "delta" in progress.`,
    );
    api.store.flush();
    await api.store.settled();
    const node = api.store.getSession(session.id)!;
    const raw = node.currentChecklistId ? node.plans.get(node.currentChecklistId) : undefined;
    console.log(`Checklist as sent: ${JSON.stringify(raw)}`);
    assert.ok(
      raw && 'entries' in raw && raw.entries.some((e) => e.content === 'alpha'),
      'the agent kept the finished tasks in the list it sent (else this test proves nothing)',
    );
    await api.sessionsPanel.select(session.id);
    await waitFor(() => api.selection.sessionId === session.id, 5000, 'select session');

    const steps = (t: string[]) => t.filter((l) => /^ {2,}\S/.test(l)).map((l) => l.trim());
    let tree: string[] = [];
    for (const start = Date.now(); Date.now() - start < 30_000;) {
      tree = await labelsUnder();
      if (steps(tree).some((l) => l.endsWith('delta'))) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log(`Session Info:\n${tree.join('\n')}`);
    const planSteps = steps(tree).filter((l) => /alpha|beta|delta|epsilon/.test(l));
    assert.ok(
      planSteps.some((l) => l.endsWith('delta')) && planSteps.some((l) => l.endsWith('epsilon')),
      'the second checklist shows',
    );
    assert.ok(!planSteps.some((l) => /alpha|beta/.test(l)), 'the finished first checklist is gone');
  });

  test('/model during a turn applies at once and the turn finishes (#56)', async () => {
    const session = await api.sessions.startSession('claude-agent', workspace);
    const model = () =>
      api.store.getSession(session.id)?.configOptions.find((o) => o.category === 'model')
        ?.currentValue;
    // The agent announces its slash commands shortly after the session starts.
    const t0 = Date.now();
    await waitFor(
      () => (api.store.getSession(session.id)?.commands.length ?? 0) > 0,
      5000,
      'available commands (sent right after session/new)',
    );
    console.log(`commands arrived after ${Date.now() - t0} ms`);
    const turn = api.sessions.submit(
      session.id,
      'Write a 400-word story about a lighthouse keeper, then end with the line "THE END". No tools.',
    );
    await waitFor(
      () => api.store.getSession(session.id)?.state === 'running',
      60_000,
      'turn running',
    );
    const before = model();
    const target = before === 'haiku' ? 'sonnet' : 'haiku';
    await api.sessions.submit(session.id, `/model ${target}`);
    const node = () => api.store.getSession(session.id)!;
    assert.equal(model(), target, 'set at once');
    assert.equal(node().state, 'running', 'the turn goes on');
    assert.deepEqual(node().queuedPrompts, [], 'not queued');
    await turn;
    await waitFor(() => node().state === 'idle', 120_000, 'turn ends');
    api.store.flush();
    const reply = node()
      .transcript.filter((t) => t.kind === 'message' && t.role === 'agent')
      .map((t) => (t.kind === 'message' ? t.text : ''))
      .join('');
    assert.match(reply, /THE END/, 'the story was not cut off');
    assert.equal(node().stopReason, 'end_turn');
  });

  test('steering redirects the running turn without cancelling it (#84)', async () => {
    const session = await api.sessions.startSession('claude-agent', workspace);
    const node = () => api.store.getSession(session.id)!;
    assert.equal(node().capabilities?.steering, true, 'the agent advertises steering');
    const turn = api.sessions.submit(
      session.id,
      'Write a 600-word story about a lighthouse keeper. No tools.',
    );
    await waitFor(() => node().state === 'running', 60_000, 'turn running');
    await waitFor(
      () => (
        api.store.flush(),
        node().transcript.some((t) => t.kind === 'message' && t.role === 'agent')
      ),
      60_000,
      'the story has started',
    );
    const t0 = Date.now();
    await api.sessions.steer(
      session.id,
      'Stop the story now. Instead reply with exactly the word STEERED and nothing else.',
    );
    console.log(`steer answered after ${Date.now() - t0} ms`);
    assert.deepEqual(node().queuedPrompts, [], 'not queued');
    await turn;
    await waitFor(() => node().state === 'idle', 120_000, 'turn ends');
    api.store.flush();
    const messages = node().transcript.flatMap((t) => (t.kind === 'message' ? [t] : []));
    const steered = messages.findIndex((t) => t.role === 'user' && t.steered === true);
    assert.ok(steered > 0, 'the steered prompt is in the transcript, tagged');
    const after = messages
      .slice(steered + 1)
      .filter((t) => t.role === 'agent')
      .map((t) => t.text)
      .join('');
    console.log(`after the steer: ${JSON.stringify(after.slice(0, 200))}`);
    console.log(`stop reason: ${node().stopReason ?? ''}`);
    assert.match(after, /STEERED/, 'the agent followed the steer');
    assert.equal(node().stopReason, 'end_turn', 'the turn was not cancelled');
  });

  test('hidden tool calls leave no trace, during the turn and after it (#81, #231)', async () => {
    const config = vscode.workspace.getConfiguration('sunbeam');
    await config.update('chat.showToolCalls', false, vscode.ConfigurationTarget.Global);
    try {
      await fs.writeFile(path.join(workspace, 't81-one.txt'), 'one\n');
      await fs.writeFile(path.join(workspace, 't81-two.txt'), 'two\n');
      const session = await api.sessions.startSession('claude-agent', workspace);
      api.chat.open(session.id);
      const rendered = () => api.chat.rendered(session.id);
      await waitFor(() => rendered()?.composerEnabled === true, 30_000, 'chat ready');
      let shownWhileRunning = 0;
      const watch = setInterval(() => {
        for (const i of rendered()?.items ?? [])
          if (i.kind === 'tool' && i.hidden === false) shownWhileRunning++;
      }, 10);
      try {
        await api.sessions.prompt(
          session.id,
          'Without writing any text in between, use the Read tool on t81-one.txt, then the Read tool on ' +
            't81-two.txt, then the Glob tool for "t81-*.txt". Use no other tools, then reply "done".',
        );
      } finally {
        clearInterval(watch);
      }
      api.store.flush();
      await waitFor(
        () => (rendered()?.items ?? []).filter((i) => i.kind === 'tool').length >= 2,
        10_000,
        'tool calls rendered',
      );
      const tools = rendered()!.items.filter((i) => i.kind === 'tool');
      console.log(`Tool calls: ${tools.map((t) => `${t.status}`).join(', ')}`);
      assert.equal(shownWhileRunning, 0, 'no tool card shown while the turn ran');
      for (const t of tools) assert.equal(t.hidden, true, `${t.status} hidden`);
    } finally {
      await config.update('chat.showToolCalls', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('composer row: the slash button lists the agent commands; Stop cancels a running turn (#91)', async () => {
    const session = await api.sessions.startSession('claude-agent', workspace);
    api.chat.open(session.id);
    const rendered = () => api.chat.rendered(session.id);
    const end = () => rendered()?.composer?.end;
    await waitFor(
      () =>
        rendered()?.composer?.tools.some((b) => b.action === 'slash-commands' && !b.disabled) ===
        true,
      30_000,
      'slash button enabled by the agent commands',
    );
    api.chat.testClick(session.id, '[data-action="slash-commands"]');
    await waitFor(() => (rendered()?.suggestions?.items.length ?? 0) > 0, 10_000, 'command list');
    console.log(`Commands listed: ${rendered()?.suggestions?.items.length ?? 0}`);
    api.chat.testInput(session.id, 'Write a 600-word story about a lighthouse keeper. No tools.');
    api.chat.testClick(session.id, '.send');
    const node = () => api.store.getSession(session.id)!;
    await waitFor(() => node().state === 'running', 60_000, 'turn running');
    await waitFor(() => end()?.action === 'stop', 10_000, 'Stop while the input is empty');
    api.chat.testClick(session.id, '.send');
    await waitFor(() => node().state === 'idle', 60_000, 'turn stopped');
    console.log(`Stop reason: ${node().stopReason ?? ''}`);
    assert.equal(node().stopReason, 'cancelled');
    await waitFor(() => end()?.action === 'send', 5000, 'Send after the turn');
  });
});
