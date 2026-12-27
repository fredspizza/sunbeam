/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Packaging gate (`npm run package:check`):
// 1. production build;
// 2. `vsce ls` must list only allowlisted files (keep in sync with .vscodeignore), and every built bundle and
//    stylesheet in dist/ (#246: a webview's CSS left out of .vscodeignore ships the webview unstyled);
// 3. bundle size budgets;
// 4. `vsce package` must succeed without warnings.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/** Bundle size budgets in bytes — change limits here. */
const BUDGETS = {
  'dist/extension.js': 2 * 1024 * 1024,
  'dist/webview.js': 1 * 1024 * 1024,
  // Loaded on demand by the chat webview (#69); ~5.3 MB, 1.5 MB of it elkjs (Mermaid's ELK layout).
  'dist/mermaid.js': 6 * 1024 * 1024,
  'dist/newSession.js': 256 * 1024,
  // stdio relay for the built-in MCP server (#66): no dependencies.
  'dist/mcpBridge.js': 32 * 1024,
  // CodeMirror plus the chat's Markdown renderer for the preview (highlight.js, KaTeX since #69).
  'dist/promptEditor.js': 1 * 1024 * 1024,
  // Prompt Library editor (#131): CodeMirror without the Markdown preview.
  'dist/promptLibrary.js': 512 * 1024,
  // Manage Harnesses (#160): a form without CodeMirror.
  'dist/harnessManager.js': 128 * 1024,
  // Quota panel (#183): a small side bar view.
  'dist/quotaPanel.js': 64 * 1024,
  // Manage Presets (#237, #240): list and editor, no CodeMirror.
  'dist/presetManager.js': 128 * 1024,
  // Manage MCP Servers (#159): a form without CodeMirror.
  'dist/mcpManager.js': 128 * 1024,
};

/** Files allowed in the VSIX (paths relative to the extension root). */
const ALLOWLIST = [
  /^package\.json$/,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^LICENSE(\.(md|txt))?$/,
  /^THIRD_PARTY_NOTICES\.md$/,
  /^dist\/[^/]+\.js$/,
  // Webview styles (chat, New Session form, prompt editor, Prompt Library editor) and the codicon font they
  // reference.
  /^dist\/webview\.css$/,
  /^dist\/newSession\.css$/,
  /^dist\/promptEditor\.css$/,
  /^dist\/promptLibrary\.css$/,
  /^dist\/harnessManager\.css$/,
  /^dist\/presetManager\.css$/,
  /^dist\/mcpManager\.css$/,
  /^dist\/quotaPanel\.css$/,
  /^dist\/codicon\.ttf$/,
  // Badged prompt icons (#140): webviews and contributes.icons share this one copy.
  /^dist\/sunbeam-icons\.woff$/,
  /^media\//,
  /^(icon|logo)\.(png|svg)$/,
];

const root = path.resolve(import.meta.dirname, '..');
const vsce = createRequire(import.meta.url).resolve('@vscode/vsce/vsce');
const failures = [];

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

// 1. Production build.
const build = run(process.execPath, ['scripts/build.mjs', '--production']);
if (build.status !== 0) {
  console.error(build.output);
  process.exit(1);
}

// 2. Package contents.
const ls = run(process.execPath, [vsce, 'ls', '--no-dependencies']);
if (ls.status !== 0) failures.push(`vsce ls failed:\n${ls.output}`);
const files = ls.output
  .split('\n')
  .map((l) => l.trim())
  .filter(Boolean);
for (const file of files) {
  if (!ALLOWLIST.some((re) => re.test(file))) failures.push(`not allowlisted in the VSIX: ${file}`);
}
console.log(`VSIX contents (${files.length} files): ${files.join(', ')}`);
// Everything the build wrote that the extension loads must ship: a stylesheet missing from .vscodeignore would leave
// its webview unstyled without any error.
const packaged = new Set(files);
for (const name of readdirSync(path.join(root, 'dist'))) {
  const file = `dist/${name}`;
  if (/\.(js|css)$/.test(name) && !packaged.has(file))
    failures.push(`built but not in the VSIX (add it to .vscodeignore): ${file}`);
}

// 3. Size budgets.
for (const [file, limit] of Object.entries(BUDGETS)) {
  let size;
  try {
    size = statSync(path.join(root, file)).size;
  } catch {
    failures.push(`missing bundle: ${file}`);
    continue;
  }
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  console.log(`${file}: ${kb(size)} (budget ${kb(limit)})`);
  if (size > limit) failures.push(`${file} is ${kb(size)}, over its ${kb(limit)} budget`);
}

// 4. Warning-free package.
const outDir = path.join(root, 'out');
mkdirSync(outDir, { recursive: true });
const vsix = path.join(outDir, 'package-check.vsix');
const pack = run(process.execPath, [vsce, 'package', '--no-dependencies', '-o', vsix]);
if (pack.status !== 0) failures.push(`vsce package failed:\n${pack.output}`);
const warnings = pack.output.split('\n').filter((l) => /\bWARNING\b/.test(l));
for (const w of warnings) failures.push(`vsce package: ${w.trim()}`);
rmSync(vsix, { force: true });

if (failures.length) {
  console.error(`\npackage:check failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('package:check passed');
