/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { globSync } from 'node:fs';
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
      if (failures) reject(new Error(`${failures} integration test(s) failed`));
      else resolve();
    });
  });
}
