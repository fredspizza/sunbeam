/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// The website's own lint (#334), as strict as the extension's (../eslint.config.mjs), plus the Astro rules and the
// strict accessibility rules for the markup. eslint-plugin-jsx-a11y does not support ESLint 10 yet, so the Astro
// plugin's a11y config uses its fork, eslint-plugin-jsx-a11y-x.
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import astro from 'eslint-plugin-astro';
import headers from 'eslint-plugin-headers';
import astroHeaders from './eslint/astroHeaders.mjs';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** The copyright header's options, the same as the extension's. */
const HEADER = {
  source: 'string',
  style: 'jsdoc',
  blockPrefix: '\n',
  linePrefix: ' * ',
  blockSuffix: '\n ',
  content: 'Copyright (year) (holder)\nSPDX-License-Identifier: (license)',
  patterns: {
    year: { pattern: '\\d{4}(-\\d{4})?' },
    holder: { pattern: '\\S.*' },
    // A literal `MIT` would also pass `MIT-0` or `MIT OR …`: the lookahead requires the comment to end after `MIT`.
    license: { pattern: 'MIT(?=\\n $)' },
  },
};

export default defineConfig(
  globalIgnores(['dist/', '.astro/', '.wrangler/', 'node_modules/']),
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },

  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  astro.configs['flat/recommended'],
  astro.configs['flat/jsx-a11y-strict'],
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.astro'],
      },
    },
  },

  // astro-eslint-parser does not support projectService; `project: true` finds the same tsconfig.json.
  // Template markup is not typed in its TypeScript program (an element is `error`), so `list.map((x) => <li>…)` would
  // be an unsafe return; the frontmatter's code is still fully checked.
  {
    files: ['**/*.astro'],
    languageOptions: { parserOptions: { projectService: false, project: true } },
    rules: {
      '@typescript-eslint/no-unsafe-return': 'off',
      // A wrapper that scrolls a wide table is a named <section> (a region) with tabindex="0", so keyboard users can
      // scroll it (axe: scrollable-region-focusable). html-validate wants the native element over role="region", and
      // this rule does not derive the role from it, so the exception names the tag.
      'astro/jsx-a11y/no-noninteractive-tabindex': ['error', { roles: [], tags: ['section'] }],
    },
  },

  // The same copyright header as the extension (#335), with the same options: see ../eslint.config.mjs for why the
  // patterns have no default values (then `--fix` cannot replace a file's leading comment). In an Astro file the
  // header is the first thing inside the frontmatter, which the plugin cannot see; eslint/astroHeaders.mjs runs the
  // same rule past the `---` fence.
  {
    files: ['**/*.{ts,js,mjs,cjs}'],
    plugins: { headers },
    rules: { 'headers/header-format': ['error', HEADER] },
  },
  {
    files: ['**/*.astro'],
    plugins: { 'astro-headers': astroHeaders },
    rules: { 'astro-headers/header-format': ['error', HEADER] },
  },

  {
    files: ['**/*.{ts,astro}'],
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/prefer-nullish-coalescing': [
        'error',
        { ignorePrimitives: { string: true } },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      eqeqeq: ['error', 'smart'],
      'no-console': 'error',
    },
  },

  // Plain JavaScript (configs): no type information.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  // Must be last: turns off rules that would fight Prettier.
  prettier,
);
