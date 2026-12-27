/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Generates the colored session status icons in media/status/ (#54). Run: node scripts/gen-status-icons.mjs
//
// VS Code (≥ 1.149) draws the codicon of a selected custom-tree row in the text color, which hides a ThemeIcon's
// color on the selected session. Image icons are not recolored, so each status icon is an SVG with the color of
// VS Code's default light/dark theme baked in. Glyphs come from @vscode/codicons (CC-BY-4.0).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const glyphs = path.join(root, 'node_modules', '@vscode', 'codicons', 'src', 'icons');
const out = path.join(root, 'media', 'status');

/** Default Light Modern / Dark Modern values of the theme colors `statusOf` uses. */
const COLORS = {
  'charts.blue': { light: '#1A85FF', dark: '#3794FF' },
  'charts.yellow': { light: '#BF8803', dark: '#CCA700' },
  'charts.green': { light: '#388A34', dark: '#89D185' },
  errorForeground: { light: '#A1260D', dark: '#F85149' },
  descriptionForeground: { light: '#717171', dark: '#CCCCCCB3' },
  disabledForeground: { light: '#61616180', dark: '#CCCCCC80' },
};

/** Every icon/color pair `statusOf` (src/views/sessionPresentation.ts) returns. */
const PAIRS = [
  ['sync~spin', 'charts.blue'],
  ['loading~spin', 'charts.blue'],
  ['question', 'charts.yellow'],
  ['pass-filled', 'charts.green'],
  ['error', 'errorForeground'],
  ['circle-slash', 'descriptionForeground'],
  ['circle-outline', 'descriptionForeground'],
  ['archive', 'disabledForeground'],
  ['debug-disconnect', 'disabledForeground'],
  ['ellipsis', 'disabledForeground'],
];

/** Codicon aliases without their own SVG file. */
const ALIASES = { 'circle-outline': 'circle' };

/** Must match `statusIconFile` in src/views/sessionPresentation.ts. */
const fileName = (icon, color, theme) => `${icon.replace('~spin', '')}.${color}.${theme}.svg`;

for (const [icon, color] of PAIRS) {
  const id = icon.replace('~spin', '');
  const svg = readFileSync(path.join(glyphs, `${ALIASES[id] ?? id}.svg`), 'utf8').trim();
  const open = svg.indexOf('>') + 1;
  const close = svg.lastIndexOf('</svg>');
  let body = svg.slice(open, close);
  if (icon.endsWith('~spin')) {
    body =
      '<g><animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" ' +
      `dur="1.5s" repeatCount="indefinite"/>${body}</g>`;
  }
  for (const theme of ['light', 'dark']) {
    const head = svg
      .slice(0, open)
      .replace('fill="currentColor"', `fill="${COLORS[color][theme]}"`);
    writeFileSync(path.join(out, fileName(icon, color, theme)), `${head}${body}</svg>\n`);
  }
}
console.log(`Wrote ${PAIRS.length * 2} icons to ${path.relative(root, out)}`);
