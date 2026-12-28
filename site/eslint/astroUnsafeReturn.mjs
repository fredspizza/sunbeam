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

const MARKUP = new Set(['JSXElement', 'JSXFragment']);

/**
 * Whether a report is about returning template markup: the rule reports the arrow function's body, or the return
 * statement, whose value is a JSX element or fragment.
 * @param {ReportDescriptor} descriptor
 */
function returnsMarkup(descriptor) {
  if (!('node' in descriptor)) return false;
  /** @type {{ type: string, argument?: { type: string } | null }} */
  const node = descriptor.node;
  if (MARKUP.has(node.type)) return true;
  return node.type === 'ReturnStatement' && MARKUP.has(node.argument?.type ?? '');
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
