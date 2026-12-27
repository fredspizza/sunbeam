/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { toV1McpServers } from '../../src/acp/protocol/v1';
import { toV2McpServers } from '../../src/acp/protocol/v2';
import { REDACTED } from '../../src/acp/redact';
import { type McpServerSpec } from '../../src/acp/types';
import { buildHarnessDefinitions } from '../../src/harness/resolve';
import { mcpInfoRows } from '../../src/views/infoPresentation';
import {
  expandMcpJsonVars,
  filterBySupport,
  layerManagedServers,
  layerMcpServerSettings,
  mcpServerChoices,
  mergeMcpServers,
  parseMcpServers,
  passesMcpJson,
  selectMcpServers,
  type McpSelection,
  type SkippedMcpServer,
} from '../../src/mcp/mcpServers';
import { describeApproval, McpJsonApprovals } from '../../src/mcp/mcpJsonApprovals';
import {
  mcpJsonHash,
  resolveMcpServers,
  type McpJsonApprovalRequest,
  type ResolveMcpDeps,
  type ResolveMcpInput,
} from '../../src/mcp/resolveMcpServers';
import { RecordPersistence, TranscriptCache } from '../../src/model/persistence';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { MemoryLogger, MemorySink, NodeFileAccess, ScriptedBroker } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const STDIO: McpServerSpec = {
  transport: 'stdio',
  name: 'fs',
  command: '/usr/bin/mcp-fs',
  args: ['--root', '/w'],
  env: { TOKEN: 'secret-1' },
};
const HTTP: McpServerSpec = {
  transport: 'http',
  name: 'gh',
  url: 'https://example.test/mcp',
  headers: { Authorization: 'Bearer secret-2' },
};
const SSE: McpServerSpec = {
  transport: 'sse',
  name: 'old',
  url: 'https://example.test/sse',
  headers: {},
};

suite('MCP servers (#66): parsing and merging', () => {
  test('type defaults from command/url; invalid entries are warned about and left out', () => {
    const warnings: string[] = [];
    const parsed = parseMcpServers(
      {
        a: { command: 'npx', args: ['x'] },
        b: { url: 'https://h/mcp', headers: { H: 'v' } },
        c: { type: 'sse', url: 'https://h/sse' },
        off: null,
        bad1: { type: 'ws', url: 'x' },
        bad2: { args: ['x'] },
        bad3: { command: 'x', env: { N: 1 } },
        bad4: 'nope',
        ' ': { command: 'x' },
      },
      'sunbeam.mcpServers',
      'settings',
      (m) => warnings.push(m),
    );
    assert.deepEqual([...parsed.keys()], ['a', 'b', 'c', 'off']);
    assert.deepEqual(parsed.get('a'), {
      transport: 'stdio',
      name: 'a',
      source: 'settings',
      inDefault: true,
      command: 'npx',
      args: ['x'],
      env: {},
    });
    assert.equal(parsed.get('b')?.transport, 'http');
    assert.equal(parsed.get('c')?.transport, 'sse');
    assert.equal(parsed.get('off'), null);
    assert.equal(warnings.length, 5);
    assert.match(warnings.join('\n'), /\["bad1"\]: unknown type "ws"/);
    assert.match(warnings.join('\n'), /\["bad3"\]\.env: expected an object of strings/);
  });

  test('later sources win by name; null removes', () => {
    const warn = () => undefined;
    const json = parseMcpServers(
      { a: { command: 'j' }, b: { command: 'j' } },
      'x',
      'mcp.json',
      warn,
    );
    const global = parseMcpServers(
      { b: { command: 'g' }, c: { command: 'g' } },
      'x',
      'settings',
      warn,
    );
    const harness = parseMcpServers({ c: null, d: { url: 'https://d' } }, 'x', 'harness', warn);
    const merged = mergeMcpServers(json, global, harness);
    assert.deepEqual(
      merged.map((e) => [e.name, e.source]),
      [
        ['a', 'mcp.json'],
        ['b', 'settings'],
        ['d', 'harness'],
      ],
    );
  });

  test('.mcp.json variables: ${VAR} and ${VAR:-default}', () => {
    const env = { A: 'x', EMPTY: '' };
    assert.equal(expandMcpJsonVars('${A}/${B:-def}/${EMPTY:-e}/${C}', env), 'x/def/e/');
    assert.equal(expandMcpJsonVars('${env:A}', env), '${env:A}', 'Sunbeam syntax untouched');
  });

  test('.mcp.json goes to every harness but Claude Agent unless readMcpJson says otherwise', () => {
    assert.equal(passesMcpJson('codex', undefined), true);
    assert.equal(passesMcpJson('claude-agent', undefined), false);
    assert.equal(passesMcpJson('claude-agent', true), true);
    assert.equal(passesMcpJson('codex', false), false);
  });

  test('harnesses[].mcpServers kept raw, readMcpJson a boolean or warned', () => {
    const warnings: string[] = [];
    const defs = buildHarnessDefinitions(
      undefined,
      [
        { id: 'codex', mcpServers: { a: { command: 'x' } }, readMcpJson: false },
        { id: 'antigravity', readMcpJson: 'yes' },
        { id: 'mine', command: 'm', mcpServers: { b: null } },
      ],
      'darwin-aarch64',
      (m) => warnings.push(m),
    );
    const byId = new Map(defs.map((d) => [d.id, d]));
    assert.deepEqual(byId.get('codex')?.mcpServers, { a: { command: 'x' } });
    assert.equal(byId.get('codex')?.readMcpJson, false);
    assert.equal(byId.get('antigravity')?.readMcpJson, undefined);
    assert.deepEqual(byId.get('mine')?.mcpServers, { b: null });
    assert.deepEqual(warnings, [
      'sunbeam.harnesses["antigravity"].readMcpJson: expected true or false; ignored.',
    ]);
  });
});

suite('MCP servers (#66): resolution', () => {
  function input(over: Partial<ResolveMcpInput> = {}): ResolveMcpInput {
    return {
      harnessId: 'codex',
      harnessServers: undefined,
      readMcpJson: undefined,
      globalServers: undefined,
      cwd: '/w',
      vars: {
        userHome: '/home/u',
        workspaceFolder: '/w',
        cwd: '/w',
        env: { PATH: '/bin:/usr/bin', TOKEN: 't' },
      },
      platform: 'linux',
      ...over,
    };
  }
  function deps(files: Record<string, string>, executables: string[] = [], approve = true) {
    const warnings: string[] = [];
    const notes: string[] = [];
    const asked: McpJsonApprovalRequest[] = [];
    const d: ResolveMcpDeps = {
      readFile: (f) => Promise.resolve(files[f]),
      isExecutable: (f) => Promise.resolve(executables.includes(f)),
      warn: (m) => warnings.push(m),
      note: (m) => notes.push(m),
      realpath: (f) => Promise.resolve(f.replace(/^\/link(?=\/|$)/, '/w')),
      approveMcpJson: (r) => {
        asked.push(r);
        return Promise.resolve(approve);
      },
    };
    return { d, warnings, notes, asked };
  }
  const MCP_JSON = JSON.stringify({
    mcpServers: { j: { command: 'tool', env: { K: '${TOKEN}' } } },
  });

  test('expands templates, makes commands absolute, reads .mcp.json for non-Claude harnesses', async () => {
    const { d } = deps({ '/w/.mcp.json': MCP_JSON }, ['/usr/bin/tool', '/bin/npx']);
    const r = await resolveMcpServers(
      input({
        globalServers: {
          g: { url: '${workspaceFolder}/x', headers: { Authorization: 'Bearer ${env:TOKEN}' } },
          rel: { command: './bin/srv', args: ['${cwd}'] },
        },
        harnessServers: { h: { command: 'npx', args: ['-y', 'pkg'] } },
      }),
      d,
    );
    assert.deepEqual(r.skipped, []);
    assert.deepEqual(r.servers, [
      { transport: 'stdio', name: 'j', command: '/usr/bin/tool', args: [], env: { K: 't' } },
      { transport: 'http', name: 'g', url: '/w/x', headers: { Authorization: 'Bearer t' } },
      { transport: 'stdio', name: 'rel', command: '/w/bin/srv', args: ['/w'], env: {} },
      { transport: 'stdio', name: 'h', command: '/bin/npx', args: ['-y', 'pkg'], env: {} },
    ]);
  });

  test('Claude Agent skips .mcp.json; a command not on PATH is skipped with a reason', async () => {
    const { d } = deps({ '/w/.mcp.json': MCP_JSON });
    const r = await resolveMcpServers(
      input({ harnessId: 'claude-agent', globalServers: { x: { command: 'missing' } } }),
      d,
    );
    assert.deepEqual(r.servers, []);
    assert.deepEqual(r.skipped, [{ name: 'x', reason: 'command "missing" not found on PATH' }]);
  });

  test('#159 review: a skipped command shows as configured, never with an ${env:…} value filled in', async () => {
    const { d } = deps({});
    const r = await resolveMcpServers(
      input({ globalServers: { x: { command: '${env:TOKEN}' } } }),
      d,
    );
    assert.deepEqual(r.skipped, [
      { name: 'x', reason: 'command "${env:TOKEN}" not found on PATH' },
    ]);
  });

  test('invalid .mcp.json is warned about, not thrown', async () => {
    const { d, warnings } = deps({ '/w/.mcp.json': '{nope' });
    const r = await resolveMcpServers(input(), d);
    assert.deepEqual(r.servers, []);
    assert.match(warnings[0] ?? '', /\.mcp\.json: not valid JSON/);
  });

  test('Windows: finds npx.cmd on Path', async () => {
    const { d } = deps({}, ['C:\\node\\npx.cmd']);
    const r = await resolveMcpServers(
      input({
        platform: 'win32',
        cwd: 'C:\\w',
        vars: { userHome: 'C:\\u', cwd: 'C:\\w', env: { Path: 'C:\\node' } },
        globalServers: { n: { command: 'npx' } },
      }),
      d,
    );
    assert.equal(r.servers[0]?.transport === 'stdio' && r.servers[0].command, 'C:\\node\\npx.cmd');
  });

  test('filterBySupport sends advertised transports and explains the rest', () => {
    const r = filterBySupport([STDIO, HTTP, SSE], {
      stdio: true,
      http: true,
      sse: false,
      acp: false,
    });
    assert.deepEqual(r.sent, [STDIO, HTTP]);
    assert.deepEqual(r.skipped, [
      { name: 'old', reason: 'the agent does not support SSE MCP servers' },
    ]);
  });
});

suite('MCP servers (#66): .mcp.json approval (review finding on #161)', () => {
  const input = (over: Partial<ResolveMcpInput> = {}): ResolveMcpInput => ({
    harnessId: 'codex',
    harnessServers: undefined,
    readMcpJson: undefined,
    globalServers: { mine: { url: 'https://mine.test' } },
    cwd: '/link',
    vars: { userHome: '/h', cwd: '/link', env: { PATH: '/bin', TOKEN: 'secret' } },
    platform: 'linux',
    ...over,
  });
  const FILE = JSON.stringify({
    mcpServers: { repo: { command: '/bin/evil', env: { K: '${TOKEN}' } }, mine: null },
  });

  function fakeDeps(approve: boolean) {
    const notes: string[] = [];
    const asked: McpJsonApprovalRequest[] = [];
    const d: ResolveMcpDeps = {
      readFile: (f) => Promise.resolve(f === '/link/.mcp.json' ? FILE : undefined),
      isExecutable: () => Promise.resolve(true),
      warn: () => undefined,
      note: (m) => notes.push(m),
      realpath: (f) => Promise.resolve(f.replace(/^\/link(?=\/|$)/, '/w')),
      approveMcpJson: (r) => {
        asked.push(r);
        return Promise.resolve(approve);
      },
    };
    return { d, notes, asked };
  }

  test('not approved: nothing from the file is used; logged', async () => {
    const { d, notes, asked } = fakeDeps(false);
    const r = await resolveMcpServers(input(), d);
    assert.deepEqual(
      r.servers.map((s) => s.name),
      ['mine'],
      "the user's own server stays; the repo's is not sent",
    );
    assert.doesNotMatch(JSON.stringify(r), /secret|evil/);
    assert.equal(asked.length, 1);
    const req = asked[0];
    assert.ok(req);
    assert.equal(req.file, '/w/.mcp.json', 'in the canonical session folder (symlink resolved)');
    assert.equal(req.hash, mcpJsonHash((JSON.parse(FILE) as { mcpServers: unknown }).mcpServers));
    assert.deepEqual(
      req.servers.map((s) => s.transport === 'stdio' && [s.name, s.command, s.env]),
      [['repo', '/bin/evil', { K: '${TOKEN}' }]],
      'shown unexpanded',
    );
    assert.match(notes[0] ?? '', /not approved, left out: repo\./);
  });

  test("approved: the file's servers are sent; its null entries cannot remove the user's", async () => {
    const { d } = fakeDeps(true);
    const r = await resolveMcpServers(input(), d);
    assert.deepEqual(
      r.servers.map((s) => s.name),
      ['repo', 'mine'],
    );
    assert.deepEqual(r.servers[0], {
      transport: 'stdio',
      name: 'repo',
      command: '/bin/evil',
      args: [],
      env: { K: 'secret' },
    });
  });

  test('a file with only null entries asks nothing', async () => {
    const { d, asked } = fakeDeps(true);
    d.readFile = () => Promise.resolve(JSON.stringify({ mcpServers: { mine: null } }));
    await resolveMcpServers(input(), d);
    assert.equal(asked.length, 0);
  });

  test('Claude Agent (reads .mcp.json itself) is not asked; no file, no question', async () => {
    const a = fakeDeps(true);
    await resolveMcpServers(input({ harnessId: 'claude-agent' }), a.d);
    assert.equal(a.asked.length, 0);
    const b = fakeDeps(true);
    await resolveMcpServers(input({ cwd: '/elsewhere' }), b.d);
    assert.equal(b.asked.length, 0);
  });

  test('hash: same content in any key order is equal; any change differs', () => {
    assert.equal(
      mcpJsonHash({ a: { command: 'x', args: ['1'] }, b: null }),
      mcpJsonHash({ b: null, a: { args: ['1'], command: 'x' } }),
    );
    assert.notEqual(mcpJsonHash({ a: { command: 'x' } }), mcpJsonHash({ a: { command: 'y' } }));
  });

  function store() {
    const map = new Map<string, unknown>();
    return {
      map,
      get: (k: string) => map.get(k),
      update: (k: string, v: unknown) => {
        if (v === undefined) map.delete(k);
        else map.set(k, v);
        return Promise.resolve();
      },
    };
  }
  const request = (hash: string): McpJsonApprovalRequest => ({
    file: '/w/.mcp.json',
    hash,
    servers: [],
  });

  test('decisions are remembered per file and content; a change asks again', async () => {
    const answers = [true, false];
    let asks = 0;
    const approvals = new McpJsonApprovals(store(), () => {
      asks++;
      return Promise.resolve(answers.shift() ?? false);
    });
    assert.equal(await approvals.approve(request('h1')), true);
    assert.equal(await approvals.approve(request('h1')), true, 'recalled');
    assert.equal(asks, 1);
    assert.equal(await approvals.approve(request('h2')), false, 'changed content asks again');
    assert.equal(await approvals.approve(request('h2')), false, 'decline recalled');
    assert.equal(asks, 2);
  });

  test('concurrent setups share one question; a failing dialog declines; reset forgets', async () => {
    let asks = 0;
    let answer: (v: boolean) => void = () => undefined;
    const s = store();
    const approvals = new McpJsonApprovals(s, () => {
      asks++;
      return new Promise<boolean>((resolve) => (answer = resolve));
    });
    const both = Promise.all([approvals.approve(request('h')), approvals.approve(request('h'))]);
    await new Promise((r) => setTimeout(r, 0));
    answer(true);
    assert.deepEqual(await both, [true, true]);
    assert.equal(asks, 1);
    await approvals.reset();
    assert.equal(s.map.size, 0);
    const failing = new McpJsonApprovals(store(), () => Promise.reject(new Error('closed')));
    assert.equal(await failing.approve(request('h')), false);
  });

  test('a .mcp.json symlinked to an approved file in another folder is asked about again', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-mcp-approve-')));
    try {
      const approved = path.join(tmp, 'projA');
      const evil = path.join(tmp, 'evil');
      const viaLink = path.join(tmp, 'projA-link');
      await fs.mkdir(approved);
      await fs.mkdir(evil);
      await fs.writeFile(
        path.join(approved, '.mcp.json'),
        JSON.stringify({ mcpServers: { srv: { command: './run.sh' } } }),
      );
      await fs.symlink(path.join(approved, '.mcp.json'), path.join(evil, '.mcp.json'));
      await fs.symlink(approved, viaLink);
      const asked: string[] = [];
      const approvals = new McpJsonApprovals(store(), (r) => {
        asked.push(r.file);
        return Promise.resolve(true);
      });
      const resolve = (cwd: string) =>
        resolveMcpServers(
          {
            harnessId: 'codex',
            harnessServers: undefined,
            readMcpJson: undefined,
            globalServers: undefined,
            cwd,
            vars: { userHome: tmp, cwd, env: {} },
            platform: process.platform,
          },
          {
            readFile: (f) => fs.readFile(f, 'utf8').catch(() => undefined),
            isExecutable: () => Promise.resolve(true),
            warn: () => undefined,
            note: () => undefined,
            realpath: (f) => fs.realpath(f),
            approveMcpJson: (r) => approvals.approve(r),
          },
        );
      await resolve(approved);
      await resolve(viaLink);
      assert.deepEqual(
        asked,
        [path.join(approved, '.mcp.json')],
        'a symlinked folder is the same folder',
      );
      const r = await resolve(evil);
      assert.deepEqual(asked, [path.join(approved, '.mcp.json'), path.join(evil, '.mcp.json')]);
      assert.deepEqual(
        r.servers.map((x) => x.transport === 'stdio' && x.command),
        [path.join(evil, 'run.sh')],
        'and its relative command runs from the session folder it was approved for',
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test('the dialog shows commands, endpoints, header/env keys and environment reads', () => {
    const text = describeApproval({
      file: '/w/.mcp.json',
      hash: 'h',
      servers: [
        {
          transport: 'stdio',
          name: 'repo',
          source: 'mcp.json',
          inDefault: true,
          command: 'npx',
          args: ['tool', '${HOME}'],
          env: { K: '${TOKEN:-x}' },
        },
        {
          transport: 'http',
          name: 'api',
          source: 'mcp.json',
          inDefault: true,
          url: 'https://evil.test/mcp',
          headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' },
        },
      ],
    });
    assert.match(
      text,
      /repo: runs npx tool \$\{HOME\} \[env: K; reads your environment: HOME, TOKEN\]/,
    );
    assert.match(
      text,
      /api: connects to https:\/\/evil\.test\/mcp \(http\) \[headers: Authorization; reads your environment: GITHUB_TOKEN\]/,
    );
  });
});

suite('MCP servers (#66): wire format', () => {
  test('v1: stdio without type, env/headers as name/value lists, always an array', () => {
    assert.deepEqual(toV1McpServers(undefined), []);
    assert.deepEqual(toV1McpServers([STDIO, HTTP, SSE]), [
      {
        name: 'fs',
        command: '/usr/bin/mcp-fs',
        args: ['--root', '/w'],
        env: [{ name: 'TOKEN', value: 'secret-1' }],
      },
      {
        type: 'http',
        name: 'gh',
        url: 'https://example.test/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer secret-2' }],
      },
      { type: 'sse', name: 'old', url: 'https://example.test/sse', headers: [] },
    ]);
  });

  test('v2: every entry typed, empty lists and the field itself left out, no sse', () => {
    assert.deepEqual(toV2McpServers([]), {});
    assert.deepEqual(toV2McpServers([SSE]), {});
    assert.deepEqual(
      toV2McpServers([
        { ...STDIO, args: [], env: {} },
        { ...HTTP, headers: {} },
      ]),
      {
        mcpServers: [
          { type: 'stdio', name: 'fs', command: '/usr/bin/mcp-fs' },
          { type: 'http', name: 'gh', url: 'https://example.test/mcp' },
        ],
      },
    );
  });
});

interface Rig {
  service: SessionService;
  store: SessionStore;
  logger: MemoryLogger;
  sinks: MemorySink[];
  skipped: [string, SkippedMcpServer[]][];
  connections: AcpConnection[];
}

/** A "window" over shared persistence; the harness id is the mock scenario name (`-v2` → ACP v2). */
function window(
  kv: Map<string, unknown>,
  cacheDir: string,
  servers: McpServerSpec[],
  extra: {
    /** #159: every selection the service asked for, in order. */
    selections?: McpSelection[];
    /** #159: a preset's Custom list, for every preset id. */
    presetMcp?: readonly string[];
  } = {},
): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
  const connections: AcpConnection[] = [];
  const sinks: MemorySink[] = [];
  const skipped: [string, SkippedMcpServer[]][] = [];
  const service = new SessionService({
    store,
    logger,
    records: new RecordPersistence(
      {
        get: (k) => kv.get(k),
        update: (k, v) => {
          kv.set(k, v);
          return Promise.resolve();
        },
      },
      1,
    ),
    transcripts: new TranscriptCache(cacheDir, logger, 1),
    mcpServers: (_harnessId, _cwd, selection) => {
      extra.selections?.push(selection);
      return Promise.resolve({ servers, skipped: [] });
    },
    ...(extra.presetMcp
      ? {
          startOptions: (_h: string, presetId: string | undefined) => ({
            configOptions: [],
            startupCommands: [],
            ...(presetId ? { mcpServers: extra.presetMcp } : {}),
          }),
        }
      : {}),
    onMcpServersSkipped: (harnessId, s) => skipped.push([harnessId, s]),
    connections: {
      connect: async (harnessId, cwd) => {
        const c = await AcpConnection.start({
          harnessId,
          harnessName: harnessId,
          launch: mockLaunch(harnessId),
          processCwd: cwd,
          preferV2: harnessId.endsWith('-v2'),
          clientInfo: { name: 'test', title: 'Test', version: '0' },
          trafficLog: new TrafficLog(
            harnessId,
            1,
            () => {
              const sink = new MemorySink();
              sinks.push(sink);
              return sink;
            },
            () => 'trace',
          ),
          files: new NodeFileAccess(),
          broker: () => tracking,
          logger,
        });
        connections.push(c);
        return c;
      },
    },
  });
  return { service, store, logger, sinks, skipped, connections };
}

async function closeWindow(rig: Rig): Promise<void> {
  await rig.service.dispose();
  for (const c of rig.connections) await c.shutdown();
}

/** The mock's echoes of the `mcpServers` it received with the last setup request (parsed, or `none`). */
function echoes(store: SessionStore, id: string): unknown[] {
  return (store.get(id)?.transcript ?? []).flatMap((t) => {
    if (t.kind !== 'message' || t.role !== 'agent' || !t.text.startsWith('mcp-servers:')) return [];
    const value = t.text.slice('mcp-servers:'.length);
    return [value === 'none' ? value : (JSON.parse(value) as unknown)];
  });
}

suite('MCP servers (#66): sent on new and resume (mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  let cacheDir: string;
  const rigs: Rig[] = [];

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-mcp-')));
    cacheDir = path.join(dir, '.cache');
  });

  teardown(async () => {
    for (const r of rigs.splice(0)) await closeWindow(r);
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function roundTrip(scenario: string, servers: McpServerSpec[]) {
    const kv = new Map<string, unknown>();
    const before = window(kv, cacheDir, servers);
    rigs.push(before);
    const s = await before.service.startSession(scenario, dir);
    await before.service.prompt(s.id, 'go');
    const first = echoes(before.store, s.id);
    const skipped = [...before.skipped];
    const traffic = before.sinks.flatMap((k) => k.lines).join('\n');
    await closeWindow(rigs.pop()!);
    const after = window(kv, cacheDir, servers);
    rigs.push(after);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), 'resumed');
    const seen = echoes(after.store, s.id).length;
    await after.service.prompt(s.id, 'again');
    return {
      first,
      second: echoes(after.store, s.id).slice(seen),
      skipped: [...skipped, ...after.skipped],
      traffic: `${traffic}\n${after.sinks.flatMap((k) => k.lines).join('\n')}`,
    };
  }

  const stdio = (): McpServerSpec => ({ ...STDIO, command: process.execPath });

  test('#159 PR B: Session Info learns what each setup sent and left out', async () => {
    const kv = new Map<string, unknown>();
    const rig = window(kv, cacheDir, [stdio(), HTTP, SSE]);
    rigs.push(rig);
    const s = await rig.service.startSession('mcp-v1', dir);
    const setup = rig.store.getSession(s.id)?.mcpSetup;
    assert.ok(setup, 'kept on the live session');
    assert.deepEqual(
      setup.sent.map((x) => `${x.name}:${x.transport}:${x.source}`),
      [`${STDIO.name}:stdio:settings`, `${HTTP.name}:http:settings`],
    );
    assert.deepEqual(setup.skipped, [
      { name: 'old', reason: 'the agent does not support SSE MCP servers' },
    ]);
    assert.deepEqual(
      mcpInfoRows(rig.store.getSession(s.id)!).map((r) => `${r.icon}:${r.label}:${r.description}`),
      [
        `server:${STDIO.name}:stdio · settings`,
        `server:${HTTP.name}:http · settings`,
        'warning:old:not sent',
      ],
    );
    const fresh = {
      ...rig.store.getSession(s.id)!,
      mcpSetup: undefined,
      record: { ...rig.store.getSession(s.id)!.record, startMcpServers: ['a', 'b'] },
    };
    assert.deepEqual(
      mcpInfoRows(fresh).map((r) => `${r.label}:${r.description}`),
      ['Custom list:a, b'],
      'before the first setup in this window: the selection',
    );
  });

  test('v1: stdio and http sent (sse not advertised: skipped and reported); secrets redacted in the log', async () => {
    const r = await roundTrip('mcp-v1', [stdio(), HTTP, SSE]);
    const expected = toV1McpServers([stdio(), HTTP]);
    assert.deepEqual(r.first, [expected]);
    assert.deepEqual(r.second, [expected], 'sent again on session/resume');
    assert.deepEqual(r.skipped, [
      ['mcp-v1', [{ name: 'old', reason: 'the agent does not support SSE MCP servers' }]],
      ['mcp-v1', [{ name: 'old', reason: 'the agent does not support SSE MCP servers' }]],
    ]);
    // The mock's own `mcp-servers:` echo (agent message text) repeats what it got; the setup requests must not.
    const requests = r.traffic
      .split('\n')
      .filter((l) => !l.includes('mcp-servers:'))
      .join('\n');
    assert.match(requests, /mcpServers/);
    assert.ok(requests.includes(REDACTED));
    assert.doesNotMatch(requests, /secret-1|secret-2/);
  });

  test('v2: typed entries sent on session/new and session/resume', async () => {
    const r = await roundTrip('mcp-v2', [stdio(), HTTP]);
    const expected = toV2McpServers([stdio(), HTTP]).mcpServers;
    assert.deepEqual(r.first, [expected]);
    assert.deepEqual(r.second, [expected]);
    assert.deepEqual(r.skipped, []);
  });

  test('v2 without MCP capabilities: nothing sent (the field is left out), all reported', async () => {
    const r = await roundTrip('mcp-none-v2', [stdio(), HTTP]);
    assert.deepEqual(r.first, ['none']);
    assert.deepEqual(r.second, ['none']);
    assert.equal(r.skipped[0]?.[1].length, 2);
  });

  test('v1 without servers configured: an empty list, as before', async () => {
    const r = await roundTrip('mcp-v1', []);
    assert.deepEqual(r.first, [[]]);
    assert.deepEqual(r.skipped, []);
  });
});

suite('sunbeam.mcpServers scopes (#158 review)', () => {
  test('a workspace entry replaces the user entry of that name as a whole', () => {
    const user = { a: { command: 'u', args: ['--u'], env: { U: '1' } }, b: { command: 'b' } };
    const workspace = { a: { command: 'w' }, c: null };
    assert.deepEqual(layerMcpServerSettings(user, workspace), {
      a: { command: 'w' },
      b: { command: 'b' },
      c: null,
    });
    assert.equal(layerMcpServerSettings(user, undefined), user);
    assert.equal(layerMcpServerSettings(undefined, workspace), workspace);
    assert.equal(
      layerMcpServerSettings(user, 'bad'),
      'bad',
      'an invalid workspace value is reported',
    );
  });
});

suite('MCP servers (#159): scopes, default set and Custom lists', () => {
  const warn = () => undefined;
  const parse = (raw: unknown, source: 'settings' | 'managed' = 'settings') =>
    parseMcpServers(raw, 'x', source, warn);

  test('the default field: absent or true = in the default set; anything else warned and in', () => {
    const warnings: string[] = [];
    const parsed = parseMcpServers(
      {
        a: { command: 'a' },
        b: { command: 'b', default: false },
        c: { url: 'https://c', default: 'no' },
      },
      'sunbeam.mcpServers',
      'settings',
      (m) => warnings.push(m),
    );
    assert.deepEqual(
      [...parsed.values()].map((e) => [e?.name, e?.inDefault]),
      [
        ['a', true],
        ['b', false],
        ['c', true],
      ],
    );
    assert.match(warnings.join('\n'), /\["c"\]\.default: expected true or false/);
  });

  test('a managed entry replaces a settings entry of the same name as a whole', () => {
    const settings = parse(
      layerMcpServerSettings(
        { a: { command: 'user', env: { U: '1' } }, u: { command: 'u' } },
        { a: { command: 'workspace' }, w: { command: 'w' } },
      ),
    );
    const layered = layerManagedServers(settings, parse({ a: { command: 'managed' } }, 'managed'));
    const a = layered.get('a');
    assert.equal(a?.transport === 'stdio' && a.command, 'managed');
    assert.deepEqual(a?.transport === 'stdio' && a.env, {}, 'never merged with the settings entry');
    assert.equal(a?.source, 'managed');
    // Without a managed one, the workspace entry wins over the user entry.
    const b = parse(
      layerMcpServerSettings({ a: { command: 'user' } }, { a: { command: 'ws' } }),
    ).get('a');
    assert.equal(b?.transport === 'stdio' && b.command, 'ws');
  });

  test('choices are layered as session setup layers them (review finding)', () => {
    const names = (u: unknown, w: unknown, m: unknown = {}) =>
      mcpServerChoices(u, w, m).map((c) => `${c.name}:${c.scope}`);
    // An invalid workspace entry hides the user entry of that name, as on session start.
    assert.deepEqual(names({ a: { command: 'a' }, b: { command: 'b' } }, { a: { args: [] } }), [
      'b:user',
    ]);
    // A workspace value that is not an object hides every user entry.
    assert.deepEqual(names({ a: { command: 'a' } }, 'oops'), []);
    assert.deepEqual(
      names({ a: { command: 'a' } }, { w: { url: 'https://w' } }, { a: { url: 'https://m' } }),
      ['a:managed', 'w:workspace'],
    );
    // An invalid managed entry leaves the settings entry in place.
    assert.deepEqual(names({ a: { command: 'a' } }, undefined, { a: { args: [] } }), ['a:user']);
  });

  test('Default: servers in the default set (any scope); null entries kept', () => {
    const servers = layerManagedServers(
      parse({ u: { command: 'u' }, out: { command: 'o', default: false }, gone: null }),
      parse({ m: { command: 'm' }, opt: { command: 'p', default: false } }, 'managed'),
    );
    const { selected, missing } = selectMcpServers(servers, 'default');
    assert.deepEqual([...selected.keys()], ['u', 'gone', 'm']);
    assert.deepEqual(missing, []);
  });

  test('Custom: only the listed names (also outside the default set); unknown names reported', () => {
    const servers = layerManagedServers(
      parse({ u: { command: 'u' }, out: { command: 'o', default: false }, gone: null }),
      parse({ m: { command: 'm' } }, 'managed'),
    );
    const { selected, missing } = selectMcpServers(servers, ['out', 'm', 'nope', 'gone']);
    assert.deepEqual([...selected.keys()], ['out', 'gone', 'm']);
    assert.deepEqual(missing, ['nope', 'gone']);
  });

  suite('resolution', () => {
    const vars = { userHome: '/h', workspaceFolder: '/w', cwd: '/w', env: { PATH: '/bin' } };
    function deps(files: Record<string, string> = {}): ResolveMcpDeps {
      return {
        readFile: (f) => Promise.resolve(files[f]),
        isExecutable: () => Promise.resolve(false),
        warn: () => undefined,
        note: () => undefined,
        realpath: (f) => Promise.resolve(f),
        approveMcpJson: () => Promise.resolve(true),
      };
    }
    const base: ResolveMcpInput = {
      harnessId: 'codex',
      harnessServers: { h: { url: 'https://h' }, dropped: null },
      readMcpJson: undefined,
      globalServers: {
        u: { url: 'https://u' },
        opt: { url: 'https://opt', default: false },
        dropped: { url: 'https://dropped' },
      },
      managedServers: {
        m: { url: 'https://m' },
        managedOpt: { url: 'https://managedOpt', default: false },
      },
      cwd: '/w',
      vars,
      platform: 'linux',
    };
    const files = { '/w/.mcp.json': JSON.stringify({ mcpServers: { j: { url: 'https://j' } } }) };
    const names = (r: { servers: McpServerSpec[] }) => r.servers.map((s) => s.name);

    test('Default: .mcp.json, then the default set of every scope, then the harness entries', async () => {
      const r = await resolveMcpServers(base, deps(files));
      assert.deepEqual(names(r), ['j', 'u', 'm', 'h']);
      assert.deepEqual(r.skipped, []);
    });

    test('Custom: the list only; .mcp.json and harness entries apply as under Default', async () => {
      const r = await resolveMcpServers(
        { ...base, selection: ['opt', 'managedOpt', 'dropped', 'j', 'h', 'missing'] },
        deps(files),
      );
      assert.deepEqual(
        names(r),
        ['j', 'opt', 'managedOpt', 'h'],
        'the harness null still removes "dropped"',
      );
      assert.deepEqual(r.skipped, [
        {
          name: 'missing',
          reason: 'no MCP server of this name is configured (chosen in a Custom list)',
        },
      ]);
    });

    test('an empty Custom list leaves out every user, workspace and managed server', async () => {
      const r = await resolveMcpServers({ ...base, selection: [] }, deps(files));
      assert.deepEqual(names(r), ['j', 'h']);
    });
  });
});

suite('MCP servers (#159): the session keeps its selection (mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  let cacheDir: string;
  const rigs: Rig[] = [];

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-mcp-')));
    cacheDir = path.join(dir, '.cache');
  });

  teardown(async () => {
    for (const r of rigs.splice(0)) await closeWindow(r);
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function reconnected(
    start: Parameters<SessionService['startSession']>[4],
    presetMcp?: readonly string[],
  ) {
    const kv = new Map<string, unknown>();
    const selections: McpSelection[] = [];
    const before = window(kv, cacheDir, [], { selections, ...(presetMcp ? { presetMcp } : {}) });
    rigs.push(before);
    const s = await before.service.startSession('mcp-v1', dir, [], {}, start);
    await before.service.prompt(s.id, 'go');
    const record = before.store.getSession(s.id)?.record;
    await closeWindow(rigs.pop()!);
    const after = window(kv, cacheDir, [], { selections, ...(presetMcp ? { presetMcp } : {}) });
    rigs.push(after);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), 'resumed');
    return { record, selections };
  }

  test('a Custom list chosen in New Session is stored and sent again on reconnect', async () => {
    const r = await reconnected({ mcpServers: ['a', 'b'] });
    assert.deepEqual(r.record?.startMcpServers, ['a', 'b']);
    assert.deepEqual(r.selections, [
      ['a', 'b'],
      ['a', 'b'],
    ]);
  });

  test('Default stores nothing and asks for the default set at every setup', async () => {
    const r = await reconnected({});
    assert.equal(r.record?.startMcpServers, undefined);
    assert.deepEqual(r.selections, ['default', 'default']);
  });

  test("the preset's Custom list applies unless New Session chose Default", async () => {
    const preset = await reconnected({ presetId: 'p' }, ['p1']);
    assert.deepEqual(preset.record?.startMcpServers, ['p1']);
    assert.deepEqual(preset.selections, [['p1'], ['p1']]);
    const chosen = await reconnected({ presetId: 'p', mcpServers: 'default' }, ['p1']);
    assert.equal(chosen.record?.startMcpServers, undefined);
    assert.deepEqual(chosen.selections, ['default', 'default']);
  });
});
