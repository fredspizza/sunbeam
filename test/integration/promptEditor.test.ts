/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import {
  OPEN_PROMPT_TABS_KEY,
  PROMPT_DRAFTS_KEY,
  PROMPT_EDITOR_VIEW_TYPE,
} from '../../src/chat/promptEditor';
import { matchesWebviewType } from '../../src/chat/serializedTabs';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/** #97: the composer's Edit button opens a CodeMirror prompt editor in a tab right of the chat tab. */
suite('Prompt editor panel (integration, #97)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const chat = () => api.chat.rendered(sessionId);
  const editor = () => api.promptEditors.rendered(sessionId);
  const editorPanel = () => api.promptEditors.panelFor(sessionId);
  const tool = (action: string) => editor()?.toolbar.find((b) => b.action === action);

  async function typeInComposer(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => chat()?.input === text, 10_000, `typed "${text}"`);
  }

  /** Clicks Edit with `text` in the composer and waits for the panel to show it. */
  async function openEditor(text: string): Promise<void> {
    await typeInComposer(text);
    api.chat.testClick(sessionId, '[data-action="edit-prompt"]');
    await waitFor(() => editor()?.text === text, 10_000, 'prompt editor with the text');
  }

  async function setText(text: string, from?: number, to?: number): Promise<void> {
    api.promptEditors.testSetText(sessionId, text, from, to);
    await waitFor(() => editor()?.text === text, 5000, `editor text "${text}"`);
  }

  async function closed(): Promise<void> {
    await waitFor(() => editorPanel() === undefined, 5000, 'prompt editor closed');
  }

  /** The tabs of the chat's group, by label. */
  function groupTabs(): string[] {
    const column = api.chat.panelFor(sessionId)?.viewColumn;
    const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
    return group?.tabs.map((t) => t.label) ?? [];
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    await config().update('chat.promptFormat', undefined, vscode.ConfigurationTarget.Global);
    const launch = mockLaunch('prompt-editor');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-prompt-editor',
          displayName: 'Mock prompt editor',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-prompt-editor'), 5000, 'harness');
    sessionId = (await api.sessions.startSession('mock-prompt-editor', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => chat()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('chat.promptFormat', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('Edit opens the panel in a tab just right of the chat tab, with the composer text, in Markdown', async () => {
    await openEditor('Draft with **bold**');
    const panel = editorPanel()!;
    assert.equal(panel.viewColumn, api.chat.panelFor(sessionId)?.viewColumn, "in the chat's group");
    assert.equal(panel.active, true);
    const tabs = groupTabs();
    const chatIndex = tabs.indexOf(api.chat.panelFor(sessionId)!.title);
    assert.equal(tabs[chatIndex + 1], panel.title, 'right of the chat tab');
    assert.match(panel.title, /^Prompt: /);
    const r = editor()!;
    assert.equal(r.format, 'markdown');
    assert.equal(r.editorStyled, true, "CodeMirror's styles pass the CSP");
    await waitFor(() => editor()?.highlighted === true, 5000, 'Markdown highlighted');
    assert.deepEqual(
      r.toolbar.map((b) => [b.action, b.hidden]),
      [
        ['bold', false],
        ['italic', false],
        ['heading', false],
        ['bulletList', false],
        ['numberedList', false],
        ['code', false],
        ['link', false],
        ['quote', false],
        ['preview', false],
        ['dictate', false],
      ],
    );
    assert.equal(r.send.disabled, false);
    assert.match(r.send.title, /^Send to .+ \((Cmd|Ctrl)\+Enter\)$/);
    assert.equal(r.bottomBarAtBottom, true, 'Send and Cancel at the bottom, under the editor');
    assert.deepEqual(r.untitledButtons, [], 'buttons without a tooltip (#108)');
  });

  test('Edit again reveals the open panel and keeps its text', async () => {
    await setText('edited in the panel');
    api.chat.open(sessionId);
    await waitFor(() => api.chat.activeChat() === sessionId, 5000, 'chat in front');
    // The chat was hidden behind the panel, so it reloaded: type again before clicking.
    await waitFor(() => chat()?.composerEnabled === true, 10_000, 'chat ready');
    await typeInComposer('something else');
    api.chat.testClick(sessionId, '[data-action="edit-prompt"]');
    await waitFor(() => editorPanel()?.active === true, 5000, 'panel in front');
    assert.equal(editor()?.text, 'edited in the panel');
  });

  test('toolbar buttons and shortcuts format the selection; Preview renders it', async () => {
    await setText('make this bold', 10, 14);
    api.promptEditors.testClick(sessionId, '[data-action="bold"]');
    await waitFor(() => editor()?.text === 'make this **bold**', 5000, 'bold button');
    assert.deepEqual(editor()?.selection, { from: 12, to: 16 });
    api.promptEditors.testKey(sessionId, 'i', true);
    await waitFor(() => editor()?.text === 'make this ***bold***', 5000, 'Cmd/Ctrl+I');
    await setText('one\ntwo', 0, 7);
    api.promptEditors.testClick(sessionId, '[data-action="numberedList"]');
    await waitFor(() => editor()?.text === '1. one\n2. two', 5000, 'numbered list');

    api.promptEditors.testClick(sessionId, '[data-action="preview"]');
    await waitFor(() => editor()?.preview === true, 5000, 'preview on');
    assert.match(editor()?.previewText ?? '', /one\s*two/);
    assert.doesNotMatch(editor()?.previewText ?? '', /1\./, 'rendered as a list, not as text');
    assert.equal(tool('preview')?.pressed, true);
    api.promptEditors.testClick(sessionId, '[data-action="bold"]');
    api.promptEditors.testClick(sessionId, '[data-action="preview"]');
    await waitFor(() => editor()?.preview === false, 5000, 'preview off');
    assert.equal(editor()?.text, '1. one\n2. two', 'formatting is off during the preview');
  });

  test('Plain text hides the Markdown tools, keeps the text and is remembered for the next editor', async () => {
    await setText('plain **text**');
    api.promptEditors.testFormat(sessionId, 'plaintext');
    await waitFor(() => editor()?.format === 'plaintext', 5000, 'plain text');
    const r = editor()!;
    assert.equal(r.text, 'plain **text**', 'switching formats keeps the text');
    assert.equal(r.highlighted, false, 'no Markdown highlighting');
    assert.deepEqual(
      r.toolbar.filter((b) => !b.hidden).map((b) => b.action),
      ['dictate'],
      'Markdown buttons and Preview hidden; the mic stays (#89)',
    );
    await waitFor(
      () => config().get('chat.promptFormat') === 'plaintext',
      5000,
      'the choice is saved',
    );
    api.promptEditors.testKey(sessionId, 'b', true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(editor()?.text, 'plain **text**', 'no formatting shortcuts in plain text');

    // The next editor starts in plain text.
    api.promptEditors.testClick(sessionId, '[data-action="cancel"]');
    await closed();
    await waitFor(() => chat()?.composerEnabled === true, 10_000, 'chat ready');
    await openEditor('next prompt');
    assert.equal(editor()?.format, 'plaintext');
    api.promptEditors.testFormat(sessionId, 'markdown');
    await waitFor(
      () => editor()?.highlighted === true || editor()?.format === 'markdown',
      5000,
      'Markdown',
    );
    await waitFor(() => config().get('chat.promptFormat') === 'markdown', 5000, 'Markdown saved');
  });

  test('Send sends the text, empties the composer, closes the panel and shows the chat', async () => {
    await setText('# Plan\n\n- step one\n- step two');
    api.promptEditors.testKey(sessionId, 'Enter', true);
    await closed();
    await waitFor(() => api.chat.activeChat() === sessionId, 5000, 'chat in front');
    await waitFor(
      () => chat()?.items.some((i) => i.kind === 'user' && i.text.includes('step two')) === true,
      10_000,
      'prompt sent',
    );
    await waitFor(() => chat()?.input === '', 5000, 'composer emptied');
    await waitFor(() => api.store.getSession(sessionId)?.state === 'idle', 10_000, 'turn ended');
  });

  test('Cancel discards the edits; the composer keeps its text, even after the chat reloaded', async () => {
    await openEditor('original draft');
    await setText('discarded edit');
    api.promptEditors.testClick(sessionId, '[data-action="cancel"]');
    await closed();
    await waitFor(() => chat()?.input === 'original draft', 10_000, 'composer has the original');
    assert.equal(
      chat()?.items.some((i) => i.kind === 'user' && i.text.includes('discarded')),
      false,
    );
  });

  test('closing the tab discards the edits too', async () => {
    await openEditor('kept in composer');
    await setText('thrown away');
    editorPanel()!.dispose();
    await closed();
    await waitFor(() => chat()?.input === 'kept in composer', 10_000, 'composer has the original');
  });

  test('openEditor() replaces an un-deserialized tab in its editor group, and duplicate restore() reveals the live tab (#281)', async () => {
    const promptTabsIn = (column: vscode.ViewColumn) =>
      vscode.window.tabGroups.all
        .filter((g) => g.viewColumn === column)
        .flatMap((g) => g.tabs)
        .filter(
          (t) =>
            t.input instanceof vscode.TabInputWebview &&
            matchesWebviewType(t.input.viewType, PROMPT_EDITOR_VIEW_TYPE),
        );

    const stale = vscode.window.createWebviewPanel(
      PROMPT_EDITOR_VIEW_TYPE,
      'un-deserialized prompt',
      { viewColumn: vscode.ViewColumn.Two, preserveFocus: true },
      {},
    );
    let staleDisposed = false;
    stale.onDidDispose(() => {
      staleDisposed = true;
    });
    await waitFor(
      () => promptTabsIn(vscode.ViewColumn.Two).length === 1,
      5000,
      'un-deserialized prompt tab in column two',
    );
    await api.workspaceState.update(OPEN_PROMPT_TABS_KEY, {
      groups: [{ viewColumn: vscode.ViewColumn.Two, sessionIds: [sessionId] }],
    });
    await api.workspaceState.update(PROMPT_DRAFTS_KEY, {
      [sessionId]: { text: 'unsaved prompt edit', format: 'plaintext' },
    });
    api.promptEditors.rehydrateTabs();

    await api.promptEditors.openEditor(sessionId, 'composer text');
    await waitFor(() => staleDisposed, 5000, 'un-deserialized prompt tab closed');
    await waitFor(
      () => editorPanel()?.viewColumn === vscode.ViewColumn.Two,
      5000,
      'live prompt editor opened in column two',
    );
    await waitFor(
      () => editor()?.text === 'unsaved prompt edit' && editor()?.format === 'plaintext',
      10_000,
      'unsaved prompt text and format restored into replacement editor',
    );
    assert.equal(promptTabsIn(vscode.ViewColumn.Two).length, 1, 'no duplicate prompt editor tab');

    // Fallback: duplicate restore() disposes the duplicate and reveals the live prompt editor.
    api.chat.open(sessionId);
    await waitFor(() => api.chat.activeChat() === sessionId, 5000, 'chat active');
    const duplicate = vscode.window.createWebviewPanel(
      PROMPT_EDITOR_VIEW_TYPE,
      'duplicate prompt',
      vscode.ViewColumn.One,
      {},
    );
    let dupDisposed = false;
    duplicate.onDidDispose(() => {
      dupDisposed = true;
    });
    assert.equal(api.promptEditors.restore(duplicate, { sessionId }), false);
    assert.equal(dupDisposed, true, 'duplicate prompt panel disposed');
    await waitFor(() => editorPanel()?.active === true, 5000, 'live prompt editor revealed');
    editorPanel()!.dispose();
    await closed();
  });

  test('Send is disabled with the reason while disconnected; Edit is disabled', async () => {
    await openEditor('not yet');
    await api.sessions.close(sessionId);
    await waitFor(() => editor()?.send.disabled === true, 10_000, 'Send disabled');
    assert.match(editor()?.reason ?? '', /Disconnected/);
    api.promptEditors.testKey(sessionId, 'Enter', true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(editorPanel(), 'the panel stays open');
    editorPanel()!.dispose();
    await closed();
    api.chat.open(sessionId);
    await waitFor(
      () => chat()?.composer?.tools.find((b) => b.action === 'edit-prompt')?.disabled === true,
      10_000,
      'Edit disabled',
    );
  });
});
