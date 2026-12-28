/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// Fails unless the site is built (#334). lychee passes on a missing or empty folder (0 links checked), so the link
// scripts (and link-case.mjs after lychee) run this first.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const INDEX = join(import.meta.dirname, '..', 'dist', 'sunbeam', 'index.html');
if (!existsSync(INDEX)) {
  console.error('The site is not built (no dist/sunbeam/index.html); run npm run build first.');
  process.exit(1);
}
