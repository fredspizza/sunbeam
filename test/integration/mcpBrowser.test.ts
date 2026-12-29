/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { VSCODE_BROWSER_TOOLS } from '../../src/mcp/browser/browserControl';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const HARNESS = 'mock-mcp-browser';

const PAGE =
  '<!doctype html><title>Sunbeam test page</title><h1>Hello browser</h1>' +
  '<button id="b" onclick="document.title=\'clicked\'">Press me</button>' +
  '<script>console.error("test console error")</script>';

/**
 * #71: agents use VS Code's integrated browser through the built-in MCP server's browser tools (mock agent, MCP
 * over ACP, the real VS Code browser tools): every open asks, a session acts only on its own pages, screenshots show
 * in the chat, code runs only after the user allows it, the pages close when the session ends, and `@browser`
 * attaches a page. Skipped when this VS Code has no browser tools.
 */
suite('Sunbeam MCP server: browser (integration, #71)', function () {
  this.timeout(120_000);
  let api: SunbeamApi;
  let server: http.Server;
  let url: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const started: string[] = [];
  /** False when the suite was skipped (no VS Code browser tools). */
  let ready = false;

  const echoes = (sessionId: string) =>
    api.store
      .getSession(sessionId)!
      .transcript.flatMap((t) =>
        t.kind === 'message' && t.role === 'agent' ? t.text.split('\n') : [],
      )
      .filter((l) => l.startsWith('tool'));

  /** One tool call (one prompt); resolves with the agent's echo of the result. */
  async function call(
    sessionId: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<string> {
    const before = echoes(sessionId).length;
    await api.sessions.prompt(sessionId, JSON.stringify({ name, arguments: args }));
    await waitFor(() => echoes(sessionId).length > before, 60_000, `${name} answered`);
    return echoes(sessionId)[before]!;
  }

  const start = async () => {
    const id = (
      await api.sessions.startSession(HARNESS, vscode.workspace.workspaceFolders![0]!.uri.fsPath)
    ).id;
    started.push(id);
    return id;
  };

  const pageIdOf = (echo: string) => /Page ID: ([\w-]+)/.exec(echo)?.[1];

  /** The page ids VS Code shares with agents now. */
  const sharedPages = async () => {
    const r = await vscode.lm.invokeTool('list_browser_pages', {
      input: {},
      toolInvocationToken: undefined,
    });
    const text = r.content
      .map((p) => (p instanceof vscode.LanguageModelTextPart ? p.value : ''))
      .join('\n');
    return [...text.matchAll(/^- \[([\w-]+)\]/gm)].map((m) => m[1]!);
  };

  suiteSetup(async function () {
    // VS Code registers its browser tools a moment after the window opens.
    const present = () => {
      const names = new Set(vscode.lm.tools.map((t) => t.name));
      return VSCODE_BROWSER_TOOLS.every((t) => names.has(t));
    };
    for (let i = 0; i < 150 && !present(); i++) await new Promise((r) => setTimeout(r, 200));
    if (!present()) this.skip();
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const launch = mockLaunch('mcp-ui-control');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock MCP browser',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
    ready = true;
  });

  suiteTeardown(async () => {
    if (!ready) return;
    for (const id of started) if (api.store.getSession(id)?.connected) await api.sessions.close(id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('browser.allowedHosts', undefined, vscode.ConfigurationTarget.Global);
    await config().update('browser.allowJavaScript', undefined, vscode.ConfigurationTarget.Global);
    await new Promise((resolve) => server.close(resolve));
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  setup(() => {
    prompter.reset();
  });

  test('open asks, then read, screenshot (shown in the chat), click and allowed code work', async () => {
    const s1 = await start();
    prompter.chooseWith = (_m, actions) => actions.find((a) => a === 'Allow Once');
    const opened = await call(s1, 'open_browser_page', { url });
    assert.match(prompter.choices[0]?.message ?? '', /wants to open http:\/\/127\.0\.0\.1/);
    assert.match(opened, /^tool:acp:/);
    // The mock echoes the first text part: the page id (title, console and snapshot follow in the second).
    const pageId = pageIdOf(opened);
    assert.ok(pageId, opened);
    assert.equal(api.browserPages.owns(s1, pageId), true);

    const read = await call(s1, 'read_page', { pageId });
    assert.match(read, /Page Title: Sunbeam test page/);
    assert.match(read, /button "Press me"/);

    assert.match(
      await call(s1, 'screenshot_page', { pageId }),
      /^tool:acp:\[image image\/\w+ \d+ bytes\]/,
    );
    await waitFor(
      () => api.store.getSession(s1)!.transcript.some((t) => t.kind === 'files'),
      10_000,
      'screenshot file card',
    );
    // An inline image: the card shows a preview (a file in Sunbeam's storage would be "outside" with none).
    api.chat.open(s1);
    await waitFor(
      () => (api.chat.rendered(s1)?.fileCards ?? []).some((c) => c.thumbnail),
      10_000,
      'screenshot card with a preview',
    );

    assert.match(
      await call(s1, 'click_element', { pageId, element: 'Press me button', selector: '#b' }),
      /Page Title: clicked/,
    );

    prompter.chooseWith = (_m, actions) => actions.find((a) => a === 'Deny');
    const denied = await call(s1, 'run_playwright_code', { pageId, code: 'return page.title()' });
    assert.match(denied, /^tool-error:acp:The user did not allow/);
    assert.match(prompter.choices.at(-1)?.detail ?? '', /return page\.title\(\)/);
    prompter.chooseWith = (_m, actions) => actions.find((a) => a === 'Allow for This Session');
    assert.match(
      await call(s1, 'run_playwright_code', { pageId, code: 'return page.title()' }),
      /Result: "clicked"/,
    );
    const asked = prompter.choices.length;
    await call(s1, 'run_playwright_code', { pageId, code: 'return 1' });
    assert.equal(prompter.choices.length, asked, 'allowed for this session');
  });

  test('a denied open opens nothing; another session cannot use the page; pages close with the session', async () => {
    const s2 = await start();
    prompter.chooseWith = (_m, actions) => actions.find((a) => a === 'Deny');
    const before = await sharedPages();
    assert.match(
      await call(s2, 'open_browser_page', { url }),
      /^tool-error:acp:The user did not allow/,
    );
    assert.deepEqual(await sharedPages(), before);

    prompter.chooseWith = (_m, actions) => actions.find((a) => a.startsWith('Always Allow'));
    const pageId = pageIdOf(await call(s2, 'open_browser_page', { url }));
    assert.ok(pageId);
    assert.deepEqual(config().inspect<string[]>('browser.allowedHosts')?.globalValue, [
      new URL(url).host,
    ]);
    const s3 = await start();
    const asked = prompter.choices.length;
    const other = await call(s3, 'read_page', { pageId });
    assert.match(other, /^tool-error:acp:.*not one of this session's pages/);
    // Always allowed: no prompt for another session either.
    const own = pageIdOf(await call(s3, 'open_browser_page', { url }));
    assert.ok(own);
    assert.equal(prompter.choices.length, asked);

    // @browser: s3 attaches s2's page; its id is left out (not s3's page).
    prompter.pickWith = (items) => items.find((i) => i.value === pageId);
    const attachments = await api.browserCommands.attachments(s3);
    assert.ok(attachments?.some((a) => a.image?.mimeType.startsWith('image/')));
    const context = attachments?.find((a) => a.text !== undefined)?.text ?? '';
    assert.match(context, /Browser page: Sunbeam test page/);
    assert.match(context, /test console error/);
    assert.doesNotMatch(context, /Page id/);

    // Share with Session gives s2's page to s3.
    prompter.pickWith = (items) => items.find((i) => i.value === pageId);
    await api.browserCommands.share(s3);
    assert.equal(api.browserPages.owns(s3, pageId), true);
    assert.match(await call(s3, 'read_page', { pageId }), /^tool:acp:/);

    // s3 ends: the page it opened closes; the shared one stays open.
    await api.sessions.close(s3);
    for (let i = 0; i < 75 && (await sharedPages()).includes(own); i++)
      await new Promise((r) => setTimeout(r, 200));
    assert.equal((await sharedPages()).includes(own), false, 'own page closed');
    assert.ok((await sharedPages()).includes(pageId));
  });

  test('sunbeam.mcp.browser off: no browser tools', async () => {
    await config().update('mcp.browser', false, vscode.ConfigurationTarget.Global);
    try {
      const s4 = await start();
      const r = await call(s4, 'open_browser_page', { url });
      assert.match(r, /^tool-error:|^tool-missing$/, r);
    } finally {
      await config().update('mcp.browser', undefined, vscode.ConfigurationTarget.Global);
    }
  });
});
