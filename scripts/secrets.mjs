/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Secret scan of the whole git history (`npm run secrets`, part of `npm run release`, #333).
// - Merge commits are scanned as their diff against the first parent: plain `git log -p` prints no diff for a merge,
//   so a secret added while resolving a conflict would go unseen.
// - A shallow clone fails: gitleaks can only scan the commits that are present, so the scan would pass on a fraction
//   of the history (GitHub Actions' checkout is shallow by default; use `fetch-depth: 0`).
// Known fake tokens (the redaction tests) are listed by fingerprint in .gitleaksignore.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { requireTool } from './require-tool.mjs';

const root = path.resolve(import.meta.dirname, '..');

requireTool('gitleaks');

const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
  cwd: root,
  encoding: 'utf8',
});
if (shallow.status !== 0) {
  console.error(shallow.stderr);
  console.error('Could not check whether the repository is shallow.');
  process.exit(1);
}
if (shallow.stdout.trim() !== 'false') {
  console.error(
    'The repository is a shallow clone, so the secret scan would miss most of the history.\n' +
      'Fetch the full history first: git fetch --unshallow (in GitHub Actions: actions/checkout with fetch-depth: 0).',
  );
  process.exit(1);
}

const scan = spawnSync(
  'gitleaks',
  [
    'git',
    '--redact',
    '--no-banner',
    '--log-opts=--all --full-history --diff-merges=first-parent',
    '.',
  ],
  { cwd: root, stdio: 'inherit' },
);
process.exit(scan.status ?? 1);
