/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// VSIX smoke test (`npm run package:smoke`): packages the extension, installs the .vsix into a clean VS Code
// (empty extensions and user-data folders), and runs test/smoke against the installed copy with the mock agent.
import {
  resolveCliArgsFromVSCodeExecutablePath,
  downloadAndUnzipVSCode,
  runTests,
} from '@vscode/test-electron';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// #39: as in run-integration.mjs, a shell inside an Electron app sets ELECTRON_RUN_AS_NODE=1, which would start the
// test VS Code as plain Node. The CLI used to install the VSIX sets it on its own.
delete process.env.ELECTRON_RUN_AS_NODE;
const vsce = createRequire(import.meta.url).resolve('@vscode/vsce/vsce');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`${result.stdout}${result.stderr}`);
    throw new Error(`${path.basename(command)} ${args.join(' ')} failed (${result.status})`);
  }
  return `${result.stdout}${result.stderr}`;
}

// Test bundles (dev build), then the production extension bundle that goes into the VSIX.
run(process.execPath, ['scripts/build.mjs']);
run(process.execPath, ['scripts/build.mjs', '--production']);
const vsix = path.join(root, 'out', 'smoke.vsix');
run(process.execPath, [vsce, 'package', '--no-dependencies', '-o', vsix]);

const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sunbeam-vsix-')));
const extensionsDir = path.join(temp, 'extensions');
const userDataDir = path.join(temp, 'user');
const workspace = path.join(temp, 'workspace');
mkdirSync(workspace, { recursive: true });
writeFileSync(path.join(workspace, 'a.txt'), 'line1\nline2\n');

try {
  const executable = await downloadAndUnzipVSCode(process.env.VSCODE_TEST_VERSION ?? 'stable');
  const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(executable);
  console.log(
    run(cli, [
      ...cliArgs,
      `--extensions-dir=${extensionsDir}`,
      `--user-data-dir=${userDataDir}`,
      '--install-extension',
      vsix,
    ]),
  );
  const installed = readdirSync(extensionsDir).find((d) => d.startsWith('soliscode.sunbeam-'));
  if (!installed) throw new Error(`the VSIX was not installed into ${extensionsDir}`);
  const extensionPath = path.join(extensionsDir, installed);
  // The installed folder is the development path, so VS Code runs exactly the packaged files.
  await runTests({
    version: process.env.VSCODE_TEST_VERSION ?? 'stable',
    extensionDevelopmentPath: extensionPath,
    extensionTestsPath: path.join(root, 'out', 'test', 'smoke', 'index.js'),
    extensionTestsEnv: { SUNBEAM_SMOKE_EXTENSION_PATH: extensionPath },
    launchArgs: [
      workspace,
      '--disable-workspace-trust',
      `--extensions-dir=${extensionsDir}`,
      `--user-data-dir=${userDataDir}`,
    ],
  });
  console.log('VSIX smoke test passed.');
} catch (err) {
  console.error('VSIX smoke test failed:', err);
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
