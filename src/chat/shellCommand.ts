/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { isRecord } from '../model/adapters/common';
import { type ToolCall } from '../model/types';
import { type CodeSegment } from './webview/protocol';

// Shell tool calls in the chat (#112): the agent's description as the card title, the command as highlighted
// code, with heredoc bodies fed to an interpreter highlighted in that interpreter's language. Pure text analysis.

/** The agent's description of a shell command: Claude Agent's `description` (`command_description` since CLI 2.1.295). */
export function shellDescription(tc: ToolCall): string | undefined {
  if (!isRecord(tc.rawInput)) return undefined;
  for (const key of ['description', 'command_description']) {
    const value = tc.rawInput[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

/**
 * The command of an `execute` tool call, from `rawInput.command`: a string, or an argv (Codex). A shell argv
 * (`["bash", "-lc", "script"]`) yields the script. Undefined for other tool kinds and when there is none.
 */
export function shellCommand(tc: ToolCall): string | undefined {
  if (tc.kind !== 'execute' || !isRecord(tc.rawInput)) return undefined;
  const cmd = tc.rawInput['command'];
  if (typeof cmd === 'string') return cmd.trim() ? cmd : undefined;
  if (!Array.isArray(cmd) || !cmd.length || !cmd.every((c) => typeof c === 'string'))
    return undefined;
  const argv = cmd;
  const shell = basename(argv[0] ?? '');
  if (argv.length === 3 && SHELLS.has(shell) && /^-\w*c$/.test(argv[1] ?? '')) return argv[2];
  return argv.map(quoteArg).join(' ');
}

function quoteArg(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

function basename(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** The card title of a shell command: the description, else the command's first line (`…` when it has more). */
export function shellTitle(command: string, description: string | undefined): string {
  if (description) return description;
  const lines = command.trim().split('\n');
  const first = lines[0]?.trim() ?? '';
  return lines.length > 1 ? `${first} …` : first;
}

/** Language of a file by extension, for `cat > file.ext <<EOF` (ids of the webview's highlighter, #69). */
const EXTENSIONS: Record<string, string> = {
  py: 'python',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  rb: 'ruby',
  pl: 'perl',
  pm: 'perl',
  sql: 'sql',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  md: 'markdown',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  html: 'xml',
  xml: 'xml',
  svg: 'xml',
  toml: 'ini',
  ini: 'ini',
  php: 'php',
  diff: 'diff',
  patch: 'diff',
};

/** Words before the program that do not change it (`sudo`, `env`, `time`, variable assignments). */
const PREFIX_WORDS = new Set(['sudo', 'env', 'exec', 'time', 'nice', 'command', 'nohup']);

/**
 * The language of the program a heredoc feeds: the last simple command before `<<` (`rest`: the line after the
 * heredoc marker, for `cat <<EOF > file.py`). Undefined: stays bash.
 */
export function heredocLanguage(commandBefore: string, rest = ''): string | undefined {
  // The last command of a pipeline or list: `cd x && python3 - <<'EOF'`.
  const simple = commandBefore.split(/&&|\|\||[|;&]|\$\(|`/).pop() ?? '';
  const words = simple.trim().split(/\s+/).filter(Boolean);
  // `cat > file.ext <<EOF`, `cat <<EOF > file.ext`, `tee file.ext <<EOF`: the target's extension.
  const program = programWords(words);
  const name = basename(program[0] ?? '');
  if (name === 'cat' || name === 'tee') {
    const after = rest.split(/&&|\|\||[|;&]/)[0] ?? '';
    const target = targetFile(`${simple} ${after}`, name === 'tee' ? program.slice(1) : []);
    return target ? extensionLanguage(target) : undefined;
  }
  return interpreterLanguage(name, program.slice(1));
}

function programWords(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i] ?? '';
    if (PREFIX_WORDS.has(w) || /^[A-Za-z_]\w*=/.test(w) || (i > 0 && w.startsWith('-'))) i++;
    else break;
  }
  return words.slice(i);
}

function interpreterLanguage(name: string, args: string[]): string | undefined {
  if (/^python(\d+(\.\d+)?)?$/.test(name)) return 'python';
  if (name === 'uv' || name === 'poetry' || name === 'pipenv') {
    // `uv run python`, `uv run --with x python3`.
    const prog = args.filter((a) => !a.startsWith('-') && a !== 'run');
    return prog.some((a) => /^python(\d+(\.\d+)?)?$/.test(basename(a))) ? 'python' : undefined;
  }
  if (name === 'node') return 'javascript';
  if (name === 'deno' || name === 'bun' || name === 'tsx' || name === 'ts-node')
    return 'typescript';
  if (name === 'npx' || name === 'pnpx' || name === 'bunx') {
    const prog = args.find((a) => !a.startsWith('-'));
    return prog === 'tsx' || prog === 'ts-node' ? 'typescript' : undefined;
  }
  if (name === 'ruby' || name === 'irb') return 'ruby';
  if (name === 'perl') return 'perl';
  if (name === 'psql' || name === 'sqlite3' || name === 'mysql' || name === 'duckdb') return 'sql';
  if (SHELLS.has(name)) return 'bash';
  return undefined;
}

/** The file a `cat`/`tee` writes: `> file`, `>> file`, else (tee) its first non-option argument. */
function targetFile(simple: string, teeArgs: string[]): string | undefined {
  const redirect = /(?<![<\d&])>>?\s*(['"]?)([^\s'"<>|;&]+)\1/.exec(simple);
  if (redirect?.[2]) return redirect[2];
  return teeArgs.find((a) => !a.startsWith('-') && !a.startsWith('<'));
}

function extensionLanguage(file: string): string | undefined {
  const name = basename(file);
  if (name === 'Dockerfile') return 'dockerfile';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? EXTENSIONS[name.slice(dot + 1).toLowerCase()] : undefined;
}

/** `<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`, `<<\EOF`; not a here-string (`<<<`). */
const HEREDOC = /(?<!<)<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/g;

/**
 * The command split into highlighted pieces: bash, with each heredoc body whose program is known (Python,
 * JavaScript/TypeScript, Ruby, Perl, SQL, `cat > file.ext`) in that language. Adjacent pieces of one language
 * are merged; the text of the pieces joined is the command. An unterminated heredoc (still streaming) runs to
 * the end.
 */
export function commandSegments(command: string): CodeSegment[] {
  const segments: CodeSegment[] = [];
  const push = (lang: string, text: string) => {
    if (!text) return;
    const last = segments.at(-1);
    if (last?.lang === lang) last.text += text;
    else segments.push({ lang, text });
  };
  const lines = command.split(/(?<=\n)/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    push('bash', line);
    i++;
    // Heredocs started on this line: their bodies follow in order.
    let lastIndex = 0;
    for (const m of line.matchAll(HEREDOC)) {
      const delimiter = m[2] ?? m[3] ?? m[4] ?? '';
      const stripTabs = m[1] === '-';
      const end = m.index + m[0].length;
      const lang = heredocLanguage(line.slice(lastIndex, m.index), line.slice(end)) ?? 'bash';
      lastIndex = end;
      let body = '';
      while (i < lines.length) {
        const bodyLine = lines[i] ?? '';
        const bare = bodyLine.replace(/\r?\n$/, '');
        if ((stripTabs ? bare.replace(/^\t+/, '') : bare) === delimiter) break;
        body += bodyLine;
        i++;
      }
      push(lang, body);
      if (i < lines.length) {
        push('bash', lines[i] ?? '');
        i++;
      }
    }
  }
  return segments;
}
