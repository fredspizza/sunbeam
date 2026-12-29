/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Entry of `dist/mermaid.js` (#69): the Mermaid library, loaded on demand by `mermaidLoader.ts`. It only
 * exposes `window.sunbeamMermaid`; the loader sanitizes and styles the SVG it returns.
 */
import mermaid from 'mermaid';
import type { MermaidChunk } from './mermaidLoader';

let count = 0;

/** The nonce `mermaidLoader.ts` gave this script; `currentScript` is null once it has run. */
const nonce = document.currentScript?.nonce ?? '';

/**
 * Mermaid lays diagrams out in the live page, setting `style` attributes and adding `<style>` elements, which
 * the CSP blocks (and logs). While it renders, `style` attributes go through the CSSOM (`element.style`,
 * which the CSP allows; the attribute still reads back the same) and new `<style>` elements get the page's
 * nonce. Returns the undo.
 */
function cspFriendlyStyles(): () => void {
  const withNonce = (el: unknown): unknown => {
    if (el instanceof HTMLStyleElement || el instanceof SVGStyleElement) el.nonce = nonce;
    return el;
  };
  const undo = [
    patch(
      Element.prototype,
      'setAttribute',
      (original) =>
        function (this: Element, name: string, value: string): void {
          if (
            name.toLowerCase() === 'style' &&
            (this instanceof HTMLElement || this instanceof SVGElement)
          ) {
            this.style.cssText = value;
          } else {
            Reflect.apply(original, this, [name, value]);
          }
        },
    ),
    patch(
      Document.prototype,
      'createElement',
      (original) =>
        function (this: Document, ...args: unknown[]) {
          return withNonce(Reflect.apply(original, this, args));
        } as typeof original,
    ),
    patch(
      Document.prototype,
      'createElementNS',
      (original) =>
        function (this: Document, ...args: unknown[]) {
          return withNonce(Reflect.apply(original, this, args));
        } as typeof original,
    ),
  ];
  return () => {
    for (const restore of undo) restore();
  };
}

/** Replaces `target[key]` with a wrapper around it; returns the undo. */
function patch<T extends object, K extends keyof T>(
  target: T,
  key: K,
  wrap: (original: T[K]) => T[K],
): () => void {
  const original = target[key];
  target[key] = wrap(original);
  return () => {
    target[key] = original;
  };
}

const api: MermaidChunk = {
  async render(source, dark) {
    mermaid.initialize({
      startOnLoad: false,
      // Labels are sanitized and click handlers / links disabled.
      securityLevel: 'strict',
      theme: dark ? 'dark' : 'default',
      // Plain SVG text instead of HTML in <foreignObject>.
      htmlLabels: false,
      fontFamily: getComputedStyle(document.body).fontFamily,
    });
    const id = `sunbeam-mermaid-${++count}`;
    const restore = cspFriendlyStyles();
    try {
      const { svg } = await mermaid.render(id, source);
      return svg;
    } finally {
      restore();
      // Mermaid leaves its scratch element (or an error diagram) in the body when rendering fails.
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
    }
  },
};

window.sunbeamMermaid = api;
