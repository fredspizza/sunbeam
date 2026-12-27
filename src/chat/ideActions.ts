/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import * as vscode from 'vscode';
import { type GitService } from '../git/GitService';
import { type SessionStore } from '../model/SessionStore';
import { type PromptAttachment } from '../model/types';
import { isWithinRoots } from '../util/roots';
import { type ChatPanelManager } from './ChatPanels';
import { nodeTitle } from './chatPresentation';
import {
  conflictAttachment,
  diffAttachment,
  FIX_PROBLEM_DRAFT,
  fixTestDraft,
  hasConflictMarkers,
  problemAttachment,
  RESOLVE_CONFLICTS_DRAFT,
  testAttachment,
  type LineRange,
  type TextAttachment,
} from './ideContext';

const FIX_PROBLEM = 'sunbeam.fixProblem';
const CONFLICTS_KEY = 'sunbeam.editorHasConflicts';
/** The Git extension's Merge Changes group. */
const MERGE_GROUP = 'merge';
const TITLE_MAX = 60;

export interface IdeActionsDeps {
  store: SessionStore;
  chat: ChatPanelManager;
  git: GitService;
  /** The session selected in the Sessions panel. */
  selectedSession(): string | undefined;
}

function lineRange(r: vscode.Range): LineRange {
  return {
    startLine: r.start.line,
    startCharacter: r.start.character,
    endLine: r.end.line,
    endCharacter: r.end.character,
  };
}

function codeOf(d: vscode.Diagnostic): string | number | undefined {
  return typeof d.code === 'object' ? d.code.value : d.code;
}

/** `{ resourceUri }` objects (Source Control resource states) among command arguments. */
function resourceUris(args: unknown[]): vscode.Uri[] {
  const uris = new Map<string, vscode.Uri>();
  const add = (x: unknown) => {
    const uri = (x as { resourceUri?: unknown } | null)?.resourceUri;
    if (uri instanceof vscode.Uri && uri.scheme === 'file') uris.set(uri.toString(), uri);
  };
  for (const a of args) {
    if (Array.isArray(a)) a.forEach(add);
    else add(a);
  }
  return [...uris.values()];
}

/**
 * IDE entry points into a session's chat (#61): "Fix with Sunbeam" quick fixes on errors and warnings,
 * Source Control "Add to Chat" (the diff), "Fix Test with Sunbeam" in the Test Explorer and "Resolve Merge
 * Conflicts with Sunbeam". Each attaches context to the composer and drafts a prompt; nothing is sent.
 */
export class IdeActions implements vscode.Disposable, vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];
  private readonly disposables: vscode.Disposable[] = [];
  private conflictTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: IdeActionsDeps) {
    this.disposables.push(
      vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, this, {
        providedCodeActionKinds: IdeActions.providedCodeActionKinds,
      }),
      vscode.commands.registerCommand(FIX_PROBLEM, (uri: unknown, diagnostic: unknown) =>
        uri instanceof vscode.Uri && diagnostic instanceof vscode.Diagnostic
          ? this.fixProblem(uri, diagnostic)
          : undefined,
      ),
      vscode.commands.registerCommand('sunbeam.scm.addToChat', (...args: unknown[]) =>
        this.addChanges(resourceUris(args)),
      ),
      vscode.commands.registerCommand('sunbeam.scm.resolveConflicts', (...args: unknown[]) =>
        this.resolveConflicts(this.conflictUris(args)),
      ),
      vscode.commands.registerCommand('sunbeam.editor.resolveConflicts', (uri?: unknown) => {
        const target =
          uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
        return target ? this.resolveConflicts([target]) : undefined;
      }),
      vscode.commands.registerCommand('sunbeam.test.fix', (item: unknown) =>
        this.fixTest(item as vscode.TestItem | undefined),
      ),
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.updateConflictKey();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document !== vscode.window.activeTextEditor?.document) return;
        // Typing re-scans the document at most every 300 ms.
        clearTimeout(this.conflictTimer);
        this.conflictTimer = setTimeout(() => {
          this.updateConflictKey();
        }, 300);
      }),
      new vscode.Disposable(() => {
        clearTimeout(this.conflictTimer);
      }),
    );
    this.updateConflictKey();
  }

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (context.only && !context.only.intersects(vscode.CodeActionKind.QuickFix)) return [];
    const problems = context.diagnostics.filter(
      (d) =>
        d.severity === vscode.DiagnosticSeverity.Error ||
        d.severity === vscode.DiagnosticSeverity.Warning,
    );
    return problems.map((d) => {
      // Several problems here: name each, so the lightbulb list tells them apart.
      const message = d.message.split('\n')[0] ?? '';
      const title =
        problems.length > 1
          ? `Fix with Sunbeam: ${message.length > TITLE_MAX ? `${message.slice(0, TITLE_MAX - 1)}…` : message}`
          : 'Fix with Sunbeam';
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [d];
      action.command = { command: FIX_PROBLEM, title, arguments: [document.uri, d] };
      return action;
    });
  }

  private relative(uri: vscode.Uri): string {
    return vscode.workspace.asRelativePath(uri, false);
  }

  async fixProblem(uri: vscode.Uri, d: vscode.Diagnostic): Promise<void> {
    const document = await vscode.workspace.openTextDocument(uri);
    const attachment = problemAttachment({
      relPath: this.relative(uri),
      severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
      message: d.message,
      source: d.source,
      code: codeOf(d),
      range: lineRange(d.range),
      lines: document.getText().split(/\r?\n/),
      language: document.languageId,
    });
    await this.deliver(uri, [{ uri, ...attachment }], FIX_PROBLEM_DRAFT);
  }

  async fixTest(item: vscode.TestItem | undefined): Promise<void> {
    const uri = item?.uri;
    if (!item || uri?.scheme !== 'file') {
      void vscode.window.showInformationMessage('This test has no source file to send.');
      return;
    }
    let lines: string[] | undefined;
    let language: string | undefined;
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      lines = document.getText().split(/\r?\n/);
      language = document.languageId;
    } catch {
      // Unreadable: send the name and location only.
    }
    const attachment = testAttachment({
      label: item.label,
      relPath: this.relative(uri),
      range: item.range ? lineRange(item.range) : undefined,
      lines,
      language,
    });
    await this.deliver(uri, [{ uri, ...attachment }], fixTestDraft(item.label));
  }

  async addChanges(uris: vscode.Uri[]): Promise<void> {
    const first = uris[0];
    if (!first) return;
    const attachments: (TextAttachment & { uri: vscode.Uri })[] = [];
    const unchanged: string[] = [];
    for (const uri of uris) {
      const change = await this.deps.git.fileChange(uri.fsPath);
      if (change) attachments.push({ uri, ...diffAttachment(this.relative(uri), change) });
      else unchanged.push(this.relative(uri));
    }
    if (unchanged.length)
      void vscode.window.showInformationMessage(`No changes to add: ${unchanged.join(', ')}.`);
    if (attachments.length) await this.deliver(first, attachments, undefined);
  }

  /** Files from Source Control states, or every file of the Merge Changes groups given. */
  private conflictUris(args: unknown[]): vscode.Uri[] {
    const states = args.flatMap((a): unknown[] => {
      const group = a as { id?: unknown; resourceStates?: unknown } | null;
      return group?.id === MERGE_GROUP && Array.isArray(group.resourceStates)
        ? (group.resourceStates as unknown[])
        : [a];
    });
    return resourceUris(states);
  }

  async resolveConflicts(uris: vscode.Uri[]): Promise<void> {
    const first = uris[0];
    if (!first) {
      void vscode.window.showInformationMessage('No files with merge conflicts.');
      return;
    }
    const attachments: (TextAttachment & { uri: vscode.Uri })[] = [];
    for (const uri of uris) {
      try {
        const content = (await vscode.workspace.openTextDocument(uri)).getText();
        attachments.push({ uri, ...conflictAttachment(this.relative(uri), content) });
      } catch {
        // A deleted-by-one-side conflict has no file: attach a reference only.
        attachments.push({ uri, name: `${this.relative(uri)} (conflicts)`, text: '' });
      }
    }
    await this.deliver(first, attachments, RESOLVE_CONFLICTS_DRAFT);
  }

  /** Attaches to the target session's composer and drafts `draft` there (kept if the composer has text). */
  private async deliver(
    file: vscode.Uri,
    attachments: (TextAttachment & { uri: vscode.Uri })[],
    draft: string | undefined,
  ): Promise<void> {
    const sessionId = await this.target(file.fsPath);
    if (!sessionId) return;
    for (const a of attachments) {
      const attachment: PromptAttachment = {
        uri: a.uri.toString(),
        name: a.name,
        ...(a.text ? { text: a.text } : {}),
      };
      this.deps.chat.attach(sessionId, attachment);
    }
    if (draft) this.deps.chat.setInput(sessionId, draft, { onlyIfEmpty: true });
  }

  /**
   * Like Add Selection to Chat: the chat in use (its session for a subagent tab), else the one connected
   * session whose folders contain the file, else a QuickPick of those; none → a notice offering New Session.
   */
  private async target(file: string): Promise<string | undefined> {
    const { store, chat } = this.deps;
    const candidates = store.topLevel().filter((s) => {
      const roots = store.effectiveRoots(s.id);
      return (
        s.connected &&
        roots !== undefined &&
        isWithinRoots(file, [roots.cwd, ...roots.additionalDirectories])
      );
    });
    const inUse = store.rootOf(chat.lastActiveChat() ?? this.deps.selectedSession() ?? '')?.id;
    const preferred = candidates.find((s) => s.id === inUse);
    if (preferred) return preferred.id;
    if (candidates.length === 1) return candidates[0]?.id;
    if (candidates.length === 0) {
      const folder =
        vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath ??
        path.dirname(file);
      const choice = await vscode.window.showInformationMessage(
        `No connected session works in ${path.basename(folder)}.`,
        'New Session…',
      );
      if (choice) await vscode.commands.executeCommand('sunbeam.newSession', folder);
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      candidates.map((s) => ({
        label: nodeTitle(store, s.id),
        description: s.record.cwd,
        id: s.id,
      })),
      { title: 'Send to Which Session?' },
    );
    return picked?.id;
  }

  private updateConflictKey(): void {
    const document = vscode.window.activeTextEditor?.document;
    const conflicts = document?.uri.scheme === 'file' && hasConflictMarkers(document.getText());
    void vscode.commands.executeCommand('setContext', CONFLICTS_KEY, conflicts);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
