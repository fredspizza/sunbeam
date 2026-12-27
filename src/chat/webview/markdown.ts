/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import DOMPurify from 'dompurify';
import { h, icon } from './dom';
import { highlightedCodeHtml, markdownToHtml } from './markdownHtml';
import { mermaidDiagram } from './mermaidLoader';

/** Dispatched on `document` when rendered Markdown changed after the fact (a Mermaid diagram arrived). */
export const MARKDOWN_CHANGED = 'sunbeam-markdown-changed';

/**
 * Agent Markdown → sanitized DOM. `markdownToHtml` renders HTML (highlighted code, MathML), DOMPurify
 * sanitizes it and returns a fragment, so no HTML string is ever assigned to the page. Remote images are
 * blocked by the CSP anyway. Mermaid fences are replaced by their diagram once it has rendered (#69).
 */
export function renderMarkdown(text: string, onCopy: (code: string) => void): HTMLElement {
  installMathCopy();
  const fragment = DOMPurify.sanitize(markdownToHtml(text), {
    RETURN_DOM_FRAGMENT: true,
    // Media only through the file cards' players (#278 review): the CSP's `media-src data:` would play these too.
    FORBID_TAGS: [
      'style',
      'form',
      'input',
      'button',
      'textarea',
      'select',
      'iframe',
      'audio',
      'video',
      'source',
      'track',
    ],
    FORBID_ATTR: ['style'],
  });
  const root = h('div', { class: 'markdown' });
  if (fragment) root.append(fragment);
  for (const pre of root.querySelectorAll('pre')) {
    const code = pre.textContent;
    pre.classList.add('code-block');
    pre.prepend(copyButton('Copy code', code, onCopy));
    if (pre.classList.contains('mermaid-source') && pre.dataset['closed'] === 'true') {
      // A cached diagram arrives synchronously, before the caller attaches `root`.
      let synchronous = true;
      mermaidDiagram(code, (diagram) => {
        // Rendered later: skip it when a newer render of the item has replaced this one in the page.
        if (!synchronous && !root.isConnected) return;
        diagram.dataset['source'] = code;
        diagram.prepend(copyButton('Copy diagram source', code, onCopy));
        pre.replaceWith(diagram);
        document.dispatchEvent(new Event(MARKDOWN_CHANGED));
      });
      synchronous = false;
    }
  }
  for (const math of root.querySelectorAll<HTMLElement>('.math-display')) {
    math.prepend(copyButton('Copy LaTeX', mathSource(math), onCopy));
  }
  return root;
}

/** Highlighted code in pieces of different languages (a shell command, #112), with a Copy button. */
export function renderCode(
  segments: readonly { lang: string; text: string }[],
  onCopy: (code: string) => void,
  copy: { title: string; text?: string | undefined } = { title: 'Copy command' },
): HTMLElement {
  const fragment = DOMPurify.sanitize(highlightedCodeHtml(segments), {
    RETURN_DOM_FRAGMENT: true,
    FORBID_ATTR: ['style'],
  });
  const root = h('div', { class: 'markdown command' });
  if (fragment) root.append(fragment);
  const pre = root.querySelector('pre');
  if (pre) {
    pre.classList.add('code-block');
    pre.prepend(copyButton(copy.title, copy.text ?? segments.map((s) => s.text).join(''), onCopy));
  }
  return root;
}

function copyButton(title: string, text: string, onCopy: (code: string) => void): HTMLElement {
  const button = h(
    'button',
    { class: 'icon-button copy', title, 'aria-label': title },
    icon('copy'),
  );
  button.addEventListener('click', () => {
    onCopy(text);
  });
  return button;
}

/** A rendered math element's TeX with its delimiters. */
function mathSource(math: HTMLElement): string {
  const tex = math.dataset['tex'] ?? '';
  return math.classList.contains('math-display') ? `$$\n${tex}\n$$` : `$${tex}$`;
}

let mathCopyInstalled = false;

/** Copying a selection that contains rendered math puts the LaTeX source on the clipboard, not MathML text. */
function installMathCopy(): void {
  if (mathCopyInstalled) return;
  mathCopyInstalled = true;
  document.addEventListener('copy', (event) => {
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0 || !event.clipboardData) return;
    const ranges = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i));
    const text = copyText(ranges);
    if (text === undefined) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  });
}

/**
 * The text to copy for `ranges`, with formulas as their LaTeX and diagrams as their source; `undefined` when they
 * hold no math, so the browser's own copy applies. Line breaks follow the layout, like a native copy: the
 * contents are laid out off-screen and read with `innerText` (`textContent` would join paragraphs).
 */
export function copyText(ranges: Range[]): string | undefined {
  const parts: string[] = [];
  let hasMath = false;
  for (const range of ranges) {
    // A selection inside one formula copies the whole formula's source.
    const start = range.startContainer.parentElement?.closest<HTMLElement>('.math');
    if (start?.contains(range.endContainer)) {
      parts.push(mathSource(start));
      hasMath = true;
      continue;
    }
    const contents = range.cloneContents();
    for (const math of contents.querySelectorAll<HTMLElement>('.math')) {
      // Display math keeps its own lines (`$$`, TeX, `$$`); `.copy-source` lays them out as preformatted.
      math.replaceWith(
        math.classList.contains('math-display')
          ? h('div', { class: 'copy-source' }, mathSource(math))
          : mathSource(math),
      );
      hasMath = true;
    }
    // A drawn diagram is a shadow root, which `innerText` skips: copy its source instead.
    for (const diagram of contents.querySelectorAll<HTMLElement>('.mermaid-diagram')) {
      diagram.replaceWith(h('div', { class: 'copy-source' }, diagram.dataset['source'] ?? ''));
    }
    for (const button of contents.querySelectorAll('button')) button.remove();
    parts.push(laidOutText(contents));
  }
  return hasMath ? parts.join('\n') : undefined;
}

function laidOutText(contents: DocumentFragment): string {
  const scratch = h('div', { class: 'copy-scratch', 'aria-hidden': 'true' });
  scratch.append(contents);
  document.body.append(scratch);
  try {
    return scratch.innerText;
  } finally {
    scratch.remove();
  }
}
