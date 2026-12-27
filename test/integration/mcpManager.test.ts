/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type RenderedMcpManager } from '../../src/chat/webview/mcpManagerProtocol';
import { waitFor } from '../support/fakes';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

interface RawHarness {
  id: string;
  presets?: { id: string; mcpServers?: string[] }[];
}

/**
 * #159 PR B: Manage MCP Servers — adding a managed server through the form (settings untouched), the secret
 * check, a rename that follows into the presets, the default-set toggle, Remove with confirmation and the
 * workspace entry that removes a user server.
 */
suite('Manage MCP Servers (integration, #159)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const userServers = () => config().inspect<Record<string, unknown>>('mcpServers')?.globalValue;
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
  const row = (r: RenderedMcpManager, scope: string, name: string) =>
    r.servers.find((s) => s.scope === scope && s.name === name);
  // Cleared until it stays empty: VS Code can bring back an older globalState value after a quick run of writes (#184).
  const clearManaged = async () => {
    for (let round = 0; round < 5; round++) {
      for (const name of Object.keys(api.managedMcpServers.all()))
        await api.managedMcpServers.remove(name);
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (!Object.keys(api.managedMcpServers.all()).length) return;
    }
  };
  const reset = async () => {
    await config().update('mcpServers', undefined, vscode.ConfigurationTarget.Global);
    await config().update('mcpServers', undefined, vscode.ConfigurationTarget.Workspace);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Workspace);
    await clearManaged();
  };

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    await reset();
  });

  suiteTeardown(async () => {
    // Close the panel only: dispose() would also drop the shared manager's listeners for later suites.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !manager().isOpen(), 5_000, 'panel closed');
    await reset();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  setup(() => {
    prompter.reset();
  });

  test('adds a managed server through the form; settings stay untouched; secrets are refused', async () => {
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    let r = await until((x) => x.servers.length === 0, 'empty panel');
    assert.deepEqual(r.untitledButtons, []);
    click('button[data-action="add-custom"]');
    r = await until((x) => x.editing === '+new', 'form open');
    assert.deepEqual(r.scopes.slice(0, 2), ['managed', 'user'], 'Managed first');
    const form = '[data-form="+new"]';
    type(`${form} input[name="name"]`, 'tools');
    type(`${form} input[name="command"]`, 'npx');
    click(`${form} button[data-action="add-arg"]`);
    type(`${form} .arg-value`, '--token=sk-live-abcdefghijklmnop1234');
    click(`${form} button[data-action="save"]`);
    r = await until((x) => x.error !== '', 'secret refused');
    assert.match(r.error, /\$\{env:/);
    assert.equal(r.editing, '+new', 'the form stays open');
    assert.deepEqual(api.managedMcpServers.all(), {});

    type(`${form} .arg-value`, '--stdio');
    click(`${form} button[data-action="save"]`);
    r = await until((x) => x.editing === '' && !!row(x, 'managed', 'tools'), 'saved');
    assert.deepEqual(api.managedMcpServers.all(), {
      tools: { type: 'stdio', command: 'npx', args: ['--stdio'], env: {} },
    });
    assert.equal(userServers(), undefined, 'settings untouched');
    assert.equal(row(r, 'managed', 'tools')!.inDefault, true);
    assert.deepEqual(r.untitledButtons, []);
  });

  test('renaming a user server renames it in the presets; the default toggle; Remove asks first', async () => {
    await config().update(
      'mcpServers',
      { github: { url: 'https://gh.test/mcp' } },
      vscode.ConfigurationTarget.Global,
    );
    await config().update(
      'harnesses',
      [{ id: 'codex', presets: [{ id: 'p', mcpServers: ['github', 'tools'] }] }],
      vscode.ConfigurationTarget.Global,
    );
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    await until((x) => !!row(x, 'user', 'github'), 'user row');
    click('[data-server="user:github"] button[data-action="edit"]');
    const r = await until((x) => x.editing === 'user:github', 'edit form');
    assert.deepEqual(r.scopes, ['user'], 'the scope is fixed');
    type('[data-form="user:github"] input[name="name"]', 'gh');
    click('[data-form="user:github"] button[data-action="save"]');
    await until((x) => x.editing === '' && !!row(x, 'user', 'gh'), 'renamed');
    assert.deepEqual(userServers(), { gh: { type: 'http', url: 'https://gh.test/mcp' } });
    const harnesses = config().inspect<RawHarness[]>('harnesses')!.globalValue!;
    assert.deepEqual(harnesses[0]!.presets![0]!.mcpServers, ['gh', 'tools']);

    click('[data-server="user:gh"] button[data-action="leave-default"]');
    await until((x) => row(x, 'user', 'gh')?.inDefault === false, 'opt-in');
    assert.deepEqual(userServers(), {
      gh: { type: 'http', url: 'https://gh.test/mcp', default: false },
    });

    prompter.confirmAnswer = false;
    click('[data-server="user:gh"] button[data-action="remove"]');
    await waitFor(() => prompter.confirms.length === 1, 5_000, 'asked');
    assert.equal(prompter.confirms[0]!.message, 'Remove the user MCP server "gh"?');
    assert.ok(userServers()?.['gh'], 'declined: kept');
    prompter.confirmAnswer = true;
    click('[data-server="user:gh"] button[data-action="remove"]');
    await until((x) => !row(x, 'user', 'gh'), 'removed');
    assert.equal(userServers()?.['gh'], undefined);
  });

  test('a workspace null entry removes the user server of that name', async () => {
    assert.ok(vscode.workspace.workspaceFolders?.length, 'the test workspace has a folder');
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    await config().update(
      'mcpServers',
      { docs: { url: 'https://docs.test/mcp' } },
      vscode.ConfigurationTarget.Global,
    );
    await config().update('mcpServers', { docs: null }, vscode.ConfigurationTarget.Workspace);
    const r = await until(
      (x) => !!row(x, 'workspace', 'docs') && !!row(x, 'user', 'docs'),
      'both rows',
    );
    assert.equal(row(r, 'user', 'docs')!.replacedBy, 'workspace');
    assert.deepEqual(row(r, 'workspace', 'docs')!.actions, ['remove', 'open-scope-settings']);
  });

  test('review: stale saves refused; renames keep to their scope; padded keys; what Remove says', async () => {
    await reset();
    const W = vscode.ConfigurationTarget.Workspace;
    const G = vscode.ConfigurationTarget.Global;
    await config().update(
      'mcpServers',
      {
        github: { url: 'https://gh.test/mcp' },
        docs: { url: 'https://u.test/mcp' },
        ' pad ': { command: 'npx' },
      },
      G,
    );
    await config().update('mcpServers', { docs: { url: 'https://w.test/mcp' } }, W);
    await config().update(
      'harnesses',
      [{ id: 'codex', presets: [{ id: 'p', mcpServers: ['docs', 'github'] }] }],
      G,
    );
    await config().update(
      'harnesses',
      [{ id: 'codex', presets: [{ id: 'w', mcpServers: ['docs'] }] }],
      W,
    );
    await api.managedMcpServers.set('figma', { url: 'https://figma.test/mcp' });
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    await until(
      (x) =>
        !!row(x, 'user', 'github') && !!row(x, 'workspace', 'docs') && !!row(x, 'managed', 'figma'),
      'rows',
    );

    // A form opened before a change elsewhere cannot undo it.
    click('[data-server="user:github"] button[data-action="edit"]');
    await until((x) => x.editing === 'user:github', 'edit form');
    click('[data-server="user:github"] button[data-action="leave-default"]');
    await until((x) => row(x, 'user', 'github')?.inDefault === false, 'opt-in');
    click('[data-form="user:github"] button[data-action="save"]');
    const r = await until((x) => x.error.includes('changed since this form opened'), 'stale save');
    assert.equal(r.editing, 'user:github');
    assert.equal((userServers()?.['github'] as { default?: boolean } | undefined)?.default, false);
    click('[data-form="user:github"] button[data-action="cancel-edit"]');
    await until((x) => x.editing === '', 'closed');

    // A rename onto a managed server's name would hand the presets that server.
    click('[data-server="user:github"] button[data-action="edit"]');
    await until((x) => x.editing === 'user:github', 'edit form again');
    type('[data-form="user:github"] input[name="name"]', 'figma');
    click('[data-form="user:github"] button[data-action="save"]');
    await until((x) => x.error.includes('managed server named "figma"'), 'refused');
    click('[data-form="user:github"] button[data-action="cancel-edit"]');
    await until((x) => x.editing === '', 'closed again');

    // A workspace rename changes only the workspace presets.
    click('[data-server="workspace:docs"] button[data-action="edit"]');
    await until((x) => x.editing === 'workspace:docs', 'workspace form');
    type('[data-form="workspace:docs"] input[name="name"]', 'workdocs');
    click('[data-form="workspace:docs"] button[data-action="save"]');
    await until((x) => x.editing === '' && !!row(x, 'workspace', 'workdocs'), 'renamed');
    const presets = (v: RawHarness[] | undefined) => v?.[0]?.presets?.[0]?.mcpServers;
    assert.deepEqual(presets(config().inspect<RawHarness[]>('harnesses')!.workspaceValue), [
      'workdocs',
    ]);
    assert.deepEqual(presets(config().inspect<RawHarness[]>('harnesses')!.globalValue), [
      'docs',
      'github',
    ]);

    // A key with spaces around the name is the one changed.
    click('[data-server="user: pad "] button[data-action="leave-default"]');
    await until((x) => row(x, 'user', 'pad')?.inDefault === false, 'padded opt-in');
    assert.deepEqual(userServers()?.[' pad '], { command: 'npx', default: false });
    assert.equal(userServers()?.['pad'], undefined);

    // Removing a managed server that hides a user one says which server sessions get then.
    await api.managedMcpServers.set('docs', { url: 'https://m.test/mcp' });
    await until((x) => !!row(x, 'managed', 'docs'), 'managed docs');
    prompter.confirmAnswer = false;
    click('[data-server="managed:docs"] button[data-action="remove"]');
    await waitFor(() => prompter.confirms.length === 1, 5_000, 'asked');
    assert.match(prompter.confirms[0]!.detail, /get the user server of this name instead/);
    assert.ok(api.managedMcpServers.all()['docs'], 'declined: kept');
  });
});
