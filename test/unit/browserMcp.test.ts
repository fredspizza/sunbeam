import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BuiltinMcpHost, type McpConnection } from '../../src/mcp/BuiltinMcpHost';
import { createSunbeamMcpServer } from '../../src/mcp/ide/ideServer';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import {
  type BrowserPart,
  type BrowserPort,
  type GrantChoice,
  type NavigationRequest,
  type VscodeBrowserTool,
} from '../../src/mcp/browser/browserControl';
import { BrowserPages } from '../../src/mcp/browser/browserPages';
import { browserPageContext, consoleErrorsOf } from '../../src/mcp/browser/browserAttach';
import {
  hostInList,
  navigationTarget,
  pageIdOf,
  parseListedPages,
} from '../../src/mcp/browser/browserTools';
import { MemoryLogger } from '../support/fakes';
import { connect } from '../support/mcpClient';

const BROWSER_TOOLS = [
  'click_element',
  'drag_element',
  'handle_dialog',
  'hover_element',
  'list_browser_pages',
  'navigate_page',
  'open_browser_page',
  'read_page',
  'run_playwright_code',
  'screenshot_page',
  'type_in_page',
];

const text = (t: string): BrowserPart => ({ kind: 'text', text: t });

/** A scriptable VS Code browser: records calls, answers prompts from a script. */
class FakeBrowser implements BrowserPort {
  calls: { tool: VscodeBrowserTool; input: Record<string, unknown> }[] = [];
  navAsks: NavigationRequest[] = [];
  scripts: string[] = [];
  navigationAnswer: GrantChoice = 'once';
  javaScriptAnswer: GrantChoice = 'once';
  hosts: string[] = [];
  javaScript = false;
  closed: string[] = [];
  screenshots: { sessionId: string; caption: string }[] = [];
  /** Pages VS Code lists as shared with agents. */
  open = new Map<string, { title: string; url: string }>();
  private next = 1;

  invoke(tool: VscodeBrowserTool, input: Record<string, unknown>): Promise<BrowserPart[]> {
    this.calls.push({ tool, input });
    const pageId = input['pageId'] as string | undefined;
    if (pageId && !this.open.has(pageId))
      return Promise.reject(new Error(`Page "${pageId}" not found`));
    if (tool === 'open_browser_page') {
      const id = `p${this.next++}`;
      this.open.set(id, { title: 'Test page', url: input['url'] as string });
      return Promise.resolve([
        text(`Page ID: ${id}\n\nSummary:\n`),
        text('Page Title: Test page\nSnapshot: …'),
      ]);
    }
    if (tool === 'list_browser_pages')
      return Promise.resolve([
        text(
          'The following browser pages are currently shared with you:\n' +
            [...this.open].map(([id, p]) => `- [${id}] ${p.title} (${p.url}) (active)`).join('\n'),
        ),
      ]);
    if (tool === 'screenshot_page')
      return Promise.resolve([
        { kind: 'image', mimeType: 'image/jpeg', data: new Uint8Array([1, 2, 3]) },
      ]);
    return Promise.resolve([text(`${tool} done`)]);
  }
  sessionTitle(sessionId: string): string {
    return `Session ${sessionId}`;
  }
  confirmNavigation(request: NavigationRequest): Promise<GrantChoice> {
    this.navAsks.push(request);
    return Promise.resolve(this.navigationAnswer);
  }
  confirmJavaScript(request: { code: string }): Promise<GrantChoice> {
    this.scripts.push(request.code);
    return Promise.resolve(this.javaScriptAnswer);
  }
  allowedHosts(): readonly string[] {
    return this.hosts;
  }
  allowHostAlways(host: string): Promise<void> {
    this.hosts.push(host);
    return Promise.resolve();
  }
  javaScriptAllowed(): boolean {
    return this.javaScript;
  }
  allowJavaScriptAlways(): Promise<void> {
    this.javaScript = true;
    return Promise.resolve();
  }
  kept: string[] = [];
  keepOpen(pageId: string): Promise<void> {
    this.kept.push(pageId);
    return Promise.resolve();
  }
  closePage(pageId: string): Promise<void> {
    this.closed.push(pageId);
    this.open.delete(pageId);
    return Promise.resolve();
  }
  showScreenshot(sessionId: string, _image: unknown, caption: string): Promise<boolean> {
    this.screenshots.push({ sessionId, caption });
    return Promise.resolve(true);
  }
}

suite('built-in MCP (#71): browser tool rules', () => {
  test('page ids and listed pages are read from VS Code results', () => {
    assert.equal(
      pageIdOf([text('Page ID: 3776a817-fc6e-44f9-ac19-e176016e829e\n\nSummary:')]),
      '3776a817-fc6e-44f9-ac19-e176016e829e',
    );
    assert.equal(pageIdOf([text('No page')]), undefined);
    assert.deepEqual(
      parseListedPages(
        'The following browser pages …:\n- [a-1] My (dev) app (http://localhost:3000/x) (active)\n- [b] Blank (about:blank) (not visible)\n\n1 page is open but not shared.',
      ),
      [
        { pageId: 'a-1', title: 'My (dev) app', url: 'http://localhost:3000/x' },
        { pageId: 'b', title: 'Blank', url: 'about:blank' },
      ],
    );
  });

  test('allowed hosts: an entry with a port matches exactly, one without any port', () => {
    assert.equal(hostInList(['localhost'], 'localhost:3000'), true);
    assert.equal(hostInList(['localhost:3000'], 'localhost:3000'), true);
    assert.equal(hostInList(['localhost:3000'], 'localhost:4000'), false);
    assert.equal(hostInList(['Example.com'], 'example.com'), true);
    assert.equal(hostInList(['example.com'], 'sub.example.com'), false);
    assert.equal(hostInList([' ', ''], 'example.com'), false);
  });

  test('navigation targets: http(s) with host, file only inside the roots, other schemes refused', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-browser-'));
    try {
      const page = path.join(root, 'index.html');
      await fs.writeFile(page, '<h1>x</h1>');
      assert.deepEqual(await navigationTarget('http://LOCALHOST:3000/a', [root]), {
        url: 'http://localhost:3000/a',
        host: 'localhost:3000',
      });
      const file = await navigationTarget(pathToFileURL(page).href, [root]);
      assert.deepEqual(file, { url: pathToFileURL(page).href });
      const outside = await navigationTarget(pathToFileURL(os.homedir()).href, [root]);
      assert.ok('error' in outside);
      assert.ok('error' in (await navigationTarget('javascript:alert(1)', [root])));
      assert.ok('error' in (await navigationTarget('localhost:3000', [root])));
      assert.ok('error' in (await navigationTarget('not a url', [root])));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('pages: ownership, release returns only pages the session opened', () => {
    const pages = new BrowserPages();
    pages.own('s1', 'a', true);
    pages.own('s1', 'b', false);
    pages.own('s2', 'c', true);
    pages.allowHost('s1', 'localhost:3000');
    pages.allowJavaScript('s1');
    assert.deepEqual(pages.pagesOf('s1'), ['a', 'b']);
    assert.equal(pages.owns('s2', 'a'), false);
    assert.deepEqual(pages.release('s1'), ['a']);
    assert.deepEqual(pages.pagesOf('s1'), []);
    assert.equal(pages.hostAllowed('s1', 'localhost:3000'), false);
    assert.equal(pages.javaScriptAllowed('s1'), false);
    assert.equal(pages.ownerOf('c'), 's2');
  });
});

suite('built-in MCP (#71): browser tools', function () {
  this.timeout(20_000);
  let loopback: LoopbackMcpServer;
  let browser: FakeBrowser;
  let pages: BrowserPages;
  let caller: string | undefined;
  let client: Awaited<ReturnType<typeof connect>>;
  let root: string;

  setup(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-browser-'));
    loopback = new LoopbackMcpServer(new MemoryLogger());
    browser = new FakeBrowser();
    pages = new BrowserPages();
    caller = 's1';
    client = await connect(loopback, () =>
      createSunbeamMcpServer({
        roots: [root],
        browser: { port: browser, pages, caller: () => caller, roots: [root] },
        version: '0',
      }),
    );
  });

  teardown(async () => {
    try {
      await client.close();
    } finally {
      await loopback.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  const open = async (url = 'http://localhost:3000/') => {
    const r = await client.call('open_browser_page', { url });
    assert.notEqual(r.isError, true, r.content[0]?.text);
    const id = /Page ID: (\S+)/.exec(r.content[0]?.text ?? '')?.[1];
    assert.ok(id);
    return id;
  };

  test('the tools; a session still starting cannot use them', async () => {
    assert.deepEqual(await client.tools(), BROWSER_TOOLS);
    caller = undefined;
    const r = await client.call('open_browser_page', { url: 'http://localhost:3000/' });
    assert.equal(r.isError, true);
    assert.match(r.content[0]?.text ?? '', /still starting/);
    assert.deepEqual(browser.calls, []);
  });

  test('open asks first, always opens a new page, and the session owns it', async () => {
    const id = await open();
    assert.deepEqual(browser.navAsks, [
      {
        session: 'Session s1',
        kind: 'open',
        url: 'http://localhost:3000/',
        host: 'localhost:3000',
      },
    ]);
    assert.deepEqual(browser.calls[0], {
      tool: 'open_browser_page',
      input: { url: 'http://localhost:3000/', forceNew: true },
    });
    assert.equal(pages.owns('s1', id), true);
    assert.deepEqual(browser.kept, [id], 'its tab is pinned');
  });

  test('navigation choices: once asks again, session and always do not; deny is a tool error', async () => {
    await open();
    await open();
    assert.equal(browser.navAsks.length, 2, 'Allow once asks every time');

    browser.navigationAnswer = 'session';
    await open('http://localhost:4000/');
    await open('http://localhost:4000/other');
    assert.equal(browser.navAsks.length, 3, 'allowed for this session');
    caller = 's2';
    browser.navigationAnswer = 'deny';
    const denied = await client.call('open_browser_page', { url: 'http://localhost:4000/' });
    assert.equal(denied.isError, true, 'a session grant is only for that session');
    assert.match(denied.content[0]?.text ?? '', /did not allow/);

    browser.navigationAnswer = 'always';
    await open('https://example.com/');
    assert.deepEqual(browser.hosts, ['example.com']);
    caller = 's3';
    const before = browser.navAsks.length;
    await open('https://example.com/b');
    assert.equal(browser.navAsks.length, before, 'always: kept in sunbeam.browser.allowedHosts');
  });

  test('a denied or refused URL opens nothing', async () => {
    browser.navigationAnswer = 'deny';
    assert.equal(
      (await client.call('open_browser_page', { url: 'http://localhost:3000/' })).isError,
      true,
    );
    assert.equal(
      (await client.call('open_browser_page', { url: pathToFileURL(os.homedir()).href })).isError,
      true,
    );
    assert.equal(
      (await client.call('open_browser_page', { url: 'data:text/html,x' })).isError,
      true,
    );
    assert.deepEqual(browser.calls, []);
    assert.equal(browser.navAsks.length, 1, 'refused URLs are not even asked about');
  });

  test("a session cannot use another session's page", async () => {
    const id = await open();
    caller = 's2';
    for (const [tool, args] of [
      ['read_page', { pageId: id }],
      ['screenshot_page', { pageId: id }],
      ['click_element', { pageId: id, element: 'b', selector: '#b' }],
      ['navigate_page', { pageId: id, type: 'reload' }],
      ['run_playwright_code', { pageId: id, code: 'return 1' }],
    ] as const) {
      const r = await client.call(tool, args);
      assert.equal(r.isError, true, tool);
      assert.match(r.content[0]?.text ?? '', /not one of this session's pages/);
    }
    assert.equal(browser.calls.length, 1, 'only the open reached VS Code');
    assert.deepEqual(
      (
        JSON.parse((await client.call('list_browser_pages')).content[0]?.text ?? '{}') as {
          pages: unknown[];
        }
      ).pages,
      [],
    );
  });

  test('list shows own and shared pages, and forgets closed ones', async () => {
    const a = await open();
    const b = await open('http://localhost:3000/b');
    browser.open.set('user', { title: 'Mine', url: 'https://example.com/' });
    pages.own('s1', 'user', false);
    browser.open.delete(b); // the user closed the tab
    const listed = JSON.parse(
      (await client.call('list_browser_pages')).content[0]?.text ?? '{}',
    ) as {
      pages: { pageId: string }[];
    };
    assert.deepEqual(
      listed.pages.map((p) => p.pageId),
      [a, 'user'],
    );
    assert.equal(pages.owns('s1', b), false);
  });

  test('screenshots return an image and show in the chat', async () => {
    const id = await open();
    const r = (await client.call('screenshot_page', {
      pageId: id,
      element: 'header',
      selector: 'h1',
    })) as unknown as {
      content: { type: string; data?: string; mimeType?: string }[];
    };
    assert.deepEqual(r.content, [
      { type: 'image', data: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/jpeg' },
    ]);
    assert.deepEqual(browser.screenshots, [
      { sessionId: 's1', caption: 'Browser screenshot (header)' },
    ]);
    assert.deepEqual(browser.calls.at(-1)?.input, {
      pageId: id,
      element: 'header',
      selector: 'h1',
    });
  });

  test('navigate: url and history ask, reload does not', async () => {
    const id = await open();
    browser.navAsks.length = 0;
    await client.call('navigate_page', { pageId: id, type: 'reload' });
    assert.equal(browser.navAsks.length, 0);
    await client.call('navigate_page', { pageId: id, type: 'back' });
    assert.deepEqual(browser.navAsks.at(-1), {
      session: 'Session s1',
      kind: 'back',
      url: undefined,
      host: undefined,
    });
    await client.call('navigate_page', { pageId: id, url: 'http://localhost:3000/next' });
    assert.equal(browser.navAsks.at(-1)?.kind, 'navigate');
    assert.deepEqual(browser.calls.at(-1)?.input, {
      pageId: id,
      type: 'url',
      url: 'http://localhost:3000/next',
    });
    browser.navigationAnswer = 'deny';
    const denied = await client.call('navigate_page', { pageId: id, type: 'forward' });
    assert.equal(denied.isError, true);
    assert.equal((await client.call('navigate_page', { pageId: id })).isError, true, 'url needed');
  });

  test('JavaScript: asks with the code; session and always grants; deferred results need no prompt', async () => {
    const id = await open();
    browser.javaScriptAnswer = 'deny';
    const denied = await client.call('run_playwright_code', { pageId: id, code: 'return 1' });
    assert.equal(denied.isError, true);
    assert.deepEqual(browser.scripts, ['return 1']);
    assert.equal(browser.calls.filter((c) => c.tool === 'run_playwright_code').length, 0);

    browser.javaScriptAnswer = 'session';
    await client.call('run_playwright_code', { pageId: id, code: 'return 2' });
    await client.call('run_playwright_code', { pageId: id, code: 'return 3' });
    assert.equal(browser.scripts.length, 2);
    await client.call('run_playwright_code', { pageId: id, deferredResultId: 'd1' });
    assert.equal(browser.scripts.length, 2);

    caller = 's2';
    const other = await open();
    browser.javaScriptAnswer = 'always';
    await client.call('run_playwright_code', { pageId: other, code: 'return 4' });
    assert.equal(browser.javaScript, true);
    assert.equal(browser.calls.filter((c) => c.tool === 'run_playwright_code').length, 4);
  });

  test('dialog uploads only from the session folders', async () => {
    const id = await open();
    await fs.writeFile(path.join(root, 'a.txt'), 'a');
    const ok = await client.call('handle_dialog', { pageId: id, selectFiles: ['a.txt'] });
    assert.notEqual(ok.isError, true);
    assert.deepEqual(browser.calls.at(-1)?.input, {
      pageId: id,
      selectFiles: [path.join(root, 'a.txt')],
    });
    const outside = await client.call('handle_dialog', {
      pageId: id,
      selectFiles: [path.join(os.homedir(), '.ssh', 'id_rsa')],
    });
    assert.equal(outside.isError, true);
  });
});

suite('built-in MCP (#71): browser group on the host', () => {
  const connection = () => {
    let onDisconnect: (() => void) | undefined;
    const c: McpConnection = {
      capabilities: {
        mcp: { http: true, sse: false, stdio: true, acp: false },
      } as McpConnection['capabilities'],
      registerMcpServer: () => undefined,
      onDisconnected: (l: () => void) => {
        onDisconnect = l;
        return { dispose: () => (onDisconnect = undefined) };
      },
      isConnected: true,
    } as unknown as McpConnection; // only these members are read
    return { c, disconnect: () => onDisconnect?.() };
  };

  test('attached only with the setting on and the VS Code tools present; pages close when the session ends', async () => {
    const loopback = new LoopbackMcpServer(new MemoryLogger());
    const browser = new FakeBrowser();
    const pages = new BrowserPages();
    let on = true;
    let available = true;
    const host = new BuiltinMcpHost({
      groups: () => ({
        ideContext: false,
        uiControl: false,
        configuration: false,
        delegation: false,
        browser: on,
      }),
      source: {
        diagnostics: () => [],
        activeEditor: () => undefined,
        openEditors: () => [],
        terminalRuns: () => [],
      },
      browser: { port: browser, pages, available: () => available },
      loopback,
      bridge: { command: 'node', args: [], env: {} },
      version: '0',
      logger: new MemoryLogger(),
    });
    try {
      const roots = { cwd: '/w', additionalDirectories: [] };
      on = false;
      assert.equal(await host.attach(connection().c, roots), undefined);
      on = true;
      available = false;
      assert.equal(await host.attach(connection().c, roots), undefined);
      available = true;
      const { c, disconnect } = connection();
      assert.ok(await host.attach(c, roots, { caller: () => 's1', delegate: false }));
      pages.own('s1', 'opened', true);
      pages.own('s1', 'shared', false);
      disconnect();
      assert.deepEqual(browser.closed, ['opened']);
      assert.deepEqual(pages.pagesOf('s1'), []);
    } finally {
      await loopback.dispose();
    }
  });
});

suite('@browser attachments (#71)', () => {
  test('console errors are read from the Playwright answer', () => {
    assert.deepEqual(consoleErrorsOf(['Result: ["a","b"]', 'Page Title: x']), ['a', 'b']);
    assert.deepEqual(consoleErrorsOf(['Result: []']), []);
    assert.equal(consoleErrorsOf(['Result: null']), undefined);
    assert.equal(consoleErrorsOf(['Code execution failed: Page "x" not found']), undefined);
    assert.equal(consoleErrorsOf(['Result: {broken']), undefined);
  });

  test('the page context names the page, its errors, and the page id only for its session', () => {
    assert.equal(
      browserPageContext({ title: 'App', url: 'http://localhost:3000/', consoleErrors: ['boom'] }),
      'Browser page: App\nURL: http://localhost:3000/\nConsole errors:\n- boom',
    );
    assert.equal(
      browserPageContext({ title: '', url: 'http://x/', consoleErrors: [], pageId: 'p1' }),
      'Browser page: http://x/\nURL: http://x/\nPage id (for the browser tools): p1\nConsole errors: none',
    );
    assert.match(
      browserPageContext({ title: 'A', url: 'http://x/', consoleErrors: undefined }),
      /Console errors: unknown/,
    );
  });
});
