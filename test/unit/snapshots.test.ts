/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitCli } from '../../src/git/cli/gitCli';
import { repoTopLevel, snapshotTree, textAt, treeChanges } from '../../src/git/snapshots';

suite('shell change snapshots (#112)', () => {
  const cli = new GitCli('git');
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

  setup(async () => {
    repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-snap-')));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await fs.writeFile(path.join(repo, 'gone.txt'), 'x\n');
    await fs.writeFile(path.join(repo, '.gitignore'), 'ignored/\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
  });

  teardown(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  test('finds the repository and nothing outside git', async () => {
    await fs.mkdir(path.join(repo, 'sub'));
    assert.equal(await repoTopLevel(cli, path.join(repo, 'sub')), repo);
    assert.equal(await repoTopLevel(cli, os.tmpdir()), undefined);
    // An ignored folder counts as outside git: its files never reach a snapshot.
    await fs.mkdir(path.join(repo, 'ignored', 'deep'), { recursive: true });
    assert.equal(await repoTopLevel(cli, path.join(repo, 'ignored', 'deep')), undefined);
  });

  test('the diff between snapshots is exactly what changed in between', async () => {
    // Uncommitted before the command: not credited to it.
    await fs.writeFile(path.join(repo, 'a.txt'), 'two\n');
    await fs.writeFile(path.join(repo, 'early.txt'), 'e\n');
    const before = await snapshotTree(cli, repo);
    await fs.writeFile(path.join(repo, 'a.txt'), 'three\n');
    await fs.writeFile(path.join(repo, 'new.py'), 'print(1)\n');
    await fs.rm(path.join(repo, 'gone.txt'));
    await fs.mkdir(path.join(repo, 'ignored'));
    await fs.writeFile(path.join(repo, 'ignored', 'x.log'), 'x');
    const after = await snapshotTree(cli, repo);
    const changes = await treeChanges(cli, repo, before, after);
    assert.deepEqual(
      changes.sort((x, y) => x.path.localeCompare(y.path)),
      [
        { path: 'a.txt', kind: 'modified' },
        { path: 'gone.txt', kind: 'deleted' },
        { path: 'new.py', kind: 'added' },
      ],
    );
    assert.equal(await textAt(cli, repo, before, path.join(repo, 'a.txt')), 'two\n');
    assert.equal(await textAt(cli, repo, after, path.join(repo, 'a.txt')), 'three\n');
    assert.equal(await textAt(cli, repo, before, path.join(repo, 'new.py')), '');
  });

  test('records a same-size rewrite that the index stat cache would miss (#250)', async () => {
    // Force git's "racy clean" case deterministically: an index entry whose stat data matches the
    // rewritten file (same size and mtime; ctime ignored) and an index file no newer than that entry. Git
    // re-hashes such entries by content; a snapshot must too, or it records the committed text.
    git('config', 'core.trustctime', 'false');
    const file = path.join(repo, 'a.txt');
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(file, past, past);
    git('add', 'a.txt');
    git('commit', '-q', '--allow-empty', '-m', 'stat entry in the past');
    await fs.writeFile(file, 'two\n');
    await fs.utimes(file, past, past);
    await fs.utimes(path.join(repo, '.git', 'index'), past, past);
    const tree = await snapshotTree(cli, repo);
    assert.equal(await textAt(cli, repo, tree, file), 'two\n');
  });

  test('leaves the index, HEAD and stash untouched', async () => {
    await fs.writeFile(path.join(repo, 'a.txt'), 'changed\n');
    await fs.writeFile(path.join(repo, 'untracked.txt'), 'u\n');
    const status = git('status', '--porcelain');
    const head = git('rev-parse', 'HEAD');
    await snapshotTree(cli, repo);
    assert.equal(git('status', '--porcelain'), status);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('stash', 'list'), '');
  });

  test('no change: same tree, no files', async () => {
    const a = await snapshotTree(cli, repo);
    const b = await snapshotTree(cli, repo);
    assert.equal(a, b);
    assert.deepEqual(await treeChanges(cli, repo, a, b), []);
  });
});
