/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { type MarkdownAction, markdownEdit } from '../../src/chat/webview/markdownEdits';

/** Applies the action to `doc` with the selection marked by `[` and `]` (or a caret `|`); returns the same notation. */
function apply(action: MarkdownAction, marked: string): string {
  let doc = marked;
  let from: number;
  let to: number;
  if (doc.includes('|')) {
    from = to = doc.indexOf('|');
    doc = doc.replace('|', '');
  } else {
    from = doc.indexOf('[');
    doc = doc.replace('[', '');
    to = doc.indexOf(']');
    doc = doc.replace(']', '');
  }
  const e = markdownEdit(action, doc, from, to);
  const out = doc.slice(0, e.from) + e.insert + doc.slice(e.to);
  const [a, b] = [Math.min(e.anchor, e.head), Math.max(e.anchor, e.head)];
  return a === b
    ? `${out.slice(0, a)}|${out.slice(a)}`
    : `${out.slice(0, a)}[${out.slice(a, b)}]${out.slice(b)}`;
}

suite('Prompt editor Markdown actions (#97)', () => {
  test('bold and italic wrap the selection, and unwrap it again', () => {
    assert.equal(apply('bold', 'say [hello] now'), 'say **[hello]** now');
    assert.equal(apply('bold', 'say **[hello]** now'), 'say [hello] now');
    assert.equal(apply('bold', 'say [**hello**] now'), 'say [hello] now');
    assert.equal(apply('italic', '[word]'), '*[word]*');
    assert.equal(apply('italic', '*[word]*'), '[word]');
  });

  test('bold text can be made italic too, and italic text bold', () => {
    assert.equal(apply('italic', 'make **[bold]**'), 'make ***[bold]***');
    assert.equal(apply('italic', 'make ***[bold]***'), 'make **[bold]**');
    assert.equal(apply('bold', 'an *[italic]* word'), 'an ***[italic]*** word');
    assert.equal(apply('italic', '[**bold**]'), '*[**bold**]*');
  });

  test('with only a caret, the marks go around it', () => {
    assert.equal(apply('bold', 'a |b'), 'a **|**b');
    assert.equal(apply('italic', '|'), '*|*');
  });

  test('code: backticks on one line, a fence on lines of their own for several', () => {
    assert.equal(apply('code', 'run [npm test] now'), 'run `[npm test]` now');
    assert.equal(apply('code', 'x\n[a\nb]'), 'x\n```\n[a\nb]\n```\n');
    assert.equal(apply('code', 'see [a\nb]'), 'see \n```\n[a\nb]\n```\n');
  });

  test('link: the text becomes the label and "url" is selected; a selected URL becomes the target', () => {
    assert.equal(apply('link', 'see [the docs]'), 'see [the docs]([url])');
    assert.equal(apply('link', '[https://example.com/x]'), '[|](https://example.com/x)');
    assert.equal(apply('link', '|'), '[]([url])');
  });

  test('heading, quote and lists prefix every selected line, and toggle off', () => {
    assert.equal(apply('heading', 'Ti|tle'), '## Ti|tle');
    assert.equal(apply('heading', '## Ti|tle'), 'Ti|tle');
    assert.equal(apply('heading', '# Ti|tle'), 'Ti|tle', 'any heading level is removed');
    assert.equal(apply('quote', '[a\nb]'), '[> a\n> b]');
    assert.equal(apply('quote', '[> a\n> b]'), '[a\nb]');
    assert.equal(apply('bulletList', '[one\ntwo]'), '[- one\n- two]');
    assert.equal(apply('bulletList', '[- one\n- two]'), '[one\ntwo]');
    assert.equal(
      apply('numberedList', '[one\n\ntwo]'),
      '[1. one\n\n2. two]',
      'blank lines are skipped',
    );
    assert.equal(apply('numberedList', '[1. one\n2. two]'), '[one\ntwo]');
  });

  test('a list replaces the other kind of list marker', () => {
    assert.equal(apply('numberedList', '[- one\n- two]'), '[1. one\n2. two]');
    assert.equal(apply('bulletList', '[1. one\n2. two]'), '[- one\n- two]');
  });

  test('line prefixes cover whole lines even when the selection starts or ends mid-line', () => {
    assert.equal(apply('bulletList', 'o[ne\ntw]o\nthree'), '[- one\n- two]\nthree');
    assert.equal(
      apply('quote', '[one\n]two'),
      '[> one]\ntwo',
      'a selection ending at a line start stops before it',
    );
  });
});
