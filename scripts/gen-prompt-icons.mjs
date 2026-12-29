/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Generates the badged prompt icon font (#140). Run: node scripts/gen-prompt-icons.mjs [--preview <dir>]
//
// Buttons that run a Prompt Library prompt show their usual codicon with a small sparkle in the top-right corner.
// Each glyph is the codicon (from @vscode/codicons, CC-BY-4.0) minus a circular gap around the badge, plus the
// sparkle: filled outlines only (fonts cannot draw strokes or masks), built with paper.js boolean operations.
// Output (both committed, so builds need no font tools):
//   src/chat/webview/sunbeam-icons.woff  the font; esbuild copies it to dist/ (webviews), contributes.icons uses it
//   src/chat/webview/promptIcons.ts      the codepoints, for the tests and the icon ids' type
//   src/chat/webview/promptIcons.css     @font-face and one ::before class per glyph, for the webviews
// Codepoints are fixed in ICONS below (Private Use Area): append new icons, never renumber existing ones.
// svgicons2svgfont stays on 15.x: 16 (and its svg-pathdata and yerror) require Node.js >= 24.14, which would
// break a strict `npm ci` on Node.js 22 for everyone, although only this script uses it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import paper from 'paper/dist/paper-core.js';
import svg2ttf from 'svg2ttf';
import { SVGIcons2SVGFontStream } from 'svgicons2svgfont';
import ttf2woff from 'ttf2woff';

const root = path.resolve(import.meta.dirname, '..');
const glyphs = path.join(root, 'node_modules', '@vscode', 'codicons', 'src', 'icons');
const webview = path.join(root, 'src', 'chat', 'webview');

/** Base codicon → codepoint. Append only: a codepoint, once shipped, keeps its glyph. */
const ICONS = [
  ['code-review', 0xe000],
  ['git-commit', 0xe001],
  ['wand', 0xe002],
  ['diff', 0xe003],
  ['git-compare', 0xe004],
  ['file-code', 0xe005],
  ['organization', 0xe006],
];

/** The sparkle badge: a 4-point star in the top-right corner, and the gap cut around it. */
const BADGE = { cx: 13.1, cy: 2.9, size: 2.8, waist: 0.55, gap: 3.5 };
/** Pieces of the codicon left smaller than this (grid units²) by the gap are dropped: specks at 16 px. */
const MIN_PIECE = 0.8;

function sparkle({ cx, cy, size: s, waist: w }) {
  return (
    `M${cx} ${cy - s}Q${cx + w} ${cy - w} ${cx + s} ${cy}Q${cx + w} ${cy + w} ${cx} ${cy + s}` +
    `Q${cx - w} ${cy + w} ${cx - s} ${cy}Q${cx - w} ${cy - w} ${cx} ${cy - s}Z`
  );
}

/** The codicon's filled paths (nonzero, as in the codicon SVGs). */
function codiconPaths(name) {
  const svg = readFileSync(path.join(glyphs, `${name}.svg`), 'utf8');
  if (!/viewBox="0 0 16 16"/.test(svg)) throw new Error(`${name}: expected a 16×16 viewBox`);
  if (/<(circle|rect|ellipse|polygon|line|g)\b|fill-rule|stroke/.test(svg))
    throw new Error(`${name}: only plain filled <path> elements are supported`);
  return [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => m[1]);
}

paper.setup(new paper.Size(16, 16));

/** Codicon minus the gap, plus the badge, as one SVG path (16×16, y down). */
function badged(name) {
  let shape = null;
  for (const d of codiconPaths(name)) {
    const part = new paper.CompoundPath({ pathData: d, insert: false, fillRule: 'nonzero' });
    shape = shape ? shape.unite(part, { insert: false }) : part;
  }
  const gap = new paper.Path.Circle({
    center: [BADGE.cx, BADGE.cy],
    radius: BADGE.gap,
    insert: false,
  });
  const star = new paper.CompoundPath({ pathData: sparkle(BADGE), insert: false });
  const cut = shape.subtract(gap, { insert: false });
  // Outer contours (positive area under nonzero) smaller than MIN_PIECE are specks; holes stay with their contour.
  for (const child of [...(cut.children ?? [cut])])
    if (child.clockwise === cut.firstChild?.clockwise && Math.abs(child.area) < MIN_PIECE)
      child.remove();
  const result = cut.unite(star, { insert: false });
  // Two decimals: 1/100 of a 16 px grid unit is far below what the font's 1000 units can show.
  return result.pathData.replace(/-?\d+\.\d{3,}/g, (n) =>
    String(Math.round(Number(n) * 100) / 100),
  );
}

const shapes = ICONS.map(([name, code]) => ({ name, code, d: badged(name) }));

// SVG font → TTF → WOFF. 16 grid units span the em, ascent = em, descent 0: the codicon font's metrics.
const svgFont = await new Promise((resolve, reject) => {
  const stream = new SVGIcons2SVGFontStream({
    fontName: 'sunbeam-icons',
    fontHeight: 1000,
    descent: 0,
    normalize: false,
    log: () => undefined, // quiet: it logs every glyph it reads
  });
  let out = '';
  stream
    .on('data', (chunk) => (out += chunk))
    .on('end', () => resolve(out))
    .on('error', reject);
  for (const { name, code, d } of shapes) {
    const glyph = Readable.from([
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="${d}"/></svg>`,
    ]);
    glyph.metadata = { name: `prompt-${name}`, unicode: [String.fromCodePoint(code)] };
    stream.write(glyph);
  }
  stream.end();
});
// A fixed timestamp keeps the font byte-identical across runs.
const ttf = svg2ttf(svgFont, {
  ts: 0,
  description: 'Sunbeam prompt icons (codicons, CC-BY-4.0, with a badge)',
});
const woff = ttf2woff(Buffer.from(ttf.buffer));
writeFileSync(path.join(webview, 'sunbeam-icons.woff'), Buffer.from(woff.buffer));

// Keys quoted only where needed, as Prettier writes them.
const entries = shapes
  .map(
    ({ name, code }) =>
      `  ${/^[a-z]\w*$/i.test(name) ? name : `'${name}'`}: 0x${code.toString(16)},`,
  )
  .join('\n');
writeFileSync(
  path.join(webview, 'promptIcons.ts'),
  `/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Generated by scripts/gen-prompt-icons.mjs (#140); do not edit.

/** Codicon → codepoint of its badged version in sunbeam-icons.woff ("prompt-powered", #140). */
export const PROMPT_ICON_CODEPOINTS = {
${entries}
} as const;

export type PromptIconBase = keyof typeof PROMPT_ICON_CODEPOINTS;
`,
);

// Same rules as codicon.css, so a badged icon sits exactly where its codicon would. The font file next to this CSS is
// copied to dist/ by esbuild's file loader (scripts/bundles.mjs), where contributes.icons finds it too.
const classes = shapes
  .map(
    ({ name, code }) => `.prompt-icon-${name}::before {\n  content: '\\${code.toString(16)}';\n}`,
  )
  .join('\n\n');
writeFileSync(
  path.join(webview, 'promptIcons.css'),
  `/* Generated by scripts/gen-prompt-icons.mjs (#140); do not edit. Badged codicons for prompt-powered buttons. */
@font-face {
  font-family: 'sunbeam-icons';
  font-display: block;
  src: url('./sunbeam-icons.woff') format('woff');
}

.prompt-icon {
  display: inline-block;
  font: normal normal normal 16px/1 'sunbeam-icons';
  text-align: center;
  text-decoration: none;
  text-rendering: auto;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}

${classes}
`,
);

// --preview <dir>: each glyph as a 16×16 SVG, to look at before committing.
const previewAt = process.argv.indexOf('--preview');
if (previewAt > 0) {
  const dir = path.resolve(process.argv[previewAt + 1] ?? 'icon-preview');
  mkdirSync(dir, { recursive: true });
  for (const { name, d } of shapes)
    writeFileSync(
      path.join(dir, `prompt-${name}.svg`),
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="${d}"/></svg>`,
    );
}
console.log(`sunbeam-icons.woff: ${shapes.length} glyphs, ${woff.length} bytes`);
