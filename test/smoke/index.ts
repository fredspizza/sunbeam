/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { globSync } from 'node:fs';
import path from 'node:path';
import Mocha from 'mocha';

/** Entry point of the VSIX smoke test: runs inside a clean VS Code with the packaged extension installed. */
export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 60_000 });
  for (const file of globSync('*.test.js', { cwd: __dirname }))
    mocha.addFile(path.join(__dirname, file));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => {
      if (failures) reject(new Error(`${failures} smoke test(s) failed`));
      else resolve();
    });
  });
}
