/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { REDACTED } from '../../src/acp/redact';
import { BuiltinMcpHost, type McpConnection } from '../../src/mcp/BuiltinMcpHost';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  mcpHeaders,
  mcpHeaderValue,
  runBridge,
  sseMessages,
} from '../../src/mcp/bridge/stdioBridge';
import {
  appendRunOutput,
  keepInRealRoots,
  MAX_RUN_OUTPUT_CHARS,
  plainTerminalText,
  resolveInRoots,
  scopeActiveEditor,
  scopeOpenEditors,
  scopeTerminalRuns,
  selectDiagnostics,
  tail,
  type DiagnosticInfo,
  type IdeContextSource,
  type TerminalRun,
} from '../../src/mcp/ide/ideContext';
import { createSunbeamMcpServer } from '../../src/mcp/ide/ideServer';
import { RecordPersistence, TranscriptCache } from '../../src/model/persistence';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { MemoryLogger, MemorySink, NodeFileAccess, ScriptedBroker } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const P = path.posix;
const at = (line: number) => ({ line, column: 1 });
const diag = (
  file: string,
  severity: DiagnosticInfo['severity'],
  message: string = severity,
): DiagnosticInfo => ({
  path: file,
  severity,
  message,
  start: at(1),
  end: at(1),
});
const run = (cwd: string | undefined, commandLine: string, output: string): TerminalRun => ({
  terminal: 'zsh',
  commandLine,
  cwd,
  startedAt: '2026-12-11T00:00:00Z',
  output,
  truncated: false,
});

suite('built-in MCP (#66): scoping', () => {
  const roots = ['/w', '/extra'];

  test('paths: absolute or relative to the session folder, never outside the roots', () => {
    assert.equal(resolveInRoots(roots, 'src/a.ts', P), '/w/src/a.ts');
    assert.equal(resolveInRoots(roots, '/extra/x', P), '/extra/x');
    assert.equal(resolveInRoots(roots, '../w2/a.ts', P), undefined);
    assert.equal(resolveInRoots(roots, '/w/../etc/passwd', P), undefined);
    assert.equal(resolveInRoots(roots, '/wx/a', P), undefined, 'a sibling with the same prefix');
    assert.equal(resolveInRoots(roots, '..fixtures/a.ts', P), '/w/..fixtures/a.ts');
    assert.equal(
      resolveInRoots(['C:\\w'], '..fixtures\\a.ts', path.win32),
      'C:\\w\\..fixtures\\a.ts',
    );
    assert.equal(resolveInRoots(['C:\\w'], '..\\a.ts', path.win32), undefined);
  });

  test('diagnostics: in roots only, most severe first, by path and minimum severity, limited', () => {
    const all = [
      diag('/w/b.ts', 'warning'),
      diag('/w/a.ts', 'hint'),
      diag('/other/x.ts', 'error'),
      diag('/w/src/c.ts', 'error'),
      diag('/extra/d.ts', 'information'),
    ];
    const r = selectDiagnostics(all, roots, { limit: 10 }, P);
    assert.ok(!('error' in r));
    assert.deepEqual(
      r.diagnostics.map((d) => d.path),
      ['/w/src/c.ts', '/w/b.ts', '/extra/d.ts', '/w/a.ts'],
    );
    const warn = selectDiagnostics(all, roots, { minSeverity: 'warning', limit: 1 }, P);
    assert.ok(!('error' in warn));
    assert.deepEqual(
      warn.diagnostics.map((d) => d.path),
      ['/w/src/c.ts'],
    );
    assert.equal(warn.total, 2);
    const sub = selectDiagnostics(all, roots, { path: 'src', limit: 10 }, P);
    assert.ok(!('error' in sub));
    assert.deepEqual(
      sub.diagnostics.map((d) => d.path),
      ['/w/src/c.ts'],
    );
    assert.deepEqual(selectDiagnostics(all, roots, { path: '/other', limit: 10 }, P), {
      error: "/other is outside the session's folders.",
    });
  });

  test('editors: only files in the roots', () => {
    const editor = {
      path: '/other/a',
      languageId: 'ts',
      isDirty: false,
      lineCount: 1,
      selections: [],
    };
    assert.equal(scopeActiveEditor(editor, roots, P), undefined);
    assert.equal(scopeActiveEditor({ ...editor, path: '/w/a' }, roots, P)?.path, '/w/a');
    assert.equal(
      scopeActiveEditor({ ...editor, path: '/w/..fixtures/a' }, roots, P)?.path,
      '/w/..fixtures/a',
    );
    const tabs = [
      { path: '/w/a', isActive: true, isDirty: false, isPreview: false, group: 1 },
      { path: '/elsewhere/b', isActive: false, isDirty: true, isPreview: false, group: 1 },
    ];
    assert.deepEqual(
      scopeOpenEditors(tabs, roots, P).map((t) => t.path),
      ['/w/a'],
    );
  });

  test('terminal runs: cwd in roots, newest first, limited, secrets redacted', () => {
    const runs = [
      run('/w', 'npm test', 'ok'),
      run('/other', 'ls', 'x'),
      run('/w/..cache', 'make', 'built'),
      run(undefined, 'pwd', 'y'),
      run('/w/sub', 'export API_TOKEN=abc123', 'API_KEY=sk-secret-value\ndone'),
    ];
    const scoped = scopeTerminalRuns(runs, roots, 5, P);
    assert.deepEqual(
      scoped.map((r) => r.cwd),
      ['/w/sub', '/w/..cache', '/w'],
    );
    assert.doesNotMatch(JSON.stringify(scoped), /abc123|sk-secret-value/);
    assert.equal(scopeTerminalRuns(runs, roots, 1, P).length, 1);
  });

  test('terminal runs: quoted credentials redacted in command lines and output (review finding on #163)', () => {
    const scoped = scopeTerminalRuns(
      [
        run(
          '/w',
          'TOKEN="sample-secret-value" npm run deploy',
          'export API_KEY=\'quoted secret\'\npassword: "x y"\n\x1b[1mSECRET=\x1b[0m"colored"\n',
        ),
      ],
      roots,
      5,
      P,
    );
    const text = JSON.stringify(scoped);
    assert.doesNotMatch(text, /sample-secret-value|quoted secret|x y|colored/);
    assert.match(scoped[0]?.commandLine ?? '', /^TOKEN="«redacted»" npm run deploy$/);
  });

  test('terminal runs: redacted before the tail is cut, so a cut cannot orphan a value', () => {
    const value = 's'.repeat(MAX_RUN_OUTPUT_CHARS + 5000);
    const [r] = scopeTerminalRuns([run('/w', 'x', `API_TOKEN=${value}\ndone\n`)], roots, 1, P);
    assert.ok(r);
    assert.doesNotMatch(r.output, /s{100}/);
    assert.match(r.output, /done\n$/);
  });

  test('recording trims raw output at line starts only', () => {
    const line = (n: number) => `line-${String(n).padStart(4, '0')}\n`;
    let rec = { text: '', truncated: false };
    for (let i = 0; i < 100; i++) rec = appendRunOutput(rec.text, line(i), 100);
    assert.ok(rec.text.length <= 100);
    assert.match(rec.text, /^line-\d{4}\n/, 'starts at a whole line');
    assert.match(rec.text, /line-0099\n$/);
    assert.equal(
      appendRunOutput('', 'x'.repeat(150), 100).text,
      '',
      'an over-long single line is dropped',
    );
    assert.equal(appendRunOutput('abc\rprogress 50%', '\rprogress 99%', 20).text, 'progress 99%');
  });

  test('terminal text: escape sequences removed; tail keeps the end', () => {
    const esc = '\x1b';
    assert.equal(plainTerminalText(`${esc}[31m` + `red${esc}[0m\r\n${esc}]633;C\x07ok`), 'red\nok');
    assert.deepEqual(tail('abcdef', 3), { text: 'def', truncated: true });
    assert.deepEqual(tail('ab', 3), { text: 'ab', truncated: false });
  });

  test('symlinks inside a root that point outside it are dropped (review finding on #163)', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-mcp-link-')));
    try {
      const root = path.join(tmp, 'root');
      const outside = path.join(tmp, 'outside');
      await fs.mkdir(path.join(root, 'src'), { recursive: true });
      await fs.mkdir(outside);
      await fs.writeFile(path.join(root, 'src', 'a.ts'), '');
      await fs.writeFile(path.join(outside, 'secret.ts'), '');
      await fs.symlink(outside, path.join(root, 'link'));
      await fs.symlink(path.join(outside, 'secret.ts'), path.join(root, 'secret.ts'));
      const files = [
        path.join(root, 'src', 'a.ts'),
        path.join(root, 'link', 'secret.ts'),
        path.join(root, 'secret.ts'),
        path.join(root, 'link'),
        path.join(root, 'new-file.ts'),
        path.join(outside, 'secret.ts'),
        undefined,
      ];
      const kept = await keepInRealRoots(files, (f) => f, [root]);
      assert.deepEqual(kept, [path.join(root, 'src', 'a.ts'), path.join(root, 'new-file.ts')]);

      // A root given through a symlink still matches the files it really contains.
      const viaLink = path.join(tmp, 'root-link');
      await fs.symlink(root, viaLink);
      assert.deepEqual(
        await keepInRealRoots([path.join(viaLink, 'src', 'a.ts')], (f) => f, [viaLink]),
        [path.join(viaLink, 'src', 'a.ts')],
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test('root check: each path checked once, and a failing check drops the item', async () => {
    const calls: string[] = [];
    const kept = await keepInRealRoots(
      ['/w/a', '/w/a', '/w/boom'],
      (f) => f,
      ['/w'],
      (f) => {
        calls.push(f);
        return f === '/w/boom' ? Promise.reject(new Error('EACCES')) : Promise.resolve(true);
      },
    );
    assert.deepEqual(kept, ['/w/a', '/w/a']);
    assert.deepEqual(calls, ['/w/a', '/w/boom']);
  });
});

function fakeSource(root: string): IdeContextSource {
  return {
    diagnostics: () => [
      diag(path.join(root, 'a.ts'), 'error', 'Cannot find name x'),
      diag(path.join(root, 'b.ts'), 'hint', 'unused'),
      diag('/elsewhere/c.ts', 'error', 'outside'),
    ],
    activeEditor: () => undefined,
    openEditors: () => [],
    terminalRuns: () => [],
  };
}

function post(url: string, headers: Record<string, string>, body = '{}'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}

suite('built-in MCP (#66): loopback HTTP and stdio bridge', () => {
  let loopback: LoopbackMcpServer;
  setup(() => {
    loopback = new LoopbackMcpServer(new MemoryLogger());
  });
  teardown(async () => {
    await loopback.dispose();
  });

  test('host: an agent that exits while the route is set up leaves no live route (review finding on #163)', async () => {
    let connected = true;
    let listeners = 0;
    const connection: McpConnection = {
      capabilities: {
        mcp: { http: true, sse: false, stdio: true, acp: false },
      } as McpConnection['capabilities'], // only `mcp` is read
      registerMcpServer: () => undefined,
      onDisconnected: () => {
        listeners++;
        return { dispose: () => listeners-- };
      },
      get isConnected() {
        return connected;
      },
    };
    let url = '';
    let token = '';
    const register = loopback.register.bind(loopback);
    loopback.register = async (factory) => {
      const reg = await register(factory);
      ({ url, token } = reg);
      connected = false; // the disconnect fires here, before the host subscribes
      return reg;
    };
    const host = new BuiltinMcpHost({
      groups: () => ({
        ideContext: true,
        uiControl: false,
        configuration: false,
        delegation: false,
      }),
      source: fakeSource('/w'),
      loopback,
      bridge: { command: 'node', args: [], env: {} },
      version: '0',
      logger: new MemoryLogger(),
    });
    assert.equal(
      await host.attach(connection, { cwd: '/w', additionalDirectories: [] }),
      undefined,
    );
    assert.equal(listeners, 0, 'no listener left behind');
    await new Promise((r) => setImmediate(r));
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    };
    assert.equal(await post(url, headers), 404, 'route disposed');
  });

  test('only 127.0.0.1, the route, its own token and no browser origin are served', async () => {
    const factory = () =>
      createSunbeamMcpServer({ roots: ['/w'], source: fakeSource('/w'), version: '0' });
    const a = await loopback.register(factory);
    const b = await loopback.register(factory);
    const json = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f-]{36}$/);
    assert.equal(await post(a.url, json), 401, 'no token');
    assert.equal(
      await post(a.url, { ...json, authorization: `Bearer ${b.token}` }),
      401,
      "another route's token",
    );
    assert.equal(await post(`${a.url}x`, { ...json, authorization: `Bearer ${a.token}` }), 404);
    assert.equal(
      await post(a.url, {
        ...json,
        authorization: `Bearer ${a.token}`,
        origin: 'https://evil.test',
      }),
      403,
    );
    assert.equal(
      await post(a.url, { ...json, authorization: `Bearer ${a.token}`, host: 'evil.test' }),
      403,
      'DNS rebinding',
    );
    await a.dispose();
    assert.equal(
      await post(a.url, { ...json, authorization: `Bearer ${a.token}` }),
      404,
      'disposed',
    );
  });

  test('bridge: 2025-era initialize, tools/list and tools/call over stdio', async () => {
    const reg = await loopback.register(() =>
      createSunbeamMcpServer({ roots: ['/w'], source: fakeSource('/w'), version: '0' }),
    );
    const input = new PassThrough();
    const lines: string[] = [];
    const done = runBridge({ url: reg.url, token: reg.token, input, write: (l) => lines.push(l) });
    const send = (m: unknown) => input.write(`${JSON.stringify(m)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      },
    });
    const until = async (n: number) => {
      for (let i = 0; i < 200 && lines.length < n; i++) await new Promise((r) => setTimeout(r, 25));
    };
    await until(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await until(2);
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_diagnostics', arguments: {} },
    });
    await until(3);
    input.end();
    await done;
    const byId = new Map(
      lines
        .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> })
        .map((m) => [m.id, m]),
    );
    assert.equal((byId.get(1)?.result['serverInfo'] as { name: string }).name, 'sunbeam');
    assert.deepEqual(
      (byId.get(2)?.result['tools'] as { name: string }[]).map((t) => t.name).sort(),
      ['get_active_editor', 'get_diagnostics', 'get_open_editors', 'get_terminal_output'],
    );
    const text = (byId.get(3)?.result['content'] as { text: string }[])[0]?.text ?? '';
    assert.match(text, /Cannot find name x/);
    assert.doesNotMatch(text, /outside/);
  });

  test('bridge: 2026-07-28 tools/list and tools/call over stdio (review finding on #163)', async () => {
    const reg = await loopback.register(() =>
      createSunbeamMcpServer({ roots: ['/w'], source: fakeSource('/w'), version: '0' }),
    );
    const input = new PassThrough();
    const lines: string[] = [];
    const done = runBridge({ url: reg.url, token: reg.token, input, write: (l) => lines.push(l) });
    const modern = (params: Record<string, unknown>) =>
      acp.withMcpRequestMeta(params, { clientInfo: { name: 't', version: '1' } });
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: modern({}) })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: modern({ name: 'get_diagnostics', arguments: {} }),
      })}\n`,
    );
    input.end();
    await done;
    const byId = new Map(
      lines
        .map(
          (l) => JSON.parse(l) as { id: number; result?: Record<string, unknown>; error?: unknown },
        )
        .map((m) => [m.id, m]),
    );
    assert.equal(byId.get(1)?.error, undefined, lines.join('\n'));
    assert.deepEqual(
      (byId.get(1)?.result?.['tools'] as { name: string }[]).map((t) => t.name).sort(),
      ['get_active_editor', 'get_diagnostics', 'get_open_editors', 'get_terminal_output'],
    );
    const text = (byId.get(2)?.result?.['content'] as { text: string }[] | undefined)?.[0]?.text;
    assert.match(text ?? lines.join('\n'), /Cannot find name x/);
  });

  test('bridge headers: modern requests mirror their envelope; legacy ones keep the negotiated version', () => {
    const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } };
    assert.deepEqual(
      mcpHeaders(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { ...meta, name: 'get_x' } },
        '2025-11-25',
      ),
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'get_x' },
    );
    assert.deepEqual(
      mcpHeaders(
        { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { ...meta, uri: 'file:///ä' } },
        undefined,
      )['mcp-name'],
      `=?base64?${Buffer.from('file:///ä').toString('base64')}?=`,
    );
    assert.deepEqual(
      mcpHeaders({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta }, undefined),
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' },
    );
    assert.deepEqual(mcpHeaders({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, '2025-11-25'), {
      'mcp-protocol-version': '2025-11-25',
    });
    assert.deepEqual(mcpHeaders({ jsonrpc: '2.0', id: 0, method: 'initialize' }, undefined), {});
    assert.equal(mcpHeaderValue('plain'), 'plain');
    assert.equal(mcpHeaderValue(' x'), `=?base64?${Buffer.from(' x').toString('base64')}?=`);
  });

  test('bridge: JSON that is not a message is answered, and the bridge keeps relaying', async () => {
    const reg = await loopback.register(() =>
      createSunbeamMcpServer({ roots: ['/w'], source: fakeSource('/w'), version: '0' }),
    );
    const input = new PassThrough();
    const lines: string[] = [];
    const done = runBridge({ url: reg.url, token: reg.token, input, write: (l) => lines.push(l) });
    input.write('null\n5\n"text"\n{not json\n');
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/list',
        params: acp.withMcpRequestMeta({}, { clientInfo: { name: 't', version: '1' } }),
      })}\n`,
    );
    input.end();
    await done;
    const replies = lines.map((l) => JSON.parse(l) as { id: unknown; error?: { code: number } });
    assert.deepEqual(
      replies.filter((r) => r.id === null).map((r) => r.error?.code),
      [-32600, -32600, -32600, -32700],
    );
    assert.ok(
      replies.some((r) => r.id === 7 && !r.error),
      lines.join('\n'),
    );
  });

  test('a listener that failed to start is retried on the next registration', async () => {
    const factory = () =>
      createSunbeamMcpServer({ roots: ['/w'], source: fakeSource('/w'), version: '0' });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- saved only to be put back on the prototype
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (this: http.Server) {
      process.nextTick(() => this.emit('error', new Error('listen EACCES')));
      return this;
    } as typeof listen;
    try {
      await assert.rejects(loopback.register(factory), /EACCES/);
    } finally {
      http.Server.prototype.listen = listen;
    }
    const reg = await loopback.register(factory);
    assert.match(reg.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//);
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    assert.equal(await post(reg.url, headers), 401, 'listening (no token)');
  });

  test('sseMessages reads the data lines of each event', () => {
    assert.deepEqual(
      sseMessages('event: message\ndata: {"a":1}\n\n: keep-alive\n\ndata: {"b":2}\n\n'),
      [{ a: 1 }, { b: 2 }],
    );
  });
});

interface Rig {
  service: SessionService;
  store: SessionStore;
  sinks: MemorySink[];
  connections: AcpConnection[];
  loopback: LoopbackMcpServer;
}

const BRIDGE = path.resolve(__dirname, '../../../dist/mcpBridge.js');

function window(cacheDir: string, root: string, enabled: boolean): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
  const connections: AcpConnection[] = [];
  const sinks: MemorySink[] = [];
  const loopback = new LoopbackMcpServer(logger);
  const host = new BuiltinMcpHost({
    groups: () => ({
      ideContext: enabled,
      uiControl: false,
      configuration: false,
      delegation: false,
    }),
    source: fakeSource(root),
    loopback,
    bridge: { command: process.execPath, args: [BRIDGE], env: { ELECTRON_RUN_AS_NODE: '1' } },
    version: '0',
    logger,
  });
  const kv = new Map<string, unknown>();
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
    builtinMcp: (connection, roots) => host.attach(connection, roots),
    connections: {
      connect: async (harnessId, cwd) => {
        const c = await AcpConnection.start({
          harnessId,
          harnessName: harnessId,
          launch: mockLaunch(harnessId),
          processCwd: cwd,
          preferV2: false,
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
  return { service, store, sinks, connections, loopback };
}

/** The mock's `callSunbeamTool` echoes: one line each, possibly joined into one agent message. */
function toolEchoes(store: SessionStore, id: string): string[] {
  return (store.get(id)?.transcript ?? [])
    .flatMap((t) => (t.kind === 'message' && t.role === 'agent' ? t.text.split('\n') : []))
    .filter((l) => l.startsWith('tool'));
}

suite('built-in MCP (#66): an agent calls the tools (mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  const rigs: Rig[] = [];

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-mcp-builtin-')));
  });

  teardown(async () => {
    for (const r of rigs.splice(0)) {
      await r.service.dispose();
      for (const c of r.connections) await c.shutdown();
      await r.loopback.dispose();
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function callTools(transport: 'acp' | 'http' | 'stdio', enabled = true) {
    const rig = window(path.join(dir, '.cache'), dir, enabled);
    rigs.push(rig);
    const s = await rig.service.startSession(`mcp-builtin-${transport}`, dir);
    await rig.service.prompt(s.id, 'go');
    return {
      echoes: toolEchoes(rig.store, s.id),
      traffic: rig.sinks.flatMap((k) => k.lines).join('\n'),
    };
  }

  for (const transport of ['acp', 'http', 'stdio'] as const) {
    test(`${transport}: diagnostics of the session folder only; paths outside are refused`, async () => {
      const { echoes, traffic } = await callTools(transport);
      assert.equal(echoes.length, 2, echoes.join('\n'));
      assert.ok(echoes[0]?.startsWith(`tool:${transport}:`), echoes[0]);
      assert.match(echoes[0] ?? '', /Cannot find name x/);
      assert.doesNotMatch(echoes[0] ?? '', /unused|outside/);
      assert.equal(
        echoes[1],
        `tool-error:${transport}:/elsewhere is outside the session's folders.`,
      );
      if (transport !== 'acp') {
        assert.ok(traffic.includes(REDACTED), 'token redacted in the protocol log');
        assert.doesNotMatch(
          traffic,
          /Bearer [A-Za-z0-9_-]{20,}|"SUNBEAM_MCP_TOKEN",\s*"value": "[A-Za-z0-9_-]{20,}/,
        );
      }
    });
  }

  test('turned off (or untrusted): no sunbeam server is declared', async () => {
    const { echoes } = await callTools('acp', false);
    assert.deepEqual(echoes, ['tool-missing', 'tool-missing']);
  });
});
