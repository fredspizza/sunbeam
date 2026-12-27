/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { unifiedDiff } from '../../src/chat/lineDiff';
import { filePatch, reverseApply } from '../../src/links/patch';

suite('unified line diff (chat cards)', () => {
  test('single change with context and hunk header', () => {
    const d = unifiedDiff('a\nb\nc\nd\ne\nf\n', 'a\nb\nC\nd\ne\nf\n');
    assert.deepEqual(d.lines, ['@@ -1,5 +1,5 @@', ' a', ' b', '-c', '+C', ' d', ' e']);
    assert.equal(d.added, 1);
    assert.equal(d.removed, 1);
  });

  test('new file: everything added', () => {
    const d = unifiedDiff('', 'x\ny\n');
    assert.deepEqual(d.lines, ['@@ -1,0 +1,2 @@', '+x', '+y']);
  });

  test('two distant changes give two hunks', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n') + '\n';
    const after = before.replace('l2\n', 'L2\n').replace('l17\n', 'L17\n');
    const d = unifiedDiff(before, after);
    assert.equal(d.lines.filter((l) => l.startsWith('@@')).length, 2);
    assert.deepEqual(
      d.lines.filter((l) => /^[+-]/.test(l)),
      ['-l2', '+L2', '-l17', '+L17'],
    );
  });

  test('identical texts: no hunks', () => {
    assert.deepEqual(unifiedDiff('same\n', 'same\n').lines, []);
  });
});

const PATCH = `diff --git a/src/a.txt b/src/a.txt
index 1111111..2222222 100644
--- a/src/a.txt
+++ b/src/a.txt
@@ -1,4 +1,4 @@
 one
-two
+TWO
 three
 four
@@ -8,3 +8,4 @@
 eight
 nine
+nine and a half
 ten
diff --git a/b.txt b/b.txt
new file mode 100644
--- /dev/null
+++ b/b.txt
@@ -0,0 +1,2 @@
+hello
+world
`;

suite('git patch reverse-apply (#12)', () => {
  const before = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n';
  const after = 'one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nnine and a half\nten\n';

  test("extracts one file's section and hunks from a multi-file patch", () => {
    const file = filePatch(PATCH, '/repo/src/a.txt');
    assert.ok(file);
    assert.equal(file.hunks.length, 2);
    assert.match(file.text, /^diff --git a\/src\/a.txt/);
    assert.doesNotMatch(file.text, /b\.txt/);
    assert.equal(filePatch(PATCH, '/repo/missing.txt'), undefined);
  });

  test('reverse-applying restores the text before the edit', () => {
    const file = filePatch(PATCH, '/repo/src/a.txt');
    assert.ok(file);
    assert.equal(reverseApply(after, file), before);
  });

  test('a new file reverses to empty', () => {
    const file = filePatch(PATCH, '/repo/b.txt');
    assert.ok(file);
    assert.equal(reverseApply('hello\nworld\n', file), '');
  });

  test('a file changed again since the edit: undefined (callers show the patch)', () => {
    const file = filePatch(PATCH, '/repo/src/a.txt');
    assert.ok(file);
    assert.equal(reverseApply('completely different\n', file), undefined);
  });

  test('tolerates lines shifted by later edits', () => {
    const file = filePatch(PATCH, '/repo/src/a.txt');
    assert.ok(file);
    const shifted = `zero\n${after}`;
    assert.equal(reverseApply(shifted, file), `zero\n${before}`);
  });

  test('absolute paths as ACP v2 sends them', () => {
    const abs = PATCH.replaceAll('a/src/a.txt', '/repo/src/a.txt').replaceAll(
      'b/src/a.txt',
      '/repo/src/a.txt',
    );
    assert.ok(filePatch(abs, '/repo/src/a.txt'));
  });
});
