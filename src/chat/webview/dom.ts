/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Tiny DOM builder: text only goes in through `textContent`, never through HTML strings. */
import { PROMPT_ICON_CODEPOINTS, type PromptIconBase } from './promptIcons';

type Child = Node | string | null | undefined | false;

export interface Attrs {
  class?: string | undefined;
  title?: string | undefined;
  [attr: string]: string | boolean | undefined;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (name === 'class') el.className = String(value);
    else el.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

/**
 * Test mode (#108): every button needs a hover tooltip. Lists the buttons under `root` without a `title`, each
 * named by its `data-action`, `data-option` or text, so a test can assert the list is empty.
 */
export function untitledButtons(root: ParentNode): string[] {
  return (
    [...root.querySelectorAll('button')]
      // The chat draws its tooltips (#125): the title moves to `data-tooltip`.
      .filter(
        (b) => (b.hasAttribute('title') ? b.title : (b.dataset['tooltip'] ?? '')).trim() === '',
      )
      .map(
        (b) => b.dataset['action'] ?? b.dataset['option'] ?? (b.textContent.trim() || b.className),
      )
  );
}

/** A codicon (`loading~spin` adds the spin modifier). */
export function icon(id: string, extra = ''): HTMLElement {
  const [name, modifier] = id.split('~');
  return h('span', {
    class:
      `codicon codicon-${name ?? id}${modifier ? ` codicon-modifier-${modifier}` : ''} ${extra}`.trim(),
    'aria-hidden': 'true',
  });
}

const PROMPT_ICON_PREFIX = 'sunbeam-prompt-';

/** A badged codicon (#140) for buttons that run a Prompt Library prompt; the same ids as `contributes.icons`. */
export type PromptIconId = `sunbeam-prompt-${PromptIconBase}`;

export function isPromptIcon(id: string): id is PromptIconId {
  return (
    id.startsWith(PROMPT_ICON_PREFIX) &&
    id.slice(PROMPT_ICON_PREFIX.length) in PROMPT_ICON_CODEPOINTS
  );
}

/**
 * The badged glyph from sunbeam-icons.woff (promptIcons.css), sized and aligned like a codicon. `data-icon` names
 * it for the test-mode reports.
 */
export function promptIcon(id: PromptIconId): HTMLElement {
  return h('span', {
    class: `prompt-icon prompt-icon-${id.slice(PROMPT_ICON_PREFIX.length)}`,
    'aria-hidden': 'true',
    'data-icon': id,
  });
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * A steering wheel (#101), for Steer: codicons have none. Drawn like a codicon: 16 px, `currentColor`, so it
 * follows the theme (incl. high contrast). Built as SVG elements; no inline styles, so the strict CSP holds.
 * `data-icon` names it for the test-mode reports.
 */
export function steeringWheelIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const set = (el: Element, attrs: Record<string, string>) => {
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    return el;
  };
  set(svg, {
    class: 'svg-icon',
    'data-icon': 'steering-wheel',
    width: '16',
    height: '16',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.3',
    'stroke-linecap': 'round',
    'aria-hidden': 'true',
  });
  svg.append(
    // Rim, hub, and three spokes: left, right and down.
    set(document.createElementNS(SVG_NS, 'circle'), { cx: '8', cy: '8', r: '6.2' }),
    set(document.createElementNS(SVG_NS, 'circle'), { cx: '8', cy: '8', r: '1.6' }),
    set(document.createElementNS(SVG_NS, 'path'), {
      d: 'M1.9 7.2 6.4 7.7M14.1 7.2 9.6 7.7M8 9.6V14.2',
    }),
  );
  return svg;
}

/** CSS variable for a VS Code theme color id (`charts.blue` → `var(--vscode-charts-blue)`). */
export function themeColor(id: string): string {
  return `var(--vscode-${id.replace(/\./g, '-')})`;
}

/** The mic button's tooltip (#89, #128), in the chat composer and the prompt editor. */
export const DICTATE_TITLE =
  "Dictate: starts your system's dictation (macOS Dictation, Windows voice typing), which types here";
