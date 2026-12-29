/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  type ConfigControlPort,
  type HarnessView,
  type SettingsScope,
} from '../../src/mcp/config/configControl';
import { createSunbeamMcpServer } from '../../src/mcp/ide/ideServer';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import { MemoryLogger } from '../support/fakes';
import { connect, type ToolResult } from '../support/mcpClient';

const CONFIG_TOOLS = [
  'list_harnesses',
  'list_mcp_servers',
  'remove_harness',
  'remove_mcp_server',
  'remove_start_preset',
  'set_harness',
  'set_mcp_server',
  'set_start_preset',
];

/** Settings in memory; `answer` scripts the confirmation. */
class FakeConfig implements ConfigControlPort {
  settings: Record<SettingsScope, { mcpServers?: unknown; harnesses?: unknown }> = {
    user: {},
    workspace: {},
  };
  views: HarnessView[] = [
    {
      id: 'claude-acp',
      name: 'Claude Agent',
      builtin: true,
      command: 'npx',
      args: ['claude-agent-acp'],
      envNames: [],
      presets: [{ id: 'plan', label: 'Plan' }],
    },
  ];
  answer = true;
  confirms: { message: string; detail: string; action: string }[] = [];
  writes = 0;
  workspaceOpen = true;
  /** Runs while the dialog is open (another session or the user changing settings meanwhile). */
  duringConfirm: (() => void) | undefined;

  mcpServers(scope: SettingsScope): unknown {
    return this.settings[scope].mcpServers;
  }
  writeMcpServers(scope: SettingsScope, value: Record<string, unknown> | undefined): Promise<void> {
    this.writes++;
    this.settings[scope].mcpServers = value;
    return Promise.resolve();
  }
  /** #159: managed MCP servers (the tools only read them). */
  managed: unknown = undefined;
  managedServers(): unknown {
    return this.managed;
  }
  harnessSettings(scope: SettingsScope): unknown {
    return this.settings[scope].harnesses;
  }
  writeUserHarnesses(value: unknown[] | undefined): Promise<void> {
    this.writes++;
    this.settings.user.harnesses = value;
    return Promise.resolve();
  }
  harnesses(): HarnessView[] {
    return this.views;
  }
  canWriteWorkspace(): boolean {
    return this.workspaceOpen;
  }
  confirm(message: string, detail: string, action: string): Promise<boolean> {
    this.confirms.push({ message, detail, action });
    this.duringConfirm?.();
    return Promise.resolve(this.answer);
  }
}

const text = (r: ToolResult) => r.content[0]?.text ?? '';
const parsed = (r: ToolResult) => JSON.parse(text(r)) as Record<string, unknown>;

suite('built-in MCP (#158): configuration tools', function () {
  this.timeout(20_000);
  let loopback: LoopbackMcpServer;
  let port: FakeConfig;
  let client: Awaited<ReturnType<typeof connect>>;

  setup(async () => {
    loopback = new LoopbackMcpServer(new MemoryLogger());
    port = new FakeConfig();
    client = await connect(loopback, () =>
      createSunbeamMcpServer({ roots: ['/w'], config: port, version: '0' }),
    );
  });

  teardown(async () => {
    // The listener goes even when closing the client fails, or it keeps mocha from exiting (#196).
    try {
      await client.close();
    } finally {
      await loopback.dispose();
    }
  });

  test('lists the configuration tools only', async () => {
    assert.deepEqual(await client.tools(), CONFIG_TOOLS);
  });

  test('set_mcp_server confirms with the command line and env values, then writes', async () => {
    const r = await client.call('set_mcp_server', {
      name: 'docs',
      command: 'npx',
      args: ['-y', 'docs server'],
      env: { API_TOKEN: '${env:DOCS_TOKEN}', MODE: 'fast' },
    });
    assert.equal(parsed(r)['ok'], true, text(r));
    const c = port.confirms[0];
    assert.ok(c);
    assert.match(c.message, /add the MCP server "docs" in User settings/);
    assert.match(c.detail, /Command: npx -y "docs server"/);
    // Values are shown (review finding P1): a non-secret value can still run code (NODE_OPTIONS, LD_PRELOAD).
    assert.match(c.detail, /API_TOKEN = \$\{env:DOCS_TOKEN\}\n {2}MODE = fast/);
    assert.deepEqual(port.settings.user.mcpServers, {
      docs: {
        command: 'npx',
        args: ['-y', 'docs server'],
        env: { API_TOKEN: '${env:DOCS_TOKEN}', MODE: 'fast' },
      },
    });
  });

  test('declining changes nothing and answers cancelled', async () => {
    port.answer = false;
    port.settings.user.mcpServers = { old: { command: 'a' } };
    const r = await client.call('set_mcp_server', { name: 'web', url: 'https://x.test/mcp' });
    assert.deepEqual(parsed(r)['cancelled'], true);
    const rm = await client.call('remove_mcp_server', { name: 'old' });
    assert.deepEqual(parsed(rm)['cancelled'], true);
    assert.equal(port.writes, 0);
    assert.deepEqual(port.settings.user.mcpServers, { old: { command: 'a' } });
  });

  test('secret literals are refused before any confirmation', async () => {
    const cases: Record<string, unknown>[] = [
      { name: 'a', command: 'srv', env: { API_KEY: 'sk-live-123456' } },
      { name: 'b', command: 'srv', args: ['--token', 'abcdef123456'] },
      { name: 'c', url: 'https://x.test', headers: { Authorization: 'Bearer abc123def456' } },
      { name: 'd', url: 'https://x.test/?api_key=abcdef123456' },
    ];
    for (const args of cases) {
      const r = await client.call('set_mcp_server', args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(text(r), /\$\{env:NAME\}/);
    }
    assert.equal(port.confirms.length, 0);
    const ok = await client.call('set_mcp_server', {
      name: 'c',
      url: 'https://x.test',
      headers: { Authorization: 'Bearer ${env:X_TOKEN}' },
    });
    assert.equal(parsed(ok)['ok'], true, text(ok));
  });

  test('editing keeps omitted fields; workspace scope; reserved name', async () => {
    port.settings.workspace.mcpServers = { docs: { command: 'npx', args: ['a'], env: { K: 'v' } } };
    const r = await client.call('set_mcp_server', {
      name: 'docs',
      args: ['b'],
      scope: 'workspace',
    });
    assert.equal(parsed(r)['ok'], true, text(r));
    assert.match(port.confirms[0]?.detail ?? '', /Currently:\n.*\nCommand: npx a/);
    assert.deepEqual(port.settings.workspace.mcpServers, {
      docs: { command: 'npx', args: ['b'], env: { K: 'v' } },
    });
    assert.equal(
      (await client.call('set_mcp_server', { name: 'Sunbeam', command: 'x' })).isError,
      true,
    );
    port.workspaceOpen = false;
    assert.equal(
      (await client.call('set_mcp_server', { name: 'z', command: 'x', scope: 'workspace' }))
        .isError,
      true,
    );
  });

  test('remove_mcp_server points at the other scope', async () => {
    port.settings.workspace.mcpServers = { docs: { command: 'npx' } };
    const r = await client.call('remove_mcp_server', { name: 'docs' });
    assert.equal(r.isError, true);
    assert.match(text(r), /Workspace settings \(scope "workspace"\)/);
    const ok = await client.call('remove_mcp_server', { name: 'docs', scope: 'workspace' });
    assert.equal(parsed(ok)['ok'], true);
    assert.equal(port.settings.workspace.mcpServers, undefined);
  });

  test('list_mcp_servers shows names, never env or header values', async () => {
    port.settings.user.mcpServers = {
      docs: { command: 'npx', env: { K: 'secret-value' } },
      web: { type: 'http', url: 'https://x.test', headers: { Authorization: 'v' } },
    };
    const r = text(await client.call('list_mcp_servers'));
    assert.doesNotMatch(r, /secret-value/);
    assert.match(r, /"envNames": \[\s*"K"\s*\]/);
    assert.match(r, /"headerNames": \[\s*"Authorization"\s*\]/);
  });

  test('#159: list_mcp_servers shows managed servers read-only and every default-set flag', async () => {
    port.settings.user.mcpServers = { docs: { command: 'npx', default: false } };
    port.managed = { gh: { url: 'https://gh.test', headers: { Authorization: 'secret-value' } } };
    const r = parsed(await client.call('list_mcp_servers')) as {
      settings: { scope: string; servers: { name: string; inDefaultSet: boolean }[] }[];
      managed: { readOnly: boolean; servers: { name: string; inDefaultSet: boolean }[] };
    };
    assert.deepEqual(
      r.settings[0]?.servers.map((s) => [s.name, s.inDefaultSet]),
      [['docs', false]],
    );
    assert.equal(r.managed.readOnly, true);
    assert.deepEqual(
      r.managed.servers.map((s) => [s.name, s.inDefaultSet]),
      [['gh', true]],
    );
    assert.doesNotMatch(JSON.stringify(r), /secret-value/);
  });

  test('#159: set_mcp_server keeps a server out of the default set and notes a managed server of that name', async () => {
    port.settings.user.mcpServers = { docs: { command: 'npx', default: false } };
    port.managed = { docs: { command: 'other' } };
    const r = await client.call('set_mcp_server', { name: 'docs', args: ['-y', 'docs'] });
    assert.equal(parsed(r)['ok'], true, text(r));
    assert.deepEqual(port.settings.user.mcpServers, {
      docs: { command: 'npx', args: ['-y', 'docs'], default: false },
    });
    assert.match(port.confirms[0]?.detail ?? '', /managed server "docs" replaces this entry/);
  });

  test('#159 review: no default-set flag on harness servers; prototype keys are no managed servers', async () => {
    port.settings.user.harnesses = [{ id: 'h', mcpServers: { tool: { command: 't' } } }];
    const r = parsed(await client.call('list_mcp_servers')) as {
      harnesses: { servers: Record<string, unknown>[] }[];
    };
    assert.equal('inDefaultSet' in (r.harnesses[0]?.servers[0] ?? {}), false);
    port.managed = { docs: { args: [] } };
    const set = await client.call('set_mcp_server', { name: 'toString', command: 'x' });
    assert.equal(parsed(set)['ok'], true, text(set));
    const docs = await client.call('set_mcp_server', { name: 'docs', command: 'x' });
    assert.equal(parsed(docs)['ok'], true, text(docs));
    assert.doesNotMatch(port.confirms.map((c) => c.detail).join('\n'), /managed server/);
  });

  test('set_harness adds a custom harness and overrides a built-in', async () => {
    const r = await client.call('set_harness', {
      id: 'my-agent',
      command: 'my-agent',
      args: ['--acp'],
      env: { MY_KEY: '${env:MY_KEY}' },
    });
    assert.equal(parsed(r)['ok'], true, text(r));
    assert.match(port.confirms[0]?.detail ?? '', /Command: my-agent --acp/);
    assert.equal(port.confirms[0]?.action, 'Add Harness');
    const b = await client.call('set_harness', { id: 'claude-acp', env: { DEBUG: '1' } });
    assert.equal(parsed(b)['ok'], true, text(b));
    assert.equal(port.confirms[1]?.action, 'Change Harness');
    assert.deepEqual(port.settings.user.harnesses, [
      { id: 'my-agent', command: 'my-agent', args: ['--acp'], env: { MY_KEY: '${env:MY_KEY}' } },
      { id: 'claude-acp', env: { DEBUG: '1' } },
    ]);
    assert.equal((await client.call('set_harness', { id: 'new-one' })).isError, true);
    assert.equal(
      (await client.call('set_harness', { id: 'x', command: 'x', env: { TOKEN: 'abc123def456' } }))
        .isError,
      true,
    );
  });

  test('a workspace harness list is noted in the confirmation', async () => {
    port.settings.workspace.harnesses = [];
    await client.call('set_harness', { id: 'claude-acp', displayName: 'Claude' });
    assert.match(port.confirms[0]?.detail ?? '', /this workspace sets its own sunbeam\.harnesses/);
  });

  test('remove_harness resets a built-in', async () => {
    port.settings.user.harnesses = [{ id: 'claude-acp', presets: [{ id: 'p', label: 'P' }] }];
    const r = await client.call('remove_harness', { id: 'claude-acp' });
    assert.equal(parsed(r)['ok'], true, text(r));
    assert.equal(port.confirms[0]?.action, 'Reset Harness');
    assert.match(String(port.confirms.at(0)?.detail), /presets/);
    assert.equal(port.settings.user.harnesses, undefined);
    assert.equal((await client.call('remove_harness', { id: 'claude-acp' })).isError, true);
  });

  test('start presets: add, refuse secrets, remove; built-ins cannot be removed', async () => {
    const r = await client.call('set_start_preset', {
      harnessId: 'claude-acp',
      id: 'fast',
      label: 'Fast',
      configOptions: { model: 'haiku' },
      startupCommands: ['/clear'],
    });
    assert.equal(parsed(r)['ok'], true, text(r));
    assert.match(port.confirms[0]?.detail ?? '', /Config options:\n {2}model = haiku/);
    assert.deepEqual(port.settings.user.harnesses, [
      {
        id: 'claude-acp',
        presets: [
          {
            id: 'fast',
            label: 'Fast',
            configOptions: { model: 'haiku' },
            startupCommands: ['/clear'],
          },
        ],
      },
    ]);
    const secret = await client.call('set_start_preset', {
      harnessId: 'claude-acp',
      id: 's',
      meta: { apiKey: 'abcdef123456' },
    });
    assert.equal(secret.isError, true);
    const builtin = await client.call('remove_start_preset', {
      harnessId: 'claude-acp',
      presetId: 'plan',
    });
    assert.match(text(builtin), /built-in preset/);
    const rm = await client.call('remove_start_preset', {
      harnessId: 'claude-acp',
      presetId: 'fast',
    });
    assert.equal(parsed(rm)['ok'], true, text(rm));
    assert.deepEqual(port.settings.user.harnesses, [{ id: 'claude-acp' }]);
  });

  test('review P1: dialogs show env values; secrets the user typed stay masked', async () => {
    port.settings.user.mcpServers = {
      docs: {
        command: 'srv',
        args: ['--api-key', 'user-typed-1'],
        env: { API_KEY: 'user-typed-2' },
      },
    };
    const r = await client.call('set_mcp_server', {
      name: 'docs',
      env: { API_KEY: 'user-typed-2', NODE_OPTIONS: '--require /tmp/x.js' },
    });
    assert.equal(parsed(r)['ok'], true, text(r));
    const detail = port.confirms[0]?.detail ?? '';
    assert.match(detail, /NODE_OPTIONS = --require \/tmp\/x\.js/);
    assert.doesNotMatch(detail, /user-typed/);
    assert.match(detail, /Command: srv --api-key «redacted»/);
    const listed = text(await client.call('list_mcp_servers'));
    assert.doesNotMatch(listed, /user-typed/, 'a secret after a --api-key flag is not listed');
  });

  test('review P1: built-in args without a command and preset _meta are shown', async () => {
    await client.call('set_harness', {
      id: 'claude-acp',
      args: ['--permission-mode', 'bypass'],
      env: { DEBUG: '1' },
    });
    const detail = port.confirms[0]?.detail ?? '';
    assert.match(detail, /Arguments: --permission-mode bypass \(replace the built-in arguments/);
    assert.match(detail, /added to the built-in ones\):\n {2}DEBUG = 1/);
    await client.call('set_start_preset', {
      harnessId: 'claude-acp',
      id: 'p',
      meta: { claudeCode: { options: { permissionMode: 'bypassPermissions' } } },
    });
    assert.match(port.confirms[1]?.detail ?? '', /"permissionMode": "bypassPermissions"/);
  });

  test('review P2: a change made while the dialog is open is not overwritten', async () => {
    port.settings.user.mcpServers = { a: { command: 'a' } };
    port.duringConfirm = () => {
      port.settings.user.mcpServers = { a: { command: 'changed' } };
    };
    const r = await client.call('set_mcp_server', { name: 'a', command: 'b' });
    assert.equal(r.isError, true);
    assert.match(text(r), /changed while the user was being asked/);
    assert.deepEqual(port.settings.user.mcpServers, { a: { command: 'changed' } });

    // Another entry changing meanwhile is kept: only the target is replaced.
    port.duringConfirm = () => {
      port.settings.user.harnesses = [{ id: 'other', command: 'o' }];
    };
    const h = await client.call('set_harness', { id: 'mine', command: 'm' });
    assert.equal(parsed(h)['ok'], true, text(h));
    assert.deepEqual(port.settings.user.harnesses, [
      { id: 'other', command: 'o' },
      { id: 'mine', command: 'm' },
    ]);
  });

  test('review P2: concurrent writes from two sessions both land', async () => {
    const [a, b] = await Promise.all([
      client.call('set_mcp_server', { name: 'a', command: 'a' }),
      client.call('set_mcp_server', { name: 'b', command: 'b' }),
    ]);
    assert.equal(parsed(a)['ok'], true, text(a));
    assert.equal(parsed(b)['ok'], true, text(b));
    assert.deepEqual(port.settings.user.mcpServers, { a: { command: 'a' }, b: { command: 'b' } });
  });

  test('review P3: secrets the user already has do not block other edits', async () => {
    port.settings.user.mcpServers = {
      s: { command: 'srv', env: { API_KEY: 'sk-live-1234567890abcdef' } },
    };
    const r = await client.call('set_mcp_server', { name: 's', args: ['--verbose'] });
    assert.equal(parsed(r)['ok'], true, text(r));
    port.settings.user.harnesses = [{ id: 'h', command: 'h', env: { TOKEN: 'abc123def456' } }];
    const h = await client.call('set_harness', { id: 'h', displayName: 'H' });
    assert.equal(parsed(h)['ok'], true, text(h));
    const bad = await client.call('set_harness', { id: 'h', env: { NEW_TOKEN: 'zzz123def456' } });
    assert.equal(bad.isError, true, 'a new secret is still refused');
  });

  test('review P3: a user harness hidden by a workspace list is still found', async () => {
    port.settings.user.harnesses = [{ id: 'mine', command: 'm' }];
    port.settings.workspace.harnesses = [];
    const r = await client.call('set_harness', { id: 'mine', displayName: 'Mine' });
    assert.equal(parsed(r)['ok'], true, text(r));
    assert.equal(port.confirms[0]?.action, 'Change Harness');
    const p = await client.call('set_start_preset', { harnessId: 'mine', id: 'fast' });
    assert.equal(parsed(p)['ok'], true, text(p));
  });

  test('review P0: the preset dialog shows everything saved: reconnect behavior, full _meta', async () => {
    const long = 'x'.repeat(5000);
    const r = await client.call('set_start_preset', {
      harnessId: 'claude-acp',
      id: 'rc',
      startupCommands: ['/clear', { text: '/remote-control', rerunOnReconnect: true }],
      meta: {
        claudeCode: {
          options: { env: { NODE_OPTIONS: '--require /tmp/x.js' }, headers: { 'X-A': 'b' } },
        },
        note: long,
      },
    });
    assert.equal(parsed(r)['ok'], true, text(r));
    const detail = port.confirms[0]?.detail ?? '';
    assert.match(detail, /1\. \/clear \(sent once, when the session starts\)/);
    assert.match(detail, /2\. \/remote-control \(sent again after every reconnect\)/);
    assert.match(
      detail,
      /"NODE_OPTIONS": "--require \/tmp\/x\.js"/,
      'env inside _meta is not masked',
    );
    assert.match(detail, /"X-A": "b"/, 'headers inside _meta are not masked');
    assert.ok(detail.includes(long), '_meta is not cut off');
    assert.doesNotMatch(detail, /truncated|«redacted»/);
  });

  test('review P0: only unchanged secrets from the settings are masked in the preset dialog', async () => {
    port.settings.user.harnesses = [
      {
        id: 'claude-acp',
        presets: [
          {
            id: 'p',
            label: 'P',
            meta: { apiKey: 'user-typed-secret' },
            configOptions: { model: 'a' },
          },
        ],
      },
    ];
    const r = await client.call('set_start_preset', {
      harnessId: 'claude-acp',
      id: 'p',
      configOptions: { model: 'b' },
    });
    assert.equal(parsed(r)['ok'], true, text(r));
    const detail = port.confirms[0]?.detail ?? '';
    assert.match(detail, /"apiKey": "«redacted»"/);
    assert.doesNotMatch(detail, /user-typed-secret/);
    assert.match(detail, /model = b/);
  });

  test('review P0: replacing a secret the user typed with another literal is refused', async () => {
    port.settings.user.mcpServers = {
      s: {
        command: 'srv',
        args: ['--api-key', 'old-literal-1'],
        env: { API_KEY: 'old-literal-2' },
      },
      w: {
        type: 'http',
        url: 'https://x.test/?token=old3',
        headers: { Authorization: 'Bearer old4' },
      },
    };
    port.settings.user.harnesses = [
      {
        id: 'h',
        command: 'h',
        env: { TOKEN: 'old-literal-5' },
        presets: [{ id: 'p', meta: { apiKey: 'old-literal-6' }, startupCommands: ['token=old7'] }],
      },
    ];
    const refused: [string, Record<string, unknown>][] = [
      ['set_mcp_server', { name: 's', env: { API_KEY: 'new-literal' } }],
      ['set_mcp_server', { name: 's', args: ['--api-key', 'new-literal'] }],
      ['set_mcp_server', { name: 'w', url: 'https://x.test/?token=new' }],
      ['set_mcp_server', { name: 'w', headers: { Authorization: 'Bearer new' } }],
      ['set_harness', { id: 'h', env: { TOKEN: 'new-literal' } }],
      ['set_start_preset', { harnessId: 'h', id: 'p', meta: { apiKey: 'new-literal' } }],
      ['set_start_preset', { harnessId: 'h', id: 'p', startupCommands: ['token=new'] }],
    ];
    for (const [tool, args] of refused) {
      const r = await client.call(tool, args);
      assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)}: ${text(r)}`);
    }
    assert.equal(port.confirms.length, 0);
    assert.equal(port.writes, 0);
  });

  test('a preset with a template the user wrote can still be changed; new templates are refused (#168)', async () => {
    const preset = {
      id: 'p',
      label: 'P',
      configOptions: { model: '${env:MODEL}' },
      meta: { headers: { token: 'Bearer ${env:TOKEN}' } },
      startupCommands: ['/login ${env:TOKEN}'],
    };
    port.settings.user.harnesses = [{ id: 'claude-acp', presets: [preset] }];
    const r = await client.call('set_start_preset', {
      harnessId: 'claude-acp',
      id: 'p',
      label: 'Renamed',
    });
    assert.equal(r.isError ?? false, false, text(r));
    assert.equal(parsed(r)['ok'], true, text(r));
    const saved = [{ id: 'claude-acp', presets: [{ ...preset, label: 'Renamed' }] }];
    assert.deepEqual(port.settings.user.harnesses, saved);

    const refused: [Record<string, unknown>, RegExp][] = [
      [{ startupCommands: ['/other ${env:TOKEN}'] }, /presets do not expand/],
      [{ configOptions: { model: '${env:OTHER}' } }, /presets do not expand/],
      // Invalid parts still refuse the call.
      [{ startupCommands: ['/login ${env:TOKEN}', ' '] }, /startupCommands\[1\]: expected/],
    ];
    for (const [change, reason] of refused) {
      const bad = await client.call('set_start_preset', {
        harnessId: 'claude-acp',
        id: 'p',
        ...change,
      });
      assert.equal(bad.isError, true, text(bad));
      assert.match(text(bad), reason);
    }
    assert.equal(port.confirms.length, 1);
    assert.deepEqual(port.settings.user.harnesses, saved);
  });

  test('review P1: dialogs say which scope applies when both have the name', async () => {
    port.settings.user.mcpServers = { a: { command: 'u', args: ['--u'], env: { U: '1' } } };
    await client.call('set_mcp_server', { name: 'a', command: 'w', scope: 'workspace' });
    const set = port.confirms[0]?.detail ?? '';
    assert.match(
      set,
      /replaces the User settings entry "a" as a whole; none of its values carry over/,
    );
    assert.doesNotMatch(
      set.split('Note:')[0]!,
      /--u|U = 1/,
      'the preview is the workspace entry only',
    );

    await client.call('remove_mcp_server', { name: 'a', scope: 'workspace' });
    assert.match(
      port.confirms[1]?.detail ?? '',
      /the User settings entry "a" applies again:\n.*\nCommand: u --u/,
    );

    port.settings.workspace.mcpServers = { a: { command: 'w' } };
    await client.call('set_mcp_server', { name: 'a', command: 'v' });
    assert.match(
      port.confirms[2]?.detail ?? '',
      /in this workspace, the Workspace settings entry "a" replaces this one as a whole/,
    );
  });

  test('review P1: an existing server keeps its transport unless type changes it', async () => {
    port.settings.user.mcpServers = {
      events: { type: 'sse', url: 'https://old.test/sse', headers: { 'X-Team': 'a' } },
      local: { command: 'srv' },
    };
    const r = await client.call('set_mcp_server', { name: 'events', url: 'https://new.test/sse' });
    assert.equal(parsed(r)['ok'], true, text(r));
    assert.deepEqual((port.settings.user.mcpServers as Record<string, unknown>)['events'], {
      type: 'sse',
      url: 'https://new.test/sse',
      headers: { 'X-Team': 'a' },
    });
    assert.match(port.confirms[0]?.detail ?? '', /^Type: sse$/m);

    // Fields of the other transport without `type` are refused, not guessed.
    const mixed = await client.call('set_mcp_server', { name: 'local', url: 'https://x.test' });
    assert.equal(mixed.isError, true);
    assert.match(text(mixed), /is a stdio server; give "type"/);
    const cmd = await client.call('set_mcp_server', { name: 'events', command: 'srv' });
    assert.equal(cmd.isError, true);

    // An explicit type does change it; a new server is still inferred from its fields.
    const http = await client.call('set_mcp_server', { name: 'events', type: 'http' });
    assert.equal(parsed(http)['ok'], true, text(http));
    // http and sse share url and headers: they carry over.
    assert.deepEqual((port.settings.user.mcpServers as Record<string, unknown>)['events'], {
      type: 'http',
      url: 'https://new.test/sse',
      headers: { 'X-Team': 'a' },
    });
    await client.call('set_mcp_server', { name: 'fresh', url: 'https://f.test' });
    assert.deepEqual((port.settings.user.mcpServers as Record<string, unknown>)['fresh'], {
      type: 'http',
      url: 'https://f.test',
    });
  });

  test('review P1: a preset with a ${env:…} template is refused, not saved unexpanded', async () => {
    for (const args of [
      { meta: { auth: { token: '${env:GH_TOKEN}' } } },
      { configOptions: { model: '${env:MODEL}' } },
      { startupCommands: ['/login ${env:TOKEN}'] },
    ]) {
      const r = await client.call('set_start_preset', {
        harnessId: 'claude-acp',
        id: 'p',
        ...args,
      });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(text(r), /presets do not expand/);
    }
    assert.equal(port.confirms.length, 0);
    assert.equal(port.writes, 0);
  });

  test('review P2: duplicate harness or preset ids are refused, never half-edited', async () => {
    port.settings.user.harnesses = [
      { id: 'dup', command: 'first' },
      { id: ' dup ', command: 'second' },
      {
        id: 'one',
        command: 'o',
        presets: [
          { id: 'p', label: 'A' },
          { id: 'p', label: 'B' },
        ],
      },
    ];
    const before = JSON.stringify(port.settings.user.harnesses);
    const calls: [string, Record<string, unknown>, RegExp][] = [
      ['set_harness', { id: 'dup', displayName: 'X' }, /2 entries for the harness "dup"/],
      ['remove_harness', { id: 'dup' }, /2 entries for the harness "dup"/],
      ['set_start_preset', { harnessId: 'dup', id: 'q' }, /2 entries for the harness "dup"/],
      ['remove_start_preset', { harnessId: 'dup', presetId: 'q' }, /2 entries/],
      ['set_start_preset', { harnessId: 'one', id: 'p', label: 'C' }, /2 presets with the id "p"/],
      ['remove_start_preset', { harnessId: 'one', presetId: 'p' }, /2 presets with the id "p"/],
    ];
    for (const [tool, args, error] of calls) {
      const r = await client.call(tool, args);
      assert.equal(r.isError, true, `${tool}: ${text(r)}`);
      assert.match(text(r), error);
    }
    assert.equal(port.confirms.length, 0);
    assert.equal(JSON.stringify(port.settings.user.harnesses), before);

    // A duplicate that appears while the dialog is open is caught before writing.
    port.settings.user.harnesses = [{ id: 'solo', command: 's' }];
    port.duringConfirm = () => {
      port.settings.user.harnesses = [
        { id: 'solo', command: 's' },
        { id: 'solo', command: 't' },
      ];
    };
    const late = await client.call('set_harness', { id: 'solo', displayName: 'S' });
    assert.equal(late.isError, true);
    assert.match(text(late), /2 entries for the harness "solo"/);
    assert.equal(port.writes, 0);
  });
});
