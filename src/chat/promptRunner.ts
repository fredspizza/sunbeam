/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Uses a Prompt Library prompt on a session (#131): picks the body for the session's harness, fills its
 * variables (git, the editor, or a QuickPick for a commit or a file) and returns the text to send or insert.
 */
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type GitService } from '../git/GitService';
import { type SessionStore } from '../model/SessionStore';
import { transcriptForPrompt } from '../model/transcriptText';
import { bodyFor } from '../prompts/libraryModel';
import { formatReviewPresets } from '../prompts/committee';
import { type LibraryPrompt } from '../prompts/types';
import { dropEmptyParameterLines, withParameters } from '../prompts/slashFallback';
import {
  expandVariables,
  type PromptVariable,
  usedVariables,
  withoutFindingsFormat,
} from '../prompts/variables';
import { type Prompter } from '../views/Prompter';
import { type PickItem } from '../views/sessionPresentation';
import { type Committee } from './committee';

const SHA = /^[0-9a-f]{4,40}$/i;
const ENTER_SHA = 'enter-sha';

/** Values the caller already knows (the Explorer's file, a picked commit, the prompt editor's text). */
export interface PromptUseContext {
  file?: vscode.Uri | undefined;
  commit?: string | undefined;
  /** `{{input}}` (#134): the prompt editor's text. */
  input?: string | undefined;
  /**
   * `{{parameters}}` (#223): the text after a slash command the prompt stands in for. A body without the variable
   * gets it appended as a paragraph.
   */
  parameters?: string | undefined;
  /**
   * The harness whose body is used (#134: a prompt run on another harness); default: the session's. The
   * variables are always filled from the session.
   */
  harnessId?: string | undefined;
  /**
   * The prompt runs on a temporary session (#134). A `{{reviewPresets}}` prompt is refused there (#248 review): a
   * temporary session takes one turn and cannot orchestrate delegates.
   */
  temporary?: boolean | undefined;
}

export interface PromptRunnerDeps {
  store: SessionStore;
  git: GitService;
  prompter(): Prompter;
  /** `{{reviewPresets}}` (#248): the review presets, and whether the session can delegate to them. */
  committee?: Pick<Committee, 'reviewers' | 'blocked' | 'explain'> | undefined;
}

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

export class PromptRunner implements vscode.Disposable {
  /** The text editor last used: the chat tab is active while the composer is used, so no editor is. */
  private lastEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
  private readonly disposable: vscode.Disposable;

  constructor(private readonly deps: PromptRunnerDeps) {
    this.disposable = vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) this.lastEditor = editor;
    });
  }

  private editor(): vscode.TextEditor | undefined {
    const editor = vscode.window.activeTextEditor ?? this.lastEditor;
    return editor && !editor.document.isClosed ? editor : undefined;
  }

  /**
   * The prompt's text for `sessionId`, its variables filled; undefined when the user cancelled a question or a
   * value cannot be had (a message says why).
   */
  async resolve(
    sessionId: string,
    prompt: LibraryPrompt,
    ctx: PromptUseContext = {},
  ): Promise<string | undefined> {
    const session = this.deps.store.getSession(sessionId);
    if (!session) return undefined;
    const parameters = ctx.parameters?.trim() ?? '';
    const full = bodyFor(prompt, ctx.harnessId ?? session.record.harnessId);
    const used = usedVariables(full);
    const body = parameters ? full : dropEmptyParameterLines(full);
    const values: Partial<Record<PromptVariable, string>> = {};
    // #154: filled only from a GitHub view's row (no session yet); checked before any git or commit question.
    if (used.includes('issue') || used.includes('pullRequest')) {
      void vscode.window.showInformationMessage(
        `"${prompt.name}" is about a GitHub issue or pull request. Use it from the GitHub Pull Requests extension's Issues or Pull Requests view (right-click a row).`,
      );
      return undefined;
    }
    if (used.includes('reviewPresets')) {
      // Checked first: no git or commit question for a prompt that cannot run here.
      if (ctx.temporary) {
        void vscode.window.showInformationMessage(
          `"${prompt.name}" delegates to the review presets: run it in the session itself, not with Run With….`,
        );
        return undefined;
      }
      const { committee } = this.deps;
      const block = committee
        ? committee.blocked(sessionId)
        : { reason: 'Delegation is not available.' };
      if (block) {
        if (committee) committee.explain(block, `"${prompt.name}"`);
        else void vscode.window.showInformationMessage(`"${prompt.name}": ${block.reason}`);
        return undefined;
      }
      values.reviewPresets = formatReviewPresets(committee?.reviewers() ?? []);
    }
    if (used.some((v) => v === 'branch' || v === 'base' || v === 'mergeBase')) {
      const git = await this.gitValues(sessionId);
      if (!git) return undefined;
      Object.assign(values, git);
    }
    if (used.includes('commit')) {
      const commit = ctx.commit ?? (await this.pickCommit(sessionId));
      if (!commit) return undefined;
      values.commit = shortSha(commit);
    }
    if (used.includes('file')) {
      const file = ctx.file ?? (await this.pickFile(session.record.cwd));
      if (!file) return undefined;
      values.file = relativeTo(session.record.cwd, file.fsPath);
    }
    if (used.includes('selection')) {
      const editor = this.editor();
      const text =
        editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : '';
      if (!text) {
        void vscode.window.showInformationMessage(
          `"${prompt.name}" uses the editor's selection. Select some text in an editor first.`,
        );
        return undefined;
      }
      values.selection = text;
    }
    if (used.includes('input')) {
      if (ctx.input === undefined) {
        void vscode.window.showInformationMessage(
          `"${prompt.name}" improves the prompt editor's text. Use it from the prompt editor's Improve button.`,
        );
        return undefined;
      }
      values.input = ctx.input;
    }
    if (used.includes('transcript'))
      values.transcript = withoutFindingsFormat(transcriptForPrompt(session.transcript));
    values.parameters = parameters;
    return withParameters(expandVariables(body, values).trimEnd(), used, parameters);
  }

  private async gitValues(
    sessionId: string,
  ): Promise<Pick<Record<PromptVariable, string>, 'branch' | 'base' | 'mergeBase'> | undefined> {
    const { git } = this.deps;
    const mergeBase = await git.mergeBase(sessionId).catch(() => undefined);
    if (!mergeBase) {
      void vscode.window.showInformationMessage(
        "The session's working directory is not in a git repository.",
      );
      return undefined;
    }
    const info = await git.branchInfo(sessionId).catch(() => undefined);
    const compared = mergeBase.source !== 'start-commit' && mergeBase.source !== 'head';
    return {
      branch: info?.branch ?? 'HEAD',
      base: compared && mergeBase.against ? mergeBase.against : shortSha(mergeBase.sha),
      mergeBase: shortSha(mergeBase.sha),
    };
  }

  /** The branch's commits since its base, newest first, or a typed SHA (#82). */
  async pickCommit(sessionId: string): Promise<string | undefined> {
    const commits = (await this.deps.git.branchCommits(sessionId).catch(() => undefined)) ?? [];
    const items: PickItem[] = [
      ...commits.map((c) => ({
        label: c.subject || '(no message)',
        description: [c.sha.slice(0, 7), c.authorName].filter(Boolean).join(' · '),
        value: c.sha,
      })),
      ...(commits.length ? [{ label: '', separator: true }] : []),
      { label: '$(edit) Enter a SHA…', value: ENTER_SHA },
    ];
    const picked = await this.deps.prompter().pick(items, {
      title: 'Commit',
      placeholder: commits.length
        ? 'Commits on this branch since its base, newest first'
        : 'No commits on this branch since its base',
    });
    if (typeof picked?.value !== 'string') return undefined;
    if (picked.value !== ENTER_SHA) return picked.value;
    const typed = (
      await this.deps.prompter().input({ title: 'Commit', prompt: 'Commit SHA (4–40 hex digits)' })
    )?.trim();
    if (!typed) return undefined;
    if (!SHA.test(typed)) {
      void vscode.window.showWarningMessage(`"${typed}" is not a commit SHA.`);
      return undefined;
    }
    return typed;
  }

  /** The active (or last used) editor's file, else a file dialog in the session's folder. */
  private async pickFile(cwd: string): Promise<vscode.Uri | undefined> {
    const uri = this.editor()?.document.uri;
    if (uri?.scheme === 'file') return uri;
    const picked = await this.deps.prompter().browseFile('Choose a File', cwd);
    return picked === undefined ? undefined : vscode.Uri.file(picked);
  }

  dispose(): void {
    this.disposable.dispose();
  }
}

/** `file` relative to `cwd` when inside it, else absolute. */
function relativeTo(cwd: string, file: string): string {
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? rel.split(path.sep).join('/')
    : file;
}
