/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import perl from 'highlight.js/lib/languages/perl';
import php from 'highlight.js/lib/languages/php';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import katex from 'katex';
import { Marked, type TokenizerAndRendererExtension } from 'marked';

// Agent Markdown → HTML string (#69). Pure (no DOM), so it is unit-tested in Node; `markdown.ts` sanitizes the
// result and wires up the DOM behavior (copy buttons, Mermaid).

/** The curated languages (#69). Their aliases (ts, js, sh, zsh, py, yml, html, toml, …) come with them. */
const LANGUAGES = {
  bash,
  c,
  cpp,
  csharp,
  css,
  diff,
  dockerfile,
  go,
  ini,
  java,
  javascript,
  json,
  kotlin,
  markdown,
  perl,
  php,
  plaintext,
  python,
  ruby,
  rust,
  shell,
  sql,
  swift,
  typescript,
  xml,
  yaml,
};
for (const [name, language] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, language);

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** First word of a fence's info string, lower-cased (```` ```TypeScript title="x" ```` → `typescript`). */
function fenceLanguage(lang: string | undefined): string {
  return (lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
}

/**
 * TeX → MathML (KaTeX, `output: 'mathml'`): rendered natively by the browser, so no fonts and no inline styles,
 * which the CSP would block. DOMPurify drops `<semantics>`/`<annotation>`, and would leak the annotation's TeX
 * as visible text, so they are removed here and the source is kept in `data-tex` for copying. Invalid TeX
 * falls back to the source as code.
 */
export function renderMath(tex: string, display: boolean, inParagraph = false): string {
  const source = escapeHtml(tex);
  let mathml: string;
  try {
    mathml = katex.renderToString(tex, {
      output: 'mathml',
      displayMode: display,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
    });
  } catch {
    return `<code class="math-error" title="Invalid LaTeX">${source}</code>`;
  }
  const math = mathml
    .replace(/<annotation encoding="application\/x-tex">[^<]*<\/annotation>/g, '')
    .replace(/<\/?semantics>/g, '')
    .replace(/^<span class="katex">([\s\S]*)<\/span>$/, '$1');
  // Display math inside a paragraph is a <span> (a <div> would split the <p>); MathML's display="block" lays it out.
  const tag = display && !inParagraph ? 'div' : 'span';
  return `<${tag} class="math math-${display ? 'display' : 'inline'}" data-tex="${source}">${math}</${tag}>`;
}

/** `$$…$$` or `\[…\]` on their own lines. */
const mathBlock: TokenizerAndRendererExtension = {
  name: 'mathBlock',
  level: 'block',
  tokenizer(src) {
    const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[^\S\n]*(?:\n|$)/.exec(src);
    const tex = match?.[1] ?? match?.[2];
    if (!match || !tex?.trim()) return undefined;
    return { type: 'mathBlock', raw: match[0], tex: tex.trim() };
  },
  renderer(token) {
    return `${renderMath(String(token['tex']), true)}\n`;
  },
};

/** Where an inline math candidate may start: an unescaped `$`, or `\(`. */
const INLINE_START = /(?<!\\)\$|\\\(/;

/**
 * Inline math. `$$…$$` inside a paragraph renders as display math, `\(…\)` and `$…$` inline. `\[…\]` is
 * block-only (`mathBlock`): inside a paragraph it is Markdown's escaped brackets (`\[WIP\]`). A single `$` uses
 * the pandoc rule so prices stay text ("$5 and $10"): the opening `$` is not followed by a space, the closing `$`
 * is not preceded by a space nor followed by a digit, and it stays on one line. The closing `$` is not followed
 * by an upper-case letter, `_` or `{` either, so shell variables (`$HOME/$USER`, `${A}:${B}`) stay text.
 */
const mathInline: TokenizerAndRendererExtension = {
  name: 'mathInline',
  level: 'inline',
  start(src) {
    return INLINE_START.exec(src)?.index;
  },
  tokenizer(src) {
    const token = (raw: string, tex: string | undefined, display: boolean) =>
      tex?.trim() ? { type: 'mathInline', raw, tex: tex.trim(), display } : undefined;
    let m = /^\$\$([\s\S]+?)\$\$/.exec(src);
    if (m) return token(m[0], m[1], true);
    m = /^\\\(([\s\S]+?)\\\)/.exec(src);
    if (m) return token(m[0], m[1], false);
    m = /^\$(?![\s$])((?:\\[^\n]|[^\\$\n])+?)\$(?![\dA-Z_{])/.exec(src);
    if (m?.[1] && !/\s$/.test(m[1])) return token(m[0], m[1], false);
    return undefined;
  },
  renderer(token) {
    return renderMath(String(token['tex']), token['display'] === true, true);
  },
};

const marked = new Marked({
  gfm: true,
  breaks: true,
  extensions: [mathBlock, mathInline],
  renderer: {
    code({ text, lang, raw }) {
      const language = fenceLanguage(lang);
      // A ```math fence (GitHub's convention) is display math.
      if (language === 'math') return `${renderMath(text, true)}\n`;
      // Mermaid source; `markdown.ts` renders it lazily and keeps this as the fallback. Only a closed fence is
      // marked for rendering, so a diagram still streaming in is not parsed on every chunk.
      if (language === 'mermaid') {
        const closed = /\n[^\S\n]*(`{3,}|~{3,})[^\S\n]*\n*$/.test(raw) ? ' data-closed="true"' : '';
        return `<pre class="mermaid-source"${closed}><code class="language-mermaid">${escapeHtml(text)}</code></pre>\n`;
      }
      // No auto-detection: it is slow and often wrong on short snippets. Untagged and unknown stay plain.
      if (language && hljs.getLanguage(language)) {
        const { value } = hljs.highlight(text, { language, ignoreIllegals: true });
        return `<pre><code class="hljs language-${escapeHtml(language)}">${value}</code></pre>\n`;
      }
      return `<pre><code>${escapeHtml(text)}</code></pre>\n`;
    },
  },
});

/**
 * Code in pieces of different languages → unsanitized HTML of one `<pre>` (callers must sanitize): a shell
 * command with heredoc bodies in their interpreter's language (#112). Unknown languages stay plain.
 */
export function highlightedCodeHtml(segments: readonly { lang: string; text: string }[]): string {
  const body = segments
    .map(({ lang, text }) =>
      hljs.getLanguage(lang)
        ? `<span class="language-${escapeHtml(lang)}">${hljs.highlight(text, { language: lang, ignoreIllegals: true }).value}</span>`
        : escapeHtml(text),
    )
    .join('');
  return `<pre><code class="hljs">${body}</code></pre>`;
}

/** Agent Markdown → unsanitized HTML (callers must sanitize). */
export function markdownToHtml(text: string): string {
  return marked.parse(text, { async: false });
}
