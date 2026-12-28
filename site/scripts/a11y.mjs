/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// Accessibility check of the built site (#334): serves dist/ with `astro preview`, then runs pa11y-ci (WCAG 2 AA,
// HTML_CodeSniffer and axe) on every built page, once in the light and once in the dark theme. The theme toggle
// changes every colour, so contrast must hold in both. Run `npm run build` first (`npm run check` does).
//
// The web kit's BaseLayout picks the theme from localStorage, else from the OS preference. Clicking the toggle would
// store the choice, and pa11y-ci shares one browser across pages, so each theme is a separate run of Chrome with that
// colour-scheme preference instead. Each page waits for the matching data-theme, so a theme that did not apply fails.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

const SITE = join(import.meta.dirname, '..');
/** The site's base path; astro.config.mjs builds into dist/sunbeam/. */
const PAGES = join(SITE, 'dist', 'sunbeam');
/** An IPv4 address, not `localhost`: another server on the same port over IPv6 would answer instead. */
const HOST = '127.0.0.1';
/** The tools' own entry points, run with this Node instead of through npx. */
const ASTRO = join(SITE, 'node_modules', 'astro', 'bin', 'astro.mjs');
const PA11Y_CI = join(SITE, 'node_modules', 'pa11y-ci', 'bin', 'pa11y-ci.js');

/** Blink's preferred colour scheme values (PreferredColorScheme: kDark = 0, kLight = 1). */
const THEMES = /** @type {const} */ ([
  ['light', 1],
  ['dark', 0],
]);

/**
 * Every built page, as a URL path: dist/sunbeam/docs/index.html → /sunbeam/docs/.
 * @returns {string[]}
 */
function pagePaths() {
  return readdirSync(PAGES, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.html'))
    .map((file) => {
      const path = file.split(sep).join('/');
      return `/sunbeam/${path.endsWith('index.html') ? path.slice(0, -'index.html'.length) : path}`;
    })
    .sort();
}

/**
 * A port nothing listens on, from the OS.
 * @returns {Promise<number>}
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      server.close(() => {
        if (address !== null && typeof address === 'object') resolve(address.port);
        else reject(new Error('No free port'));
      });
    });
  });
}

/**
 * Waits until the server answers `url` with this build's page, so a different server is never tested.
 * @param {string} url
 * @param {string} expected The built HTML of that page.
 */
async function waitForBuild(url, expected) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url);
      if ((await response.text()) === expected) return;
      throw new Error(`${url} does not serve this build of the site`);
    } catch (error) {
      if (error instanceof Error && error.message.includes('does not serve')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(`astro preview did not start at ${url}`);
}

/**
 * Runs a Node script and resolves with its exit code.
 * @param {string[]} args
 * @returns {Promise<number>}
 */
function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => {
      resolve(code ?? 1);
    });
  });
}

const paths = pagePaths();
if (paths.length === 0) {
  console.error(`No pages in ${relative(process.cwd(), PAGES)}; run npm run build first.`);
  process.exit(1);
}

const port = await freePort();
const base = `http://${HOST}:${String(port)}`;

/**
 * The pa11y-ci config for one theme.
 * @param {string} theme
 * @param {number} scheme
 */
function configFor(theme, scheme) {
  return {
    defaults: {
      standard: 'WCAG2AA',
      runners: ['htmlcs', 'axe'],
      timeout: 30000,
      chromeLaunchConfig: { args: [`--blink-settings=preferredColorScheme=${String(scheme)}`] },
      actions: [`wait for element html[data-theme="${theme}"] to be added`],
    },
    urls: paths.map((path) => `${base}${path}`),
  };
}

const dir = mkdtempSync(join(tmpdir(), 'sunbeam-a11y-'));
// `--ignore-lock`: a one-off server in the foreground. Without it, astro moves the server to the background when it
// detects an AI agent, and stopping this child would leave it running.
const server = spawn(
  process.execPath,
  [ASTRO, 'preview', '--ignore-lock', '--host', HOST, '--port', String(port)],
  { cwd: SITE, stdio: 'ignore' },
);

let code = 0;
try {
  await waitForBuild(`${base}/sunbeam/`, readFileSync(join(PAGES, 'index.html'), 'utf8'));
  for (const [theme, scheme] of THEMES) {
    const configFile = join(dir, `pa11y-ci-${theme}.json`);
    writeFileSync(configFile, JSON.stringify(configFor(theme, scheme), null, 2));
    console.log(`pa11y-ci: ${String(paths.length)} pages, ${theme} theme`);
    // Run both themes even when the first fails, so one run shows every problem.
    const result = await runNode([PA11Y_CI, '--config', configFile]);
    if (result !== 0) code = result;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  code = 1;
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
