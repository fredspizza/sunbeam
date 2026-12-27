/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { type GitService } from '../git/GitService';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { COMMITTEE_PROMPT_ID, REVIEW_PROMPT_IDS } from '../prompts/builtins';
import { type PromptLibrary } from '../prompts/PromptLibrary';
import { type Prompter } from '../views/Prompter';
import { type PickItem } from '../views/sessionPresentation';
import { nodeTitle } from './chatPresentation';
import { type Committee } from './committee';
import { type PromptRunner } from './promptRunner';
import { type TemporaryRuns } from './temporaryRuns';

export type ReviewKind = keyof typeof REVIEW_PROMPT_IDS;

const KINDS: readonly ReviewKind[] = ['uncommitted', 'branch', 'commit', 'file'];

export interface ReviewActionsDeps {
  store: SessionStore;
  sessions: SessionService;
  git: GitService;
  library: PromptLibrary;
  runner: PromptRunner;
  prompter(): Prompter;
  /** The session the palette commands use: the chat in use, else the selected session. */
  currentSession(): string | undefined;
  openChat(sessionId: string): void;
  /** Run With… (#134): reviews on a temporary session of another harness or preset. */
  temporary?: TemporaryRuns | undefined;
  /** #248: the Review Branch Committee. */
  committee?: Committee | undefined;
}

function isUri(v: unknown): v is vscode.Uri {
  return v instanceof vscode.Uri;
}

/**
 * Review actions (#82, #131): Review Uncommitted Changes, Review Branch Changes vs Base, Review Commit… and Review
 * File, from Session Info, the Command Palette, the Explorer and editor tabs (file) and the chat composer. Each
 * sends its Prompt Library prompt (with the session's harness override) like the composer's Send (queued while a
 * turn runs), then shows the chat.
 */
export class ReviewActions implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly deps: ReviewActionsDeps) {
    const command = (id: string, kind: ReviewKind) =>
      vscode.commands.registerCommand(id, (arg?: unknown) => this.run(this.sessionOf(arg), kind));
    this.disposables = [
      command('sunbeam.review.uncommitted', 'uncommitted'),
      command('sunbeam.review.branch', 'branch'),
      command('sunbeam.review.commit', 'commit'),
      vscode.commands.registerCommand('sunbeam.review.branchCommittee', (arg?: unknown) =>
        this.runCommittee(this.sessionOf(arg)),
      ),
      // Explorer and editor tab menus pass the file; the palette uses the active editor's.
      vscode.commands.registerCommand('sunbeam.review.file', (arg?: unknown) =>
        this.run(
          this.sessionOf(isUri(arg) ? undefined : arg),
          'file',
          isUri(arg) ? arg : undefined,
        ),
      ),
      vscode.commands.registerCommand('sunbeam.review', (arg?: unknown) =>
        this.run(this.sessionOf(arg)),
      ),
      // The chat's Review button context menu (`webview/context`, #134), Session Info and the palette.
      vscode.commands.registerCommand('sunbeam.review.runWith', (arg?: unknown) =>
        this.runWith(this.sessionOf(arg)),
      ),
    ];
  }

  /**
   * A Session Info row (`{nodeId}`), a webview context menu's context (`{sessionId}`, #134), a session id, or
   * nothing (the current session); subagents → their session.
   */
  private sessionOf(arg: unknown): string | undefined {
    const field = (name: string): string | undefined => {
      const v: unknown =
        typeof arg === 'object' && arg !== null
          ? (arg as Record<string, unknown>)[name]
          : undefined;
      return typeof v === 'string' ? v : undefined;
    };
    const id =
      typeof arg === 'string'
        ? arg
        : (field('nodeId') ?? field('sessionId') ?? this.deps.currentSession());
    return id ? this.deps.store.rootOf(id)?.id : undefined;
  }

  /**
   * Run With… (#134): asks for a harness + start preset, then which review, and runs it on a temporary session
   * in the session's folders. The findings come back to this session's chat.
   */
  async runWith(sessionId: string | undefined): Promise<void> {
    const temporary = this.deps.temporary;
    const session = sessionId ? this.deps.store.getSession(sessionId) : undefined;
    // Temporary and delegate sessions (#134, #29) take prompts from their caller only.
    if (
      !sessionId ||
      !session ||
      !temporary ||
      session.record.temporary ||
      session.record.delegate
    ) {
      void vscode.window.showInformationMessage('Select a session to review its changes.');
      return;
    }
    const target = await temporary.pickTarget(sessionId, 'Review', { review: true });
    if (!target) return;
    const kind = await this.pickKind(sessionId);
    if (!kind) return;
    await this.deps.library.ready();
    const prompt = this.deps.library.forBuiltin(REVIEW_PROMPT_IDS[kind]);
    if (prompt) await temporary.review(sessionId, prompt, target);
  }

  /** Runs a review on `sessionId`; asks which one when `kind` is not given (the composer's Review button). */
  async run(sessionId: string | undefined, kind?: ReviewKind, file?: vscode.Uri): Promise<void> {
    const { store } = this.deps;
    const session = sessionId ? store.getSession(sessionId) : undefined;
    if (!sessionId || !session) {
      void vscode.window.showInformationMessage('Select a session to review its changes.');
      return;
    }
    if (!session.connected) {
      void vscode.window.showInformationMessage(
        `"${nodeTitle(store, sessionId)}" is not connected. Reconnect it to run a review.`,
      );
      return;
    }
    const chosen = kind ?? (await this.pickKind(sessionId));
    if (!chosen) return;
    await this.deps.library.ready();
    const prompt = this.deps.library.forBuiltin(REVIEW_PROMPT_IDS[chosen]);
    if (!prompt) return; // Required prompts always exist.
    const text = await this.deps.runner.resolve(sessionId, prompt, { file });
    if (text === undefined) return;
    // A customized review prompt may use {{reviewPresets}} (#248 review): its turn gets the committee allowance.
    await this.deps.sessions.submit(sessionId, text, [], {
      title: prompt.name,
      turn: this.deps.committee?.turnFor(sessionId, text),
    });
    this.deps.openChat(sessionId);
  }

  /**
   * Review Branch Committee (#248): sends the committee prompt, whose turn may start one delegate per review preset
   * beyond `sunbeam.delegation.maxRunning`, then shows the chat. Says why when the session cannot run it.
   */
  async runCommittee(sessionId: string | undefined): Promise<void> {
    const { committee, store } = this.deps;
    const session = sessionId ? store.getSession(sessionId) : undefined;
    if (!sessionId || !session || !committee) {
      void vscode.window.showInformationMessage('Select a session to review its branch.');
      return;
    }
    const block = committee.blocked(sessionId);
    if (block) {
      committee.explain(block);
      return;
    }
    await this.deps.library.ready();
    const prompt = this.deps.library.forBuiltin(COMMITTEE_PROMPT_ID);
    if (!prompt) return; // Required prompts always exist.
    const text = await this.deps.runner.resolve(sessionId, prompt);
    if (text === undefined) return;
    await this.deps.sessions.submit(sessionId, text, [], {
      title: prompt.name,
      turn: committee.turn(),
    });
    this.deps.openChat(sessionId);
  }

  private async pickKind(sessionId: string): Promise<ReviewKind | undefined> {
    const base = (await this.deps.git.branchInfo(sessionId).catch(() => undefined))?.baseRef;
    // Badged icons (#140): each choice runs a Prompt Library prompt.
    const items: PickItem[] = [
      { label: '$(sunbeam-prompt-diff) Review Uncommitted Changes', value: 'uncommitted' },
      {
        label: '$(sunbeam-prompt-git-compare) Review Branch Changes vs Base',
        ...(base ? { description: `vs ${base}` } : {}),
        value: 'branch',
      },
      { label: '$(sunbeam-prompt-git-commit) Review Commit…', value: 'commit' },
      { label: '$(sunbeam-prompt-file-code) Review File…', value: 'file' },
    ];
    const picked = await this.deps.prompter().pick(items, {
      title: `Review: ${nodeTitle(this.deps.store, sessionId)}`,
      placeholder: 'What should the agent review?',
    });
    return KINDS.find((k) => k === picked?.value);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
