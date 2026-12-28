/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// Accessibility check of the built site (#334): serves dist/ with `astro preview`, then runs pa11y-ci (WCAG 2 AA,
// HTML_CodeSniffer and axe) on every built page, once in the light and once in the dark theme. The theme toggle
// changes every color, so contrast must hold in both. Run `npm run build` first (`npm run check` does).
//
// The web kit's BaseLayout picks the theme from localStorage, else from the OS preference. Clicking the toggle would
// store the choice, and pa11y-ci shares one browser across pages, so each theme is a separate run of Chrome with that
// color-scheme preference instead. Each page waits for the matching data-theme, so a theme that did not apply fails.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
/** How long the preview server may take to answer. */
const START_TIMEOUT_MS = 20000;
/** The end of the server's stderr kept for the error message. */
const STDERR_LIMIT = 4000;

/** Blink's preferred color scheme values (PreferredColorScheme: kDark = 0, kLight = 1). */
const THEMES = /** @type {const} */ ([
  ['light', 1],
  ['dark', 0],
]);

/**
 * @typedef {object} Page
 * @property {string} file The built file, relative to dist/sunbeam/.
 * @property {string} path Its URL path: docs/index.html → /sunbeam/docs/, 404.html → /sunbeam/404.html.
 */

/**
 * Every built page; none when the site is not built.
 * @returns {Page[]}
 */
function builtPages() {
  if (!existsSync(PAGES)) return [];
  return readdirSync(PAGES, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.html'))
    .map((file) => {
      const segments = file.split(sep);
      // Only a file named exactly index.html stands for its folder (not reindex.html).
      if (segments.at(-1) === 'index.html') segments[segments.length - 1] = '';
      return { file, path: `/sunbeam/${segments.map(encodeURIComponent).join('/')}` };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * A port nothing listens on, from the OS.
 * @returns {Promise<number>}
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, HOST, () => {
      const address = probe.address();
      probe.close(() => {
        if (address !== null && typeof address === 'object') resolve(address.port);
        else reject(new Error('No free port'));
      });
    });
  });
}

/**
 * The page's HTML as the server sends it, or undefined while the server does not answer. The request is aborted at
 * `deadline`, so a server that accepts the connection but never answers cannot hold the check.
 * @param {string} url
 * @param {number} deadline A `Date.now()` time.
 */
async function fetchText(url, deadline) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
    return await response.text();
  } catch {
    return undefined;
  }
}

const pages = builtPages();
if (pages.length === 0) {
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
    urls: pages.map((page) => `${base}${page.path}`),
  };
}

const dir = mkdtempSync(join(tmpdir(), 'sunbeam-a11y-'));
// `--ignore-lock`: a one-off server in the foreground. Without it, astro moves the server to the background when it
// detects an AI agent, and stopping this child would leave it running.
const server = spawn(
  process.execPath,
  [ASTRO, 'preview', '--ignore-lock', '--host', HOST, '--port', String(port)],
  { cwd: SITE, stdio: ['ignore', 'ignore', 'pipe'] },
);
let serverErrors = '';
server.stderr.setEncoding('utf8');
server.stderr.on('data', (/** @type {string} */ chunk) => {
  serverErrors = (serverErrors + chunk).slice(-STDERR_LIMIT);
});
/** Set when the server stops or cannot start, so waiting ends at once. */
let serverFailure = /** @type {string | undefined} */ (undefined);
server.on('error', (error) => {
  serverFailure = `astro preview could not start: ${error.message}`;
});
server.on('exit', (code, signal) => {
  serverFailure = `astro preview exited (${signal ?? `code ${String(code)}`})`;
});

/** @type {import('node:child_process').ChildProcess | undefined} */
let pa11y;
let cleanedUp = false;
/** Stops the server and pa11y-ci and removes the temporary folder; safe to call more than once. */
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  pa11y?.kill();
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
// `finally` does not run when the process is stopped by a signal.
for (const [signal, exitCode] of /** @type {const} */ ([
  ['SIGINT', 130],
  ['SIGTERM', 143],
])) {
  process.on(signal, () => {
    cleanup();
    process.exit(exitCode);
  });
}

/**
 * Waits until the server answers, then checks it serves this build: each page's URL must return that page's built
 * HTML, so neither another server nor a fallback page (the 404) is tested in its place.
 */
async function checkServer() {
  const deadline = Date.now() + START_TIMEOUT_MS;
  const first = /** @type {Page} */ (pages[0]);
  while ((await fetchText(`${base}${first.path}`, deadline)) === undefined) {
    if (serverFailure !== undefined) throw new Error(serverFailure);
    if (Date.now() > deadline) throw new Error(`astro preview did not answer at ${base}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  for (const page of pages) {
    const served = await fetchText(`${base}${page.path}`, deadline);
    if (served === undefined)
      throw new Error(`astro preview did not answer ${base}${page.path} in time`);
    if (served !== readFileSync(join(PAGES, page.file), 'utf8')) {
      throw new Error(
        `${base}${page.path} does not serve dist/sunbeam/${page.file.split(sep).join('/')}`,
      );
    }
  }
}

/**
 * Runs pa11y-ci with a config file and resolves with its exit code.
 * @param {string} configFile
 * @returns {Promise<number>}
 */
function runPa11y(configFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PA11Y_CI, '--config', configFile], { stdio: 'inherit' });
    pa11y = child;
    child.on('error', reject);
    child.on('exit', (code) => {
      pa11y = undefined;
      resolve(code ?? 1);
    });
  });
}

let code = 0;
try {
  await checkServer();
  for (const [theme, scheme] of THEMES) {
    const configFile = join(dir, `pa11y-ci-${theme}.json`);
    writeFileSync(configFile, JSON.stringify(configFor(theme, scheme), null, 2));
    console.log(`pa11y-ci: ${String(pages.length)} pages, ${theme} theme`);
    // Run both themes even when the first fails, so one run shows every problem.
    const result = await runPa11y(configFile);
    if (result !== 0) code = result;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (serverErrors.trim() !== '') console.error(`astro preview stderr:\n${serverErrors.trim()}`);
  code = 1;
} finally {
  cleanup();
}
process.exit(code);
