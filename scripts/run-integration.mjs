/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Runs the integration tests inside a real VS Code (Extension Development Host) via @vscode/test-electron.
import { runTests } from '@vscode/test-electron';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { shippedBundles } from './bundles.mjs';
import { SITE_ISOLATION_OFF, startWebviewCoverage } from './webviewCoverage.mjs';

const root = path.resolve(import.meta.dirname, '..');
// #39: a shell inside VS Code or another Electron app sets ELECTRON_RUN_AS_NODE=1. The test VS Code inherits this
// environment and would start as plain Node ("Cannot find module …/sunbeam-it-…"), so drop it.
delete process.env.ELECTRON_RUN_AS_NODE;
// A throwaway workspace folder; tests never touch the developer's real files.
const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sunbeam-it-')));
writeFileSync(path.join(workspace, 'a.txt'), 'line1\nline2\nline3\n');
const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'sunbeam-it-user-'));

// #339: under c8 (NODE_V8_COVERAGE set) the webviews report coverage over a loopback DevTools port too. The test VS Code
// runs them in its workbench process (site isolation off) and test/integration/index.ts asks for the take at the end
// through a handshake directory; see scripts/webviewCoverage.mjs.
const coverageDir = process.env.NODE_V8_COVERAGE;
let webviewCoverage;
const coverageArgs = [];
if (coverageDir) {
  const port = await freePort();
  coverageArgs.push(
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    SITE_ISOLATION_OFF,
  );
  const handshake = mkdtempSync(path.join(os.tmpdir(), 'sunbeam-webview-coverage-'));
  // The test VS Code and its extension host inherit this environment, as they do NODE_V8_COVERAGE.
  process.env.SUNBEAM_WEBVIEW_COVERAGE = handshake;
  const bundles = Object.fromEntries(
    shippedBundles(false)
      .filter((b) => b.platform === 'browser')
      .map((b) => [path.basename(b.outfile), path.join(root, b.outfile)]),
  );
  webviewCoverage = startWebviewCoverage({ port, outDir: coverageDir, bundles, handshake });
}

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
      ...coverageArgs,
    ],
  });
} catch (err) {
  console.error('Integration tests failed:', err);
  await webviewCoverage?.stop();
  process.exit(1);
}
await webviewCoverage?.stop();

/** A free loopback port for the DevTools endpoint. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
