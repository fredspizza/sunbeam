/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  highlightedCodeHtml,
  markdownToHtml,
  renderMath,
} from '../../src/chat/webview/markdownHtml';

suite('chat Markdown HTML (#69)', () => {
  suite('code blocks', () => {
    test('a known language tag is highlighted, its aliases too', () => {
      const html = markdownToHtml('```ts\nconst x = 1; // hi\n```');
      assert.match(html, /<pre><code class="hljs language-ts">/);
      assert.match(html, /<span class="hljs-keyword">const<\/span>/);
      assert.match(html, /<span class="hljs-comment">\/\/ hi<\/span>/);
      assert.match(markdownToHtml('```Python title="a.py"\ndef f(): pass\n```'), /language-python/);
      assert.match(markdownToHtml('```sh\necho "a"\n```'), /hljs-string/);
    });

    test('untagged and unknown languages stay plain and escaped', () => {
      assert.equal(
        markdownToHtml('```\n<b>x</b>\n```'),
        '<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>\n',
      );
      assert.equal(
        markdownToHtml('```cobol\nMOVE 1 TO X\n```'),
        '<pre><code>MOVE 1 TO X</code></pre>\n',
      );
    });

    test('highlighted code keeps its text (Copy uses textContent)', () => {
      const source = 'if (a < b && c) { return "x"; }';
      const html = markdownToHtml(`\`\`\`js\n${source}\n\`\`\``);
      const text = html
        .replace(/<[^>]+>/g, '')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&amp;', '&');
      assert.equal(text.trim(), source);
    });

    test('Mermaid fences are marked for rendering only once closed', () => {
      assert.equal(
        markdownToHtml('```mermaid\ngraph TD\n  A-->B\n```'),
        '<pre class="mermaid-source" data-closed="true"><code class="language-mermaid">graph TD\n  A--&gt;B</code></pre>\n',
      );
      assert.doesNotMatch(markdownToHtml('```mermaid\ngraph TD\n  A-->'), /data-closed/);
    });

    test('a ```math fence is display math', () => {
      assert.match(
        markdownToHtml('```math\nx^2\n```'),
        /<div class="math math-display" data-tex="x\^2">/,
      );
    });
  });

  suite('math', () => {
    test('renders MathML without semantics/annotation and keeps the source in data-tex', () => {
      const html = renderMath('\\frac{a}{b} < c', false);
      assert.match(
        html,
        /^<span class="math math-inline" data-tex="\\frac\{a\}\{b\} &lt; c"><math /,
      );
      assert.match(html, /<mfrac>/);
      assert.doesNotMatch(html, /semantics|annotation|class="katex"/);
      assert.match(
        renderMath('x', true),
        /^<div class="math math-display"[^>]*><math [^>]*display="block"/,
      );
    });

    test('invalid TeX falls back to its source as code', () => {
      assert.equal(
        renderMath('\\frac{a', false),
        '<code class="math-error" title="Invalid LaTeX">\\frac{a</code>',
      );
    });

    test('block delimiters: $$…$$ and \\[…\\]', () => {
      for (const src of ['$$\nE = mc^2\n$$', '\\[\nE = mc^2\n\\]', '$$E = mc^2$$']) {
        const html = markdownToHtml(src);
        assert.match(html, /^<div class="math math-display" data-tex="E = mc\^2">/, src);
      }
    });

    test('inline delimiters: $…$, \\(…\\), and display $$…$$ within a paragraph', () => {
      assert.match(
        markdownToHtml('so $x^2$ grows'),
        /<p>so <span class="math math-inline" data-tex="x\^2">/,
      );
      assert.match(
        markdownToHtml('so \\(x^2\\) grows'),
        /<span class="math math-inline" data-tex="x\^2">/,
      );
      assert.match(
        markdownToHtml('see $$x$$ here'),
        /<p>see <span class="math math-display" data-tex="x"><math [^>]*display="block"/,
      );
    });

    test('prices and other single dollars stay text (pandoc rule)', () => {
      for (const src of [
        'costs $5 and $10',
        'from $5-$10',
        'a $ b $ c',
        'just $x',
        'cash: $ x$',
        'escaped \\$x$ stays',
        'paths like $HOME/$USER',
        'vars ${A}:${B} here',
        'PATH=$PATH:$HOME/bin',
      ]) {
        assert.doesNotMatch(markdownToHtml(src), /class="math/, src);
      }
    });

    test('a lower-case suffix after $…$ still closes it ("the $n$th")', () => {
      assert.match(
        markdownToHtml('the $n$th item'),
        /<p>the <span class="math math-inline" data-tex="n">/,
      );
    });

    test('escaped brackets inside a paragraph stay text; \\[…\\] is math only as a block', () => {
      assert.equal(markdownToHtml('\\[WIP\\] fix the build'), '<p>[WIP] fix the build</p>\n');
      assert.equal(markdownToHtml('see \\[1\\] and \\[2\\]'), '<p>see [1] and [2]</p>\n');
      assert.match(
        markdownToHtml('\\[\nx^2\n\\]'),
        /^<div class="math math-display" data-tex="x\^2">/,
      );
    });

    test('math is never rendered inside code', () => {
      assert.equal(markdownToHtml('`$x$`'), '<p><code>$x$</code></p>\n');
      assert.doesNotMatch(markdownToHtml('```\n$$x$$\n```'), /class="math/);
    });

    test('Markdown inside math is not interpreted', () => {
      assert.match(markdownToHtml('$a_1 * b_2 * c$'), /data-tex="a_1 \* b_2 \* c"/);
    });
  });
});

suite('highlighted shell commands (#112)', () => {
  test('each piece in its language, one block, unknown languages escaped', () => {
    const html = highlightedCodeHtml([
      { lang: 'bash', text: "python3 - <<'EOF'\n" },
      { lang: 'python', text: 'import re\n' },
      { lang: 'nope', text: '<b>' },
    ]);
    assert.equal((html.match(/<pre>/g) ?? []).length, 1);
    assert.match(html, /<span class="language-bash">/);
    assert.match(
      html,
      /<span class="language-python"><span class="hljs-keyword">import<\/span> re/,
    );
    assert.match(html, /&lt;b&gt;<\/code>/);
  });
});
