/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  commandSegments,
  heredocLanguage,
  shellCommand,
  shellDescription,
  shellTitle,
} from '../../src/chat/shellCommand';
import { type ToolCall } from '../../src/model/types';
import { commandLine } from '../../src/util/shellQuote';

function tc(rawInput: unknown, kind = 'execute'): ToolCall {
  return { toolCallId: 't', kind, content: [], locations: [], rawInput };
}

suite('shellCommand (#112)', () => {
  test('reads the command and the description', () => {
    const call = tc({ command: 'ls -la', description: 'List files' });
    assert.equal(shellCommand(call), 'ls -la');
    assert.equal(shellDescription(call), 'List files');
    assert.equal(shellDescription(tc({ command: 'ls', command_description: ' Show ' })), 'Show');
    assert.equal(shellDescription(tc({ command: 'ls' })), undefined);
  });

  test('only execute tool calls with a command count', () => {
    assert.equal(shellCommand(tc({ command: 'ls' }, 'edit')), undefined);
    assert.equal(shellCommand(tc({ command: '  ' })), undefined);
    assert.equal(shellCommand(tc(undefined)), undefined);
  });

  test('an argv: a shell script yields the script, others are quoted', () => {
    assert.equal(shellCommand(tc({ command: ['/bin/bash', '-lc', 'echo hi'] })), 'echo hi');
    assert.equal(
      shellCommand(tc({ command: ['git', 'commit', '-m', "it's"] })),
      `git commit -m 'it'\\''s'`,
    );
  });

  test('title: the description, else the first line', () => {
    assert.equal(shellTitle('ls', 'List files'), 'List files');
    assert.equal(shellTitle('ls -la', undefined), 'ls -la');
    assert.equal(shellTitle("python3 - <<'EOF'\nprint(1)\nEOF", undefined), "python3 - <<'EOF' …");
  });

  test('heredoc languages by program', () => {
    const cases: [string, string | undefined][] = [
      ['python3 - ', 'python'],
      ['cd src && /usr/bin/python3.12 ', 'python'],
      ['uv run python ', 'python'],
      ['uv run --with rich python3 - ', 'python'],
      ['node ', 'javascript'],
      ['deno run - ', 'typescript'],
      ['bun run - ', 'typescript'],
      ['npx tsx ', 'typescript'],
      ['ruby ', 'ruby'],
      ['perl -pi -e ', 'perl'],
      ['psql -U me db ', 'sql'],
      ['sqlite3 data.db ', 'sql'],
      ['FOO=1 sudo python ', 'python'],
      ['cat > src/a.ts ', 'typescript'],
      ['cat >> notes.md ', 'markdown'],
      ['tee config.yaml ', 'yaml'],
      ['cat > Makefile ', undefined],
      ['wc -l ', undefined],
    ];
    for (const [before, lang] of cases) assert.equal(heredocLanguage(before), lang, before);
    assert.equal(heredocLanguage('cat ', ' > out.py'), 'python');
  });

  test('segments: heredoc bodies in their language, the rest bash', () => {
    const cmd = "cd x && python3 - <<'EOF'\nimport re\nprint(1)\nEOF\necho done";
    assert.deepEqual(commandSegments(cmd), [
      { lang: 'bash', text: "cd x && python3 - <<'EOF'\n" },
      { lang: 'python', text: 'import re\nprint(1)\n' },
      { lang: 'bash', text: 'EOF\necho done' },
    ]);
    assert.equal(
      commandSegments(cmd)
        .map((s) => s.text)
        .join(''),
      cmd,
    );
  });

  test('segments: unknown programs, here-strings and plain commands stay bash', () => {
    assert.deepEqual(commandSegments('wc -l <<EOF\na\nEOF'), [
      { lang: 'bash', text: 'wc -l <<EOF\na\nEOF' },
    ]);
    assert.deepEqual(commandSegments('grep x <<< "$a"'), [
      { lang: 'bash', text: 'grep x <<< "$a"' },
    ]);
    assert.deepEqual(commandSegments('ls'), [{ lang: 'bash', text: 'ls' }]);
  });

  test('segments: <<- strips tabs, unterminated runs to the end, two heredocs in order', () => {
    assert.deepEqual(commandSegments('node <<-JS\n\tconsole.log(1)\n\tJS\n'), [
      { lang: 'bash', text: 'node <<-JS\n' },
      { lang: 'javascript', text: '\tconsole.log(1)\n' },
      { lang: 'bash', text: '\tJS\n' },
    ]);
    assert.deepEqual(commandSegments('python3 <<EOF\nprint(1'), [
      { lang: 'bash', text: 'python3 <<EOF\n' },
      { lang: 'python', text: 'print(1' },
    ]);
    assert.deepEqual(commandSegments('cat > a.sql <<A; ruby <<B\nselect 1;\nA\nputs 1\nB'), [
      { lang: 'bash', text: 'cat > a.sql <<A; ruby <<B\n' },
      { lang: 'sql', text: 'select 1;\n' },
      { lang: 'bash', text: 'A\n' },
      { lang: 'ruby', text: 'puts 1\n' },
      { lang: 'bash', text: 'B' },
    ]);
  });
});

suite('commandLine (#115)', () => {
  test('joins a command and its shell-quoted args; a bare command line stays as given', () => {
    assert.equal(
      commandLine('node', ['-e', 'a b', "it's", 'x.js']),
      `node -e 'a b' 'it'\\''s' x.js`,
    );
    assert.equal(commandLine('echo hi && ls'), 'echo hi && ls');
    assert.equal(commandLine('ls', []), 'ls');
    assert.equal(
      commandLine('/Applications/My App/bin/x', ['a']),
      `'/Applications/My App/bin/x' a`,
      'with args the command is one executable: quoted too (#115 review)',
    );
  });
});
