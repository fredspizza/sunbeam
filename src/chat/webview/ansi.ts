/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** ANSI SGR colors in terminal output → spans themed with VS Code's terminal colors. Other escapes are dropped. */

const NAMES = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];

interface Style {
  fg?: string | undefined;
  bg?: string | undefined;
  bold?: boolean | undefined;
  dim?: boolean | undefined;
  italic?: boolean | undefined;
  underline?: boolean | undefined;
}

function color(code: number, base: number): string | undefined {
  const i = code - base;
  if (i >= 0 && i < 8) return `var(--vscode-terminal-ansi${NAMES[i] ?? 'White'})`;
  if (i >= 60 && i < 68) return `var(--vscode-terminal-ansiBright${NAMES[i - 60] ?? 'White'})`;
  return undefined;
}

function apply(style: Style, codes: number[]): Style {
  let next: Style = { ...style };
  for (const c of codes.length ? codes : [0]) {
    if (c === 0) next = {};
    else if (c === 1) next.bold = true;
    else if (c === 2) next.dim = true;
    else if (c === 3) next.italic = true;
    else if (c === 4) next.underline = true;
    else if (c === 22) next.bold = next.dim = false;
    else if (c === 23) next.italic = false;
    else if (c === 24) next.underline = false;
    else if (c === 39) next.fg = undefined;
    else if (c === 49) next.bg = undefined;
    else next.fg = color(c, 30) ?? next.fg;
    if (c >= 40 && c <= 47) next.bg = color(c, 40);
    if (c >= 100 && c <= 107) next.bg = color(c, 40);
  }
  return next;
}

/** Appends `text` to `target` as styled spans. */
export function appendAnsi(target: HTMLElement, text: string): void {
  // CSI sequences (ESC [ … final byte) and OSC sequences (ESC ] … BEL / ESC \).
  // eslint-disable-next-line no-control-regex -- matching terminal escape sequences is the point here
  const pattern = /\u001b\[([0-9;?]*)([A-Za-z])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
  let style: Style = {};
  let last = 0;
  const flush = (chunk: string) => {
    if (!chunk) return;
    const span = document.createElement('span');
    span.textContent = chunk;
    if (style.fg) span.style.color = style.fg;
    if (style.bg) span.style.backgroundColor = style.bg;
    if (style.bold) span.style.fontWeight = 'bold';
    if (style.dim) span.style.opacity = '0.7';
    if (style.italic) span.style.fontStyle = 'italic';
    if (style.underline) span.style.textDecoration = 'underline';
    target.append(span);
  };
  for (const m of text.matchAll(pattern)) {
    flush(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] === 'm') {
      const codes = (m[1] ?? '')
        .split(';')
        .filter((c) => c !== '')
        .map(Number);
      style = apply(style, codes);
    }
  }
  flush(text.slice(last));
}
