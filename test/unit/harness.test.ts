/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureBinaryInstalled, resolveInside, sha256Hex } from '../../src/harness/binaryInstaller';
import { BUILTIN_HARNESSES } from '../../src/harness/builtins';
import { detectLocalCommands, findExecutable, probeCommand } from '../../src/harness/localCli';
import { registryCatalog } from '../../src/harness/harnessCatalog';
import {
  parseRegistryDocument,
  REGISTRY_MAX_AGE_MS,
  RegistryCache,
  RegistryLoadGate,
  waitWithTimeout,
  type FetchLike,
} from '../../src/harness/registryCache';
import {
  buildHarnessDefinitions,
  describeLaunch,
  expandLaunch,
  expandTemplate,
  needsLocalCliDetection,
  needsRegistryLoad,
  platformKey,
  resolveRegistryLaunch,
  withLaunchVariant,
} from '../../src/harness/resolve';
import { type RegistryDocument } from '../../src/harness/types';

/** Shape copied from the live registry (2026-12-08), trimmed. */
const REGISTRY: RegistryDocument = {
  version: '1.0.0',
  agents: [
    {
      id: 'claude-acp',
      name: 'Claude Agent',
      version: '0.115.1',
      distribution: {
        binary: {
          'darwin-aarch64': {
            archive: 'https://example.invalid/claude-agent-acp-darwin-arm64.zip',
            cmd: './claude-agent-acp',
            sha256: 'abc',
          },
        },
        npx: { package: '@agentclientprotocol/claude-agent-acp@0.115.1' },
      },
    },
    {
      id: 'codex-acp',
      name: 'Codex',
      version: '2.13.0',
      distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.13.0' } },
    },
    {
      id: 'antigravity-acp',
      name: 'Google Antigravity',
      version: '1.5.2',
      distribution: {
        binary: {
          'darwin-aarch64': {
            archive: 'https://example.invalid/agy-acp-server-1.5.2-darwin-arm64.zip',
            cmd: './agy_acp_server.par',
            sha256: 'def',
          },
          'linux-x86_64': {
            archive: 'https://example.invalid/agy-acp-server-1.5.2-linux-x86_64.zip',
            cmd: './agy_acp_server.par',
            args: ['--uid='],
          },
        },
      },
    },
  ],
};

suite('harness resolution', () => {
  test('platformKey maps Node platform/arch to registry keys', () => {
    assert.equal(platformKey('darwin', 'arm64'), 'darwin-aarch64');
    assert.equal(platformKey('linux', 'x64'), 'linux-x86_64');
    assert.equal(platformKey('win32', 'x64'), 'windows-x86_64');
    assert.equal(platformKey('aix', 'ppc64'), undefined);
  });

  test('npx is preferred, then binary, then uvx; unknown kinds are reported', () => {
    const npx = resolveRegistryLaunch(
      {
        id: 'n',
        name: 'N',
        distribution: { npx: { package: 'some-agent@1.0.0', args: ['--acp'] } },
      },
      'darwin-aarch64',
    );
    assert.equal(npx.kind, 'npx');
    assert.deepEqual(npx.launch?.args, ['--yes', 'some-agent@1.0.0', '--acp']);
    assert.equal(
      resolveRegistryLaunch(REGISTRY.agents[0]!, 'darwin-aarch64').kind,
      'npx',
      'npx wins over binary',
    );

    const binOnly = resolveRegistryLaunch(
      { id: 'b', name: 'B', distribution: { binary: REGISTRY.agents[0]!.distribution!.binary! } },
      'darwin-aarch64',
    );
    assert.equal(binOnly.kind, 'binary');
    assert.equal(binOnly.install?.cmd, './claude-agent-acp');

    const wrongPlatform = resolveRegistryLaunch(
      { id: 'b', name: 'B', distribution: { binary: REGISTRY.agents[0]!.distribution!.binary! } },
      'linux-x86_64',
    );
    assert.match(wrongPlatform.error!, /no B binary/i);

    const uvx = resolveRegistryLaunch(
      { id: 'u', name: 'U', distribution: { uvx: { package: 'u==1', args: ['-x'] } } },
      undefined,
    );
    assert.deepEqual(uvx.launch && [uvx.launch.command, ...uvx.launch.args], ['uvx', 'u==1', '-x']);

    const weird = resolveRegistryLaunch(
      { id: 'w', name: 'W', distribution: { docker: {} } },
      undefined,
    );
    assert.match(weird.error!, /Unsupported distribution kind\(s\) for W: docker/);
  });

  test('built-ins resolve from the registry under our own IDs', () => {
    const defs = buildHarnessDefinitions(REGISTRY, [], 'darwin-aarch64');
    assert.deepEqual(
      defs.map((d) => [d.id, d.source, d.registry?.agentId]),
      [
        ['claude-agent', 'registry', 'claude-acp'],
        ['codex', 'registry', 'codex-acp'],
        ['antigravity', 'registry', 'antigravity-acp'],
      ],
    );
    assert.equal(defs[0]!.launch?.command, 'npx');
    assert.deepEqual(
      defs[0]!.launch.env,
      { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' },
      'Claude Agent opts into the todo/task tools (#53)',
    );
    assert.equal(defs[1]!.launch?.env, undefined, 'no default env for Codex');
    assert.equal(
      defs[2]!.launch,
      undefined,
      'Antigravity is binary-only: installed on first launch',
    );
    assert.equal(defs[2]!.install?.cmd, './agy_acp_server.par');
    const linux = buildHarnessDefinitions(REGISTRY, [], 'linux-x86_64');
    assert.deepEqual(linux[2]!.install?.args, ['--uid='], 'per-platform args are kept');
    const windows = buildHarnessDefinitions(REGISTRY, [], 'windows-x86_64');
    assert.match(windows[2]!.launchError!, /no Google Antigravity binary/i);
  });

  test('settings override built-ins and add custom harnesses', () => {
    const defs = buildHarnessDefinitions(
      REGISTRY,
      [
        { id: 'codex', command: '/usr/local/bin/codex-acp', args: ['--x'], env: { A: '1' } },
        { id: 'claude-agent', env: { ANTHROPIC_API_KEY: '${env:MY_KEY}' } },
        { id: 'antigravity', args: ['--verbose'], env: { GEMINI_HOME: '${userHome}/.gemini' } },
        {
          id: 'goose-ollama',
          displayName: 'Goose (Ollama)',
          command: 'goose',
          args: ['acp'],
          modelProvider: { kind: 'ollama', model: 'qwen' },
        },
        { id: 'broken' },
      ],
      'darwin-aarch64',
    );
    const byId = new Map(defs.map((d) => [d.id, d]));
    assert.equal(byId.get('codex')!.source, 'settings');
    assert.deepEqual(byId.get('codex')!.launch, {
      command: '/usr/local/bin/codex-acp',
      args: ['--x'],
      env: { A: '1' },
      cwdPolicy: 'session',
    });
    assert.equal(
      byId.get('claude-agent')!.launch?.command,
      'npx',
      'partial override keeps the registry command',
    );
    assert.deepEqual(byId.get('claude-agent')!.launch?.env, {
      CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
      ANTHROPIC_API_KEY: '${env:MY_KEY}',
    });
    assert.deepEqual(
      byId.get('antigravity')!.install?.args,
      ['--verbose'],
      'partial override of a binary install',
    );
    assert.deepEqual(byId.get('antigravity')!.install?.env, { GEMINI_HOME: '${userHome}/.gemini' });
    assert.equal(byId.get('goose-ollama')!.source, 'custom');
    assert.deepEqual(
      byId.get('goose-ollama')!.modelProvider,
      { kind: 'ollama', model: 'qwen' },
      'passed through untouched',
    );
    assert.match(byId.get('broken')!.launchError!, /no command/);
  });

  test('without a registry, built-ins carry a launch error until configured', () => {
    const defs = buildHarnessDefinitions(
      undefined,
      [{ id: 'claude-agent', command: 'claude-agent-acp' }],
      undefined,
    );
    assert.equal(defs[0]!.launch?.command, 'claude-agent-acp');
    assert.deepEqual(
      defs[0]!.launch.env,
      { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' },
      'a settings command keeps the built-in default env',
    );
    assert.match(defs[1]!.launchError!, /Registry is not available/);
  });

  test('needsRegistryLoad and needsLocalCliDetection identify harnesses waiting on startup load (#182)', () => {
    const beforeLoad = buildHarnessDefinitions(
      undefined,
      [
        { id: 'claude-agent', command: '/usr/local/bin/claude' },
        { id: 'codex', env: { EXTRA: '1' } },
        { id: 'opencode', registryId: 'opencode' },
        { id: 'opencode-cmd', registryId: 'opencode', command: '/opt/opencode' },
        { id: 'custom-ok', command: '/opt/custom' },
        { id: 'custom-broken' },
      ],
      'darwin-aarch64',
    );
    const byId = new Map(beforeLoad.map((d) => [d.id, d]));

    assert.equal(needsRegistryLoad(byId.get('claude-agent')!), false, 'settings command override');
    assert.equal(needsLocalCliDetection(byId.get('claude-agent')!), false);
    assert.equal(
      needsRegistryLoad(byId.get('codex')!),
      true,
      'partial override still needs registry',
    );
    assert.equal(needsLocalCliDetection(byId.get('codex')!), false);
    assert.equal(needsRegistryLoad(byId.get('opencode')!), true, 'registryId harness');
    assert.equal(needsRegistryLoad(byId.get('opencode-cmd')!), false, 'registryId + command');
    assert.equal(needsRegistryLoad(byId.get('custom-ok')!), false, 'custom command');
    assert.equal(needsRegistryLoad(byId.get('custom-broken')!), false, 'broken custom harness');

    // Built-in with localCli (antigravity): needs local detection unless explicitly requesting registry variant.
    const agyBefore = byId.get('antigravity')!;
    assert.equal(needsLocalCliDetection(agyBefore, undefined), true);
    assert.equal(needsLocalCliDetection(agyBefore, 'local'), true);
    assert.equal(needsLocalCliDetection(agyBefore, 'registry'), false);
    assert.equal(needsRegistryLoad(withLaunchVariant(agyBefore, undefined)), true);

    // Once local CLI is detected, local/default launches no longer need the registry, but `'registry'` still does.
    const agyLocal = buildHarnessDefinitions(undefined, [], 'darwin-aarch64', undefined, {
      antigravity: '/bin/agy',
    }).find((d) => d.id === 'antigravity')!;
    assert.equal(needsRegistryLoad(withLaunchVariant(agyLocal, undefined)), false);
    assert.equal(needsRegistryLoad(withLaunchVariant(agyLocal, 'local')), false);
    assert.equal(needsRegistryLoad(withLaunchVariant(agyLocal, 'registry')), true);

    // Once the registry is loaded, built-ins resolve and no longer need a registry wait.
    const loaded = buildHarnessDefinitions(REGISTRY, [], 'darwin-aarch64');
    assert.equal(needsRegistryLoad(loaded[0]!), false);
    assert.equal(needsRegistryLoad(loaded[2]!), false, 'binary install counts as resolved');
  });

  test('a registryId entry launches that ACP Registry agent, with overrides (#160)', () => {
    const registry: RegistryDocument = {
      agents: [
        ...REGISTRY.agents,
        {
          id: 'opencode',
          name: 'OpenCode',
          version: '1.2.3',
          description: 'Open source coding agent',
          icon: 'https://example.invalid/opencode.svg',
          distribution: {
            binary: {
              'darwin-aarch64': {
                archive: 'https://example.invalid/oc.zip',
                cmd: './opencode',
                args: ['acp'],
              },
            },
          },
        },
        {
          id: 'gemini',
          name: 'Gemini CLI',
          distribution: { npx: { package: '@google/gemini-cli@1', args: ['--acp'] } },
        },
      ],
    };
    const warnings: string[] = [];
    const defs = buildHarnessDefinitions(
      registry,
      [
        { id: 'opencode', registryId: 'opencode', cwdPolicy: 'home' },
        {
          id: 'gem',
          registryId: ' gemini ',
          displayName: 'Gemini',
          args: ['--acp', '--yolo'],
          env: { GEMINI_API_KEY: '${env:GEMINI_API_KEY}' },
          presets: [{ id: 'p', label: 'P', configOptions: {} }],
        },
        { id: 'gone', registryId: 'no-such-agent' },
        {
          id: 'own',
          registryId: 'gemini',
          command: '/usr/local/bin/gemini',
          args: ['--experimental-acp'],
        },
        { id: 'plain' },
        { id: 'odd', registryId: 42, command: 'odd-acp' },
      ],
      'darwin-aarch64',
      (m) => warnings.push(m),
    );
    const byId = new Map(defs.map((d) => [d.id, d]));
    const oc = byId.get('opencode')!;
    assert.equal(oc.source, 'settings', 'cwdPolicy is a partial override');
    assert.equal(oc.displayName, 'OpenCode', 'the registry name');
    assert.equal(oc.builtin, undefined);
    assert.equal(oc.install?.cmd, './opencode', 'a registry binary, installed on first use');
    assert.deepEqual(oc.install.args, ['acp']);
    assert.equal(
      oc.install.cwdPolicy,
      'home',
      'the working folder reaches the binary (#160 review)',
    );
    assert.equal(
      oc.registry?.iconUrl,
      'https://example.invalid/opencode.svg',
      'the chat tab uses it',
    );
    assert.equal(oc.registry.version, '1.2.3');
    assert.equal(oc.registry.distributionKind, 'binary');

    const gem = byId.get('gem')!;
    assert.equal(gem.displayName, 'Gemini', 'the settings name wins');
    assert.equal(gem.source, 'settings', 'a partial override, as for a built-in');
    assert.deepEqual(
      gem.launch?.args,
      ['--yes', '@google/gemini-cli@1', '--acp', '--yolo'],
      'args replace the agent args; the npx package stays (#160 review)',
    );
    assert.deepEqual(gem.launch.env, { GEMINI_API_KEY: '${env:GEMINI_API_KEY}' });
    assert.equal(gem.registry?.agentId, 'gemini', 'the id is trimmed');
    assert.deepEqual(
      gem.startPresets?.map((p) => p.id),
      ['p'],
    );

    const gone = byId.get('gone')!;
    assert.equal(gone.launch, undefined);
    assert.match(gone.launchError!, /"no-such-agent" is not listed in the ACP Registry/);

    const own = byId.get('own')!;
    assert.deepEqual(
      [own.launch?.command, ...(own.launch?.args ?? [])],
      ['/usr/local/bin/gemini', '--experimental-acp'],
    );
    assert.equal(own.source, 'settings');

    assert.match(
      byId.get('plain')!.launchError!,
      /no command/,
      'no registryId: a custom harness, as before',
    );
    assert.equal(byId.get('odd')!.source, 'custom');
    assert.deepEqual(warnings, [
      'sunbeam.harnesses["odd"].registryId: expected an ACP Registry agent id; ignored.',
    ]);

    const offline = buildHarnessDefinitions(
      undefined,
      [{ id: 'opencode', registryId: 'opencode' }],
      undefined,
    );
    assert.match(offline.at(-1)!.launchError!, /Registry is not available/);
  });

  test('a registry agent without a build for this platform has a launch error, not an exception (#160)', () => {
    const registry: RegistryDocument = {
      agents: [
        {
          id: 'kiro',
          name: 'Kiro',
          distribution: {
            binary: { 'linux-x86_64': { archive: 'https://example.invalid/k.zip', cmd: './kiro' } },
          },
        },
      ],
    };
    const [def] = buildHarnessDefinitions(
      registry,
      [{ id: 'kiro', registryId: 'kiro' }],
      'windows-x86_64',
    ).slice(-1);
    assert.equal(def!.launch, undefined);
    assert.equal(def!.install, undefined);
    assert.equal(
      def!.launchError,
      'No Kiro binary is published for this platform (windows-x86_64).',
    );
  });

  test('"enabled": false disables built-in, registry and custom harnesses; other values are warned about (#160)', () => {
    const warnings: string[] = [];
    const defs = buildHarnessDefinitions(
      REGISTRY,
      [
        { id: 'codex', enabled: false },
        { id: 'claude-agent', enabled: true },
        { id: 'mine', command: 'mine-acp', enabled: false },
        { id: 'cx', registryId: 'codex-acp', enabled: false },
        { id: 'antigravity', enabled: 'no', registryId: 'x' },
      ],
      'darwin-aarch64',
      (m) => warnings.push(m),
    );
    const byId = new Map(defs.map((d) => [d.id, d]));
    assert.equal(byId.get('codex')!.disabled, true);
    assert.equal(
      byId.get('codex')!.launch?.command,
      'npx',
      'still launchable: its sessions reconnect',
    );
    assert.equal(byId.get('codex')!.builtin, true);
    assert.equal(byId.get('claude-agent')!.disabled, undefined);
    assert.equal(byId.get('mine')!.disabled, true);
    assert.equal(byId.get('cx')!.disabled, true);
    assert.equal(byId.get('antigravity')!.disabled, undefined);
    assert.deepEqual(warnings, [
      'sunbeam.harnesses["antigravity"].registryId: ignored on a built-in harness.',
      'sunbeam.harnesses["antigravity"].enabled: expected true or false; ignored.',
    ]);
  });

  test('settings env overrides the built-in default env (#53)', () => {
    const defs = buildHarnessDefinitions(
      REGISTRY,
      [{ id: 'claude-agent', env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' } }],
      'darwin-aarch64',
    );
    assert.deepEqual(defs[0]!.launch?.env, { CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' });
  });

  test('a detected local agy replaces the Antigravity registry binary (#150)', () => {
    const local = { antigravity: '/home/u/.local/bin/agy' };
    const defs = buildHarnessDefinitions(REGISTRY, [], 'darwin-aarch64', undefined, local);
    const agy = defs.find((d) => d.id === 'antigravity')!;
    assert.equal(agy.source, 'local');
    assert.deepEqual(agy.launch, {
      command: '/home/u/.local/bin/agy',
      args: ['acp'],
      env: undefined,
      cwdPolicy: 'session',
    });
    assert.equal(agy.install, undefined, 'no registry binary download');
    assert.equal(agy.registry?.agentId, 'antigravity-acp', 'registry metadata (icon) is kept');
    assert.equal(agy.registry.distributionKind, undefined);
    assert.equal(describeLaunch(agy), '/home/u/.local/bin/agy acp');
    assert.equal(defs[0]!.source, 'registry', 'harnesses without a local CLI are untouched');
    assert.deepEqual(
      agy.probeLeftovers,
      [
        '.gemini/antigravity-cli/conversations/{sessionId}.db',
        '.gemini/antigravity-cli/conversations/{sessionId}.db-wal',
        '.gemini/antigravity-cli/conversations/{sessionId}.db-shm',
      ],
      "the local CLI's probe leftovers (#213)",
    );
    const registryAgy = buildHarnessDefinitions(REGISTRY, [], 'darwin-aarch64').find(
      (d) => d.id === 'antigravity',
    );
    assert.equal(registryAgy?.probeLeftovers, undefined, 'only for the local CLI');

    const windows = buildHarnessDefinitions(REGISTRY, [], 'windows-x86_64', undefined, local);
    assert.equal(windows[2]!.launchError, undefined, 'local CLI works where no binary exists');
    const offline = buildHarnessDefinitions(undefined, [], undefined, undefined, local);
    assert.equal(offline[2]!.launch?.command, '/home/u/.local/bin/agy', 'and without a registry');
    assert.equal(offline[2]!.launchError, undefined);
  });

  test('settings: a command beats the local CLI; partial args append after `acp` (#150)', () => {
    const local = { antigravity: '/bin/agy' };
    const command = buildHarnessDefinitions(
      REGISTRY,
      [{ id: 'antigravity', command: '/opt/agy-acp', args: ['--x'] }],
      'darwin-aarch64',
      undefined,
      local,
    );
    assert.equal(command[2]!.source, 'settings');
    assert.deepEqual(
      [command[2]!.launch?.command, ...command[2]!.launch!.args],
      ['/opt/agy-acp', '--x'],
    );

    const partial = buildHarnessDefinitions(
      REGISTRY,
      [{ id: 'antigravity', args: ['--sandbox'], env: { A: '1' } }],
      'darwin-aarch64',
      undefined,
      local,
    );
    assert.deepEqual(partial[2]!.launch?.args, ['acp', '--sandbox']);
    assert.deepEqual(partial[2]!.launch.env, { A: '1' });
    assert.equal(partial[2]!.install, undefined);
  });

  test('the registry launch stays as a fallback for the sessions it created (#150)', () => {
    const registryOnly = buildHarnessDefinitions(REGISTRY, [], 'darwin-aarch64');
    assert.equal(registryOnly[2]!.launchVariant, 'registry');
    assert.equal(registryOnly[0]!.launchVariant, undefined, 'only harnesses with a local CLI');
    assert.equal(
      withLaunchVariant(registryOnly[2]!, 'local'),
      registryOnly[2],
      'no agy: unchanged',
    );

    const local = buildHarnessDefinitions(REGISTRY, [], 'darwin-aarch64', undefined, {
      antigravity: '/bin/agy',
    })[2]!;
    assert.equal(local.launchVariant, 'local');
    assert.equal(withLaunchVariant(local, undefined), local);
    assert.equal(withLaunchVariant(local, 'local'), local);
    const registry = withLaunchVariant(local, 'registry');
    assert.equal(registry.launchVariant, 'registry');
    assert.equal(registry.source, 'registry');
    assert.equal(registry.launch, undefined);
    assert.equal(registry.install?.cmd, './agy_acp_server.par');
    assert.equal(registry.registry?.agentId, 'antigravity-acp', 'install dir keyed by registry id');

    const partial = buildHarnessDefinitions(
      REGISTRY,
      [{ id: 'antigravity', args: ['--v'], env: { A: '1' } }],
      'darwin-aarch64',
      undefined,
      { antigravity: '/bin/agy' },
    )[2]!;
    assert.deepEqual(partial.launch?.args, ['acp', '--v']);
    const partialRegistry = withLaunchVariant(partial, 'registry');
    assert.deepEqual(partialRegistry.install?.args, ['--v'], 'registry args replace, as before');
    assert.deepEqual(partialRegistry.install.env, { A: '1' });

    const command = buildHarnessDefinitions(
      REGISTRY,
      [{ id: 'antigravity', command: '/opt/acp' }],
      'darwin-aarch64',
      undefined,
      { antigravity: '/bin/agy' },
    )[2]!;
    assert.equal(command.launchVariant, undefined);
    assert.equal(
      withLaunchVariant(command, 'registry').launch?.command,
      '/opt/acp',
      'a command wins',
    );
  });

  test('findExecutable searches PATH, then the extra dirs (#150)', async () => {
    const present = new Set(['/home/u/.local/bin/agy', '/usr/bin/agy', 'C:\\Tools\\agy.exe']);
    const isExecutable = (f: string): Promise<boolean> => Promise.resolve(present.has(f));
    const posix = { platform: 'darwin' as const, isExecutable };
    assert.equal(
      await findExecutable('agy', {
        ...posix,
        pathEnv: '/bin::/usr/bin',
        extraDirs: ['/home/u/.local/bin'],
      }),
      '/usr/bin/agy',
      'PATH first',
    );
    assert.equal(
      await findExecutable('agy', { ...posix, pathEnv: '/bin', extraDirs: ['/home/u/.local/bin'] }),
      '/home/u/.local/bin/agy',
      'then the installer default',
    );
    assert.equal(
      await findExecutable('agy', { ...posix, pathEnv: undefined, extraDirs: [] }),
      undefined,
    );
    assert.equal(
      await findExecutable('agy', {
        platform: 'darwin',
        isExecutable: (f) => Promise.resolve(f === 'bin/agy' || f === 'agy'),
        pathEnv: '.:bin',
        extraDirs: [],
      }),
      undefined,
      'relative PATH entries are never searched',
    );
    assert.equal(
      await findExecutable('agy', {
        platform: 'win32',
        isExecutable: (f) => Promise.resolve(f.endsWith('agy.exe')),
        pathEnv: '\\tools;C:tools;tools',
        extraDirs: [],
      }),
      undefined,
      'Windows: drive-relative and relative entries are never searched',
    );
    assert.equal(
      await findExecutable('agy', {
        platform: 'win32',
        isExecutable: (f) => Promise.resolve(f.endsWith('agy.exe')),
        pathEnv: '\\tools;\\\\server\\share\\bin',
        extraDirs: [],
      }),
      '\\\\server\\share\\bin\\agy.exe',
      'Windows: UNC paths are fully qualified',
    );
    assert.equal(
      await findExecutable('agy', {
        platform: 'win32',
        isExecutable,
        pathEnv: 'C:\\Windows;C:\\Tools',
        extraDirs: [],
      }),
      'C:\\Tools\\agy.exe',
      'Windows: `;` separator and `.exe`',
    );
  });

  test('probeCommand: exit 0 passes; failures, missing commands and hung CLIs fail by the deadline (#150)', async () => {
    const node = (code: string, timeoutMs?: number) =>
      probeCommand(process.execPath, ['-e', code], timeoutMs);
    assert.equal(await node('process.exit(0)'), true);
    assert.equal(await node('process.exit(2)'), false);
    assert.equal(await probeCommand(path.join(os.tmpdir(), 'no-such-agy-cli'), ['acp']), false);
    // Ignores SIGTERM and keeps running: the probe still settles at the deadline and kills it.
    const started = Date.now();
    assert.equal(
      await node("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);", 300),
      false,
    );
    assert.ok(Date.now() - started < 3000, 'settled at the deadline');
  });

  test('detectLocalCommands keeps only CLIs whose probe succeeds (#150)', async () => {
    const probed: string[][] = [];
    const opts = {
      pathEnv: '/usr/bin',
      userHome: '/home/u',
      platform: 'linux' as const,
      isExecutable: (f: string) => Promise.resolve(f === '/home/u/.local/bin/agy'),
    };
    assert.deepEqual(
      await detectLocalCommands(BUILTIN_HARNESSES, {
        ...opts,
        probe: (command, args) => {
          probed.push([command, ...args]);
          return Promise.resolve(true);
        },
      }),
      { antigravity: '/home/u/.local/bin/agy' },
    );
    assert.deepEqual(probed, [['/home/u/.local/bin/agy', 'acp', '--help']]);
    assert.deepEqual(
      await detectLocalCommands(BUILTIN_HARNESSES, {
        ...opts,
        probe: () => Promise.resolve(false),
      }),
      {},
      'an agy without `acp` falls back to the registry binary',
    );
  });

  test('templates expand env, home, workspace and cwd', () => {
    const vars = { userHome: '/home/u', workspaceFolder: '/ws', cwd: '/ws/sub', env: { KEY: 'v' } };
    assert.equal(
      expandTemplate(
        '${env:KEY}|${env:MISSING}|${userHome}|${workspaceFolder}|${cwd}|${other}',
        vars,
      ),
      'v||/home/u|/ws|/ws/sub|${other}',
    );
    assert.deepEqual(
      expandLaunch(
        {
          command: '${userHome}/bin/a',
          args: ['--dir=${cwd}'],
          env: { T: '${env:KEY}' },
          cwdPolicy: 'session',
        },
        vars,
      ),
      {
        command: '/home/u/bin/a',
        args: ['--dir=/ws/sub'],
        env: { T: 'v' },
        cwdPolicy: 'session',
      },
    );
  });

  test('describeLaunch never shows env values', () => {
    const text = describeLaunch({
      id: 'x',
      displayName: 'X',
      source: 'custom',
      launch: {
        command: 'agent',
        args: ['acp'],
        env: { API_KEY: 'secret-value' },
        cwdPolicy: 'session',
      },
    });
    assert.equal(text, 'agent acp [env: API_KEY]');
  });
});

function fakeFetch(body: string | (() => never), status = 200): FetchLike & { calls: number } {
  const fn = (() => {
    fn.calls++;
    if (typeof body === 'function') {
      try {
        body();
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
    return Promise.resolve({
      ok: status < 400,
      status,
      text: () => Promise.resolve(body as string),
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(body as string).buffer),
    });
  }) as unknown as FetchLike & { calls: number };
  fn.calls = 0;
  return fn;
}

suite('registry document (#160 review)', () => {
  test('records without a string id or name are left out and counted; malformed kinds dropped', () => {
    const doc = parseRegistryDocument(
      JSON.stringify({
        version: '1',
        agents: [
          { id: 'ok', name: 'OK', distribution: { npx: { package: 'ok@1', args: ['--acp'] } } },
          { id: 'no-name' },
          { id: 42, name: 'Number id' },
          { name: 'No id' },
          'junk',
          {
            id: 'mixed',
            name: 'Mixed',
            version: 3,
            distribution: {
              npx: { args: ['--x'] },
              binary: {
                'darwin-aarch64': { archive: 'https://x.invalid/a.zip', cmd: './a' },
                'linux-x86_64': { archive: 5 },
              },
              docker: { image: 'x' },
            },
          },
          { id: 'bad-dist', name: 'Bad', distribution: 'npx' },
        ],
      }),
    );
    assert.deepEqual(
      doc.agents.map((a) => a.id),
      ['ok', 'mixed', 'bad-dist'],
    );
    assert.equal(doc.skipped, 4);
    const mixed = doc.agents[1]!;
    assert.equal(mixed.version, undefined, 'a non-string version is dropped');
    assert.equal(mixed.distribution?.npx, undefined, 'npx without a package is dropped');
    assert.deepEqual(Object.keys(mixed.distribution?.binary ?? {}), ['darwin-aarch64']);
    assert.deepEqual(mixed.distribution?.['docker'], { image: 'x' }, 'unknown kinds are kept');
    assert.deepEqual(doc.agents[2]!.distribution, {});
    assert.equal(
      resolveRegistryLaunch(doc.agents[2]!, 'darwin-aarch64').error,
      'Bad has no distribution in the ACP Registry.',
    );
    // The catalog sorts these by name without throwing.
    assert.equal(registryCatalog(doc, 'darwin-aarch64', []).length, 3);
  });
});

suite('registry cache', () => {
  let dir: string;
  setup(async () => (dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-reg-'))));
  teardown(() => fs.rm(dir, { recursive: true, force: true }));

  test('fetches once, then serves from cache for a day', async () => {
    let now = 1_000_000;
    const fetch = fakeFetch(JSON.stringify(REGISTRY));
    const cache = new RegistryCache(dir, fetch, () => now);
    const first = await cache.get('https://r');
    assert.equal(first.fromCache, false);
    assert.equal(first.doc?.agents.length, 3);
    const second = await cache.get('https://r');
    assert.equal(second.fromCache, true);
    assert.equal(fetch.calls, 1);
    now += REGISTRY_MAX_AGE_MS + 1;
    await cache.get('https://r');
    assert.equal(fetch.calls, 2, 'refreshes when older than a day');
    await cache.get('https://r', { force: true });
    assert.equal(fetch.calls, 3);
  });

  test('works offline from the on-disk cache', async () => {
    await new RegistryCache(dir, fakeFetch(JSON.stringify(REGISTRY)), () => 0).get('https://r');
    const offline = new RegistryCache(
      dir,
      fakeFetch(() => {
        throw new Error('getaddrinfo ENOTFOUND');
      }),
      () => REGISTRY_MAX_AGE_MS * 5,
    );
    const result = await offline.get('https://r');
    assert.equal(result.doc?.agents[0]?.id, 'claude-acp');
    assert.equal(result.fromCache, true);
    assert.match(result.error!, /ENOTFOUND/);
  });

  test('a changed registry URL bypasses the cache; invalid JSON is an error', async () => {
    const cache = new RegistryCache(dir, fakeFetch('{"nope":1}'), () => 0);
    const result = await cache.get('https://other');
    assert.equal(result.doc, undefined);
    assert.match(result.error!, /no "agents" array/);
  });

  test('readCached serves stale matching cache without fetching and ignores mismatched URLs (#182)', async () => {
    await new RegistryCache(dir, fakeFetch(JSON.stringify(REGISTRY)), () => 0).get('https://r1');
    const fetch = fakeFetch(() => {
      throw new Error('offline');
    });
    const reader = new RegistryCache(dir, fetch, () => REGISTRY_MAX_AGE_MS * 10);

    const hit = await reader.readCached('https://r1');
    assert.ok(hit);
    assert.equal(hit.fromCache, true);
    assert.equal(hit.doc?.agents.length, 3);
    assert.equal(fetch.calls, 0, 'readCached never hits the network');

    // Different URL: ignored both by readCached and by get() error fallback.
    assert.equal(await reader.readCached('https://r2'), undefined);
    const failed = await reader.get('https://r2');
    assert.equal(failed.doc, undefined);
    assert.equal(failed.fromCache, false);
    assert.match(failed.error!, /offline/);

    // clearMemory forces a fresh read from disk.
    await fs.rm(path.join(dir, 'registry.json'));
    assert.ok(await reader.readCached('https://r1'), 'still in memory until cleared');
    reader.clearMemory();
    assert.equal(await reader.readCached('https://r1'), undefined, 're-read from disk after clear');
  });

  test('RegistryLoadGate: waits, bounds slow loads, advances on superseded loads, and clears on dispose (#182)', async () => {
    const gate = new RegistryLoadGate();

    // No active load: returns immediately.
    await gate.wait(5000, () => true);

    // Finishes early: resolves promptly and clears the long timeout (checked by openHandles).
    const done1 = gate.begin();
    let settled = false;
    const w1 = gate
      .wait(60_000, () => true)
      .then(() => {
        settled = true;
      });
    await Promise.resolve();
    assert.equal(settled, false);
    done1();
    await w1;
    assert.equal(settled, true);

    // Superseded load (e.g. URL changed mid-wait): waiter moves to the newer load within the same deadline;
    // finishing the older load does not release the waiter or clobber the newer load.
    const doneOld = gate.begin();
    let supersededSettled = false;
    const wSuperseded = gate
      .wait(60_000, () => true)
      .then(() => {
        supersededSettled = true;
      });
    const doneNew = gate.begin();
    doneOld();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(supersededSettled, false, 'still waiting on the superseding load');
    doneNew();
    await wSuperseded;
    assert.equal(supersededSettled, true);

    // Bounded wait: times out without cancelling the active load.
    const doneSlow = gate.begin();
    const t0 = Date.now();
    await gate.wait(60, () => true);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 45 && elapsed < 500, `bounded wait took ${elapsed}ms`);

    // clear() (e.g. dispose / test pin) releases waiters immediately.
    let cleared = false;
    const wClear = gate
      .wait(60_000, () => true)
      .then(() => {
        cleared = true;
      });
    gate.clear();
    await wClear;
    assert.equal(cleared, true);
    doneSlow();

    // waitWithTimeout <= 0 resolves immediately without arming a timer.
    await waitWithTimeout(new Promise<void>(() => undefined), 0);
  });
});

suite('binary installer', () => {
  let dir: string;
  setup(async () => (dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-bin-'))));
  teardown(() => fs.rm(dir, { recursive: true, force: true }));

  test('refuses commands that escape the install directory', () => {
    assert.throws(() => resolveInside('/x/y', '../../bin/sh'), /outside/);
    assert.equal(resolveInside('/x/y', './agent'), path.resolve('/x/y/agent'));
  });

  test('verifies the sha256 checksum', async () => {
    const fetch = fakeFetch('not the archive');
    await assert.rejects(
      ensureBinaryInstalled(
        dir,
        'a',
        '1',
        { archiveUrl: 'https://e/a.tar.gz', sha256: 'deadbeef', cmd: './a', args: [] },
        fetch,
      ),
      /Checksum mismatch/,
    );
  });

  test('downloads, extracts and marks installed (tar.gz)', async function () {
    if (process.platform === 'win32') this.skip();
    const src = path.join(dir, 'src');
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, 'agent'), '#!/bin/sh\necho hi\n');
    const { execFileSync } = await import('node:child_process');
    const archivePath = path.join(dir, 'agent.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', src, 'agent']);
    const bytes = await fs.readFile(archivePath);
    let calls = 0;
    const fetch: FetchLike = () => {
      calls++;
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(''),
        arrayBuffer: () =>
          Promise.resolve(
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          ),
      });
    };
    const install = {
      archiveUrl: 'https://e/agent.tar.gz',
      sha256: sha256Hex(bytes),
      cmd: './agent',
      args: ['acp'],
    };
    const storage = path.join(dir, 'storage');
    const spec = await ensureBinaryInstalled(storage, 'agent', '1.0', install, fetch);
    assert.equal(spec.command, path.join(storage, 'agents', 'agent', '1.0', 'agent'));
    assert.deepEqual(spec.args, ['acp']);
    await fs.access(spec.command);
    assert.equal(spec.cwdPolicy, 'session');
    const home = await ensureBinaryInstalled(
      storage,
      'agent',
      '1.0',
      { ...install, cwdPolicy: 'home' },
      fetch,
    );
    assert.equal(
      home.cwdPolicy,
      'home',
      'the launch keeps the working folder setting (#160 review)',
    );
    assert.equal(calls, 1, 'second call uses the installed copy');
  });
});
