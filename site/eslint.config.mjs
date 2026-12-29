/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// The website's own lint (#334), with the extension's rules (../eslint.config.mjs) that apply here, plus the Astro
// rules and the strict accessibility rules for the markup. eslint-plugin-jsx-a11y does not support ESLint 10 yet, so
// the Astro plugin's a11y config uses its fork, eslint-plugin-jsx-a11y-x. Not taken over: the extension's
// architecture rules (git/, webviews) and its test exceptions, which have no counterpart here.
import comments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import astro from 'eslint-plugin-astro';
import headers from 'eslint-plugin-headers';
import astroHeaders from './eslint/astroHeaders.mjs';
import astroUnsafeReturn from './eslint/astroUnsafeReturn.mjs';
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

/** The `<script>` blocks of Astro files, which eslint-plugin-astro lints as virtual files (`page.astro/0_0.ts`). */
const ASTRO_SCRIPTS = ['**/*.astro/*.ts', '**/*.astro/*.js'];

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

  // Every eslint-disable must name its rules and explain why (this is how `any` is "allowed with a comment").
  comments.recommended,
  {
    rules: {
      '@eslint-community/eslint-comments/require-description': ['error', { ignore: [] }],
      '@eslint-community/eslint-comments/no-unlimited-disable': 'error',
    },
  },

  // astro-eslint-parser does not support projectService; `project: true` finds the same tsconfig.json.
  // Template markup is not typed in its TypeScript program (an element is `error`), so `list.map((x) => <li>…)` would
  // be an unsafe return: eslint/astroUnsafeReturn.mjs runs the rule without those reports, everything else is checked.
  {
    files: ['**/*.astro'],
    languageOptions: { parserOptions: { projectService: false, project: true } },
    plugins: { 'astro-ts': astroUnsafeReturn },
    rules: {
      '@typescript-eslint/no-unsafe-return': 'off',
      'astro-ts/no-unsafe-return': 'error',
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
    ignores: ASTRO_SCRIPTS,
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
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        // A `default` is required only when the switch is not exhaustive (e.g. over `string`).
        { allowDefaultCaseForExhaustiveSwitch: false, requireDefaultForNonUnion: true },
      ],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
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

  // Plain JavaScript (configs): no type information.
  {
    files: ['**/*.{js,mjs,cjs}'],
    ignores: ASTRO_SCRIPTS,
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  // Astro `<script>` blocks run in the browser. They are not in tsconfig.json, so the plugin parses them without type
  // information (`project: null`); the projectService block above would turn it back on, the parse would fail and the
  // plugin would drop the error, so a script would always pass. Last, so no later block re-enables type-aware rules.
  // No header: the file's header is in its frontmatter.
  {
    files: ASTRO_SCRIPTS,
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { projectService: false, project: null },
    },
  },

  // Must be last: turns off rules that would fight Prettier.
  prettier,
);
