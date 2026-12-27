/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * IDE actions (#61): what "Fix with Sunbeam", Source Control "Add to Chat", "Fix Test with Sunbeam" and
 * "Resolve Merge Conflicts with Sunbeam" put into the chat. Pure (no VS Code API) for unit tests.
 */

export const FIX_PROBLEM_DRAFT = 'Fix this problem.';
export const RESOLVE_CONFLICTS_DRAFT =
  "Resolve the merge conflicts in these files, keeping both sides' intent. Explain any choice that isn't obvious.";
export const fixTestDraft = (label: string): string => `Fix the failing test "${label}".`;

/** Embedded text above this many characters is cut (an attachment goes into every prompt it is sent with). */
const MAX_TEXT = 100_000;
/** Lines of code shown around a problem. */
const CONTEXT_LINES = 3;

export interface TextAttachment {
  name: string;
  text: string;
}

/** Zero-based, like `vscode.Range`. */
export interface LineRange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}

export function truncate(text: string, max = MAX_TEXT): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n… (truncated: ${text.length - max} more characters)`;
}

/** Lines `from`..`to` (zero-based, inclusive) with one-based line numbers, as a fenced block. */
function excerpt(lines: readonly string[], from: number, to: number, language = ''): string {
  const first = Math.max(0, from);
  const last = Math.min(lines.length - 1, to);
  const width = String(last + 1).length;
  const body = lines
    .slice(first, last + 1)
    .map((l, i) => `${String(first + i + 1).padStart(width)}  ${l}`)
    .join('\n');
  return `\`\`\`${language}\n${body}\n\`\`\``;
}

function position(r: LineRange): string {
  const start = `${r.startLine + 1}:${r.startCharacter + 1}`;
  return r.endLine === r.startLine && r.endCharacter === r.startCharacter
    ? start
    : `${start}-${r.endLine + 1}:${r.endCharacter + 1}`;
}

/** The problem as an attachment: severity, source and code, message, location and the code around it. */
export function problemAttachment(p: {
  relPath: string;
  severity: 'error' | 'warning';
  message: string;
  source?: string | undefined;
  code?: string | number | undefined;
  range: LineRange;
  lines: readonly string[];
  language?: string | undefined;
}): TextAttachment {
  const origin = [p.source, p.code].filter((x) => x !== undefined && x !== '').join(' ');
  const head = `${p.severity === 'error' ? 'Error' : 'Warning'}${origin ? ` (${origin})` : ''}: ${p.message}`;
  return {
    name: `${p.relPath}:${p.range.startLine + 1} (${p.severity})`,
    text: truncate(
      [
        head,
        `at ${p.relPath}:${position(p.range)}`,
        '',
        excerpt(
          p.lines,
          p.range.startLine - CONTEXT_LINES,
          p.range.endLine + CONTEXT_LINES,
          p.language,
        ),
      ].join('\n'),
    ),
  };
}

/** A test from the Test Explorer: its name, location and source (the failure message is not available). */
export function testAttachment(t: {
  label: string;
  relPath: string;
  range?: LineRange | undefined;
  lines?: readonly string[] | undefined;
  language?: string | undefined;
}): TextAttachment {
  const where = t.range ? `${t.relPath}:${t.range.startLine + 1}` : t.relPath;
  const code =
    t.range && t.lines
      ? ['', excerpt(t.lines, t.range.startLine, t.range.endLine, t.language)]
      : [];
  return {
    name: `${where} (test)`,
    text: truncate([`Test: ${t.label}`, `at ${where}`, ...code].join('\n')),
  };
}

/** A changed file from Source Control: its diff vs HEAD, or the whole content of a new file. */
export function diffAttachment(
  relPath: string,
  change: { diff: string } | { content: string },
): TextAttachment {
  return 'diff' in change
    ? { name: `${relPath} (diff)`, text: truncate(`\`\`\`diff\n${change.diff.trimEnd()}\n\`\`\``) }
    : {
        name: `${relPath} (new file)`,
        text: truncate(`New file ${relPath}:\n\n\`\`\`\n${change.content.trimEnd()}\n\`\`\``),
      };
}

/** A conflicted file with its conflict markers. */
export function conflictAttachment(relPath: string, content: string): TextAttachment {
  return {
    name: `${relPath} (conflicts)`,
    text: truncate(`\`\`\`\n${content.trimEnd()}\n\`\`\``),
  };
}

/** Whether a text has a complete git conflict block (`<<<<<<<`, `=======`, `>>>>>>>` at line starts). */
export function hasConflictMarkers(text: string): boolean {
  const start = /^<{7}(?: |\r?$)/m.exec(text);
  if (!start) return false;
  const rest = text.slice(start.index);
  const middle = /^={7}\r?$/m.exec(rest);
  return middle !== null && /^>{7}(?: |\r?$)/m.test(rest.slice(middle.index));
}
