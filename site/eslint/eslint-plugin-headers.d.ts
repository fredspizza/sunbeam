/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// eslint-plugin-headers ships no types; `astro check` type-checks the ESLint config files (#334).
declare module 'eslint-plugin-headers' {
  import type { ESLint, Rule } from 'eslint';

  const plugin: ESLint.Plugin & { rules: Record<string, Rule.RuleModule> };
  export default plugin;
}
