/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  conflictAttachment,
  diffAttachment,
  hasConflictMarkers,
  problemAttachment,
  testAttachment,
  truncate,
} from '../../src/chat/ideContext';

const LINES = ['a', 'b', 'c', 'const x: number = "s";', 'e', 'f', 'g', 'h', 'i', 'j', 'k'];

suite('IDE actions: attachments (#61)', () => {
  test('a problem: severity, source and code, message, location and three lines around it', () => {
    const a = problemAttachment({
      relPath: 'src/a.ts',
      severity: 'error',
      message: "Type 'string' is not assignable to type 'number'.",
      source: 'ts',
      code: 2322,
      range: { startLine: 3, startCharacter: 6, endLine: 3, endCharacter: 7 },
      lines: LINES,
      language: 'typescript',
    });
    assert.equal(a.name, 'src/a.ts:4 (error)');
    assert.equal(
      a.text,
      [
        "Error (ts 2322): Type 'string' is not assignable to type 'number'.",
        'at src/a.ts:4:7-4:8',
        '',
        '```typescript',
        '1  a',
        '2  b',
        '3  c',
        '4  const x: number = "s";',
        '5  e',
        '6  f',
        '7  g',
        '```',
      ].join('\n'),
    );
  });

  test('a warning without source at the end of the file; line numbers keep their width', () => {
    const a = problemAttachment({
      relPath: 'b.ts',
      severity: 'warning',
      message: 'Unused.',
      range: { startLine: 10, startCharacter: 0, endLine: 10, endCharacter: 0 },
      lines: LINES,
    });
    assert.equal(a.name, 'b.ts:11 (warning)');
    assert.ok(a.text.startsWith('Warning: Unused.\nat b.ts:11:1\n'), a.text);
    assert.ok(a.text.includes(' 8  h\n'), a.text);
    assert.ok(a.text.endsWith('11  k\n```'), a.text);
  });

  test('a test: name, location and its source', () => {
    const a = testAttachment({
      label: 'adds numbers',
      relPath: 'test/a.test.ts',
      range: { startLine: 1, startCharacter: 0, endLine: 2, endCharacter: 0 },
      lines: LINES,
    });
    assert.equal(a.name, 'test/a.test.ts:2 (test)');
    assert.equal(a.text, 'Test: adds numbers\nat test/a.test.ts:2\n\n```\n2  b\n3  c\n```');
    assert.equal(
      testAttachment({ label: 't', relPath: 'x.ts' }).text,
      'Test: t\nat x.ts',
      'no range: no code',
    );
  });

  test('Source Control: a diff, or the content of a new file; long text is cut', () => {
    assert.deepEqual(diffAttachment('a.ts', { diff: '-a\n+b\n' }), {
      name: 'a.ts (diff)',
      text: '```diff\n-a\n+b\n```',
    });
    assert.deepEqual(diffAttachment('n.ts', { content: 'x\n' }), {
      name: 'n.ts (new file)',
      text: 'New file n.ts:\n\n```\nx\n```',
    });
    assert.equal(truncate('abcdef', 3), 'abc\n… (truncated: 3 more characters)');
    assert.equal(conflictAttachment('c.ts', 'x\n').name, 'c.ts (conflicts)');
  });

  test('conflict markers: a whole block at line starts, also with CRLF', () => {
    const block = '<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> feature\n';
    assert.ok(hasConflictMarkers(`before\n${block}after`));
    assert.ok(hasConflictMarkers(block.replace(/\n/g, '\r\n')));
    assert.ok(!hasConflictMarkers('<<<<<<< HEAD\nmine\n'), 'no separator');
    assert.ok(!hasConflictMarkers('=======\n>>>>>>> x\n<<<<<<< y\n'), 'out of order');
    assert.ok(!hasConflictMarkers('  <<<<<<< HEAD\n=======\n>>>>>>> x\n'), 'indented');
  });
});
