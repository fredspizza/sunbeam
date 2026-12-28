/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// esbuild options for the shipped bundles, shared by scripts/build.mjs, scripts/third-party-notices.mjs and
// scripts/sbom.mjs.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

/** @param {boolean} production @returns {import('esbuild').BuildOptions} */
export function nodeOptions(production) {
  return {
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: !production,
    minify: production,
    logLevel: 'info',
    external: ['vscode'],
    // The ACP SDK is ESM-only; esbuild converts it to CJS inside our bundle.
    mainFields: ['module', 'main'],
  };
}

/** The bundles that ship in the VSIX. @param {boolean} production @returns {import('esbuild').BuildOptions[]} */
export function shippedBundles(production) {
  return [
    { ...nodeOptions(production), entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js' },
    {
      // stdio ↔ loopback HTTP relay for the built-in Sunbeam MCP server (#66), launched by stdio-only agents.
      ...nodeOptions(production),
      entryPoints: ['src/mcp/bridge/stdioBridge.ts'],
      outfile: 'dist/mcpBridge.js',
    },
    {
      // Chat webview UI: runs in the browser sandbox of a VS Code webview.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/main.ts'],
      outfile: 'dist/webview.js',
      // CSS imported by the webview (our styles + codicons) lands in dist/webview.css; the codicon font is
      // copied next to it.
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
    {
      // Mermaid (#69): too big for the chat bundle, so the chat webview loads it on the first diagram.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/mermaidChunk.ts'],
      outfile: 'dist/mermaid.js',
    },
    {
      // New Session form (#32): a second webview, same sandbox rules; styles land in dist/newSession.css.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/views/newSession/webview/main.ts'],
      outfile: 'dist/newSession.js',
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
    {
      // Prompt editor panel (#97): a third webview (CodeMirror), same sandbox rules; styles land in
      // dist/promptEditor.css.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/promptEditor.ts'],
      outfile: 'dist/promptEditor.js',
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
    {
      // Prompt Library editor (#131): a fourth webview (a form with CodeMirror), same sandbox rules; styles land
      // in dist/promptLibrary.css.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/promptLibraryEditor.ts'],
      outfile: 'dist/promptLibrary.js',
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
    {
      // Manage Harnesses (#160): a fifth webview (a plain form, no CodeMirror), same sandbox rules; styles land in
      // dist/harnessManager.css.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/harnessManager.ts'],
      outfile: 'dist/harnessManager.js',
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
    {
      // Manage MCP Servers (#159 PR B): a plain form like Manage Harnesses, same sandbox rules; styles land in
      // dist/mcpManager.css.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/mcpManager.ts'],
      outfile: 'dist/mcpManager.js',
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
    {
      // Manage Presets (#237): a seventh webview (a plain form, like Manage Harnesses), same sandbox rules; styles
      // land in dist/presetManager.css.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/presetManager.ts'],
      outfile: 'dist/presetManager.js',
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
    {
      // Quota panel (#183): a sixth webview (a side bar view), same sandbox rules; styles land in
      // dist/quotaPanel.css.
      ...nodeOptions(production),
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      external: [],
      entryPoints: ['src/chat/webview/quotaPanel.ts'],
      outfile: 'dist/quotaPanel.js',
      loader: { '.ttf': 'file', '.woff': 'file' },
      assetNames: '[name]',
    },
  ];
}

/**
 * Input files (relative to `root`) that put code into a production bundle, from esbuild's metafile. Tree-shaken
 * modules (no bytes in any output, e.g. lang-markdown's HTML support, #97) are left out: they do not ship.
 * @param {string} root @returns {Promise<Set<string>>}
 */
export async function shippedInputs(root) {
  const inputs = new Set();
  for (const options of shippedBundles(true)) {
    const result = await esbuild.build({
      ...options,
      absWorkingDir: root,
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    for (const output of Object.values(result.metafile.outputs)) {
      for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
        if (bytesInOutput > 0) inputs.add(input);
      }
    }
  }
  return inputs;
}

/**
 * Every shipped package version, keyed by `name@version`. Each input resolves to its innermost package folder and that
 * folder's package-lock.json entry, so a nested copy (node_modules/mermaid/node_modules/katex) counts as its own
 * package with its own version (#337). When one version is installed in several folders, `dir` is the least nested one
 * (then the first in sort order), so a top-level copy wins. Throws when a folder has no lockfile version, or when the
 * installed package.json disagrees with the lockfile (a stale node_modules: the bundle would ship other code than the
 * version listed).
 * @param {string} root
 * @returns {Promise<Map<string, { name: string, version: string, dir: string }>>}
 */
export async function shippedPackages(root) {
  /** @type {{ packages: Record<string, { name?: string, version?: string }> }} */
  const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const dirs = new Set();
  for (const input of await shippedInputs(root)) {
    const match = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input);
    if (match) dirs.add(match[0].slice(match[0].indexOf('node_modules/')));
  }
  const packages = new Map();
  /** @param {string} dir */
  const depth = (dir) => dir.split('node_modules/').length;
  const sorted = [...dirs].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
  for (const dir of sorted) {
    const entry = lock.packages[dir];
    if (entry === undefined) throw new Error(`${dir}: not in package-lock.json`);
    const { version } = entry;
    if (typeof version !== 'string' || !version) {
      throw new Error(`${dir}: no version in package-lock.json`);
    }
    const name = entry.name ?? dir.slice(dir.lastIndexOf('node_modules/') + 'node_modules/'.length);
    /** @type {{ version?: unknown }} */
    const installed = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
    if (installed.version !== version) {
      throw new Error(
        `${dir}: installed version ${String(installed.version)} does not match package-lock.json (${version}); run \`npm ci\`.`,
      );
    }
    const id = `${name}@${version}`;
    if (!packages.has(id)) packages.set(id, { name, version, dir });
  }
  return packages;
}
