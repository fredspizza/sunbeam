/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://soliscode.com',
  base: '/sunbeam',
  // Build into dist/sunbeam/ so the files sit at the same path Cloudflare receives (/sunbeam/...).
  // wrangler.jsonc serves ./dist, so /sunbeam redirects to /sunbeam/ and a miss gets dist/sunbeam/404.html.
  outDir: './dist/sunbeam',
  vite: {
    // The hero imports the extension's own icon (../media/icon.svg) so the two never drift apart.
    server: { fs: { allow: ['.', '../media'] } },
  },
});
