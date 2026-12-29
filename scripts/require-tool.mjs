/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Fails with an install hint when a standalone binary the quality gates need is missing (#333). The gates are
// never skipped silently. Use as a module (`requireTool('gitleaks')`) or from a hook:
// `node scripts/require-tool.mjs gitleaks`.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

/** Binaries installed outside npm, with how to install them. */
const TOOLS = {
  'osv-scanner': 'brew install osv-scanner',
  gitleaks: 'brew install gitleaks',
  // The website's link check (site/, #334).
  lychee: 'brew install lychee',
};

/**
 * Exits the process with an install hint when `name` is not on PATH.
 * @param {keyof typeof TOOLS} name
 */
export function requireTool(name) {
  const found = spawnSync(name, ['--version'], { stdio: 'ignore' });
  // Only a failure to start (ENOENT) sets `error`; a non-zero exit still means the binary exists.
  if (found.error === undefined) return;
  const hint = TOOLS[name];
  console.error(
    `${name} is not installed. It is required by the quality gates (#333).\nInstall it with: ${hint}`,
  );
  process.exit(1);
}

// `import.meta.filename` has symlinks resolved, so resolve argv[1] the same way (a checkout under a symlinked folder).
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  for (const name of process.argv.slice(2)) {
    if (!(name in TOOLS)) {
      console.error(`Unknown tool: ${name}`);
      process.exit(1);
    }
    requireTool(/** @type {keyof typeof TOOLS} */ (name));
  }
}
