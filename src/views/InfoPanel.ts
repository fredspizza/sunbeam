/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { type ChatPanels } from '../chat/ChatPanels';
import { type GitService } from '../git/GitService';
import { type LinkService } from '../links/LinkService';
import { type SessionStore } from '../model/SessionStore';
import { lastTurnEnd, targetOf } from '../model/transcriptSearch';
import { InfoFileDecorations } from './FileDecorations';
import { breadcrumb } from './infoPresentation';
import {
  INFO_OPEN_BRANCH,
  INFO_OPEN_FILE,
  INFO_OPEN_LAST_TURN,
  INFO_OPEN_PLAN,
  InfoTreeProvider,
  type InfoElement,
} from './InfoTreeProvider';
import { type SelectionService } from './SelectionService';
import { sessionTitle } from './sessionPresentation';

const INFO_VIEW_ID = 'sunbeam.info';
const DRILLED_KEY = 'sunbeam.info.drilled';
const BRANCH_CHANGES_KEY = 'sunbeam.info.branchChanges';

export interface InfoPanelDeps {
  store: SessionStore;
  selection: SelectionService;
  git: GitService;
  links: LinkService;
  /** #114: the Last turn row opens the chat at its walkthrough. */
  chat: Pick<ChatPanels, 'open'>;
  log: vscode.LogOutputChannel;
}

/**
 * The Session Info Panel (phase 4) in the secondary side bar: shows the selected session or the subagent
 * drilled into, with Back navigation. Subagents are selected in the Sessions panel (#103), which drills in.
 */
export class InfoPanel implements vscode.Disposable {
  readonly provider: InfoTreeProvider;
  readonly treeView: vscode.TreeView<InfoElement>;
  /** Git status letters on Modified Files rows. */
  readonly decorations = new InfoFileDecorations();
  private readonly disposables: { dispose(): void }[] = [];

  constructor(private readonly deps: InfoPanelDeps) {
    const { store, selection, git } = deps;
    const decorations = this.decorations;
    this.disposables.push(decorations);
    this.provider = new InfoTreeProvider(
      store,
      selection,
      git,
      decorations,
      () =>
        vscode.workspace
          .getConfiguration('sunbeam')
          .get<string>('modifiedFiles.defaultView', 'agent') === 'branch',
      (message) => {
        deps.log.warn(message);
      },
      vscode.env.language,
    );
    this.treeView = vscode.window.createTreeView(INFO_VIEW_ID, { treeDataProvider: this.provider });
    this.disposables.push(
      this.provider,
      this.treeView,
      selection.onDidChange(() => {
        this.updateTitle();
        void vscode.commands.executeCommand(
          'setContext',
          BRANCH_CHANGES_KEY,
          this.provider.showsBranchChanges,
        );
      }),
      store.onDidChangeTree(() => {
        this.prune();
        this.updateTitle();
      }),
    );
    void vscode.commands.executeCommand('setContext', DRILLED_KEY, false);
    void vscode.commands.executeCommand('setContext', BRANCH_CHANGES_KEY, false);
    this.registerCommands();
  }

  private title(id: string): string {
    const node = this.deps.store.get(id);
    if (!node) return id;
    return node.kind === 'session' ? sessionTitle(node) : (node.title ?? id.slice(0, 8));
  }

  /** Breadcrumb in the view description while drilled in; context key for the Back actions. */
  private updateTitle(): void {
    const { selection, store } = this.deps;
    this.treeView.description = selection.drilled
      ? breadcrumb(store, selection.path, (id) => this.title(id))
      : '';
    void vscode.commands.executeCommand('setContext', DRILLED_KEY, selection.drilled);
  }

  /**
   * Keeps the drill stack valid: a removed subagent pops to its nearest existing ancestor; a closed or
   * disconnected session pops back to the session itself.
   */
  private prune(): void {
    const { selection, store } = this.deps;
    const root = selection.sessionId ? store.getSession(selection.sessionId) : undefined;
    if (selection.sessionId && !root) {
      selection.set(undefined);
      return;
    }
    selection.prune((id) => store.get(id) !== undefined, root?.connected === false ? 1 : undefined);
  }

  private registerCommands(): void {
    const { selection, links } = this.deps;
    const register = (id: string, fn: (...args: never[]) => unknown) =>
      this.disposables.push(vscode.commands.registerCommand(id, fn));

    register('sunbeam.info.back', () => selection.back());
    register('sunbeam.info.backToSession', () => {
      selection.backToRoot();
    });
    register(INFO_OPEN_PLAN, (nodeId: string, planId: string) => links.openPlan(nodeId, planId));
    register(INFO_OPEN_FILE, (nodeId: string, filePath: string) =>
      links.openFileDiff(nodeId, filePath),
    );
    register(INFO_OPEN_BRANCH, (nodeId: string) => links.openBranchGraph(nodeId));
    register(INFO_OPEN_LAST_TURN, (nodeId: string) => {
      const node = this.deps.store.get(nodeId);
      const end = node && lastTurnEnd(node.transcript);
      if (node && end)
        this.deps.chat.open(nodeId, { scrollToItem: targetOf(node.transcript, end) });
    });

    // Branch row menu.
    const branchNode = (arg: InfoElement | string | undefined) =>
      typeof arg === 'string' ? arg : arg?.nodeId;
    const branchCommands: [string, (nodeId: string) => Promise<void>][] = [
      [
        'sunbeam.info.openAllChanges',
        async (id) => {
          await links.openAllChanges(id);
        },
      ],
      [
        'sunbeam.info.openInBuiltInGraph',
        async (id) => {
          await links.openInBuiltInGraph(id);
        },
      ],
      ['sunbeam.info.copyBranchName', (id) => links.copyBranchName(id)],
    ];
    for (const [id, run] of branchCommands) {
      register(id, async (arg: InfoElement | string | undefined) => {
        const nodeId = branchNode(arg);
        if (nodeId) await run(nodeId);
      });
    }

    // File row menu (and the inline Open File action).
    const fileCommands: [string, (nodeId: string, file: string) => Promise<void>][] = [
      ['sunbeam.info.openFileOnly', (_n, f) => links.openFile(f)],
      ['sunbeam.info.openChangesVsHead', (_n, f) => links.openChangesVsHead(f)],
      ['sunbeam.info.revealFileInExplorer', (_n, f) => links.revealInExplorer(f)],
      ['sunbeam.info.revealFileInScm', (_n, f) => links.revealInScm(f)],
      ['sunbeam.info.copyFilePath', (_n, f) => links.copyPath(f)],
      ['sunbeam.info.copyRelativeFilePath', (n, f) => links.copyRelativePath(n, f)],
    ];
    for (const [id, run] of fileCommands) {
      register(id, async (arg: InfoElement | undefined) => {
        if (arg?.type === 'file') await run(arg.nodeId, arg.path);
      });
    }
    // Additional-directory rows in Environment (#203); the Working Directory row uses the
    // `sunbeam.*WorkingDirectory` commands.
    const directoryCommands: [string, (dir: string) => Thenable<unknown>][] = [
      [
        'sunbeam.info.revealDirectory',
        (dir) => vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(dir)),
      ],
      [
        'sunbeam.info.openDirectoryInNewWindow',
        (dir) =>
          vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), {
            forceNewWindow: true,
          }),
      ],
      [
        'sunbeam.info.copyDirectoryPath',
        async (dir) => {
          await vscode.env.clipboard.writeText(dir);
          vscode.window.setStatusBarMessage('Copied', 2000);
        },
      ],
    ];
    for (const [id, run] of directoryCommands) {
      register(id, async (arg: InfoElement | undefined) => {
        if (arg?.type === 'directory') await run(arg.path);
      });
    }
    for (const [id, show] of [
      ['sunbeam.info.showBranchChanges', true],
      ['sunbeam.info.showAgentChanges', false],
    ] as const) {
      register(id, async () => {
        this.provider.setBranchChanges(show);
        await vscode.commands.executeCommand('setContext', BRANCH_CHANGES_KEY, show);
      });
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
