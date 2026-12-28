/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// html-validate on the built pages in dist/ (#334).
export default {
  extends: ['html-validate:recommended'],
  rules: {
    // ThemedScreenshot's `natural` crops cap their width at the image's own size, which only the build knows.
    // `display` is the rule's default exception.
    'no-inline-style': ['error', { allowedProperties: ['display', 'max-width'] }],
  },
};
