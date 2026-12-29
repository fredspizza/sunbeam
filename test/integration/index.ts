/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { existsSync, globSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Mocha from 'mocha';

/** Entry point loaded by @vscode/test-electron inside the Extension Development Host. */
export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 30_000 });
  // `MOCHA_GREP=<pattern> npm run test:integration` runs matching tests only.
  const grep = process.env['MOCHA_GREP'];
  if (grep) mocha.grep(grep);
  for (const file of globSync('*.test.js', { cwd: __dirname }))
    mocha.addFile(path.join(__dirname, file));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => {
      void webviewCoverageTaken().then(() => {
        if (failures) reject(new Error(`${failures} integration test(s) failed`));
        else resolve();
      });
    });
  });
}

/**
 * #339: under c8 the runner takes the webviews' coverage from the workbench before VS Code closes. Asks for that take
 * and waits for it (scripts/webviewCoverage.mjs), at most 60 s.
 */
async function webviewCoverageTaken(): Promise<void> {
  const dir = process.env['SUNBEAM_WEBVIEW_COVERAGE'];
  if (!dir) return;
  writeFileSync(path.join(dir, 'request'), '');
  const deadline = Date.now() + 60_000;
  while (!existsSync(path.join(dir, 'done'))) {
    if (Date.now() > deadline) {
      console.error('Webview coverage was not taken within 60 s');
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
