/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type RenderedMcpManager } from '../../src/chat/webview/mcpManagerProtocol';
import { waitFor } from '../support/fakes';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

const entry = (name: string, extra: Record<string, unknown> = {}) => ({
  server: { name, description: `The ${name} server`, version: '1.0.0', ...extra },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
});
const TOOLS = entry('com.example/tools', {
  title: 'Example Tools',
  remotes: [
    {
      type: 'streamable-http',
      url: 'https://tools.example.test/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer {TOOLS_TOKEN}', isSecret: true }],
    },
  ],
  packages: [
    {
      registryType: 'npm',
      identifier: '@example/tools',
      version: '1.0.0',
      transport: { type: 'stdio' },
    },
  ],
});
const FIRST_PAGE = [TOOLS, entry('com.example/docs')];
const SECOND_PAGE = [entry('com.example/later')];

/**
 * #159 PR C: MCP marketplaces against a mock MCP Registry on localhost — the Marketplaces section (the command opens
 * it; add, refuse, remove), Discover (search, Load More, details) and Install (the Add form prefilled, Save to the
 * managed scope). No real registry is called.
 */
suite('MCP marketplaces (integration, #159)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let server: http.Server;
  let registry = '';
  const requests: string[] = [];
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const manager = () => api.mcpManager;
  const until = async (check: (r: RenderedMcpManager) => boolean, what: string) => {
    await waitFor(
      () => {
        const r = manager().rendered();
        return !!r && check(r);
      },
      10_000,
      what,
    );
    return manager().rendered()!;
  };
  const click = (selector: string) => {
    manager().test({ type: 'testClick', selector });
  };
  const type = (selector: string, value: string) => {
    manager().test({ type: 'testInput', selector, value });
  };
  const group = (r: RenderedMcpManager) => r.discover.find((g) => g.id === registry);
  // Cleared until it stays empty: VS Code can bring back an older globalState value (#184).
  const clearManaged = async () => {
    for (let round = 0; round < 5; round++) {
      for (const name of Object.keys(api.managedMcpServers.all()))
        await api.managedMcpServers.remove(name);
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (!Object.keys(api.managedMcpServers.all()).length) return;
    }
  };
  const reset = async () => {
    for (const key of [
      'mcp.marketplaces.github',
      'mcp.marketplaces.official',
      'mcp.customMarketplaces',
      'mcpServers',
    ])
      await config().update(key, undefined, vscode.ConfigurationTarget.Global);
    await clearManaged();
  };

  suiteSetup(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      requests.push(url.pathname + url.search);
      if (url.pathname !== '/v0.1/servers') {
        res.writeHead(404).end();
        return;
      }
      const search = url.searchParams.get('search') ?? '';
      const cursor = url.searchParams.get('cursor');
      const page = (cursor === 'p2' ? SECOND_PAGE : FIRST_PAGE).filter((e) =>
        e.server.name.includes(search),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          servers: page,
          metadata: { count: page.length, ...(cursor || search ? {} : { nextCursor: 'p2' }) },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    await reset();
    // Never the real registries in tests.
    await config().update('mcp.marketplaces.github', false, vscode.ConfigurationTarget.Global);
    await config().update(
      'mcp.customMarketplaces',
      { [registry]: true },
      vscode.ConfigurationTarget.Global,
    );
  });

  suiteTeardown(async () => {
    // Close the panel only: dispose() would also drop the shared manager's listeners for later suites.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !manager().isOpen(), 5_000, 'panel closed');
    await reset();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  setup(() => {
    prompter.reset();
  });

  test('Manage MCP Marketplaces: the list, adding (refused, then added) and removing a marketplace', async () => {
    await vscode.commands.executeCommand('sunbeam.manageMcpMarketplaces');
    const r = await until((x) => x.marketplaces.some((m) => m.id === registry), 'marketplaces');
    assert.deepEqual(
      r.marketplaces.map((m) => [m.id, m.enabled]),
      [
        ['https://api.mcp.github.com', false],
        ['https://registry.modelcontextprotocol.io', false],
        [registry, true],
      ],
    );
    assert.deepEqual(r.discover, [], 'opening the tab searches nothing');
    assert.deepEqual(requests, []);
    assert.deepEqual(r.untitledButtons, []);

    type('input[name="marketplace-url"]', 'http://mcp.example.test');
    click('button[data-action="add-marketplace"]');
    await until((x) => x.error.includes('https'), 'refused');
    // The same URL as a built-in, written differently (#159 review).
    type('input[name="marketplace-url"]', 'HTTPS://API.mcp.github.com:443/v0.1/');
    click('button[data-action="add-marketplace"]');
    await until((x) => x.error.includes('already in the list'), 'duplicate refused');
    type('input[name="marketplace-url"]', 'https://mcp.example.test/');
    click('button[data-action="add-marketplace"]');
    await until((x) => x.marketplaces.some((m) => m.id === 'https://mcp.example.test'), 'added');
    assert.deepEqual(config().inspect('mcp.customMarketplaces')?.globalValue, {
      [registry]: true,
      'https://mcp.example.test': true,
    });
    // Turned off right away: Discover must not call it.
    click('[data-marketplace="https://mcp.example.test"] input[name="marketplace-enabled"]');
    await until(
      (x) => x.marketplaces.find((m) => m.id === 'https://mcp.example.test')?.enabled === false,
      'off',
    );
    prompter.confirmAnswer = true;
    click('[data-marketplace="https://mcp.example.test"] button[data-action="remove-marketplace"]');
    await until((x) => !x.marketplaces.some((m) => m.id === 'https://mcp.example.test'), 'removed');
    assert.match(prompter.confirms[0]!.message, /Remove the MCP marketplace mcp\.example\.test/);
  });

  test('Discover, Load More, details and Install into the managed scope', async () => {
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    click('details[data-section="discover"] > summary');
    let r = await until((x) => (group(x)?.names.length ?? 0) === 2, 'first page');
    assert.deepEqual(group(r)!.names, ['com.example/tools', 'com.example/docs']);
    assert.equal(group(r)!.more, true);
    // A double click asks once: the button is disabled while the page loads (#159 review).
    click(`[data-group="${registry}"] button[data-action="load-more"]`);
    click(`[data-group="${registry}"] button[data-action="load-more"]`);
    r = await until((x) => (group(x)?.names.length ?? 0) === 3, 'second page');
    assert.equal(group(r)!.more, false);
    assert.equal(requests.filter((q) => q.includes('cursor=p2')).length, 1);
    assert.deepEqual(group(r)!.names, [
      'com.example/tools',
      'com.example/docs',
      'com.example/later',
    ]);

    type('input[name="mcp-search"]', 'tools');
    await until((x) => group(x)?.names.join() === 'com.example/tools', 'searched');
    assert.ok(requests.some((q) => q.includes('search=tools')));

    click('[data-registry="com.example/tools"] button[data-action="registry-detail"]');
    await until((x) => x.detail === 'com.example/tools', 'details');
    click('.install-option[data-option="0"] button[data-action="install"]');
    r = await until((x) => x.editing === '+new', 'prefilled form');
    assert.deepEqual(r.installNotes, ['TOOLS_TOKEN']);
    assert.equal(r.scopes[0], 'managed', 'Managed by default');
    click('[data-form="+new"] button[data-action="save"]');
    await until((x) => x.editing === '' && x.servers.some((s) => s.name === 'tools'), 'installed');
    assert.deepEqual(api.managedMcpServers.all()['tools'], {
      type: 'http',
      url: 'https://tools.example.test/mcp',
      headers: { Authorization: 'Bearer ${env:TOOLS_TOKEN}' },
    });
    assert.equal(config().inspect('mcpServers')?.globalValue, undefined, 'settings untouched');
    assert.deepEqual(manager().rendered()!.untitledButtons, []);
  });
});
