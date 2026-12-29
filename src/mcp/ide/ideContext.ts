/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * IDE context for the built-in Sunbeam MCP server (#66): what the tools read from VS Code, and the pure rules
 * that scope it to a session's roots. No VS Code API here; `VscodeIdeContext` supplies the data.
 */
import path from 'node:path';
import { redactSecrets } from '../../acp/redact';
import { isAllowedPath, leavesBase } from '../../util/roots';

/** One-based line and column, as editors show them. */
interface Position {
  line: number;
  column: number;
}

export type Severity = 'error' | 'warning' | 'information' | 'hint';
export const SEVERITIES: readonly Severity[] = ['error', 'warning', 'information', 'hint'];

export interface DiagnosticInfo {
  path: string;
  severity: Severity;
  message: string;
  start: Position;
  end: Position;
  source?: string | undefined;
  code?: string | undefined;
}

interface SelectionInfo {
  start: Position;
  end: Position;
  /** The selected text (empty for a cursor), cut at `MAX_SELECTION_CHARS`. */
  text: string;
}

export interface ActiveEditorInfo {
  path: string;
  languageId: string;
  isDirty: boolean;
  lineCount: number;
  selections: SelectionInfo[];
}

export interface OpenEditorInfo {
  path: string;
  isActive: boolean;
  isDirty: boolean;
  isPreview: boolean;
  /** Editor group (column), one-based. */
  group: number;
}

/** A command run in a VS Code terminal with shell integration, captured after Sunbeam activated. */
export interface TerminalRun {
  terminal: string;
  commandLine: string;
  cwd?: string | undefined;
  /** Undefined while running or when the shell did not report it. */
  exitCode?: number | undefined;
  startedAt: string;
  endedAt?: string | undefined;
  /**
   * Raw output as recorded (escape sequences included), at most `MAX_RAW_RUN_OUTPUT_CHARS`, trimmed only at line
   * starts (`appendRunOutput`); `truncated` when the start was dropped. Tools return it through
   * `scopeTerminalRuns`, which removes escapes, redacts and only then cuts.
   */
  output: string;
  truncated: boolean;
}

/** What the tools read. Implemented over the VS Code API (`VscodeIdeContext`) and by fakes in tests. */
export interface IdeContextSource {
  diagnostics(): DiagnosticInfo[];
  activeEditor(): ActiveEditorInfo | undefined;
  openEditors(): OpenEditorInfo[];
  terminalRuns(): TerminalRun[];
}

export const MAX_SELECTION_CHARS = 20_000;
/** Output characters a tool returns per run. */
export const MAX_RUN_OUTPUT_CHARS = 20_000;
/** Raw output kept per run: room for escape sequences and whole lines around the returned tail. */
const MAX_RAW_RUN_OUTPUT_CHARS = 2 * MAX_RUN_OUTPUT_CHARS;

/** True when `file` is `root` or inside it. Compared as written: case differences count as different paths. */
function isWithin(root: string, file: string, paths: path.PlatformPath = path): boolean {
  const rel = paths.relative(root, file);
  return !leavesBase(rel, paths);
}

function inRoots(roots: readonly string[], file: string, paths: path.PlatformPath = path): boolean {
  return roots.some((r) => isWithin(r, file, paths));
}

/** Whether `file` lies in `roots` once symlinks are resolved. */
export type RootCheck = (file: string, roots: readonly string[]) => Promise<boolean>;

/**
 * The items whose path (`pathOf`; undefined drops the item) lies in `roots` both as written and after resolving
 * symlinks, as `fs/*` requests are checked: a symlink inside a root that points outside it must not leak the
 * target's selection, diagnostics or terminal output (review finding on #163). Each distinct path is checked once.
 */
export async function keepInRealRoots<T>(
  items: readonly T[],
  pathOf: (item: T) => string | undefined,
  roots: readonly string[],
  check: RootCheck = isAllowedPath,
): Promise<T[]> {
  const seen = new Map<string, Promise<boolean>>();
  const allowed = (file: string | undefined): Promise<boolean> => {
    if (file === undefined) return Promise.resolve(false);
    let result = seen.get(file);
    if (!result) {
      result = check(file, roots).catch(() => false);
      seen.set(file, result);
    }
    return result;
  };
  const keep = await Promise.all(items.map((item) => allowed(pathOf(item))));
  return items.filter((_, i) => keep[i]);
}

/**
 * The absolute path a tool argument names: absolute as given, else relative to the first root. Undefined when
 * it falls outside every root.
 */
export function resolveInRoots(
  roots: readonly string[],
  arg: string,
  paths: path.PlatformPath = path,
): string | undefined {
  const first = roots[0];
  if (!first) return undefined;
  const abs = paths.isAbsolute(arg) ? paths.normalize(arg) : paths.resolve(first, arg);
  return inRoots(roots, abs, paths) ? abs : undefined;
}

export interface DiagnosticsQuery {
  /** A file or folder (absolute or relative to the session folder). */
  path?: string | undefined;
  /** Least severe level included (default `hint`: everything). */
  minSeverity?: Severity | undefined;
  limit: number;
}

export function selectDiagnostics(
  all: readonly DiagnosticInfo[],
  roots: readonly string[],
  q: DiagnosticsQuery,
  paths: path.PlatformPath = path,
): { diagnostics: DiagnosticInfo[]; total: number } | { error: string } {
  let scope: string | undefined;
  if (q.path !== undefined) {
    scope = resolveInRoots(roots, q.path, paths);
    if (!scope) return { error: `${q.path} is outside the session's folders.` };
  }
  const rank = SEVERITIES.indexOf(q.minSeverity ?? 'hint');
  const matching = all
    .filter((d) => inRoots(roots, d.path, paths))
    .filter((d) => !scope || isWithin(scope, d.path, paths))
    .filter((d) => SEVERITIES.indexOf(d.severity) <= rank)
    .sort(
      (a, b) =>
        SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
        a.path.localeCompare(b.path) ||
        a.start.line - b.start.line,
    );
  return { diagnostics: matching.slice(0, q.limit), total: matching.length };
}

export function scopeActiveEditor(
  editor: ActiveEditorInfo | undefined,
  roots: readonly string[],
  paths: path.PlatformPath = path,
): ActiveEditorInfo | undefined {
  return editor && inRoots(roots, editor.path, paths) ? editor : undefined;
}

export function scopeOpenEditors(
  editors: readonly OpenEditorInfo[],
  roots: readonly string[],
  paths: path.PlatformPath = path,
): OpenEditorInfo[] {
  return editors.filter((e) => inRoots(roots, e.path, paths));
}

/**
 * The newest `limit` runs whose cwd is inside the roots, newest first. Output: escape sequences removed, secrets
 * redacted on the whole recorded text, and only then cut to its last `MAX_RUN_OUTPUT_CHARS` (review finding on
 * #163: cutting first can separate `TOKEN=` from its value).
 */
export function scopeTerminalRuns(
  runs: readonly TerminalRun[],
  roots: readonly string[],
  limit: number,
  paths: path.PlatformPath = path,
): TerminalRun[] {
  return runs
    .filter((r) => r.cwd !== undefined && inRoots(roots, r.cwd, paths))
    .slice(-limit)
    .reverse()
    .map((r) => {
      const out = tail(redactSecrets(plainTerminalText(r.output)), MAX_RUN_OUTPUT_CHARS);
      return {
        ...r,
        commandLine: redactSecrets(r.commandLine),
        output: out.text,
        truncated: r.truncated || out.truncated,
      };
    });
}

/**
 * Appends raw terminal data to a run's recorded output, keeping at most `max` characters. When the start must go,
 * it is dropped up to a line start (after `\n` or `\r`), so no kept line has lost its beginning (a secret's name
 * stays with its value); a single line longer than the budget is dropped whole.
 */
export function appendRunOutput(
  recorded: string,
  data: string,
  max: number = MAX_RAW_RUN_OUTPUT_CHARS,
): { text: string; truncated: boolean } {
  const all = recorded + data;
  if (all.length <= max) return { text: all, truncated: false };
  const cut = all.slice(all.length - max);
  // `\r` too: progress output redraws one line with carriage returns.
  const nl = cut.search(/[\r\n]/);
  return { text: nl >= 0 ? cut.slice(nl + 1) : '', truncated: true };
}

/** Keeps the last `max` characters; reports whether anything was dropped. */
export function tail(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max
    ? { text, truncated: false }
    : { text: text.slice(text.length - max), truncated: true };
}

// CSI, OSC (BEL or ST terminated) and other two-character escapes.
// eslint-disable-next-line no-control-regex -- terminal escape sequences are control characters by definition
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Terminal output as plain text: escape sequences removed, CRLF normalized. */
export function plainTerminalText(data: string): string {
  return data.replace(ANSI, '').replace(/\r\n/g, '\n');
}
