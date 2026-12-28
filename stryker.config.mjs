/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// Mutation testing with StrykerJS on the unit tests (#332). Stryker copies the project into a sandbox, mutates src/,
// builds it with esbuild (the unit tests run on the bundles in out/test/unit) and runs Mocha once per mutant, only the
// tests that cover it. The floor is on the score of covered code (scripts/mutation-check.mjs), so code that only the
// integration tests reach is reported but does not fail the gate.

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'npm',
  testRunner: 'mocha',
  mutate: ['src/**/*.ts', '!src/**/*.d.ts', '!src/git/vendor/**'],
  // Each sandbox runs the normal dev build (under a second): some unit tests use dist/mcpBridge.js and the mock agent.
  buildCommand: 'node scripts/build.mjs',
  mochaOptions: {
    spec: ['out/test/unit/**/*.test.js'],
    ui: 'tdd',
    require: ['out/test/support/openHandles.js'],
  },
  coverageAnalysis: 'perTest',
  incremental: true,
  incrementalFile: 'reports/stryker-incremental.json',
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  // Not needed by the unit tests, and large (.vscode-test alone holds several GB of VS Code downloads).
  ignorePatterns: [
    '.vscode-test',
    'site',
    'out',
    'dist',
    'coverage',
    'reports',
    '*.vsix',
    'skills',
    'docs',
    'media/screenshots',
  ],
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
