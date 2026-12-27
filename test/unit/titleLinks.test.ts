/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  chatItems,
  titleLink,
  titleParts,
  titlePathTokens,
  type ChatContext,
} from '../../src/chat/chatPresentation';
import { FileExistenceCache, isFileInRoots } from '../../src/chat/fileExistence';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { SessionStore } from '../../src/model/SessionStore';
import { MemoryLogger } from '../support/fakes';

const ROOT = path.resolve('/repo');
const EXTRA = path.resolve('/extra');
const roots = { cwd: ROOT, additionalDirectories: [EXTRA] };
const existing = new Set([
  path.join(ROOT, 'src/a.ts'),
  path.join(ROOT, 'README.md'),
  path.join(EXTRA, 'lib/b.ts'),
  path.resolve('/etc/hosts'),
]);
const exists = (p: string) => existing.has(p);

suite('tool-call title links (#24)', () => {
  test('path-like tokens: separators, file names, line suffixes, punctuation; not URLs or flags', () => {
    const tokens = titlePathTokens(
      'Edit src/a.ts, then read `README.md:12` (see /x/y.ts:3:4). Also https://a.b/c -rf Edit',
    );
    assert.deepEqual(
      tokens.map((t) => [t.path, t.line]),
      [
        ['src/a.ts', undefined],
        ['README.md', 12],
        ['/x/y.ts', 3],
      ],
    );
    const title = 'Edit src/a.ts, then';
    const [first] = titlePathTokens(title);
    assert.equal(title.slice(first!.start, first!.end), 'src/a.ts', 'offsets exclude punctuation');
  });

  test('links only existing files inside the roots; relative paths try cwd, then extra directories', () => {
    const parts = titleParts(
      'Edit src/a.ts and lib/b.ts:7, not missing.ts, ../out.ts or /etc/hosts',
      roots,
      exists,
    );
    assert.ok(parts);
    const links = parts.filter((p) => p.link);
    assert.deepEqual(
      links.map((p) => [p.text, p.link?.index, p.link?.path, p.link?.line]),
      [
        ['src/a.ts', 0, path.join(ROOT, 'src/a.ts'), undefined],
        ['lib/b.ts:7', 1, path.join(EXTRA, 'lib/b.ts'), 7],
      ],
    );
    assert.equal(
      parts.map((p) => p.text).join(''),
      'Edit src/a.ts and lib/b.ts:7, not missing.ts, ../out.ts or /etc/hosts',
      'the parts rebuild the title',
    );
  });

  test('no links: undefined parts (unknown existence, no check, no roots, nothing path-like)', () => {
    assert.equal(
      titleParts('Edit src/a.ts', roots, () => undefined),
      undefined,
    );
    assert.equal(titleParts('Edit src/a.ts', roots, undefined), undefined);
    assert.equal(titleParts('Edit src/a.ts', undefined, exists), undefined);
    assert.equal(titleParts('Run the tests', roots, exists), undefined);
  });

  test('tool items carry title parts; the host resolves a link from its index only', () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    store.addSession(
      {
        id: 's',
        harnessId: 'mock',
        cwd: ROOT,
        additionalDirectories: [EXTRA],
        archived: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
      { connected: true },
    );
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c',
        replace: true,
        patch: { title: 'Read README.md' },
      },
      { type: 'ToolCallUpsert', toolCallId: 'd', replace: true, patch: { title: 'Think' } },
    ]);
    const ctx: ChatContext = { store, harnessDisplayName: () => 'Mock', fileExists: exists };
    const [withLink, without] = chatItems(ctx, store.get('s')!);
    assert.ok(withLink?.kind === 'tool' && without?.kind === 'tool');
    assert.deepEqual(withLink.titleParts, [
      { text: 'Read ' },
      { text: 'README.md', link: { index: 0, path: path.join(ROOT, 'README.md') } },
    ]);
    assert.equal(without.titleParts, undefined);
    assert.deepEqual(titleLink(ctx, store.get('s')!, 'c', 0), {
      path: path.join(ROOT, 'README.md'),
      line: undefined,
      roots: [ROOT, EXTRA],
    });
    assert.equal(titleLink(ctx, store.get('s')!, 'c', 1), undefined, 'no such link');
    assert.equal(titleLink(ctx, store.get('s')!, 'x', 0), undefined, 'no such tool call');
  });

  test('openTitlePath messages carry a tool call id and an integer index only', () => {
    assert.deepEqual(parseWebviewMessage({ type: 'openTitlePath', toolCallId: 'c', index: 0 }), {
      type: 'openTitlePath',
      toolCallId: 'c',
      index: 0,
    });
    assert.equal(
      parseWebviewMessage({ type: 'openTitlePath', toolCallId: 'c', path: '/etc/hosts' }),
      undefined,
    );
  });
});

suite('file existence cache (#24)', () => {
  test('unknown until checked; re-renders only when the answer changes what is shown', async () => {
    let now = 0;
    let found = false;
    let checks = 0;
    let changes = 0;
    const cache = new FileExistenceCache(
      () => changes++,
      () => {
        checks++;
        return Promise.resolve(found);
      },
      () => now,
    );
    const settle = () => new Promise((r) => setImmediate(r));
    assert.equal(cache.get('/f', ['/']), undefined);
    assert.equal(cache.get('/f', ['/']), undefined, 'one check in flight');
    await settle();
    assert.equal(checks, 1);
    assert.equal(changes, 0, 'missing looks the same as unknown');
    assert.equal(cache.get('/f', ['/']), false);
    await settle();
    assert.equal(checks, 1, 'fresh negative answer');
    now += 2_000;
    found = true;
    assert.equal(cache.get('/f', ['/']), false, 'stale answer until the re-check');
    await settle();
    assert.equal(changes, 1, 'created: re-render');
    assert.equal(cache.get('/f', ['/']), true);
    now += 10_000;
    cache.get('/f', ['/']);
    await settle();
    assert.equal(checks, 2, 'positive answers last longer');
  });

  test('isFileInRoots: regular files inside the roots, not directories or symlinks out', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-title-')));
    const root = path.join(dir, 'root');
    const outside = path.join(dir, 'outside.txt');
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    await fs.writeFile(path.join(root, 'a.txt'), 'a');
    await fs.writeFile(outside, 'secret');
    await fs.symlink(outside, path.join(root, 'link.txt'));
    try {
      assert.equal(await isFileInRoots(path.join(root, 'a.txt'), [root]), true);
      assert.equal(await isFileInRoots(path.join(root, 'sub'), [root]), false, 'directory');
      assert.equal(await isFileInRoots(path.join(root, 'nope.txt'), [root]), false, 'missing');
      assert.equal(await isFileInRoots(outside, [root]), false, 'outside');
      assert.equal(await isFileInRoots(path.join(root, 'link.txt'), [root]), false, 'symlink out');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
