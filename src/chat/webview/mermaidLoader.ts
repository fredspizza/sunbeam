/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import DOMPurify from 'dompurify';
import { h } from './dom';

// Lazy Mermaid (#69). The library (~3 MB) lives in its own bundle, `dist/mermaid.js`, whose URL the host puts
// in `<meta name="sunbeam-mermaid">`. It is loaded with the page's nonce on the first closed ```mermaid fence,
// so the CSP stays unchanged. Without the meta tag (e.g. in the prompt editor) fences stay code blocks.

/** What `mermaidChunk.ts` puts on `window`. */
export interface MermaidChunk {
  /** Diagram source → SVG markup; rejects on invalid source. */
  render(source: string, dark: boolean): Promise<string>;
}

declare global {
  interface Window {
    sunbeamMermaid?: MermaidChunk;
  }
}

/** Captured while our bundle runs; `currentScript` is null later. */
const nonce = document.currentScript?.nonce ?? '';

let chunk: Promise<MermaidChunk | undefined> | undefined;

function loadChunk(): Promise<MermaidChunk | undefined> {
  chunk ??= new Promise((resolve) => {
    const src = document.querySelector<HTMLMetaElement>('meta[name="sunbeam-mermaid"]')?.content;
    if (!src) {
      resolve(undefined);
      return;
    }
    const script = document.createElement('script');
    script.nonce = nonce;
    script.src = src;
    script.addEventListener('load', () => {
      resolve(window.sunbeamMermaid);
    });
    script.addEventListener('error', () => {
      resolve(undefined);
    });
    document.head.append(script);
  });
  return chunk;
}

/** Rendered SVG markup by theme + source; `null` when the source did not render. */
const done = new Map<string, string | null>();
const pending = new Map<string, Promise<string | null>>();
/** Mermaid keeps global state while rendering, so renders run one at a time. */
let queue: Promise<unknown> = Promise.resolve();

function isDark(): boolean {
  return (
    /\bvscode-(dark|high-contrast)\b/.test(document.body.className) &&
    !document.body.classList.contains('vscode-high-contrast-light')
  );
}

function renderSvg(source: string, dark: boolean): Promise<string | null> {
  const key = `${dark ? 'dark' : 'light'}\n${source}`;
  let promise = pending.get(key);
  if (!promise) {
    promise = queue.then(async () => {
      const api = await loadChunk();
      if (!api) return null;
      try {
        return await api.render(source, dark);
      } catch {
        return null;
      }
    });
    queue = promise;
    pending.set(key, promise);
    void promise.then((svg) => {
      done.set(key, svg);
      pending.delete(key);
    });
  }
  return promise;
}

/**
 * Calls `onDiagram` with the rendered diagram: synchronously when it was rendered before (so re-rendering a
 * message does not flash the source), else once it is ready. Never called when the source does not render;
 * the caller keeps the code block then.
 */
export function mermaidDiagram(source: string, onDiagram: (diagram: HTMLElement) => void): void {
  const dark = isDark();
  const key = `${dark ? 'dark' : 'light'}\n${source}`;
  const cached = done.get(key);
  if (cached !== undefined) {
    const diagram = cached === null ? undefined : diagramElement(cached);
    if (diagram) onDiagram(diagram);
    return;
  }
  void renderSvg(source, dark).then((svg) => {
    const diagram = svg === null ? undefined : diagramElement(svg);
    if (diagram) onDiagram(diagram);
  });
}

/**
 * SVG markup → a diagram in a shadow root. Mermaid's markup carries a `<style>` element and `style`
 * attributes, both blocked by the CSP. They are taken out before sanitizing and re-applied through the CSSOM
 * (a constructable stylesheet, `element.style`), which the CSP does not restrict; the shadow root keeps
 * the diagram's CSS from reaching the rest of the chat.
 */
function diagramElement(svg: string): HTMLElement | undefined {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const css: string[] = [];
  for (const style of doc.querySelectorAll('style')) {
    css.push(style.textContent);
    style.remove();
  }
  const inline: string[] = [];
  for (const el of doc.querySelectorAll('[style]')) {
    el.setAttribute('data-sb-style', String(inline.push(el.getAttribute('style') ?? '') - 1));
    el.removeAttribute('style');
  }
  const fragment = DOMPurify.sanitize(new XMLSerializer().serializeToString(doc.documentElement), {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ['foreignObject'],
    FORBID_TAGS: ['style', 'script', 'form', 'input', 'button', 'textarea', 'select', 'iframe'],
    FORBID_ATTR: ['style'],
  });
  if (!fragment?.querySelector('svg')) return undefined;
  for (const el of fragment.querySelectorAll<HTMLElement | SVGElement>('[data-sb-style]')) {
    el.style.cssText = inline[Number(el.dataset['sbStyle'])] ?? '';
    el.removeAttribute('data-sb-style');
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    `:host { display: block; } svg { max-width: 100%; height: auto; }\n${css.join('\n')}`,
  );
  const host = h('div', { class: 'mermaid-svg', role: 'img', 'aria-label': 'Mermaid diagram' });
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.adoptedStyleSheets = [sheet];
  shadow.append(fragment);
  // The frame stays in the light DOM so the chat's styles (and the copy button) apply to it.
  return h('div', { class: 'mermaid-diagram' }, host);
}
