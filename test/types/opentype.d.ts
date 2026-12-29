/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// The part of opentype.js (no bundled types) that the prompt icon tests use (#140).
declare module 'opentype.js' {
  interface Glyph {
    path: { commands: unknown[] };
  }
  interface Font {
    unitsPerEm: number;
    ascender: number;
    descender: number;
    hasChar(c: string): boolean;
    charToGlyph(c: string): Glyph;
  }
  export function parse(buffer: ArrayBuffer): Font;
}
