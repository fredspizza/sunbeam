/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Architecture rules from docs/specs/00-overview.md §4, enforced on src/ (`npm run arch`).
// dependency-cruiser 18 — https://github.com/sverweij/dependency-cruiser
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment:
        'Circular dependencies make modules impossible to reason about or test in isolation.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'ui-not-to-acp',
      severity: 'error',
      comment:
        'Views, chat, links and attention read from model/ (SessionStore) only — never from ACP connections.',
      from: { path: '^src/(views|chat|links|attention)/' },
      to: { path: '^src/acp/' },
    },
    {
      name: 'only-acp-imports-sdk',
      severity: 'error',
      comment: 'All ACP v1/v2 differences live in acp/; nothing else may use the ACP SDK directly.',
      from: { path: '^src/', pathNot: '^src/acp/' },
      to: { path: 'node_modules/@agentclientprotocol/sdk/' },
    },
    {
      name: 'only-git-accesses-git-api',
      severity: 'error',
      comment:
        'Only git/ may use the vscode.git extension API typings or the git CLI wrapper (put them under ' +
        'src/git/api/, src/git/vendor/ or src/git/cli/). Literal access is also blocked by ESLint.',
      from: { path: '^src/', pathNot: '^src/git/' },
      to: { path: '^src/git/(api|vendor|cli)/' },
    },
    {
      name: 'model-not-to-ui',
      severity: 'error',
      comment: 'The model is UI-agnostic.',
      from: { path: '^src/model/' },
      to: { path: '^src/(views|chat|links|attention)/' },
    },
    {
      name: 'webview-no-vscode',
      severity: 'error',
      comment:
        'The webviews run in a browser sandbox: they talk to the extension via postMessage only.',
      from: { path: '^src/(chat|views/newSession)/webview/' },
      // `vscode` resolves to its typings package.
      to: { path: ['^vscode$', 'node_modules/@types/vscode/'] },
    },
    {
      name: 'webview-no-node-builtins',
      severity: 'error',
      comment: 'The webviews run in a browser sandbox without Node.js.',
      from: { path: '^src/(chat|views/newSession)/webview/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'webview-only-webview',
      severity: 'error',
      comment:
        'A webview bundle must not pull in extension-host modules (webview code may share webview modules).',
      from: { path: '^src/(chat|views/newSession)/webview/' },
      to: { path: '^src/', pathNot: '^src/(chat|views/newSession)/webview/' },
    },
    {
      name: 'no-test-from-src',
      severity: 'error',
      comment: 'Production code must not depend on test code.',
      from: { path: '^src/' },
      to: { path: '^test/' },
    },
    {
      name: 'not-to-dev-dep',
      severity: 'error',
      comment:
        'src/ is bundled into the VSIX: runtime imports must come from "dependencies". Type-only imports ' +
        '(e.g. @types/*) are fine.',
      from: { path: '^src/' },
      to: {
        dependencyTypes: ['npm-dev'],
        dependencyTypesNot: ['type-only'],
        pathNot: 'node_modules/@types/',
      },
    },
    {
      name: 'no-non-package-json',
      severity: 'error',
      comment: 'Every npm dependency must be declared in package.json.',
      from: {},
      to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
    },
    {
      name: 'not-to-unresolvable',
      severity: 'error',
      comment: 'Imports must resolve. `vscode` is provided by the extension host at runtime.',
      from: {},
      to: { couldNotResolve: true, pathNot: '^vscode$' },
    },
    {
      name: 'no-orphans',
      severity: 'warn',
      comment: 'Module is neither imported nor importing anything — likely dead code.',
      from: {
        orphan: true,
        pathNot: [
          '\\.d\\.ts$',
          // Entry points.
          '^src/extension\\.ts$',
          '^src/chat/webview/main\\.ts$',
          '^src/views/newSession/webview/main\\.ts$',
          '^src/chat/webview/promptEditor\\.ts$',
          '^src/chat/webview/promptLibraryEditor\\.ts$',
          '^src/chat/webview/harnessManager\\.ts$',
          '^src/chat/webview/presetManager\\.ts$',
        ],
      },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    // Count `import type` too, so the architecture rules cover type-level coupling.
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      // The ACP SDK is ESM-only and exposes subpaths (e.g. /experimental/v2) through package "exports".
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'types', 'default'],
      mainFields: ['module', 'main', 'types'],
      extensions: ['.ts', '.js', '.mjs', '.cjs', '.d.ts'],
    },
    reporterOptions: {
      dot: {
        collapsePattern: 'node_modules/(?:@[^/]+/[^/]+|[^/]+)',
      },
    },
  },
};
