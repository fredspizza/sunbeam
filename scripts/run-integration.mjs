/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Runs the integration tests inside a real VS Code (Extension Development Host) via @vscode/test-electron.
import { runTests } from '@vscode/test-electron';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// #39: a shell inside VS Code or another Electron app sets ELECTRON_RUN_AS_NODE=1. The test VS Code inherits this
// environment and would start as plain Node ("Cannot find module …/sunbeam-it-…"), so drop it.
delete process.env.ELECTRON_RUN_AS_NODE;
// A throwaway workspace folder; tests never touch the developer's real files.
const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sunbeam-it-')));
writeFileSync(path.join(workspace, 'a.txt'), 'line1\nline2\nline3\n');
const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'sunbeam-it-user-'));

try {
  await runTests({
    version: process.env.VSCODE_TEST_VERSION ?? 'stable',
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'out', 'test', 'integration', 'index.js'),
    extensionTestsEnv: Object.fromEntries(
      // SUNBEAM_REAL_AGENT=1 enables the opt-in real-agent suite (`npm run test:real-agent`, #53).
      ['MOCHA_GREP', 'SUNBEAM_REAL_AGENT']
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    ),
    launchArgs: [
      workspace,
      '--disable-extensions',
      '--disable-workspace-trust',
      `--user-data-dir=${userDataDir}`,
      // #50: a hidden or covered test window (another window on top, a second test run) must keep rendering.
      // Chromium otherwise stops requestAnimationFrame there, and the chat webview's test reports never come.
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',
    ],
  });
} catch (err) {
  console.error('Integration tests failed:', err);
  process.exit(1);
}
