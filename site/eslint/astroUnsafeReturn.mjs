/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// typescript-eslint's `no-unsafe-return` for Astro files (#334). The TypeScript program astro-eslint-parser builds does
// not type template markup (an element is `error`), so every `list.map((x) => <li>…</li>)` in the template would be
// an "unsafe return". This wrapper runs the same rule and drops only those reports: the returned value is markup (a
// JSX element or fragment). Every other unsafe return, in the frontmatter or in a template expression, still fails.
import tseslint from 'typescript-eslint';

/** @typedef {import('eslint').Rule.RuleModule} RuleModule */
/** @typedef {import('eslint').Rule.ReportDescriptor} ReportDescriptor */

// typescript-eslint's plugin type (`CompatiblePlugin`) does not declare `rules`, though the plugin has them.
const plugin = /** @type {{ rules: Record<string, RuleModule> }} */ (
  /** @type {unknown} */ (tseslint.plugin)
);
const noUnsafeReturn = /** @type {RuleModule} */ (plugin.rules['no-unsafe-return']);

/**
 * @typedef {object} ValueNode The parts of an ESTree expression this check reads.
 * @property {string} type
 * @property {unknown} [value] A Literal's value.
 * @property {string} [name] An Identifier's name.
 * @property {string} [operator] A LogicalExpression's operator.
 * @property {ValueNode} [consequent]
 * @property {ValueNode} [alternate]
 * @property {ValueNode} [left]
 * @property {ValueNode} [right]
 * @property {ValueNode | null} [argument] A ReturnStatement's value.
 */

/**
 * Whether every value `node` can produce is template markup or a harmless primitive (a literal, `undefined`), as in
 * `x ? <li>…</li> : null` or `x && <li>…</li>`. For `&&` only the right side counts: a falsy left side renders nothing.
 * For `||` and `??` the left side is returned when it is set, so it counts too.
 * @param {ValueNode | null | undefined} node
 * @returns {boolean}
 */
function isMarkupValue(node) {
  if (node === null || node === undefined) return false;
  switch (node.type) {
    case 'JSXElement':
    case 'JSXFragment':
      return true;
    case 'Literal':
      return node.value === null || typeof node.value !== 'object';
    case 'Identifier':
      return node.name === 'undefined';
    case 'ConditionalExpression':
      return isMarkupValue(node.consequent) && isMarkupValue(node.alternate);
    case 'LogicalExpression':
      return isMarkupValue(node.right) && (node.operator === '&&' || isMarkupValue(node.left));
    default:
      return false;
  }
}

/**
 * Whether a report is about returning template markup: the rule reports the arrow function's body, or the return
 * statement, and its value is markup. A primitive alone (`() => null`) is never reported, so markup must be part of it.
 * @param {ReportDescriptor} descriptor
 */
function returnsMarkup(descriptor) {
  if (!('node' in descriptor)) return false;
  /** @type {ValueNode} */
  const node = descriptor.node;
  const value = node.type === 'ReturnStatement' ? node.argument : node;
  return isMarkupValue(value);
}

/** @type {RuleModule} */
const astroNoUnsafeReturn = {
  meta: noUnsafeReturn.meta,
  create(context) {
    // The context is frozen; an object inheriting from it can override `report`.
    return noUnsafeReturn.create(
      /** @type {import('eslint').Rule.RuleContext} */ (
        Object.create(context, {
          report: {
            /** @param {ReportDescriptor} descriptor */
            value: (descriptor) => {
              if (!returnsMarkup(descriptor)) context.report(descriptor);
            },
          },
        })
      ),
    );
  },
};

export default { rules: { 'no-unsafe-return': astroNoUnsafeReturn } };
