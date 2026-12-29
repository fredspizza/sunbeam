/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Builds the extension bundle, the chat webview bundle, the test bundles and the mock ACP agent with esbuild.
import * as esbuild from 'esbuild';
import { cpSync, globSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { nodeOptions, shippedBundles } from './bundles.mjs';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

const common = nodeOptions(production);

// Start from an empty dist/ so stale files (e.g. source maps from a dev build) never reach the VSIX.
rmSync('dist', { recursive: true, force: true });

const builds = shippedBundles(production);

if (!production) {
  // #339: dev webview bundles keep every function too, for the same reason as the test bundles below: coverage from
  // the webview renderers must not report a tree-shaken function of `src/` as covered. The VSIX build is unchanged.
  for (const b of builds) if (b.platform === 'browser') b.treeShaking = false;
  rmSync('out', { recursive: true, force: true });
  const testEntries = [
    ...globSync('test/unit/**/*.test.ts'),
    'test/support/openHandles.ts',
    ...globSync('test/integration/**/*.ts'),
    ...globSync('test/smoke/**/*.ts'),
  ];
  builds.push({
    ...common,
    entryPoints: testEntries,
    outdir: 'out/test',
    outbase: 'test',
    external: ['vscode', 'mocha'],
    // #331: keep every function of a bundled `src/` file. A tree-shaken function leaves no code that V8 can report
    // as not run, but its lines stay in the source map, so c8 would count them as covered and hide the zeros that
    // dist/extension.js reports for the same lines.
    treeShaking: false,
  });
  builds.push({
    ...common,
    entryPoints: ['test/mock-agent/mockAgent.ts'],
    outfile: 'out/test/mock-agent/mockAgent.js',
  });
}

function copyScenarios() {
  if (production) return;
  const dest = path.join('out', 'test', 'mock-agent', 'scenarios');
  mkdirSync(dest, { recursive: true });
  cpSync(path.join('test', 'mock-agent', 'scenarios'), dest, { recursive: true });
}

if (watch) {
  const contexts = await Promise.all(builds.map((b) => esbuild.context(b)));
  copyScenarios();
  await Promise.all(contexts.map((c) => c.watch()));
  console.log('[watch] build started');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
  copyScenarios();
}
