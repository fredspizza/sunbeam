/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'opentype.js';
import { PROMPT_ICON_CODEPOINTS } from '../../src/chat/webview/promptIcons';

interface Pkg {
  contributes: {
    commands: { command: string; icon?: string }[];
    icons: Record<
      string,
      { description: string; default: { fontPath: string; fontCharacter: string } }
    >;
  };
}

/** Commands that run a Prompt Library prompt (#140). */
const PROMPT_COMMANDS = [
  'sunbeam.review',
  'sunbeam.review.uncommitted',
  'sunbeam.review.branch',
  'sunbeam.review.branchCommittee',
  'sunbeam.review.commit',
  'sunbeam.review.file',
  'sunbeam.review.runWith',
  'sunbeam.promptEditor.improveWith',
];
/** Prompt Library management: plain codicons. */
const MANAGEMENT_COMMANDS = [
  'sunbeam.prompts.add',
  'sunbeam.prompts.edit',
  'sunbeam.prompts.delete',
  'sunbeam.prompts.openFile',
];

suite('badged prompt icons (#140)', () => {
  const root = path.resolve(__dirname, '../../..');
  const read = (file: string) => readFileSync(path.join(root, file));
  const pkg = JSON.parse(read('package.json').toString('utf8')) as Pkg;
  const { commands, icons } = pkg.contributes;
  const iconOf = (id: string) => commands.find((c) => c.command === id)?.icon;
  // The committed font; esbuild copies it unchanged to dist/, where contributes.icons points.
  const fontFile = read('src/chat/webview/sunbeam-icons.woff');
  const font = parse(
    fontFile.buffer.slice(fontFile.byteOffset, fontFile.byteOffset + fontFile.byteLength),
  );

  test('every contributed icon points at the shipped font and a glyph that exists in it', () => {
    const ids = Object.keys(icons);
    assert.deepEqual(
      ids,
      Object.keys(PROMPT_ICON_CODEPOINTS).map((base) => `sunbeam-prompt-${base}`),
      'one contributed icon per generated glyph',
    );
    for (const [id, { description, default: def }] of Object.entries(icons)) {
      assert.ok(description, `${id}: description`);
      assert.equal(def.fontPath, './dist/sunbeam-icons.woff', `${id}: the one shipped copy`);
      const match = /^\\([0-9A-F]{4})$/.exec(def.fontCharacter);
      assert.ok(match, `${id}: fontCharacter is a CSS escape, got ${def.fontCharacter}`);
      const code = parseInt(match[1]!, 16);
      assert.ok(code >= 0xe000 && code <= 0xf8ff, `${id}: Private Use Area`);
      const base = id.slice('sunbeam-prompt-'.length) as keyof typeof PROMPT_ICON_CODEPOINTS;
      assert.equal(code, PROMPT_ICON_CODEPOINTS[base], `${id}: same codepoint as promptIcons.ts`);
      const char = String.fromCodePoint(code);
      assert.ok(font.hasChar(char), `${id}: glyph in the font`);
      assert.ok(font.charToGlyph(char).path.commands.length > 0, `${id}: glyph has an outline`);
    }
    // 16 grid units span the em, as in the codicon font: badged icons sit where their codicons would.
    assert.equal(font.ascender, font.unitsPerEm);
    assert.equal(font.descender, 0);
  });

  test("the webviews' CSS uses the same codepoints and the same font file", () => {
    const css = read('src/chat/webview/promptIcons.css').toString('utf8');
    assert.match(css, /src: url\('\.\/sunbeam-icons\.woff'\) format\('woff'\)/);
    for (const [base, code] of Object.entries(PROMPT_ICON_CODEPOINTS))
      assert.ok(
        css.includes(`.prompt-icon-${base}::before {\n  content: '\\${code.toString(16)}';`),
        `${base}: ::before content`,
      );
  });

  test('prompt-powered commands use a badged icon; Prompt Library management does not', () => {
    for (const id of PROMPT_COMMANDS)
      assert.match(iconOf(id) ?? '', /^\$\(sunbeam-prompt-[a-z-]+\)$/, `${id} is badged`);
    for (const id of MANAGEMENT_COMMANDS) {
      assert.ok(iconOf(id), `${id} has an icon`);
      assert.doesNotMatch(iconOf(id) ?? '', /sunbeam-prompt-/, `${id} stays a plain codicon`);
    }
    // No other command claims the badge.
    const badged = commands
      .filter((c) => c.icon?.includes('sunbeam-prompt-'))
      .map((c) => c.command);
    assert.deepEqual(badged.sort(), [...PROMPT_COMMANDS].sort());
  });

  test('every badged icon referenced in package.json and the review picker is contributed', () => {
    const sources = [read('package.json'), read('src/chat/reviewActions.ts')].map((b) =>
      b.toString('utf8'),
    );
    const used = new Set(
      sources.flatMap((s) => [...s.matchAll(/\$\((sunbeam-prompt-[a-z-]+)\)/g)].map((m) => m[1]!)),
    );
    assert.ok(used.size >= 5);
    for (const id of used) assert.ok(id in icons, `${id} is contributed`);
  });
});
