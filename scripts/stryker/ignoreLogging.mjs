/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// Stryker ignorer (#332): no mutants inside logging calls such as `logger.warn(…)`, `this.options.logger.info(…)` or
// `console.error(…)`. Their text and arguments are diagnostics, not behavior, and every such mutant costs a test run.
import { declareValuePlugin, PluginKind } from '@stryker-mutator/api/plugin';

const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'log']);
const LOGGERS = new Set(['logger', 'log', 'console']);

/** @typedef {Parameters<import('@stryker-mutator/api/ignore').Ignorer['shouldIgnore']>[0]} NodePath */

/**
 * The last name of a callee's object: `logger` for `logger`, `this.logger` and `this.options.logger`.
 * @param {NodePath['node']} node
 * @returns {string | undefined}
 */
function lastName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier')
    return node.property.name;
  return undefined;
}

export const strykerPlugins = [
  declareValuePlugin(PluginKind.Ignore, 'logging', {
    /** @param {NodePath} path */
    shouldIgnore(path) {
      const { node } = path;
      if (node.type !== 'CallExpression') return undefined;
      const callee = node.callee;
      if (
        callee.type !== 'MemberExpression' ||
        callee.computed ||
        callee.property.type !== 'Identifier'
      )
        return undefined;
      if (!LEVELS.has(callee.property.name)) return undefined;
      const name = lastName(callee.object);
      return name !== undefined && LOGGERS.has(name)
        ? 'A logging call: diagnostics, not behavior'
        : undefined;
    },
  }),
];
