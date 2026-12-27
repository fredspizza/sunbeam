/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * `IdeContextSource` over the VS Code API (#66). Terminal runs come from shell integration
 * (`onDidStartTerminalShellExecution`), the only stable way to read terminal output: commands started before
 * Sunbeam activated, or in terminals without shell integration, are not seen.
 */
import * as vscode from 'vscode';
import {
  appendRunOutput,
  MAX_SELECTION_CHARS,
  type ActiveEditorInfo,
  type DiagnosticInfo,
  type IdeContextSource,
  type OpenEditorInfo,
  type Severity,
  type TerminalRun,
} from './ideContext';

/** Runs kept per window (oldest dropped first). */
const MAX_RUNS = 50;

const SEVERITY: Record<vscode.DiagnosticSeverity, Severity> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'information',
  [vscode.DiagnosticSeverity.Hint]: 'hint',
};

const pos = (p: vscode.Position) => ({ line: p.line + 1, column: p.character + 1 });

function diagnosticCode(code: vscode.Diagnostic['code']): string | undefined {
  if (code === undefined) return undefined;
  return typeof code === 'object' ? String(code.value) : String(code);
}

function tabPath(tab: vscode.Tab): string | undefined {
  const input = tab.input;
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom)
    return input.uri.scheme === 'file' ? input.uri.fsPath : undefined;
  if (input instanceof vscode.TabInputNotebook)
    return input.uri.scheme === 'file' ? input.uri.fsPath : undefined;
  return undefined;
}

export class VscodeIdeContext implements IdeContextSource, vscode.Disposable {
  private readonly runs: TerminalRun[] = [];
  private readonly live = new Map<vscode.TerminalShellExecution, TerminalRun>();
  private readonly disposables: vscode.Disposable[] = [];
  /** The last focused text editor: focus is usually in Sunbeam's chat (a webview) when an agent asks. */
  private lastEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;

  constructor() {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((e) => {
        if (e) this.lastEditor = e;
      }),
      vscode.window.onDidStartTerminalShellExecution((e) => {
        this.record(e);
      }),
      vscode.window.onDidEndTerminalShellExecution((e) => {
        const run = this.live.get(e.execution);
        if (!run) return;
        run.exitCode = e.exitCode;
        run.endedAt = new Date().toISOString();
        this.live.delete(e.execution);
      }),
    );
  }

  private record(e: vscode.TerminalShellExecutionStartEvent): void {
    const run: TerminalRun = {
      terminal: e.terminal.name,
      commandLine: e.execution.commandLine.value,
      cwd: e.execution.cwd?.scheme === 'file' ? e.execution.cwd.fsPath : undefined,
      startedAt: new Date().toISOString(),
      output: '',
      truncated: false,
    };
    this.runs.push(run);
    if (this.runs.length > MAX_RUNS) this.runs.splice(0, this.runs.length - MAX_RUNS);
    this.live.set(e.execution, run);
    void (async () => {
      try {
        for await (const data of e.execution.read()) {
          // Raw and line-aligned; redaction and the returned tail happen per tool call (`scopeTerminalRuns`).
          const t = appendRunOutput(run.output, data);
          run.output = t.text;
          run.truncated ||= t.truncated;
        }
      } catch {
        // The terminal closed while reading; keep what arrived.
      }
    })();
  }

  diagnostics(): DiagnosticInfo[] {
    return vscode.languages.getDiagnostics().flatMap(([uri, list]) =>
      uri.scheme !== 'file'
        ? []
        : list.map((d) => ({
            path: uri.fsPath,
            severity: SEVERITY[d.severity],
            message: d.message,
            start: pos(d.range.start),
            end: pos(d.range.end),
            source: d.source,
            code: diagnosticCode(d.code),
          })),
    );
  }

  activeEditor(): ActiveEditorInfo | undefined {
    const last = this.lastEditor;
    const editor =
      vscode.window.activeTextEditor ??
      (last && vscode.window.visibleTextEditors.includes(last) ? last : undefined);
    if (editor?.document.uri.scheme !== 'file') return undefined;
    const doc = editor.document;
    return {
      path: doc.uri.fsPath,
      languageId: doc.languageId,
      isDirty: doc.isDirty,
      lineCount: doc.lineCount,
      selections: editor.selections.map((s) => ({
        start: pos(s.start),
        end: pos(s.end),
        text: doc.getText(s).slice(0, MAX_SELECTION_CHARS),
      })),
    };
  }

  openEditors(): OpenEditorInfo[] {
    return vscode.window.tabGroups.all.flatMap((group) =>
      group.tabs.flatMap((tab) => {
        const p = tabPath(tab);
        return p
          ? [
              {
                path: p,
                isActive: tab.isActive && group.isActive,
                isDirty: tab.isDirty,
                isPreview: tab.isPreview,
                group: group.viewColumn,
              },
            ]
          : [];
      }),
    );
  }

  terminalRuns(): TerminalRun[] {
    return this.runs.map((r) => ({ ...r }));
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.live.clear();
  }
}
