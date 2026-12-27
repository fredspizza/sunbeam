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
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const HARNESS = 'mock-mcp-ui';
/** A temporary-run harness whose turn runs until cancelled. */
const SLOW = 'mock-mcp-ui-slow';

/**
 * #158: an agent drives Sunbeam through the built-in MCP server's UI control tools (mock agent, MCP over ACP):
 * a proposed prompt opens the Prompt Library editor prefilled and is saved only by the user, a delete asks first,
 * navigation stays in the session's folders, and `sunbeam.mcp.uiControl` turns the group off.
 */
suite('Sunbeam MCP server: UI control (integration, #158)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  const echoes = () =>
    api.store
      .getSession(sessionId)!
      .transcript.flatMap((t) =>
        t.kind === 'message' && t.role === 'agent' ? t.text.split('\n') : [],
      )
      .filter((l) => l.startsWith('tool'));

  /** Starts one tool call (one prompt); resolves with the agent's echo of the result. */
  function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const before = echoes().length;
    return api.sessions
      .prompt(sessionId, JSON.stringify({ name, arguments: args }))
      .then(async () => {
        await waitFor(() => echoes().length > before, 10_000, `${name} answered`);
        return echoes()[before]!;
      });
  }
  const result = (echo: string) =>
    JSON.parse(echo.replace(/^tool(-error)?:acp:/, '')) as Record<string, unknown>;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const launch = mockLaunch('mcp-ui-control');
    const slow = mockLaunch('temp-slow');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock MCP UI',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
        {
          id: SLOW,
          displayName: 'Mock slow',
          command: slow.command,
          args: slow.args,
          env: slow.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
    sessionId = (await api.sessions.startSession(HARNESS, workspace)).id;
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('mcp.uiControl', undefined, vscode.ConfigurationTarget.Global);
    api.promptLibraryEditors.dispose();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  setup(() => {
    prompter.reset();
  });

  test('propose_prompt: the editor opens prefilled; only Save writes the prompt', async () => {
    const pending = call('propose_prompt', { name: 'From agent', body: 'Explain {{file}}.' });
    await waitFor(
      () => api.promptLibraryEditors.rendered()?.name === 'From agent',
      10_000,
      'prefilled editor',
    );
    assert.equal(api.promptLibraryEditors.rendered()!.body, 'Explain {{file}}.');
    assert.equal(
      api.promptLibrary.current().prompts.some((p) => p.name === 'From agent'),
      false,
      'nothing saved before the user clicks Save',
    );
    api.promptLibraryEditors.test(undefined, {
      type: 'testClick',
      selector: '[data-action="save"]',
    });
    const saved = result(await pending);
    const id = (saved['saved'] as { id: string }).id;
    assert.equal(api.promptLibrary.get(id)?.body, 'Explain {{file}}.');

    // Closing the editor without saving: cancelled, nothing changed.
    const closed = call('propose_prompt', { id, body: 'Changed.' });
    await waitFor(
      () => api.promptLibraryEditors.rendered(id)?.body === 'Changed.',
      10_000,
      'edit prefilled',
    );
    api.promptLibraryEditors.test(id, { type: 'testClick', selector: '[data-action="cancel"]' });
    assert.equal(result(await closed)['cancelled'], true);
    assert.equal(api.promptLibrary.get(id)?.body, 'Explain {{file}}.');

    // delete_prompt asks first: declined keeps it, accepted deletes it.
    prompter.confirmAnswer = false;
    assert.equal(result(await call('delete_prompt', { id }))['cancelled'], true);
    assert.ok(api.promptLibrary.get(id));
    assert.match(prompter.confirms[0]?.message ?? '', /delete the prompt "From agent"/);
    prompter.confirmAnswer = true;
    assert.equal(result(await call('delete_prompt', { id }))['ok'], true);
    assert.equal(api.promptLibrary.get(id), undefined);
  });

  test('propose_prompt: closing the editor while Save is writing reports what the write did', async () => {
    const library = api.promptLibrary;
    const save = library.save.bind(library);
    let started = false;
    let fail = false;
    let release: () => void = () => undefined;
    // Holds every save until released, so the editor can be closed in the middle.
    library.save = async (...args: Parameters<typeof save>) => {
      started = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      if (fail) throw new Error('disk full');
      return save(...args);
    };
    const closeDuringSave = async (name: string) => {
      started = false;
      const pending = call('propose_prompt', { name, body: 'B' });
      await waitFor(() => api.promptLibraryEditors.rendered()?.name === name, 10_000, 'editor');
      api.promptLibraryEditors.test(undefined, {
        type: 'testClick',
        selector: '[data-action="save"]',
      });
      await waitFor(() => started, 5000, 'save started');
      api.promptLibraryEditors.dispose();
      assert.equal(api.promptLibraryEditors.isOpen(), false, 'closed while the save runs');
      release();
      return result(await pending);
    };
    try {
      const saved = await closeDuringSave('Slow save');
      const id = (saved['saved'] as { id: string } | undefined)?.id;
      assert.ok(id, `saved, not cancelled: ${JSON.stringify(saved)}`);
      assert.equal(library.get(id)?.name, 'Slow save');
      await library.delete(id);

      fail = true;
      const failed = await closeDuringSave('Failing save');
      assert.equal(failed['cancelled'], true, 'a failed write is reported as nothing changed');
      assert.equal(
        library.current().prompts.some((p) => p.name === 'Failing save'),
        false,
      );
    } finally {
      library.save = save;
    }
  });

  test('archive_session: an idle session with a temporary run asks first', async () => {
    const target = (await api.sessions.startSession(HARNESS, workspace)).id;
    const run = api.temporarySessions.start({
      originId: target,
      harnessId: SLOW,
      harnessName: 'Mock slow',
      promptName: 'Review',
      purpose: 'review',
      text: 'Review this.',
    });
    try {
      await waitFor(
        () =>
          api.store
            .topLevel()
            .some((s) => s.record.temporary?.originId === target && s.state === 'running'),
        10_000,
        'temporary run going',
      );
      assert.equal(api.store.aggregateState(target), 'idle', 'the original itself is idle');

      prompter.confirmAnswer = false;
      assert.equal(result(await call('archive_session', { sessionId: target }))['cancelled'], true);
      assert.match(
        prompter.confirms[0]?.detail ?? '',
        /cancels 1 temporary session running for it/,
      );
      assert.equal(api.store.getSession(target)!.record.archived, false);
      assert.equal(api.temporarySessions.runningFor(target), 1, 'the run goes on');

      prompter.confirmAnswer = true;
      assert.equal(result(await call('archive_session', { sessionId: target }))['ok'], true);
      assert.equal(api.store.getSession(target)!.record.archived, true);
      assert.equal((await run.done).state, 'cancelled');
    } finally {
      if (api.temporarySessions.runningFor(target)) await api.temporarySessions.cancel(run.runId);
      await run.done.catch(() => undefined);
      // Leave no temporary session behind: later suites snapshot the Sessions panel's groups.
      for (const s of api.store.topLevel())
        if (s.record.temporary?.originId === target) await api.temporarySessions.delete(s.id);
    }
  });

  test("list_sessions and rename_session: this session's own entry", async () => {
    const sessions = result(await call('list_sessions'))['sessions'] as Record<string, unknown>[];
    const own = sessions.find((s) => s['id'] === sessionId);
    assert.equal(own?.['isCurrentSession'], true);
    await call('rename_session', { title: 'Renamed by agent' });
    assert.equal(api.store.getSession(sessionId)!.record.titleOverride, 'Renamed by agent');
  });

  test("open_file: files in the session's folders open; others are refused", async () => {
    const file = path.join(workspace, 'mcp-ui-open.txt');
    await fs.writeFile(file, 'a\nb\nc\n');
    try {
      const ok = await call('open_file', { path: 'mcp-ui-open.txt', line: 2 });
      assert.match(ok, /^tool:acp:/);
      await waitFor(
        () => vscode.window.activeTextEditor?.document.uri.fsPath === file,
        5000,
        'file opened',
      );
      assert.equal(vscode.window.activeTextEditor!.selection.active.line, 1);
      const outside = await call('open_file', {
        path: path.join(path.dirname(workspace), 'elsewhere.txt'),
      });
      assert.match(outside, /^tool-error:acp:.*outside the session's folders/);
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await fs.rm(file, { force: true });
    }
  });

  test('start_session: opens the form prefilled, and never replaces a form the user has open', async () => {
    const forms = api.sessionsPanel.newSessionForms;
    const form = new FormDriver(api);
    try {
      assert.match(
        await call('start_session', { title: 'From agent', prompt: 'Go' }),
        /^tool:acp:/,
      );
      let r = await form.until((f) => f.fields.title.value === 'From agent', 'prefilled title');
      assert.equal(r.fields.prompt.value, 'Go');
      assert.equal(r.fields.folder.value, workspace);

      // The user edits the open form; the agent's next start_session is refused and changes nothing.
      await form.set('title', 'Mine');
      const busy = await call('start_session', { title: 'Replaced' });
      assert.match(busy, /^tool-error:acp:.*already has the New Session form open/);
      r = await form.until((f) => f.fields.title.value === 'Mine', 'user title kept');
      assert.ok(forms.isOpen);
    } finally {
      forms.dispose();
    }
  });

  test('New Session form: the slot is reserved while a form is still being built', async () => {
    const forms = api.sessionsPanel.newSessionForms;
    const formTabs = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter(
          (t) =>
            t.input instanceof vscode.TabInputWebview &&
            t.input.viewType.endsWith('sunbeam.newSession'),
        ).length;
    try {
      // Two agent calls in the same tick: the second sees the reservation, not an empty slot.
      const [first, second] = await Promise.all([
        api.sessionsPanel.openNewSessionForm({ folder: workspace, title: 'One' }),
        api.sessionsPanel.openNewSessionForm({ folder: workspace, title: 'Two' }),
      ]);
      assert.deepEqual([first, second], ['opened', 'busy']);
      await waitFor(() => forms.rendered()?.fields.title.value === 'One', 10_000, 'first form');
      assert.equal(formTabs(), 1);
      forms.dispose();
      await waitFor(() => formTabs() === 0, 5000, 'form closed');

      // The user opens the form while an agent's form is still being built: one form, the agent's.
      const agent = api.sessionsPanel.openNewSessionForm({ folder: workspace, title: 'Agent' });
      assert.equal(forms.isOpen, true, 'reserved before the first await');
      await vscode.commands.executeCommand('sunbeam.newSession');
      assert.equal(await agent, 'opened');
      await waitFor(() => forms.rendered()?.fields.title.value === 'Agent', 10_000, 'agent form');
      assert.equal(formTabs(), 1, 'no second, untracked form');
    } finally {
      forms.dispose();
    }
    await waitFor(() => !forms.isOpen, 5000, 'slot released');
  });

  test('sunbeam.mcp.uiControl off: the tools are gone at the next call', async () => {
    await config().update('mcp.uiControl', false, vscode.ConfigurationTarget.Global);
    try {
      const echo = await call('list_sessions');
      assert.match(echo, /^tool-error:acp:/);
      assert.doesNotMatch(echo, /isCurrentSession/);
    } finally {
      await config().update('mcp.uiControl', undefined, vscode.ConfigurationTarget.Global);
    }
  });
});
