/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type GitService } from '../git/GitService';
import { findPlan } from '../model/plans';
import { type SessionStore } from '../model/SessionStore';
import { sessionTitle } from '../views/sessionPresentation';
import { openBranchGraph, type GraphDeps, type GraphOutcome } from './branchGraph';
import { filePatch, reverseApply } from './patch';

const PLAN_SCHEME = 'sunbeam-plan';
/** Virtual documents for diffs: empty sides (added/deleted files) and the agent's previous text. */
const EDIT_SCHEME = 'sunbeam-edit';

/** Opens things the panels and the chat link to (overview §4 `links/`, §7). */
/** Decides whether a change may be shown, from its paths (current first, then a rename's original). */
export type ChangeFilter = (paths: readonly string[]) => Promise<boolean>;

/**
 * What `openFileDiff` opened (#158): the diff vs the merge-base, the agent's previous text vs the file (no
 * repository), just the file (no earlier text known), or nothing (the file exists on neither side).
 */
export type FileDiffOutcome = 'merge-base' | 'agent-text' | 'file' | 'nothing';

/** What a branch graph link opened (#158), or `no-repository` when the session is not in a git repository. */
export type BranchGraphOutcome = GraphOutcome | 'no-repository';

/** What `openAllChanges` showed. */
export interface ChangesShown {
  shown: number;
  /** Changes `keep` refused. */
  hidden: number;
}

export interface LinkService {
  openPlan(nodeId: string, planId: string): Promise<void>;
  openFileDiff(nodeId: string, filePath: string): Promise<FileDiffOutcome>;
  openBranchGraph(nodeId: string): Promise<BranchGraphOutcome>;
  openInBuiltInGraph(nodeId: string): Promise<BranchGraphOutcome>;
  /**
   * Multi-file diff of the branch's changes vs the merge-base. `keep` (#158) gets each change's paths (the current
   * one, and for a rename the original) and leaves out the changes it refuses. Resolves to how many changes were
   * shown and left out, or undefined when git has no changes for the session.
   */
  openAllChanges(nodeId: string, keep?: ChangeFilter): Promise<ChangesShown | undefined>;
  copyBranchName(nodeId: string): Promise<void>;
  openFile(filePath: string): Promise<void>;
  openChangesVsHead(filePath: string): Promise<void>;
  revealInExplorer(filePath: string): Promise<void>;
  revealInScm(filePath: string): Promise<void>;
  copyPath(filePath: string): Promise<void>;
  copyRelativePath(nodeId: string, filePath: string): Promise<void>;
  /** Opens a file, at a 1-based line when given (tool-call locations). */
  openLocation(filePath: string, line?: number): Promise<void>;
  /**
   * The diff of one edit (overview §6.3): content item `index` of a tool call, for `filePath` (v2 diffs can
   * touch several files). v1: old/new text side by side; v2: the git patch reverse-applied to the current
   * file, else the patch itself.
   */
  openEditDiff(nodeId: string, toolCallId: string, index: number, filePath?: string): Promise<void>;
  /**
   * File `index` a shell command changed (#112): the diff between the snapshots taken before and after the
   * command; outside git (no snapshots), the file itself.
   */
  openShellChange(nodeId: string, toolCallId: string, index: number): Promise<void>;
}

function planUri(nodeId: string, planId: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: PLAN_SCHEME,
    path: `/${encodeURIComponent(nodeId)}/${encodeURIComponent(planId)}.md`,
  });
}

function emptyUri(name: string): vscode.Uri {
  return vscode.Uri.from({ scheme: EDIT_SCHEME, path: `/empty/${name}` });
}

function oldTextUri(nodeId: string, filePath: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: EDIT_SCHEME,
    path: `/old/${encodeURIComponent(nodeId)}/${path.basename(filePath)}`,
    query: encodeURIComponent(filePath),
  });
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Read-only virtual documents: markdown plans and diff sides. */
class VirtualDocuments implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  /** Contents of one-off edit documents (`sunbeam-edit:/edit/<n>/<name>`), kept while open. */
  private readonly contents = new Map<string, string>();
  private sequence = 0;

  constructor(private readonly store: SessionStore) {}

  /** A read-only document with fixed content. */
  document(name: string, content: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme: EDIT_SCHEME, path: `/edit/${++this.sequence}/${name}` });
    this.contents.set(uri.path, content);
    // Keep at most a few hundred; diff editors re-read contents only while open.
    if (this.contents.size > 200) {
      const oldest = this.contents.keys().next().value;
      if (oldest !== undefined) this.contents.delete(oldest);
    }
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const kept = this.contents.get(uri.path);
    if (kept !== undefined) return kept;
    const [, first = '', second = ''] = uri.path.split('/');
    if (uri.scheme === PLAN_SCHEME) {
      const plan = findPlan(
        this.store.get(decodeURIComponent(first)),
        decodeURIComponent(second.replace(/\.md$/, '')),
      );
      if (plan?.type !== 'markdown' || !('content' in plan))
        return '_This plan is no longer available._';
      return plan.content;
    }
    if (first === 'old') {
      const file = this.store
        .get(decodeURIComponent(second))
        ?.modifiedFiles.get(decodeURIComponent(uri.query));
      return file?.lastOldText ?? '';
    }
    return '';
  }

  refresh(nodeId: string): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (
        doc.uri.scheme === PLAN_SCHEME &&
        doc.uri.path.startsWith(`/${encodeURIComponent(nodeId)}/`)
      ) {
        this.emitter.fire(doc.uri);
      }
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** `LinkService` on VS Code's own views (overview §7): diff, multi-diff, graphs, Explorer, SCM. */
export class DefaultLinkService implements LinkService, vscode.Disposable {
  private readonly docs: VirtualDocuments;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(
    private readonly store: SessionStore,
    private readonly git: GitService,
    private readonly log: { info(message: string): void; warn(message: string): void },
    private readonly graphDeps: GraphDeps = {
      getExtension: (id) => vscode.extensions.getExtension(id),
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      getCommands: () => vscode.commands.getCommands(true),
    },
  ) {
    this.docs = new VirtualDocuments(store);
    this.disposables.push(
      this.docs,
      vscode.workspace.registerTextDocumentContentProvider(PLAN_SCHEME, this.docs),
      vscode.workspace.registerTextDocumentContentProvider(EDIT_SCHEME, this.docs),
      store.onDidChangeSession((c) => {
        // A proposed plan (#31) comes from a tool call.
        if (c.keys.includes('plans') || c.keys.includes('toolCalls'))
          this.docs.refresh(c.sessionId);
      }),
    );
  }

  /** Markdown plan: its `path` if given, else a read-only document shown in the Markdown preview. */
  async openPlan(nodeId: string, planId: string): Promise<void> {
    const plan = findPlan(this.store.get(nodeId), planId);
    if (plan?.type !== 'markdown' || !('content' in plan)) return;
    if (plan.path) {
      const cwd = this.store.effectiveRoots(nodeId)?.cwd ?? '';
      const file = path.isAbsolute(plan.path) ? plan.path : path.resolve(cwd, plan.path);
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
      return;
    }
    const uri = planUri(nodeId, planId);
    try {
      // Runs even before the Markdown extension is active (it activates on the command).
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {
        preview: true,
      });
    }
  }

  /**
   * Diff of a modified file against the merge-base. Added → empty left side; deleted → empty right side.
   * Outside a repository: the agent's last previous text vs the current file, else just the file. A file that
   * exists neither at the merge-base nor in the working tree opens nothing (a message says so).
   */
  async openFileDiff(nodeId: string, filePath: string): Promise<FileDiffOutcome> {
    const name = path.basename(filePath);
    const [base, root, inTree] = await Promise.all([
      this.git.mergeBase(nodeId),
      this.git.repositoryRoot(filePath),
      exists(filePath),
    ]);
    if (base && root && !path.relative(root, filePath).startsWith('..')) {
      const atBase = await this.git.existsAt(filePath, base.sha);
      if (!atBase && !inTree) {
        void vscode.window.showInformationMessage(
          `${name} exists neither at the merge-base nor in the working tree.`,
        );
        return 'nothing';
      }
      const left = atBase ? this.git.toGitUri(filePath, base.sha) : emptyUri(name);
      const right = inTree ? vscode.Uri.file(filePath) : emptyUri(name);
      await vscode.commands.executeCommand(
        'vscode.diff',
        left,
        right,
        `${name} (merge-base ↔ working tree)`,
      );
      return 'merge-base';
    }
    const old = this.store.get(nodeId)?.modifiedFiles.get(filePath)?.lastOldText;
    if (typeof old === 'string') {
      const right = inTree ? vscode.Uri.file(filePath) : emptyUri(name);
      await vscode.commands.executeCommand(
        'vscode.diff',
        oldTextUri(nodeId, filePath),
        right,
        `${name} (agent's previous text ↔ working tree)`,
      );
      return 'agent-text';
    }
    if (inTree) {
      await this.openFile(filePath);
      return 'file';
    }
    void vscode.window.showInformationMessage(`${name} is not in the working tree.`);
    return 'nothing';
  }

  /** Multi-diff of every change on the branch vs the merge-base (`vscode.changes`). */
  async openAllChanges(nodeId: string, keep?: ChangeFilter): Promise<ChangesShown | undefined> {
    const [all, base, info] = await Promise.all([
      this.git.branchChanges(nodeId),
      this.git.mergeBase(nodeId),
      this.git.branchInfo(nodeId),
    ]);
    if (!all || !base) {
      void vscode.window.showInformationMessage('No git changes are available for this session.');
      return undefined;
    }
    const allowed = keep
      ? await Promise.all(
          all.map((c) => keep(c.originalPath ? [c.path, c.originalPath] : [c.path])),
        )
      : all.map(() => true);
    const changes = all.filter((_c, i) => allowed[i]);
    const counts = { shown: changes.length, hidden: all.length - changes.length };
    if (!changes.length) return counts;
    const resources = changes.map((c) => {
      const file = vscode.Uri.file(c.path);
      const original =
        c.status === 'A' || c.status === 'U'
          ? undefined
          : this.git.toGitUri(c.originalPath ?? c.path, base.sha);
      const modified = c.status === 'D' ? undefined : file;
      return [file, original, modified] as const;
    });
    const branch = info?.branch ?? info?.detachedSha ?? 'HEAD';
    await vscode.commands.executeCommand(
      'vscode.changes',
      `${branch} vs merge-base (${base.sha.slice(0, 7)})`,
      resources,
    );
    return counts;
  }

  private async graphTarget(
    nodeId: string,
  ): Promise<{ branch?: string | undefined; repoRoot: string } | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repoRoot = cwd ? await this.git.repositoryRoot(cwd) : undefined;
    if (!repoRoot) return undefined;
    const info = await this.git.branchInfo(nodeId);
    return { branch: info?.branch, repoRoot };
  }

  private async graph(nodeId: string, builtInOnly: boolean): Promise<BranchGraphOutcome> {
    const target = await this.graphTarget(nodeId);
    if (!target) {
      void vscode.window.showInformationMessage('This session is not in a git repository.');
      return 'no-repository';
    }
    const outcome = await openBranchGraph(target, this.graphDeps, { builtInOnly });
    this.log.info(
      `Branch graph for ${target.branch ?? 'detached HEAD'} (${target.repoRoot}): ${outcome}`,
    );
    if (outcome === 'unavailable') {
      const copy = 'Copy Branch Name';
      // Not awaited: the caller learns the outcome now, not when the user answers the message.
      void vscode.window
        .showWarningMessage(
          'No commit graph is available (GitLens is not installed and the Source Control Graph command was not found).',
          copy,
        )
        .then(async (choice) => {
          if (choice === copy) await this.copyBranchName(nodeId);
        });
    }
    return outcome;
  }

  openBranchGraph(nodeId: string): Promise<BranchGraphOutcome> {
    return this.graph(nodeId, false);
  }

  openInBuiltInGraph(nodeId: string): Promise<BranchGraphOutcome> {
    return this.graph(nodeId, true);
  }

  async copyBranchName(nodeId: string): Promise<void> {
    const info = await this.git.branchInfo(nodeId);
    const name = info?.branch ?? info?.detachedSha;
    if (!name) return;
    await vscode.env.clipboard.writeText(name);
    vscode.window.setStatusBarMessage('Copied', 2000);
  }

  async openFile(filePath: string): Promise<void> {
    await vscode.window.showTextDocument(vscode.Uri.file(filePath), { preview: true });
  }

  async openChangesVsHead(filePath: string): Promise<void> {
    const name = path.basename(filePath);
    const right = (await exists(filePath)) ? vscode.Uri.file(filePath) : emptyUri(name);
    await vscode.commands.executeCommand(
      'vscode.diff',
      this.git.toGitUri(filePath, 'HEAD'),
      right,
      `${name} (HEAD ↔ working tree)`,
    );
  }

  async revealInExplorer(filePath: string): Promise<void> {
    await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(filePath));
  }

  /** Opens the file's repository in SCM and focuses the Source Control view (VS Code has no "reveal resource"). */
  async revealInScm(filePath: string): Promise<void> {
    await this.git.repositoryRoot(filePath);
    await vscode.commands.executeCommand('workbench.view.scm');
  }

  async copyPath(filePath: string): Promise<void> {
    await vscode.env.clipboard.writeText(filePath);
    vscode.window.setStatusBarMessage('Copied', 2000);
  }

  /** Path relative to the file's repository root (else to the session's cwd). */
  async copyRelativePath(nodeId: string, filePath: string): Promise<void> {
    const root =
      (await this.git.repositoryRoot(filePath)) ?? this.store.effectiveRoots(nodeId)?.cwd;
    await vscode.env.clipboard.writeText(root ? path.relative(root, filePath) : filePath);
    vscode.window.setStatusBarMessage('Copied', 2000);
  }

  async openLocation(filePath: string, line?: number): Promise<void> {
    const uri = vscode.Uri.file(filePath);
    const position = line && line > 0 ? new vscode.Position(line - 1, 0) : undefined;
    await vscode.window.showTextDocument(uri, {
      preview: true,
      ...(position ? { selection: new vscode.Range(position, position) } : {}),
    });
  }

  async openEditDiff(
    nodeId: string,
    toolCallId: string,
    index: number,
    filePath?: string,
  ): Promise<void> {
    const node = this.store.get(nodeId);
    const item = node?.toolCalls.get(toolCallId)?.content[index];
    if (!node || typeof item !== 'object' || item === null) return;
    const raw = item as Record<string, unknown>;
    const who = node.kind === 'session' ? sessionTitle(node) : node.title;
    const by = who ? ` (edit by ${who})` : ' (edit)';
    if (typeof raw['path'] === 'string') {
      // v1: old/new text; a new file has `oldText: null` → empty left side.
      const file = raw['path'];
      const name = path.basename(file);
      const left = this.docs.document(
        name,
        typeof raw['oldText'] === 'string' ? raw['oldText'] : '',
      );
      const right = this.docs.document(
        name,
        typeof raw['newText'] === 'string' ? raw['newText'] : '',
      );
      await vscode.commands.executeCommand('vscode.diff', left, right, `${name}${by}`);
      return;
    }
    // v2: reverse-apply the file's hunks to the current content (#12).
    const changes = Array.isArray(raw['changes']) ? (raw['changes'] as unknown[]) : [];
    const change = changes.find(
      (c): c is { path: string; operation?: string } =>
        typeof c === 'object' &&
        c !== null &&
        typeof (c as { path?: unknown }).path === 'string' &&
        (filePath === undefined || (c as { path: string }).path === filePath),
    );
    if (!change) return;
    const name = path.basename(change.path);
    const patch = raw['patch'] as { format?: unknown; text?: unknown } | null | undefined;
    const patchText =
      patch?.format === 'git_patch' && typeof patch.text === 'string' ? patch.text : undefined;
    const section = patchText ? filePatch(patchText, change.path) : undefined;
    const deleted = change.operation === 'delete';
    const current = deleted ? '' : await this.currentText(change.path);
    const before = section && current !== undefined ? reverseApply(current, section) : undefined;
    if (before !== undefined && current !== undefined) {
      const left = this.docs.document(name, before);
      const right =
        deleted || !(await exists(change.path))
          ? this.docs.document(name, current)
          : vscode.Uri.file(change.path);
      await vscode.commands.executeCommand('vscode.diff', left, right, `${name}${by}`);
      return;
    }
    if (section) {
      // The file changed since the edit: show the patch itself.
      const doc = await vscode.workspace.openTextDocument(
        this.docs.document(`${name}.diff`, section.text),
      );
      await vscode.languages.setTextDocumentLanguage(doc, 'diff');
      await vscode.window.showTextDocument(doc, { preview: true });
      return;
    }
    if (!deleted && (await exists(change.path))) await this.openFile(change.path);
  }

  async openShellChange(nodeId: string, toolCallId: string, index: number): Promise<void> {
    const node = this.store.get(nodeId);
    const file = node?.toolCalls.get(toolCallId)?.shellChanges?.files[index];
    if (!node || !file) return;
    if (!file.repo || !file.before || !file.after) {
      if (file.kind !== 'deleted' && (await exists(file.path))) await this.openFile(file.path);
      return;
    }
    const name = path.basename(file.path);
    const [before, after] = await Promise.all([
      file.kind === 'added' ? '' : this.git.snapshotText(file.repo, file.before, file.path),
      file.kind === 'deleted' ? '' : this.git.snapshotText(file.repo, file.after, file.path),
    ]);
    // The working file on the right while it still matches the snapshot, so it can be edited there.
    const current = file.kind === 'deleted' ? undefined : await this.currentText(file.path);
    const right =
      current !== undefined && current === after
        ? vscode.Uri.file(file.path)
        : this.docs.document(name, after);
    const who = node.kind === 'session' ? sessionTitle(node) : node.title;
    await vscode.commands.executeCommand(
      'vscode.diff',
      this.docs.document(name, before),
      right,
      `${name} (shell command${who ? ` by ${who}` : ''})`,
    );
  }

  /** The file's text as VS Code sees it (unsaved editor content wins), else from disk. */
  private async currentText(filePath: string): Promise<string | undefined> {
    const open = vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === 'file' && d.uri.fsPath === filePath,
    );
    if (open) return open.getText();
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch {
      return undefined;
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
