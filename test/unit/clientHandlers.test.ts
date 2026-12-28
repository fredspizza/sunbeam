/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClientHandlers } from '../../src/acp/ClientHandlers';
import { isAllowedPath, isWithinRoots, leavesBase, sliceLines } from '../../src/util/roots';
import { TerminalManager, truncateFromStart } from '../../src/acp/TerminalManager';
import { MemoryLogger, NodeFileAccess, ScriptedBroker, waitFor } from '../support/fakes';

suite('session roots', () => {
  test('only `..` and `..` plus a separator leave the base', () => {
    for (const [rel, out] of [
      ['', false],
      ['a', false],
      ['..fixtures', false],
      ['..fixtures/a', false],
      ['...', false],
      ['..', true],
      ['../a', true],
      ['/abs', true],
    ] as const)
      assert.equal(leavesBase(rel, path.posix), out, rel);
    assert.equal(leavesBase('..\\a', path.win32), true);
    assert.equal(leavesBase('..fixtures\\a', path.win32), false);
    assert.equal(leavesBase('D:\\a', path.win32), true);
    assert.equal(
      leavesBase('..\\a', path.posix),
      false,
      'a backslash is a name character on POSIX',
    );
  });

  test('lexical containment', () => {
    assert.equal(isWithinRoots('/repo/src/a.ts', ['/repo']), true);
    assert.equal(isWithinRoots('/repo', ['/repo']), true);
    assert.equal(isWithinRoots('/repo-other/a', ['/repo']), false);
    assert.equal(isWithinRoots('/repo/../etc/passwd', ['/repo']), false);
    assert.equal(
      isWithinRoots('/repo/..fixtures/a', ['/repo']),
      true,
      'a name starting with two dots',
    );
    assert.equal(isWithinRoots('/repo/...', ['/repo']), true);
    assert.equal(isWithinRoots('/extra/x', ['/repo', '/extra']), true);
    assert.equal(isWithinRoots('relative/path', ['/repo']), false);
    assert.equal(
      isWithinRoots('C:\\Repo\\a.txt', ['c:\\repo'], 'win32'),
      process.platform === 'win32',
    );
  });

  test('symlinks cannot escape the roots', async function () {
    if (process.platform === 'win32') this.skip();
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-roots-')));
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'secret.txt'), 's');
    await fs.symlink(outside, path.join(root, 'link'));
    assert.equal(await isAllowedPath(path.join(root, 'link', 'secret.txt'), [root]), false);
    assert.equal(
      await isAllowedPath(path.join(root, 'new', 'file.txt'), [root]),
      true,
      'non-existent files are fine',
    );
    await fs.rm(base, { recursive: true, force: true });
  });

  test('line/limit slicing keeps line endings', () => {
    const text = 'a\r\nb\nc\nd';
    assert.equal(sliceLines(text), text);
    assert.equal(sliceLines(text, 2, 2), 'b\nc\n');
    assert.equal(sliceLines(text, 3), 'c\nd');
    assert.equal(sliceLines(text, null, 1), 'a\r\n');
    assert.equal(sliceLines(text, 10, 1), '');
  });
});

suite('ClientHandlers', () => {
  let dir: string;
  let handlers: ClientHandlers;
  let broker: ScriptedBroker;
  const terminals = new TerminalManager();

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-handlers-')));
    await fs.writeFile(path.join(dir, 'a.txt'), '1\n2\n3\n');
    broker = new ScriptedBroker();
    handlers = new ClientHandlers(
      new NodeFileAccess(),
      terminals,
      (id) => (id === 's1' ? { cwd: dir, additionalDirectories: [] } : undefined),
      () => broker,
      new MemoryLogger(),
    );
  });
  teardown(async () => {
    handlers.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });
  suiteTeardown(() => {
    terminals.dispose();
  });

  test('reads with line/limit and rejects outside roots or unknown sessions', async () => {
    assert.deepEqual(
      await handlers.readTextFile({
        sessionId: 's1',
        path: path.join(dir, 'a.txt'),
        line: 2,
        limit: 1,
      }),
      { content: '2\n' },
    );
    await assert.rejects(
      handlers.readTextFile({ sessionId: 's1', path: '/etc/hosts' }),
      /outside the session/,
    );
    await assert.rejects(
      handlers.readTextFile({ sessionId: 'nope', path: path.join(dir, 'a.txt') }),
      (e: { data?: unknown }) => JSON.stringify(e.data).includes('nope'),
    );
    await assert.rejects(
      handlers.readTextFile({ sessionId: 's1', path: path.join(dir, 'missing.txt') }),
      /not found/i,
    );
  });

  test('writes emit a modified-file event', async () => {
    const events: string[] = [];
    handlers.onDidWriteFile((e) => events.push(e.path));
    const target = path.join(dir, 'sub', 'b.txt');
    await handlers.writeTextFile({ sessionId: 's1', path: target, content: 'x' });
    assert.equal(await fs.readFile(target, 'utf8'), 'x');
    assert.deepEqual(events, [target]);
  });

  test('pending permissions resolve as cancelled when the session is cancelled', async () => {
    broker.permissionAnswer = 'wait';
    const pending = handlers.requestPermission(
      {
        sessionId: 's1',
        title: 't',
        options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
        raw: {},
      },
      new AbortController().signal,
    );
    await waitFor(() => handlers.pendingInteractionCount === 1);
    handlers.cancelPendingInteractions('s1');
    assert.deepEqual(await pending, { outcome: 'cancelled' });
    assert.equal(handlers.pendingInteractionCount, 0);
  });

  test('a request-level abort ($/cancel_request) cancels an elicitation', async () => {
    const controller = new AbortController();
    broker.elicit = (_req: unknown, signal?: AbortSignal) =>
      new Promise((resolve) => {
        signal!.addEventListener('abort', () => {
          resolve({ action: 'accept', content: {} });
        });
      });
    const pending = handlers.elicit(
      { sessionId: 's1', message: 'm', mode: 'form', raw: {} },
      controller.signal,
    );
    controller.abort();
    assert.deepEqual(
      await pending,
      { action: 'cancel' },
      'aborted interactions never report accept',
    );
  });
});

suite('TerminalManager', function () {
  this.timeout(10_000);
  const tm = new TerminalManager();
  suiteTeardown(() => {
    tm.dispose();
  });

  test('runs a command with args, env and cwd; captures output and exit', async function () {
    if (process.platform === 'win32') this.skip();
    const cwd = await fs.realpath(os.tmpdir());
    const outputs: string[] = [];
    const creates: unknown[] = [];
    const sub = tm.onCreate((e) => creates.push(e));
    tm.onOutput((e) => outputs.push(e.chunk));
    const { terminalId } = tm.create(
      {
        sessionId: 's',
        command: '/bin/sh',
        args: ['-c', 'echo "$FOO $(pwd)"; echo err >&2; exit 3'],
        env: [{ name: 'FOO', value: 'bar' }],
      },
      cwd,
    );
    sub.dispose();
    assert.deepEqual(
      creates,
      [
        {
          sessionId: 's',
          terminalId,
          command: '/bin/sh',
          args: ['-c', 'echo "$FOO $(pwd)"; echo err >&2; exit 3'],
          cwd,
        },
      ],
      'the create event carries command, args and the effective cwd, never env (#115)',
    );
    assert.equal(outputs.length, 0, 'the create event comes before any output');
    const exit = await tm.waitForExit('s', terminalId);
    assert.equal(exit.exitCode, 3);
    const out = tm.output('s', terminalId);
    assert.match(out.output, new RegExp(`bar ${cwd}`));
    assert.match(out.output, /err/);
    assert.equal(out.exitStatus?.exitCode, 3);
    assert.ok(outputs.join('').includes('bar'));
    tm.release('s', terminalId);
    assert.throws(() => tm.output('s', terminalId), /Unknown terminal/);
  });

  test('terminal IDs never repeat across managers (one per connection; #115 review)', async function () {
    if (process.platform === 'win32') this.skip();
    const other = new TerminalManager();
    try {
      const params = { sessionId: 's', command: '/bin/sh', args: ['-c', 'exit 0'] };
      const a = tm.create(params, os.tmpdir()).terminalId;
      const b = other.create(params, os.tmpdir()).terminalId;
      assert.notEqual(
        a,
        b,
        'a resumed session keeps its old cards, so a new connection must not reuse their IDs',
      );
      assert.notEqual(tm.create(params, os.tmpdir()).terminalId, a);
      await other.waitForExit('s', b);
    } finally {
      other.dispose();
    }
  });

  test('a bare command line runs through the shell; output is truncated from the start', async function () {
    if (process.platform === 'win32') this.skip();
    const { terminalId } = tm.create(
      { sessionId: 's', command: 'printf "0123456789"', outputByteLimit: 4 },
      os.tmpdir(),
    );
    await tm.waitForExit('s', terminalId);
    assert.deepEqual(tm.output('s', terminalId), {
      output: '6789',
      truncated: true,
      exitStatus: { exitCode: 0, signal: null },
    });
  });

  test('kill stops a running command; terminals are scoped to their session', async function () {
    if (process.platform === 'win32') this.skip();
    const { terminalId } = tm.create(
      { sessionId: 's', command: '/bin/sh', args: ['-c', 'sleep 30'] },
      os.tmpdir(),
    );
    assert.throws(() => {
      tm.kill('other', terminalId);
    }, /Unknown terminal/);
    tm.kill('s', terminalId);
    const exit = await tm.waitForExit('s', terminalId);
    assert.equal(exit.signal, 'SIGTERM');
  });

  test('truncation never splits a multi-byte character', () => {
    const r = truncateFromStart('aé€', 4);
    assert.equal(r.truncated, true);
    assert.equal(r.text, '€');
  });
});
