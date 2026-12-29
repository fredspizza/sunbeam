/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
import comments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import headers from 'eslint-plugin-headers';
import nounsanitized from 'eslint-plugin-no-unsanitized';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** Source folders of the webview UIs (run in the browser sandbox): the chat (and its prompt editor, #97) and the New Session form (#32). */
const WEBVIEW = ['src/chat/webview/**/*.ts', 'src/views/newSession/webview/**/*.ts'];

export default defineConfig(
  globalIgnores([
    'dist/',
    'out/',
    '.vscode-test/',
    'coverage/',
    'node_modules/',
    '**/*.vsix',
    'src/git/vendor/',
    // The project website (#289): a standalone Astro project with its own tooling.
    'site/',
  ]),
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },

  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        // Uses the nearest tsconfig.json per file: root (extension), test/, and each webview folder.
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  // Every eslint-disable must name its rules and explain why (this is how `any` is "allowed with a comment").
  comments.recommended,
  {
    rules: {
      '@eslint-community/eslint-comments/require-description': ['error', { ignore: [] }],
      '@eslint-community/eslint-comments/no-unlimited-disable': 'error',
    },
  },

  // Copyright header on every file (#335), the same shape as the Java projects' Checkstyle rule: a `/* … */` block
  // with `Copyright <year>[-<year>] <holder>` and `SPDX-License-Identifier: MIT`. The patterns have no default
  // values on purpose: then `--fix` (also run by the pre-commit hook) cannot rewrite the header, because this
  // plugin's fix replaces a file's leading comment (a file description, JSDoc, an eslint-disable) instead of adding
  // above it. No `trailingNewlines` for the same reason: its fix inserts blank lines after any leading comment.
  // New files: copy the header from any existing file.
  // A file with only comments (e.g. a .d.ts of `/// <reference …>` lines) fails with "No header found" even with the
  // right header: the plugin needs a code token. An inline eslint-disable cannot help (the error is reported at
  // line 1, before it), so give such a file the header and turn the rule off for it in a block after this one:
  // `{ files: ['path/to/file.d.ts'], rules: { 'headers/header-format': 'off' } }`, with a comment saying why.
  {
    files: ['**/*.{ts,js,mjs,cjs}'],
    plugins: { headers },
    rules: {
      'headers/header-format': [
        'error',
        {
          source: 'string',
          style: 'jsdoc',
          blockPrefix: '\n',
          linePrefix: ' * ',
          blockSuffix: '\n ',
          content: 'Copyright (year) (holder)\nSPDX-License-Identifier: (license)',
          patterns: {
            year: { pattern: '\\d{4}(-\\d{4})?' },
            holder: { pattern: '\\S.*' },
            // The plugin matches `content` as a prefix of the comment, so a literal `MIT` would also pass `MIT-0`,
            // `MIT OR …` or extra lines; the lookahead requires the comment to end right after `MIT`.
            license: { pattern: 'MIT(?=\\n $)' },
          },
        },
      ],
    },
  },

  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        // A `default` is required only when the switch is not exhaustive (e.g. over `string`).
        { allowDefaultCaseForExhaustiveSwitch: false, requireDefaultForNonUnion: true },
      ],
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      // Numbers in template literals are safe; objects, null and undefined still need explicit handling.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // `||` on strings deliberately treats '' as "not set" (cwd, env vars, titles).
      '@typescript-eslint/prefer-nullish-coalescing': [
        'error',
        { ignorePrimitives: { string: true } },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      eqeqeq: ['error', 'smart'],
      'no-console': 'error',
    },
  },

  // Only git/ may talk to the built-in Git extension or the git CLI (overview §4, §7).
  {
    files: ['src/**/*.ts'],
    ignores: ['src/git/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Literal[value='vscode.git']",
          message: 'Only src/git/ may access the vscode.git extension API.',
        },
        {
          selector:
            "CallExpression[callee.name=/^(spawn|spawnSync|exec|execSync|execFile|execFileSync)$/][arguments.0.value='git']",
          message: 'Only src/git/ may run the git CLI.',
        },
      ],
    },
  },

  // Webviews: browser code that renders agent output and user input — never inject unsanitized HTML.
  {
    files: WEBVIEW,
    ...nounsanitized.configs.recommended,
    languageOptions: { globals: globals.browser },
    rules: {
      'no-unsanitized/method': 'error',
      'no-unsanitized/property': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.object.name='document'][callee.property.name=/^(write|writeln)$/]",
          message: 'document.write is not allowed in the webview.',
        },
      ],
    },
  },

  // Tests and the mock agent: console output is fine.
  {
    files: ['test/**/*.ts'],
    rules: {
      'no-console': 'off',
      // In tests `!` states what the fixture guarantees; a wrong guess fails the test instead of misbehaving.
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },

  // Plain JavaScript (build scripts, configs): no type information.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  // Must be last: turns off rules that would fight Prettier.
  prettier,
);
