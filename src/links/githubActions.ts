/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import * as vscode from 'vscode';
import { type ChatPanelManager } from '../chat/ChatPanels';
import { type RepoInfo } from '../git/WorktreeService';
import { type SessionStore } from '../model/SessionStore';
import { type SessionLive, userDriven } from '../model/types';
import { GITHUB_PROMPT_IDS } from '../prompts/builtins';
import { type LibraryPrompt } from '../prompts/types';
import { dropEmptyParameterLines } from '../prompts/slashFallback';
import { expandVariables, type PromptVariable } from '../prompts/variables';
import { type Prompter } from '../views/Prompter';
import { type FormPrefill } from '../views/newSession/formModel';
import { nodeTitle } from '../chat/chatPresentation';
import {
  issueBranchName,
  issueFromElement,
  itemBlock,
  pullRequestCheckout,
  pullRequestFromElement,
  remoteFor,
  shellArg,
  type GitHubIssue,
  type GitHubRepo,
} from './githubItems';

/** The commands on the GitHub Pull Requests extension's rows (`package.json` → `view/item/context`). */
export const GITHUB_COMMANDS = {
  startIssue: 'sunbeam.github.startSessionForIssue',
  addIssue: 'sunbeam.github.addIssueToChat',
  startPullRequest: 'sunbeam.github.startSessionForPullRequest',
  reviewPullRequest: 'sunbeam.github.reviewPullRequest',
} as const;

export interface GitHubActionsDeps {
  store: SessionStore;
  chat: Pick<ChatPanelManager, 'attach' | 'lastActiveChat'>;
  worktrees: {
    repoInfo(dir: string): Promise<RepoInfo | undefined>;
    remotes(dir: string): Promise<{ name: string; url: string }[]>;
    /** The common git directory (resolved), shared by a repository's main and linked worktrees. */
    commonDir(dir: string): Promise<string | undefined>;
  };
  /** Resolves once the Prompt Library has read the repository prompts (`PromptLibrary.ready`). */
  promptsReady(): Promise<void>;
  /** The prompt that stands for a built-in now (edited, or a repository replacement). */
  promptForBuiltin(builtinId: string): LibraryPrompt | undefined;
  /** Opens the New Session form filled in (asks before replacing an open one). */
  openForm(prefill: FormPrefill, what: string): Promise<void>;
  prompter(): Prompter;
  /** The session selected in the Sessions panel. */
  selectedSession(): string | undefined;
  /** Folders to look for a clone in; default: the workspace folders. */
  workspaceFolders?: () => readonly string[];
}

/** A local clone of a GitHub repository. */
interface Clone {
  info: RepoInfo;
  remotes: { name: string; url: string }[];
}

const UNREADABLE =
  'Sunbeam could not read this row of the GitHub Pull Requests extension (its version may have changed).';

/**
 * Sunbeam actions on the GitHub Pull Requests extension's Issues and Pull Requests views (#154): Start Session for
 * an issue or pull request, Add Issue to Chat, Review Pull Request. Contributed to `view/item/context` of
 * `issues:github` and `pr:github` only, so nothing shows when that extension is not installed.
 */
export class GitHubActions implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly deps: GitHubActionsDeps) {
    this.disposables = [
      vscode.commands.registerCommand(GITHUB_COMMANDS.startIssue, (el: unknown) =>
        this.startIssue(el),
      ),
      vscode.commands.registerCommand(GITHUB_COMMANDS.addIssue, (el: unknown) => this.addIssue(el)),
      vscode.commands.registerCommand(GITHUB_COMMANDS.startPullRequest, (el: unknown) =>
        this.startPullRequest(el, false),
      ),
      vscode.commands.registerCommand(GITHUB_COMMANDS.reviewPullRequest, (el: unknown) =>
        this.startPullRequest(el, true),
      ),
    ];
  }

  /** The New Session form: a worktree on `issue-<N>-<slug>` of the issue's clone, the Work on issue prompt. */
  async startIssue(element: unknown): Promise<void> {
    const issue = issueFromElement(element);
    if (!issue) {
      void vscode.window.showWarningMessage(UNREADABLE);
      return;
    }
    const clone = await this.findClone(issue.repo);
    const prefill: FormPrefill = {
      title: issue.title,
      prompt: await this.firstPrompt(GITHUB_PROMPT_IDS.issue, { issue: itemBlock(issue) }),
      ...(clone
        ? {
            folder: clone.info.root,
            worktree: { repoRoot: clone.info.root, branch: issueBranchName(issue) },
          }
        : {}),
    };
    await this.deps.openForm(prefill, `issue #${issue.number}`);
  }

  /**
   * The New Session form on a new worktree with the pull request checked out (fetched on Create), with the Review
   * pull request (`review`) or Work on pull request prompt.
   */
  async startPullRequest(element: unknown, review: boolean): Promise<void> {
    const pr = pullRequestFromElement(element);
    if (!pr) {
      void vscode.window.showWarningMessage(UNREADABLE);
      return;
    }
    const clone = await this.findClone(pr.repo);
    const checkout = clone && pullRequestCheckout(pr, clone.remotes, clone.info.branches);
    if (!clone || !checkout) {
      void vscode.window.showWarningMessage(
        `No open folder is a clone of ${pr.repo.owner}/${pr.repo.name}. Open one (with a remote for that repository) to check out pull request #${pr.number}.`,
      );
      return;
    }
    let prompt = await this.firstPrompt(
      review ? GITHUB_PROMPT_IDS.review : GITHUB_PROMPT_IDS.pullRequest,
      // Shell-quoted (#154 review): the prompts run `git diff {{base}}...HEAD`.
      { pullRequest: itemBlock(pr), base: shellArg(checkout.baseRef) },
    );
    const push = checkout.push;
    // #154 review: a plain `git push` refuses when the local branch is named differently (push.default=simple).
    if (prompt && !review && push && push.ref !== checkout.branch)
      prompt += `\n\nTo push to the pull request, use \`git push ${shellArg(push.remote)} ${shellArg(`HEAD:${push.ref}`)}\`: the local branch \`${checkout.branch}\` has another name.`;
    await this.deps.openForm(
      {
        folder: clone.info.root,
        title: review ? `Review #${pr.number}: ${pr.title}` : pr.title,
        prompt,
        worktree: { repoRoot: clone.info.root, branch: checkout.branch, pullRequest: checkout },
      },
      `pull request #${pr.number}`,
    );
  }

  /** Attaches the issue (number, title, URL, description) to the composer of the chat in use. */
  async addIssue(element: unknown): Promise<void> {
    const issue = issueFromElement(element);
    if (!issue) {
      void vscode.window.showWarningMessage(UNREADABLE);
      return;
    }
    const target = await this.chatTarget(issue);
    if (!target) return;
    this.deps.chat.attach(target, {
      uri: issue.url,
      name: `#${issue.number} ${issue.title}`,
      text: itemBlock(issue),
    });
  }

  /** Like Add Selection to Chat: the chat in use (its session for a subagent tab), the one connected session, else a pick. */
  private async chatTarget(issue: GitHubIssue): Promise<string | undefined> {
    const { store, chat } = this.deps;
    // Not temporary or delegate sessions (#154 review): their chats are read-only.
    const sessions = store.topLevel().filter((s) => s.connected && userDriven(s.record));
    if (sessions.length === 0) {
      void vscode.window.showInformationMessage(
        `No connected session to add issue #${issue.number} to.`,
      );
      return undefined;
    }
    const inUse = store.rootOf(chat.lastActiveChat() ?? this.deps.selectedSession() ?? '')?.id;
    const preferred = sessions.find((s) => s.id === inUse);
    if (preferred) return preferred.id;
    if (sessions.length === 1) return sessions[0]?.id;
    const picked = await this.deps.prompter().pick(
      sessions.map((s) => ({
        label: nodeTitle(store, s.id),
        description: s.record.cwd,
        value: s.id,
      })),
      { title: `Add Issue #${issue.number} to Chat` },
    );
    return typeof picked?.value === 'string' ? picked.value : undefined;
  }

  /**
   * A built-in's text for the form's prompt field, its GitHub variables (and `{{base}}` for a pull request)
   * filled. The default body: the harness is chosen in the form. Other variables stay as typed.
   */
  private async firstPrompt(
    builtinId: string,
    values: Partial<Record<PromptVariable, string>>,
  ): Promise<string | undefined> {
    // Right after activation the repository prompts may still be loading (#154 review).
    await this.deps.promptsReady();
    const prompt = this.deps.promptForBuiltin(builtinId);
    if (!prompt) return undefined;
    return expandVariables(dropEmptyParameterLines(prompt.body), {
      ...values,
      parameters: '',
    }).trimEnd();
  }

  /**
   * The first clone of `repo` among the workspace folders, then the folders of the sessions (connected ones first,
   * archived ones last): a repository with a remote for it. Always its main worktree (#154 review): a new worktree
   * made from a linked one would be placed and recorded under it, and break once that one is removed.
   */
  private async findClone(repo: GitHubRepo): Promise<Clone | undefined> {
    const folders =
      this.deps.workspaceFolders?.() ??
      (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const rank = (s: SessionLive) => (s.connected ? 0 : s.record.archived ? 2 : 1);
    const sessions = [...this.deps.store.topLevel()].sort((a, b) => rank(a) - rank(b));
    const dirs = new Set([
      ...folders,
      ...sessions.map((s) => s.record.worktreeRepo ?? s.record.cwd),
    ]);
    const seen = new Set<string>();
    for (const dir of dirs) {
      const info = await this.mainRepo(dir);
      if (!info || seen.has(info.root)) continue;
      seen.add(info.root);
      const remotes = await this.deps.worktrees.remotes(info.root);
      if (remoteFor(remotes, repo)) return { info, remotes };
    }
    return undefined;
  }

  /** The repository of `dir`, as its main worktree when `dir` is in a linked one. */
  private async mainRepo(dir: string): Promise<RepoInfo | undefined> {
    const info = await this.deps.worktrees.repoInfo(dir);
    if (!info) return undefined;
    const common = await this.deps.worktrees.commonDir(dir);
    // `<main>/.git`; another layout (a bare repository's worktrees) keeps the folder's own root.
    if (!common || path.basename(common) !== '.git') return info;
    const main = path.dirname(common);
    if (main === info.root) return info;
    return (await this.deps.worktrees.repoInfo(main)) ?? info;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
