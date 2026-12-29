/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// Case-sensitive check of the built site's internal links (#334). lychee resolves links on the file system, and on a
// case-insensitive one (macOS) `/sunbeam/Docs/` finds `dist/sunbeam/docs/`. Cloudflare looks assets up by their exact
// path, so that link would be broken once deployed. This compares every internal href, src and srcset URL with the
// exact file names in dist/. lychee still checks that links exist and that anchors resolve.
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';

const DIST = join(import.meta.dirname, '..', 'dist');
/** Pages are served under the site's base path; links elsewhere on soliscode.com are not in this build. */
const BASE = '/sunbeam/';
/** A placeholder origin to resolve relative URLs against. */
const ORIGIN = 'https://site.invalid';

/** Every built file, as its exact URL path: dist/sunbeam/docs/index.html → /sunbeam/docs/index.html. */
const files = new Set(
  readdirSync(DIST, { recursive: true, encoding: 'utf8', withFileTypes: false }).map(
    (file) => `/${file.split(sep).join('/')}`,
  ),
);

/**
 * Whether Cloudflare finds a file for `pathname` (decoded): the file itself, `…/` as `…/index.html`, and a path
 * without the trailing slash, which it redirects to the folder (`auto-trailing-slash`).
 * @param {string} pathname
 */
function served(pathname) {
  if (pathname.endsWith('/')) return files.has(`${pathname}index.html`);
  return files.has(pathname) || files.has(`${pathname}/index.html`);
}

/**
 * The URLs in a page's href, src and srcset attributes.
 * @param {string} html
 * @returns {string[]}
 */
function linksIn(html) {
  /** @type {string[]} */
  const urls = [];
  for (const match of html.matchAll(/\s(href|src|srcset)=(?:"([^"]*)"|'([^']*)')/g)) {
    const value = (match[2] ?? match[3] ?? '').replaceAll('&amp;', '&');
    if (match[1] === 'srcset') {
      // "url 640w, url 960w": each candidate is a URL and an optional descriptor.
      for (const candidate of value.split(',')) {
        const url = candidate.trim().split(/\s+/)[0];
        if (url !== undefined && url !== '') urls.push(url);
      }
    } else {
      urls.push(value);
    }
  }
  return urls;
}

const pages = [...files].filter((file) => file.endsWith('.html')).sort();
/** @type {string[]} */
const problems = [];
let checked = 0;
for (const page of pages) {
  const html = readFileSync(join(DIST, ...page.split('/')), 'utf8');
  for (const link of linksIn(html)) {
    const url = new URL(link, `${ORIGIN}${page}`);
    // External links, other schemes and same-page anchors are lychee's.
    if (url.origin !== ORIGIN || !url.pathname.startsWith(BASE)) continue;
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      problems.push(`${page}: ${link} (malformed URL)`);
      continue;
    }
    checked += 1;
    if (!served(pathname)) {
      const lower = pathname.toLowerCase();
      const differsInCase = [...files].some(
        (file) =>
          file.toLowerCase() === lower ||
          file.toLowerCase() === `${lower.replace(/\/$/, '')}/index.html`,
      );
      problems.push(`${page}: ${link} (${differsInCase ? 'wrong letter case' : 'no such file'})`);
    }
  }
}

if (problems.length > 0) {
  console.error(`Internal links that Cloudflare would not find (exact, case-sensitive paths):`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(
  `Link case: ${String(checked)} internal links on ${String(pages.length)} pages match dist/ exactly.`,
);
