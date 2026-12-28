/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// eslint-plugin-headers' `header-format` for Astro files (#334). The plugin looks for the header before the file's
// first token, which in an Astro file is the frontmatter's opening `---`, so a header inside the frontmatter (where it
// must go: a comment on line 1 breaks the frontmatter) is never found. This wrapper runs the same rule, with the same
// options, on a view of the source in which the first token is the one after the fence.
import headers from 'eslint-plugin-headers';

/** @typedef {import('eslint').Rule.RuleModule} RuleModule */
/** @typedef {import('eslint').SourceCode} SourceCode */

const headerFormat = headers.rules['header-format'];

/**
 * @param {SourceCode} sourceCode
 * @returns {SourceCode}
 */
function skipFence(sourceCode) {
  return new Proxy(sourceCode, {
    get(target, property, receiver) {
      if (property === 'getFirstToken') {
        // The plugin asks for the Program's first token, with no options; any other call goes straight through.
        /**
         * @param {import('estree').Node} node
         * @param {unknown[]} rest
         */
        const getFirstToken = (node, ...rest) => {
          const first = target.getFirstToken(node);
          if (
            rest.length === 0 &&
            node.type === 'Program' &&
            first?.value === '---' &&
            first.range[0] === 0
          ) {
            return target.getTokenAfter(first);
          }
          return /** @type {unknown} */ (
            Reflect.apply(target.getFirstToken, target, [node, ...rest])
          );
        };
        return getFirstToken;
      }
      const value = /** @type {unknown} */ (Reflect.get(target, property, receiver));
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** @type {RuleModule} */
const astroHeaderFormat = {
  meta: headerFormat.meta,
  create(context) {
    const sourceCode = skipFence(context.sourceCode);
    // The context is frozen, so a Proxy over it must return its own values; an object inheriting from it can
    // override `sourceCode` instead.
    return headerFormat.create(
      /** @type {import('eslint').Rule.RuleContext} */ (
        Object.create(context, {
          sourceCode: { value: sourceCode },
          getSourceCode: { value: () => sourceCode },
        })
      ),
    );
  },
};

export default { rules: { 'header-format': astroHeaderFormat } };
