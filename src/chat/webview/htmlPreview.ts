/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import DOMPurify from 'dompurify';
import { h } from './dom';

/**
 * A `send_file` HTML file's preview (#243): a static, sanitized render, never a live page.
 *
 * - DOMPurify drops scripts, event handlers and `javascript:` URLs; forms, frames, embeds, media and document-level
 *   elements (`<base>`, `<link>`, `<meta>`) go too.
 * - Nothing is fetched: every URL attribute is removed (links stay as inert text), `<img>` only gets a `data:` URI
 *   of a local image the host read (`images`, by `src` as written), and CSS values with `url(…)` that is not `data:`
 *   are dropped. The chat's CSP (no remote sources) stays the backstop.
 * - The page's own styles (its `<style>` elements and `style` attributes) apply through the CSSOM, which the CSP
 *   allows, inside a shadow root: they never reach the chat. `html`/`:root` and `body` selectors match two wrapper
 *   elements standing for them; rules aimed at the shadow host (`:host`, `::slotted`, …) are dropped, so the page
 *   cannot undo the clipping the chat's CSS puts on the host (`.html-preview`), even with `!important`.
 *   The preview is painted like a page (light, unless the page says otherwise).
 */
export function renderHtmlPreview(
  html: string,
  images: Readonly<Record<string, string>>,
): HTMLElement {
  const host = h('div', { class: 'html-preview' });
  const shadow = host.attachShadow({ mode: 'open' });
  // The page as an inert document (nothing loads or runs there), its `<html>` element.
  const page =
    DOMPurify.sanitize(html, {
      WHOLE_DOCUMENT: true,
      RETURN_DOM: true,
      FORBID_TAGS: [...FORBIDDEN_TAGS],
    }) ?? document.implementation.createHTMLDocument('').documentElement;
  const css = [...page.querySelectorAll('style')]
    .filter(appliesOnScreen)
    .map((s) => s.textContent)
    .join('\n');
  for (const s of page.querySelectorAll('style')) s.remove();
  const body = page.querySelector('body');
  // Disarmed while still inert, so no element of the chat's document ever has a URL or a `style` attribute.
  const inert = body ? [...body.querySelectorAll('*')] : [];
  const styles = inert.map((el) => el.getAttribute('style'));
  // Trimmed like the host's keys (`htmlImageSources`); DOMPurify trims attribute values already.
  const sources = inert.map((el) =>
    el.localName === 'img' ? (el.getAttribute('src')?.trim() ?? null) : null,
  );
  for (const el of inert) {
    for (const name of URL_ATTRIBUTES) el.removeAttribute(name);
    el.removeAttribute('style');
    // SVG presentation attributes may hold `url(…)` (`fill`, `filter`, `mask`): kept only when every one is a local
    // `#` reference (#243 review).
    for (const attr of [...el.attributes])
      if (!localUrls(attr.name, attr.value)) el.removeAttribute(attr.name);
  }
  const root = h('div', { class: 'html-body' });
  // `<html>` and `<body>` become two wrappers with their classes and styles.
  const doc = h('div', { class: 'html-doc' }, root);
  const pageClass = page.getAttribute('class');
  if (pageClass) doc.className = `html-doc ${pageClass}`;
  const bodyClass = body?.getAttribute('class');
  if (bodyClass) root.className = `html-body ${bodyClass}`;
  if (body) root.append(...[...body.childNodes].map((n) => document.importNode(n, true)));
  // The same elements in the same (document) order as `inert`.
  const live = [...root.querySelectorAll('*')];
  live.forEach((el, i) => {
    if (el.localName === 'a') el.setAttribute('data-link', '');
    if (el.localName === 'img') {
      const src = sources[i];
      const data =
        src !== null && src !== undefined && Object.hasOwn(images, src) ? images[src] : undefined;
      if (data) el.setAttribute('src', data);
      else el.setAttribute('data-missing', '');
    }
    applyStyle(el, styles[i]);
  });
  applyStyle(doc, page.getAttribute('style'));
  applyStyle(root, body?.getAttribute('style'));
  shadow.adoptedStyleSheets = [baseSheet(), pageSheet(css)];
  shadow.append(doc);
  return host;
}

/**
 * Whether a `<style>` element applies to the preview (#243 review): CSS (no other `type`), for the screen (its
 * `media`, if any, matches).
 */
function appliesOnScreen(style: HTMLStyleElement): boolean {
  const type = style.getAttribute('type')?.trim().toLowerCase();
  if (type && type !== 'text/css') return false;
  const media = style.getAttribute('media')?.trim();
  return !media || window.matchMedia(media).matches;
}

/**
 * Whether an attribute value is safe to keep for its URLs. Text attributes (`alt`, `title`, `aria-*`) are never
 * parsed as CSS and always are. Otherwise every `url(` must be a local reference (`url(#id)`, quoted or not), with
 * no other image function (`image-set(`, `image(`, `src(`, #243 review), and a value with a backslash and a
 * parenthesis is not kept: it could spell `url(` in CSS escapes (`u\\72l(`).
 */
function localUrls(name: string, value: string): boolean {
  if (/^(alt|title|aria-.*)$/i.test(name)) return true;
  const urls = value.match(/url\s*\(/gi)?.length ?? 0;
  const local = value.match(/url\s*\(\s*["']?#[^"'()\\\s]*["']?\s*\)/gi)?.length ?? 0;
  if (urls !== local || IMAGE_FUNCTION.test(value)) return false;
  return !(value.includes('\\') && value.includes('('));
}

/** CSS functions that load an image besides `url(`. */
const IMAGE_FUNCTION = /(?:image-set|image|src)\s*\(/i;

/** A `style` attribute's declarations, set through the CSSOM (which the CSP allows), without URLs. */
function applyStyle(el: Element, style: string | null | undefined): void {
  if (!style || !(el instanceof HTMLElement || el instanceof SVGElement)) return;
  el.style.cssText = style;
  safeDeclarations(el.style);
}

/** Elements left out of the preview besides DOMPurify's own (scripts and the like). */
const FORBIDDEN_TAGS = [
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'audio',
  'video',
  'source',
  'track',
  'portal',
  'dialog',
] as const;

/** Attributes that name a URL (anything that could load or navigate); removed everywhere. */
const URL_ATTRIBUTES = [
  'href',
  'xlink:href',
  'src',
  'srcset',
  'action',
  'formaction',
  'background',
  'poster',
  'data',
  'cite',
  'longdesc',
  'ping',
  'usemap',
  'manifest',
  'lowsrc',
  'dynsrc',
] as const;

/** Defaults of a page: light, like a browser shows an unstyled page, and clipped to the preview. */
const BASE_CSS = `
:host { display: block; contain: paint; position: relative; overflow: hidden; }
.html-doc { display: flow-root; color-scheme: light; background: #fff; color: #000; font-family: system-ui, sans-serif;
  font-size: 14px; line-height: normal; }
.html-body { display: block; margin: 8px; }
img[data-missing] { display: inline-block; min-width: 16px; min-height: 16px; outline: 1px dashed #999; }
a[data-link] { color: #0645ad; text-decoration: underline; cursor: default; }
`;

let base: CSSStyleSheet | undefined;
function baseSheet(): CSSStyleSheet {
  if (!base) {
    base = new CSSStyleSheet();
    base.replaceSync(BASE_CSS);
  }
  return base;
}

/**
 * The page's CSS as a constructed sheet (`@import` is ignored there), with `html`/`body` selectors pointed at the
 * preview's root and `@font-face` and URL-valued declarations dropped.
 */
function pageSheet(css: string): CSSStyleSheet {
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(css);
  } catch {
    // Not CSS at all: no page styles.
  }
  safeRules(sheet.cssRules, (i) => {
    sheet.deleteRule(i);
  });
  return sheet;
}

/** Selectors that reach the shadow host or out of the shadow tree: such rules are dropped. */
const HOST_SELECTOR = /:host|::slotted|::part|:has-slotted/i;

/**
 * Makes a rule list safe, innermost first. Only known rule types stay (#243 review): style rules, grouping rules
 * (`@media`, `@supports`, `@container`, `@layer`, …) but `@scope`, `@layer` statements, keyframes and nested
 * declarations. So `@font-face`, `@import`, `@property` (whose initial value is no declaration and could be a URL)
 * and the like go. Rules aimed at the host go, every rule with declarations loses its URL-valued ones, and
 * `html`/`:root`/`body` selectors are pointed at the wrappers.
 */
function safeRules(rules: CSSRuleList, remove: ((index: number) => void) | undefined): void {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (!rule) continue;
    if (!allowedRule(rule)) {
      remove?.(i);
      continue;
    }
    if (rule instanceof CSSStyleRule) {
      if (HOST_SELECTOR.test(rule.selectorText)) {
        remove?.(i);
        continue;
      }
      rule.selectorText = rootSelectors(rule.selectorText);
    }
    if ('style' in rule && rule.style instanceof CSSStyleDeclaration) safeDeclarations(rule.style);
    if ('cssRules' in rule && rule.cssRules instanceof CSSRuleList) {
      // Grouping and style rules delete by index; keyframes (by key) only hold keyframe rules, never removed.
      const owner =
        rule instanceof CSSGroupingRule || rule instanceof CSSStyleRule ? rule : undefined;
      safeRules(
        rule.cssRules,
        owner &&
          ((j) => {
            owner.deleteRule(j);
          }),
      );
    }
  }
}

/**
 * The rule types a page sheet keeps. `@scope (:host)`, and `@scope` without a prelude in a shadow root, match the
 * host with `:scope` (#243 review), so `@scope` goes although it groups.
 */
function allowedRule(rule: CSSRule): boolean {
  if (rule instanceof CSSScopeRule) return false;
  return (
    rule instanceof CSSStyleRule ||
    rule instanceof CSSGroupingRule ||
    rule instanceof CSSLayerStatementRule ||
    rule instanceof CSSKeyframesRule ||
    rule instanceof CSSKeyframeRule ||
    (typeof CSSNestedDeclarations !== 'undefined' && rule instanceof CSSNestedDeclarations)
  );
}

/** Page selectors for the preview: `html` and `:root` match the `.html-doc` wrapper, `body` the `.html-body` one. */
function rootSelectors(selector: string): string {
  const before = '(^|[\\s,>+~(])';
  return selector
    .replace(/:root\b/gi, '.html-doc')
    .replace(new RegExp(`${before}html(?=$|[\\s,>+~.#:[)])`, 'gi'), '$1.html-doc')
    .replace(new RegExp(`${before}body(?=$|[\\s,>+~.#:[)])`, 'gi'), '$1.html-body');
}

/**
 * Drops declarations that could load something: any value with `url(`, `image-set(`, `image(` or `src(` unless it
 * is exactly one `data:` URL (the CSSOM serializes escapes away and quotes URLs), and custom properties holding a
 * backslash or any of those (their text is kept as written and could become a URL through `var()`). A shorthand
 * with `var()` is not split until it is used: its longhands read as empty (#243 review), so when the block still
 * has such a function, those go too.
 */
function safeDeclarations(style: CSSStyleDeclaration): void {
  for (let i = style.length - 1; i >= 0; i--) {
    const name = style.item(i);
    const value = style.getPropertyValue(name);
    const unsafe = name.startsWith('--')
      ? /\\|url|image|src/i.test(value)
      : LOADING_FUNCTION.test(value) && !SINGLE_DATA_URL.test(value.trim());
    if (unsafe) style.removeProperty(name);
  }
  if (!LOADING_FUNCTION.test(style.cssText)) return;
  for (let i = style.length - 1; i >= 0; i--) {
    const name = style.item(i);
    if (!name.startsWith('--') && style.getPropertyValue(name) === '') style.removeProperty(name);
  }
}

/** CSS functions that load something. */
const LOADING_FUNCTION = /url\(|image-set\(|image\(|src\(/i;

/** A value that is a single quoted `data:` URL with no quote or backslash inside. */
const SINGLE_DATA_URL = /^url\("data:[^"\\]*"\)$/i;
