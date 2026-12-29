/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  CHAT_DRAFTS_KEY,
  chatHtml,
  CHAT_VIEW_TYPE,
  OPEN_CHAT_TABS_KEY,
} from '../../src/chat/ChatPanels';
import { matchesWebviewType } from '../../src/chat/serializedTabs';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Chat view (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let workspace: string;
  let sessionId: string;
  let iconDir: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const helper = () => `helper-${sessionId}`;
  const rendered = (id = sessionId) => api.chat.rendered(id);
  const items = (id = sessionId) => rendered(id)?.items ?? [];
  const text = (id = sessionId) =>
    items(id)
      .map((i) => i.text)
      .join('\n');
  const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;

  /** Clicks in the webview and waits for the webview to have rendered `ready` first. */
  async function click(selector: string, id = sessionId): Promise<void> {
    await waitFor(() => rendered(id) !== undefined, 10_000, `chat of ${id} rendered`);
    api.chat.testClick(id, selector);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.writeFile(path.join(workspace, 'chat.txt'), 'alpha\nBETA\ngamma\n');
    // Requests are answered through the chat cards, not a scripted broker.
    api.setInteractionBroker(undefined);
    iconDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-icon-'));
    await fs.writeFile(
      path.join(iconDir, 'mock.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4" fill="currentColor"/></svg>',
    );
    const launch = mockLaunch('chat-v1');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-chat',
          displayName: 'Mock chat',
          icon: path.join(iconDir, 'mock.svg'),
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-chat'), 5000, 'chat harness');
    sessionId = (await api.sessions.startSession('mock-chat', workspace)).id;
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(iconDir, { recursive: true, force: true });
  });

  test('the chat HTML has a strict nonce-based CSP (#19)', () => {
    const fakeWebview = {
      cspSource: 'https://webview.test',
      asWebviewUri: (uri: vscode.Uri) => uri.with({ scheme: 'https', authority: 'webview.test' }),
    } as unknown as vscode.Webview;
    const html = chatHtml(fakeWebview, vscode.Uri.file('/ext/dist'), 'NONCE123');
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-NONCE123'(;|$)/, 'scripts only by nonce');
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.doesNotMatch(csp.replaceAll('https://webview.test', ''), /https?:/, 'no remote sources');
    const scripts = html.match(/<script[^>]*>/g) ?? [];
    assert.ok(scripts.length > 0);
    for (const s of scripts) assert.match(s, /nonce="NONCE123"/);
  });

  test('double click opens the chat tab; a second double click reveals the same tab', async () => {
    await vscode.commands.executeCommand('sunbeam.internal.click', sessionId);
    await vscode.commands.executeCommand('sunbeam.internal.click', sessionId);
    assert.ok(api.chat.isOpen(sessionId));
    const panel = api.chat.panelFor(sessionId);
    await vscode.commands.executeCommand('sunbeam.internal.click', sessionId);
    await vscode.commands.executeCommand('sunbeam.internal.click', sessionId);
    assert.equal(api.chat.panelFor(sessionId), panel, 'same panel');
    const chatTabs = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter(
          (t) =>
            t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith(CHAT_VIEW_TYPE),
        );
    await waitFor(() => chatTabs().length > 0, 5000, 'chat tab in the tab model');
    assert.equal(chatTabs().length, 1, 'one tab');
    await waitFor(() => rendered() !== undefined, 10_000, 'first snapshot rendered');
    assert.match(rendered()?.title ?? '', /\S/);
    assert.equal(rendered()?.composerVisible, true, 'top-level sessions have an input');
  });

  test('a prompt from the composer: chunks in order, tool status transitions, streamed terminal', async () => {
    const statuses: string[] = [];
    const watch = setInterval(() => {
      const s = items().find((i) => i.kind === 'tool' && i.text.includes('Edit chat.txt'))?.status;
      if (s && statuses.at(-1) !== s) statuses.push(s);
    }, 20);
    try {
      api.chat.testInput(sessionId, 'please edit');
      await click('.send');
      await waitFor(() => text().includes('please edit'), 10_000, 'user message rendered');
      await waitFor(
        () => text().includes('First chunk, then more.'),
        10_000,
        'streamed agent message',
      );
      await waitFor(() => statuses.includes('completed'), 10_000, 'tool call completed');
      await waitFor(() => /green line[\s\S]*second line/.test(text()), 10_000, 'terminal output');
    } finally {
      clearInterval(watch);
    }
    const kinds = items().map((i) => i.kind);
    assert.ok(kinds.indexOf('user') < kinds.indexOf('agent'), 'user message first');
    assert.ok(
      kinds.indexOf('agent') < kinds.indexOf('tool'),
      'then the agent text, then the tool call',
    );
    assert.deepEqual(
      statuses.filter((s) => s !== 'pending'),
      ['in_progress', 'completed'],
      `status transitions (saw ${statuses.join(' → ')})`,
    );
    const terminal = items().find((i) => i.kind === 'tool' && i.text.includes('Run node'));
    assert.match(terminal?.text ?? '', /exit 0/);
    // The v1 terminal block's header is its command line, not its terminal ID (#115).
    assert.match(terminal?.text ?? '', /node -e 'process\.stdout\.write\(/);
    assert.doesNotMatch(terminal?.text ?? '', /term-/);
  });

  test('a location link opens the file at the line', async () => {
    await click(`[data-kind="tool"] [data-action="open-location"]`);
    // The editor can become active before its selection is applied: wait for both.
    await waitFor(
      () =>
        vscode.window.activeTextEditor?.document.uri.fsPath === path.join(workspace, 'chat.txt') &&
        vscode.window.activeTextEditor.selection.active.line === 1,
      5000,
      'file opened at line 2 (1-based)',
    );
  });

  test('a file path in a tool-call title is a link that opens the file (#24)', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await api.sessionsPanel.select(sessionId);
    api.chat.open(sessionId);
    // "Edit chat.txt": the host resolves chat.txt in the session's cwd, checks it, then renders the link.
    await click(`[data-kind="tool"] [data-action="open-title-path"]`);
    await waitFor(
      () =>
        vscode.window.activeTextEditor?.document.uri.fsPath === path.join(workspace, 'chat.txt'),
      5000,
      'file opened from the title',
    );
  });

  test('the chat tab shows the harness icon, themed for light and dark (#24)', async () => {
    const icon = () => api.chat.panelFor(sessionId)?.iconPath;
    await waitFor(
      () => {
        const i = icon();
        return !!i && !(i instanceof vscode.Uri) && i.dark.fsPath !== i.light.fsPath;
      },
      5000,
      'harness icon applied',
    );
    const i = icon() as { light: vscode.Uri; dark: vscode.Uri };
    const [light, dark] = await Promise.all([
      fs.readFile(i.light.fsPath, 'utf8'),
      fs.readFile(i.dark.fsPath, 'utf8'),
    ]);
    assert.match(light, /<circle r="4" fill="#[0-9A-F]{6}"\/>/);
    assert.doesNotMatch(light + dark, /currentColor/);
    assert.notEqual(light, dark);
  });

  test('the edit-diff link opens a diff of the single edit on virtual documents', async () => {
    await api.sessionsPanel.select(sessionId);
    api.chat.open(sessionId);
    await click(`[data-kind="tool"] [data-action="open-diff"]`);
    await waitFor(() => activeTab()?.input instanceof vscode.TabInputTextDiff, 5000, 'diff tab');
    const input = activeTab()?.input as vscode.TabInputTextDiff;
    assert.equal(input.original.scheme, 'sunbeam-edit');
    assert.equal(input.modified.scheme, 'sunbeam-edit');
    const [left, right] = await Promise.all([
      vscode.workspace.openTextDocument(input.original),
      vscode.workspace.openTextDocument(input.modified),
    ]);
    assert.equal(left.getText(), 'alpha\nbeta\ngamma\n');
    assert.equal(right.getText(), 'alpha\nBETA\ngamma\n');
    assert.match(activeTab()?.label ?? '', /^chat\.txt \(edit/);
  });

  test('the permission card answers with the chosen optionId', async () => {
    api.chat.open(sessionId);
    await waitFor(() => items().some((i) => i.kind === 'permission'), 10_000, 'permission card');
    assert.equal(api.store.get(sessionId)?.state, 'requires_action');
    // #108: every button has a hover tooltip: header, composer, transcript and the pending card.
    assert.deepEqual(rendered()?.untitledButtons, [], 'buttons without a tooltip');
    const pending = items().find((i) => i.kind === 'permission');
    assert.ok(pending?.cardStyle, 'the pending permission is drawn as a card');
    assert.notEqual(
      pending.cardStyle.background,
      rendered()?.theme.background,
      'a pending permission keeps the widget background',
    );
    await click('[data-kind="permission"] [data-option="allow-always"]');
    await waitFor(() => text().includes('permission:allow-always'), 10_000, 'agent got the answer');
    const card = items().find((i) => i.kind === 'permission');
    assert.match(card?.text ?? '', /Always allow/, 'the card shows the chosen option');
    assert.doesNotMatch(card?.text ?? '', /Reject/, 'buttons are gone');
    assert.equal(card?.oneLine, true, 'answered: one line like a tool call (#162)');
  });

  test('tool-call and answered permission cards use the chat background and the theme panel border (#57, #162)', async () => {
    api.chat.open(sessionId);
    await waitFor(() => items().some((i) => i.kind === 'tool'), 10_000, 'tool cards');
    const theme = rendered()!.theme;
    assert.ok(
      theme.background && theme.panelBorder,
      `theme colors reported: ${JSON.stringify(theme)}`,
    );
    const tools = items().filter((i) => i.kind === 'tool');
    for (const tool of tools) {
      assert.deepEqual(
        tool.cardStyle,
        { background: theme.background, borderColor: theme.panelBorder },
        `tool card ${tool.id}`,
      );
    }
    // An answered permission looks like a tool call (#162); the pending one kept the widget background
    // (checked before it was answered).
    const permission = items().find((i) => i.kind === 'permission');
    assert.deepEqual(
      permission?.cardStyle,
      { background: theme.background, borderColor: theme.panelBorder },
      'answered permission card',
    );
  });

  test('elicitation round trip (form defaults → accept)', async () => {
    await waitFor(() => items().some((i) => i.kind === 'elicitation'), 10_000, 'elicitation card');
    assert.deepEqual(rendered()?.untitledButtons, [], 'buttons without a tooltip (#108)');
    await click('[data-kind="elicitation"] [data-action="accept"]');
    await waitFor(() => text().includes('elicit:'), 10_000, 'agent got the answer');
    const answer = /elicit:(\{.*?\}\})/.exec(text())?.[1];
    assert.deepEqual(JSON.parse(answer ?? '{}'), {
      action: 'accept',
      content: { color: 'blue', count: 3, loud: true },
    });
    await waitFor(() => text().includes('All done.'), 10_000, 'turn finished');
    // #95: the answered card is collapsed and expands to the questions and answers.
    const card = () => items().find((i) => i.kind === 'elicitation');
    assert.equal(card()?.expanded, false, 'answered card starts collapsed');
    assert.match(card()?.text ?? '', /Pick a color.*Accepted/);
    await click('[data-kind="elicitation"] .elicitation-qa > summary');
    await waitFor(() => card()?.expanded === true, 5000, 'answered card expanded');
    assert.match(card()?.text ?? '', /color\s*blue.*How many\s*3.*loud\s*Yes/s);
    await waitFor(
      () => rendered()?.composerEnabled === true,
      10_000,
      'composer enabled after the turn',
    );
  });

  test('cached elicitation cards expand: answers, declined, legacy and unrecorded (#95, #317)', async () => {
    const id = 'cached-elicitation';
    const now = new Date().toISOString();
    api.store.addSession(
      {
        id,
        harnessId: 'mock-chat',
        cwd: workspace,
        additionalDirectories: [],
        archived: false,
        createdAt: now,
        lastSeenAt: now,
      },
      { connected: false },
    );
    const detail = {
      kind: 'elicitation' as const,
      mode: 'form',
      message: 'Which suite?',
      schema: {
        properties: { suite: { type: 'string', enum: ['unit', 'e2e'], title: 'Suite' } },
        required: ['suite'],
      },
    };
    const card = (key: string, extra: object) => ({
      key,
      sessionId: id,
      createdAt: now,
      detail,
      ...extra,
    });
    api.store.hydrate(id, {
      items: ['q1', 'q2', 'q3', 'q4', 'q5'].map((key) => ({ kind: 'interaction' as const, key })),
      toolCalls: [],
      plans: [],
      interactions: [
        card('q1', { outcome: 'Accepted', answers: { suite: 'e2e' } }),
        card('q2', { outcome: 'Declined' }),
        card('q3', { outcome: 'Accepted' }),
        {
          key: 'q4',
          sessionId: id,
          createdAt: now,
          outcome: 'Accepted',
          detail: { kind: 'elicitation', mode: 'url', message: 'Sign in', url: 'https://x.test/a' },
        },
        // #317: still open when the cache was written: its outcome is unknown, not "no answers".
        card('q5', {}),
      ],
    });
    try {
      api.chat.open(id);
      await waitFor(
        () => items(id).filter((i) => i.kind === 'elicitation').length === 5,
        10_000,
        'cached cards',
      );
      for (const key of ['q1', 'q2', 'q3', 'q4', 'q5'])
        await click(`[data-key="${key}"] .elicitation-qa > summary`, id);
      await waitFor(
        () => items(id).every((i) => i.kind !== 'elicitation' || i.expanded === true),
        5000,
        'all expanded',
      );
      const cards = items(id).filter((i) => i.kind === 'elicitation');
      assert.match(cards[0]?.text ?? '', /Suite\s*e2e/);
      assert.match(cards[1]?.text ?? '', /Suite\s*—.*No answers \(Declined\)/s);
      assert.match(cards[2]?.text ?? '', /Suite\s*—.*Answers not recorded/s);
      assert.match(cards[3]?.text ?? '', /Sign in.*https:\/\/x\.test\/a/s);
      assert.match(cards[4]?.text ?? '', /No answer recorded.*Suite\s*—.*Answers not recorded/s);
      assert.doesNotMatch(cards[4]?.text ?? '', /No answers/);
      // A transcript update re-renders the chat; the cards stay open.
      api.store.apply(id, [
        { type: 'MessageUpsert', role: 'agent', messageId: 'later', text: 'Later message' },
      ]);
      await waitFor(() => text(id).includes('Later message'), 5000, 'transcript update');
      assert.ok(items(id).every((i) => i.kind !== 'elicitation' || i.expanded === true));
    } finally {
      api.chat.panelFor(id)?.dispose();
      api.store.removeSession(id);
    }
  });

  test('a message to a subagent is collapsed by default and toggles, across re-renders (#260)', async () => {
    api.chat.open(sessionId);
    const card = () => items().find((i) => i.kind === 'sessionMessage');
    await waitFor(() => card() !== undefined, 10_000, 'session message card');
    assert.equal(card()?.expanded, false, 'collapsed by default');
    assert.match(card()?.text ?? '', /to Helper/);
    await click('[data-kind="sessionMessage"] summary');
    await waitFor(() => card()?.expanded === true, 5000, 'expanded');
    // A chunk of the same message changes the item, so its card is rendered again: it stays open.
    api.store.apply(sessionId, [
      {
        type: 'SessionMessage',
        messageId: 'tu-helper',
        senderSessionId: sessionId,
        recipientSessionId: helper(),
        text: ' and the changelog',
        chunk: true,
      },
    ]);
    await waitFor(
      () => (card()?.text ?? '').includes('and the changelog'),
      5000,
      'card re-rendered',
    );
    assert.equal(card()?.expanded, true, 'still open after a re-render');
    await click('[data-kind="sessionMessage"] summary');
    await waitFor(() => card()?.expanded === false, 5000, 'collapsed again');
    // Jumping to it (search) opens it.
    const item = api.store
      .get(sessionId)
      ?.transcript.find((t) => t.kind === 'sessionMessage' && t.messageId === 'tu-helper');
    assert.ok(item);
    api.chat.open(sessionId, { scrollToItem: { item, fromEnd: 0 } });
    await waitFor(() => card()?.expanded === true, 5000, 'opened by the jump');
  });

  test('the subagent link opens the child tab: read-only, no input', async () => {
    api.chat.open(sessionId);
    await click('[data-action="open-subagent"]');
    await waitFor(() => api.chat.isOpen(helper()), 5000, 'child tab');
    await waitFor(() => rendered(helper()) !== undefined, 10_000, 'child rendered');
    assert.equal(rendered(helper())?.composerVisible, false, 'no input box');
    assert.match(rendered(helper())?.banner ?? '', /Subagent of .* — read-only/);
    assert.match(text(helper()), /helper reporting/);
  });

  test('the serializer restores a chat tab from its webview state', async () => {
    api.chat.panelFor(helper())?.dispose();
    await waitFor(() => !api.chat.isOpen(helper()), 5000, 'child tab closed');
    const panel = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      'restored',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
      },
    );
    assert.equal(api.chat.restore(panel, { sessionId: helper() }), true);
    assert.ok(api.chat.isOpen(helper()));
    await waitFor(
      () => text(helper()).includes('helper reporting'),
      10_000,
      'restored tab rendered',
    );
    const stale = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      'stale',
      vscode.ViewColumn.Active,
      {},
    );
    assert.equal(
      api.chat.restore(stale, { sessionId: 'no-such-session' }),
      false,
      'unknown session closed',
    );
  });

  test('archiving crosses out the tab icon on the session and open subagent tabs without changing the title (#200)', async () => {
    const iconOf = (id: string) => api.chat.panelFor(id)?.iconPath;
    const isArchivedIcon = (id: string) => {
      const i = iconOf(id);
      return (
        !!i &&
        !(i instanceof vscode.Uri) &&
        i.light.fsPath.endsWith('-archived-light.svg') &&
        i.dark.fsPath.endsWith('-archived-dark.svg')
      );
    };
    const isActiveIcon = (id: string) => {
      const i = iconOf(id);
      return (
        !!i &&
        !(i instanceof vscode.Uri) &&
        i.light.fsPath.endsWith('-light.svg') &&
        !i.light.fsPath.endsWith('-archived-light.svg')
      );
    };

    api.chat.open(sessionId);
    await waitFor(
      () => isActiveIcon(sessionId) && isActiveIcon(helper()),
      5000,
      'active icons before archive',
    );
    const parentTitle = api.chat.panelFor(sessionId)?.title;
    const childTitle = api.chat.panelFor(helper())?.title;

    await api.sessions.setArchived(sessionId, true);
    await waitFor(
      () => isArchivedIcon(sessionId) && isArchivedIcon(helper()),
      5000,
      'archived icons on session and subagent',
    );
    assert.equal(api.chat.panelFor(sessionId)?.title, parentTitle, 'session title unchanged');
    assert.equal(api.chat.panelFor(helper())?.title, childTitle, 'subagent title unchanged');

    const archived = iconOf(sessionId) as { light: vscode.Uri; dark: vscode.Uri };
    const [light, dark] = await Promise.all([
      fs.readFile(archived.light.fsPath, 'utf8'),
      fs.readFile(archived.dark.fsPath, 'utf8'),
    ]);
    assert.match(light, /sunbeam-archived-mask/);
    assert.match(light, /opacity:0\.55/);
    assert.match(light, /<circle r="4" fill="#[0-9A-F]{6}"\/>/);
    assert.doesNotMatch(light + dark, /currentColor/);
    assert.notEqual(light, dark);

    // A tab restored while archived also starts with the crossed-out icon.
    api.chat.panelFor(helper())?.dispose();
    await waitFor(() => !api.chat.isOpen(helper()), 5000, 'subagent closed');
    const restored = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      'restored-archived',
      vscode.ViewColumn.Active,
      { enableScripts: true },
    );
    assert.equal(api.chat.restore(restored, { sessionId: helper() }), true);
    await waitFor(() => isArchivedIcon(helper()), 5000, 'restored tab gets archived icon');

    // Clearing archived restores the normal harness icon on both tabs.
    await api.sessions.setArchived(sessionId, false);
    await waitFor(
      () => isActiveIcon(sessionId) && isActiveIcon(helper()),
      5000,
      'active icons restored after unarchive',
    );
  });

  test('open() replaces an un-deserialized background tab in its editor group, and duplicate restore() reveals the live tab (#281)', async () => {
    const chatTabsIn = (column: vscode.ViewColumn) =>
      vscode.window.tabGroups.all
        .filter((g) => g.viewColumn === column)
        .flatMap((g) => g.tabs)
        .filter(
          (t) =>
            t.input instanceof vscode.TabInputWebview &&
            matchesWebviewType(t.input.viewType, CHAT_VIEW_TYPE),
        );

    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !api.chat.isOpen(sessionId), 5000, 'chat tab closed');
    // Ensure editor group One exists so ViewColumn.Two stays a distinct group.
    const doc = await vscode.workspace.openTextDocument({ content: 'anchor' });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);

    // Simulate an un-deserialized background tab in editor group Two.
    const stale = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      'un-deserialized',
      { viewColumn: vscode.ViewColumn.Two, preserveFocus: true },
      {},
    );
    let staleDisposed = false;
    stale.onDidDispose(() => {
      staleDisposed = true;
    });
    await waitFor(
      () => chatTabsIn(vscode.ViewColumn.Two).length === 1,
      5000,
      'un-deserialized tab in column two',
    );
    await api.workspaceState.update(OPEN_CHAT_TABS_KEY, {
      groups: [{ viewColumn: vscode.ViewColumn.Two, sessionIds: [sessionId] }],
    });
    await api.workspaceState.update(CHAT_DRAFTS_KEY, {
      [sessionId]: 'unsent draft before reload',
    });
    api.chat.rehydrateTabs();
    assert.equal(api.chat.isOpen(sessionId), true, 'pending tab counts as open');
    assert.equal(api.chat.panelFor(sessionId), undefined, 'not deserialized yet');

    // Opening the session replaces the un-deserialized tab in the same editor group (no duplicate)
    // and restores the mirrored unsent composer draft.
    api.chat.open(sessionId);
    await waitFor(() => staleDisposed, 5000, 'un-deserialized tab closed');
    await waitFor(
      () => api.chat.panelFor(sessionId)?.viewColumn === vscode.ViewColumn.Two,
      5000,
      'live tab opened in column two',
    );
    await waitFor(
      () => rendered(sessionId)?.input === 'unsent draft before reload',
      10_000,
      'unsent draft restored into replacement chat tab',
    );
    assert.equal(chatTabsIn(vscode.ViewColumn.Two).length, 1, 'no duplicate chat tab');

    // Fallback: if restore() ever receives a duplicate panel, it disposes it and reveals the live tab.
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    await waitFor(() => api.chat.activeChat() === undefined, 5000, 'chat inactive');
    const duplicate = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      'duplicate',
      vscode.ViewColumn.One,
      {},
    );
    let dupDisposed = false;
    duplicate.onDidDispose(() => {
      dupDisposed = true;
    });
    assert.equal(api.chat.restore(duplicate, { sessionId }), false);
    assert.equal(dupDisposed, true, 'duplicate panel disposed');
    await waitFor(() => api.chat.activeChat() === sessionId, 5000, 'existing live tab revealed');
  });
});
