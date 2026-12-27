/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { MemorySink, waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';
const HARNESS = 'mock-mcp-config';
/** Says the `mcpServers` it got on session setup. */
const REPORTER = 'mock-mcp-config-reporter';
// cspell:ignore ghp
/** A GitHub-token-shaped literal: refused by the tools and redacted in the protocol log. */
const TOKEN = `ghp_${'a1B2c3D4'.repeat(5)}`;

/**
 * #158: an agent changes Sunbeam's configuration through the built-in MCP server's configuration tools (mock
 * agent, MCP over ACP): each change asks first and declining writes nothing, secret literals are refused and
 * never reach the protocol log, and `sunbeam.mcp.configuration` turns the group off.
 */
suite('Sunbeam MCP server: configuration (integration, #158)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const prompter = new ScriptedPrompter();
  const sinks: MemorySink[] = [];
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const userServers = () => config().inspect<Record<string, unknown>>('mcpServers')?.globalValue;

  const echoes = () =>
    api.store
      .getSession(sessionId)!
      .transcript.flatMap((t) =>
        t.kind === 'message' && t.role === 'agent' ? t.text.split('\n') : [],
      )
      .filter((l) => l.startsWith('tool'));

  /** One tool call (one prompt); resolves with the agent's echo of the result. */
  async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const before = echoes().length;
    await api.sessions.prompt(sessionId, JSON.stringify({ name, arguments: args }));
    await waitFor(() => echoes().length > before, 10_000, `${name} answered`);
    return echoes()[before]!;
  }
  const result = (echo: string) =>
    JSON.parse(echo.replace(/^tool(-error)?:acp:/, '')) as Record<string, unknown>;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    api.connections.setLogSinkFactory(() => {
      const sink = new MemorySink();
      sinks.push(sink);
      return sink;
    });
    await config().update('log.level', 'trace', vscode.ConfigurationTarget.Global);
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const launch = mockLaunch('mcp-ui-control');
    const reporter = mockLaunch('mcp-v1');
    await config().update(
      'harnesses',
      [
        {
          id: HARNESS,
          displayName: 'Mock MCP config',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
        {
          id: REPORTER,
          displayName: 'Mock MCP reporter',
          command: reporter.command,
          args: reporter.args,
          env: reporter.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get(HARNESS), 5000, 'harness');
    sessionId = (await api.sessions.startSession(HARNESS, workspace)).id;
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    api.connections.setLogSinkFactory(undefined);
    for (const key of ['harnesses', 'mcpServers', 'log.level', 'mcp.configuration'])
      await config().update(key, undefined, vscode.ConfigurationTarget.Global);
    await config().update('mcpServers', undefined, vscode.ConfigurationTarget.Workspace);
  });

  setup(() => {
    prompter.reset();
  });

  test('set_mcp_server: declining writes nothing; accepting writes user settings', async () => {
    const server = {
      name: 'docs',
      command: 'npx',
      args: ['-y', 'docs-mcp'],
      env: { MODE: 'fast' },
    };
    prompter.confirmAnswer = false;
    const declined = result(await call('set_mcp_server', server));
    assert.equal(declined['cancelled'], true);
    assert.equal(userServers(), undefined);
    assert.match(prompter.confirms[0]!.detail, /Command: npx -y docs-mcp/);
    assert.match(prompter.confirms[0]!.detail, /Environment variables:\n {2}MODE = fast/);

    prompter.confirmAnswer = true;
    assert.equal(result(await call('set_mcp_server', server))['ok'], true);
    assert.deepEqual(userServers(), {
      docs: { command: 'npx', args: ['-y', 'docs-mcp'], env: { MODE: 'fast' } },
    });

    const listed = await call('list_mcp_servers');
    assert.doesNotMatch(listed, /fast/, 'env values are never listed');

    assert.equal(result(await call('remove_mcp_server', { name: 'docs' }))['ok'], true);
    assert.equal(userServers(), undefined);
  });

  test('secret literals are refused and redacted in the protocol log', async () => {
    const echo = await call('set_mcp_server', {
      name: 'gh',
      command: 'gh-mcp',
      args: ['--auth', TOKEN],
      env: { GITHUB_TOKEN: TOKEN },
    });
    assert.match(echo, /^tool-error:/);
    assert.match(echo, /\$\{env:NAME\}/);
    assert.equal(prompter.confirms.length, 0, 'refused before asking');
    assert.equal(userServers(), undefined);
    const log = sinks.flatMap((s) => s.lines).join('\n');
    assert.match(log, /mcp\/message/, 'the tool call is in the trace');
    assert.ok(!log.includes(TOKEN), 'the token never reaches the protocol log');
  });

  test('sunbeam.mcp.configuration off: the tools are gone at the next call', async () => {
    await config().update('mcp.configuration', false, vscode.ConfigurationTarget.Global);
    const echo = await call('list_mcp_servers');
    assert.match(echo, /^tool-error:/);
    await config().update('mcp.configuration', undefined, vscode.ConfigurationTarget.Global);
  });

  test('review P1: a workspace server entry replaces the user entry as a whole', async () => {
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await config().update(
      'mcpServers',
      { layered: { command: process.execPath, args: ['--from-user'], env: { FROM_USER: '1' } } },
      vscode.ConfigurationTarget.Global,
    );
    await config().update(
      'mcpServers',
      { layered: { command: process.execPath, args: ['--from-workspace'] } },
      vscode.ConfigurationTarget.Workspace,
    );
    try {
      // VS Code's own merge is deep: the workspace entry would inherit the user's env.
      assert.deepEqual(
        config().get<Record<string, { env?: unknown } | undefined>>('mcpServers')?.['layered']?.env,
        { FROM_USER: '1' },
        'precondition: VS Code merges object settings deeply',
      );
      const session = await api.sessions.startSession(REPORTER, workspace);
      await api.sessions.prompt(session.id, 'which servers?');
      const said = api.store
        .getSession(session.id)!
        .transcript.flatMap((t) => (t.kind === 'message' && t.role === 'agent' ? [t.text] : []))
        .join('\n');
      const line = said.split('\n').find((l) => l.startsWith('mcp-servers:'));
      assert.ok(line, said);
      const servers = JSON.parse(line.slice('mcp-servers:'.length)) as {
        name: string;
        args?: string[];
        env?: unknown;
      }[];
      const layered = servers.find((s) => s.name === 'layered');
      assert.ok(layered, line);
      assert.deepEqual(layered.args, ['--from-workspace']);
      assert.doesNotMatch(JSON.stringify(layered.env ?? []), /FROM_USER/);
      await api.sessions.close(session.id);
    } finally {
      await config().update('mcpServers', undefined, vscode.ConfigurationTarget.Workspace);
      await config().update('mcpServers', undefined, vscode.ConfigurationTarget.Global);
    }
  });
});
