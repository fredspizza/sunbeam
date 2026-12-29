/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type ChangedFile, type GitService } from '../git/GitService';
import { findPlan, isProposedPlanId } from '../model/plans';
import { type SessionStore } from '../model/SessionStore';
import { delegateOf, type Plan, type SessionNode } from '../model/types';
import {
  directoryRow,
  fileRows,
  lastTurnRow,
  planEntryDescription,
  planDocLabel,
  planEntryIcon,
  planLabel,
  planProgress,
  showNoPlan,
  shownPlan,
  visiblePlans,
  mcpInfoRows,
} from './infoPresentation';
import { infoFileUri, type InfoFileDecorations } from './FileDecorations';
import { type SelectionService } from './SelectionService';
import {
  agentInstructionsRow,
  fieldRows,
  otherSettings,
  type FieldKind,
  type FieldRow,
} from './sessionPresentation';
import { isTemporary } from './temporaryPresentation';

export type InfoSection = 'environment' | 'settings' | 'mcp' | 'plan' | 'files';

export type InfoElement =
  /** `branch`: the Environment section has a branch row (its review actions apply). */
  | { type: 'section'; nodeId: string; section: InfoSection; branch?: boolean }
  | { type: 'branch'; nodeId: string }
  /** The Working Directory or an additional directory (#203); `exists` is false when the folder is missing. */
  | {
      type: 'directory';
      nodeId: string;
      path: string;
      role: 'cwd' | 'additional';
      exists: boolean;
    }
  /** A Settings row (#203): Model or Mode; or the Context row, last under Environment (#216). */
  | { type: 'field'; nodeId: string; field: Exclude<FieldKind, 'cwd' | 'other'> }
  /** A Settings row for a further config option (Model Config, Speed, `other`), after Model and Mode (#218). */
  | { type: 'otherOption'; nodeId: string; optionId: string }
  /** The Agent Instructions row, last in Settings (#55, #218). */
  | { type: 'agentInstructions'; nodeId: string }
  | { type: 'plan'; nodeId: string; planId: string }
  | { type: 'planEntry'; nodeId: string; planId: string; index: number }
  | { type: 'planDoc'; nodeId: string; planId: string }
  | { type: 'noPlan'; nodeId: string }
  | { type: 'file'; nodeId: string; path: string; status?: string | undefined; branchView: boolean }
  | { type: 'branchChangesUnavailable'; nodeId: string }
  /** #159: a row of the MCP Servers section (`mcpInfoRows` key). */
  | { type: 'mcpServer'; nodeId: string; key: string }
  /** #114: the latest finished turn's walkthrough, last under Environment. */
  | { type: 'lastTurn'; nodeId: string };

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export const INFO_OPEN_PLAN = 'sunbeam.info.openPlan';
export const INFO_OPEN_FILE = 'sunbeam.info.openFile';
export const INFO_OPEN_BRANCH = 'sunbeam.info.openBranchGraph';
/** #114: opens the chat at the last turn's walkthrough card. */
export const INFO_OPEN_LAST_TURN = 'sunbeam.info.openLastTurn';
/** The Settings rows' QuickPick (#37); registered by the Sessions panel. */
export const CHANGE_SETTING = 'sunbeam.changeSetting';

const SECTION_LABELS: Record<InfoSection, string> = {
  environment: 'Environment',
  settings: 'Settings',
  mcp: 'MCP Servers',
  plan: 'Plan',
  files: 'Modified Files',
};

/**
 * The Session Info Panel tree (overview §6.2) for the focused node: the selected session, or the subagent
 * drilled into. Ids are `<nodeId>/<section>/<key>` so expansion survives refreshes.
 */
export class InfoTreeProvider implements vscode.TreeDataProvider<InfoElement>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<InfoElement | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly disposables: { dispose(): void }[] = [this.emitter];
  /** Agent ⇄ all-branch-changes view, remembered per top-level session. */
  private readonly branchView = new Map<string, boolean>();
  /**
   * The latest Modified Files read per node (#175): reads overlap (a commit fires several git changes), and only
   * the newest may set the letters, so an older one finishing last cannot put back letters from before.
   */
  private readonly filesRead = new Map<string, number>();
  private filesReadSeq = 0;

  constructor(
    private readonly store: SessionStore,
    private readonly selection: SelectionService,
    private readonly git: GitService,
    private readonly decorations: InfoFileDecorations,
    /** `sunbeam.modifiedFiles.defaultView === 'branch'`. */
    private readonly branchViewByDefault: () => boolean,
    private readonly log?: ((message: string) => void) | undefined,
    /** For the Context row's numbers. */
    private readonly locale?: string | undefined,
  ) {
    this.disposables.push(
      selection.onDidChange(() => {
        this.refresh();
      }),
      // Only changes to the focused node or its descendants matter (events are already debounced), and an
      // ancestor's change that alters the directories the focused node inherits (#203).
      store.onDidChangeSession((c) => {
        const focused = this.selection.focusedId;
        if (!focused) return;
        if (this.store.subtree(focused).includes(c.sessionId)) this.refresh();
        else if (this.isAncestor(c.sessionId, focused) && this.rootsChanged(focused))
          this.refresh();
      }),
      // Removed sessions and subagents (deleted, gone on reconnect): forget their letters and reads (#175).
      store.onDidChangeTree(() => {
        const present = (id: string) => this.store.get(id) !== undefined;
        this.decorations.retain(present);
        for (const id of this.filesRead.keys()) if (!present(id)) this.filesRead.delete(id);
      }),
    );
  }

  /** The focused node's effective roots as last rendered, to spot inherited changes (#203). */
  private shownRoots: { nodeId: string; key: string } | undefined;

  private rootsKey(nodeId: string): string {
    return JSON.stringify(this.store.effectiveRoots(nodeId) ?? null);
  }

  /** Whether the node's effective roots differ from the ones last rendered. */
  private rootsChanged(nodeId: string): boolean {
    return this.shownRoots?.nodeId !== nodeId || this.shownRoots.key !== this.rootsKey(nodeId);
  }

  private isAncestor(ancestorId: string, nodeId: string): boolean {
    for (let node = this.store.get(nodeId); node?.kind === 'subagent';) {
      if (node.parentId === ancestorId) return true;
      node = this.store.get(node.parentId);
    }
    return false;
  }

  /** Whether the selected session's Modified Files show all branch changes (else agent changes). */
  get showsBranchChanges(): boolean {
    const root = this.selection.sessionId;
    return (root ? this.branchView.get(root) : undefined) ?? this.branchViewByDefault();
  }

  setBranchChanges(show: boolean): void {
    const root = this.selection.sessionId;
    if (root) this.branchView.set(root, show);
    this.refresh();
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  private node(id: string): SessionNode | undefined {
    return this.store.get(id);
  }

  async getChildren(element?: InfoElement): Promise<InfoElement[]> {
    if (!element) return this.sections();
    const node = this.node(element.nodeId);
    if (!node) return [];
    const nodeId = node.id;
    switch (element.type) {
      case 'section':
        switch (element.section) {
          case 'environment':
            return this.environment(node);
          case 'settings':
            // The Other Settings row's options are rows of their own (#218).
            return this.settings(node).flatMap((r): InfoElement[] =>
              r.field === 'other'
                ? [
                    ...otherSettings(node).map((o): InfoElement => ({
                      type: 'otherOption',
                      nodeId,
                      optionId: o.option.id,
                    })),
                    ...(agentInstructionsRow(node)
                      ? [{ type: 'agentInstructions' as const, nodeId }]
                      : []),
                  ]
                : [
                    {
                      type: 'field',
                      nodeId,
                      field: r.field as Exclude<FieldKind, 'cwd' | 'other'>,
                    },
                  ],
            );
          case 'plan': {
            const plans = visiblePlans(node);
            if (!plans.length) return showNoPlan(node) ? [{ type: 'noPlan', nodeId }] : [];
            const only = plans.length === 1 ? plans[0] : undefined;
            return only
              ? this.planChildren(nodeId, only)
              : plans.map((p) => ({ type: 'plan', nodeId, planId: p.planId }));
          }
          case 'files':
            return this.files(node);
          case 'mcp': {
            const root = this.store.rootOf(nodeId);
            return root
              ? mcpInfoRows(root).map((r): InfoElement => ({
                  type: 'mcpServer',
                  nodeId,
                  key: r.key,
                }))
              : [];
          }
        }
        return [];
      case 'plan': {
        const plan = shownPlan(node, element.planId) ?? findPlan(node, element.planId);
        return plan ? this.planChildren(nodeId, plan) : [];
      }
      case 'field':
      case 'branch':
      case 'directory':
      case 'otherOption':
      case 'agentInstructions':
      case 'mcpServer':
      case 'lastTurn':
      case 'planEntry':
      case 'planDoc':
      case 'noPlan':
      case 'file':
      case 'branchChangesUnavailable':
        return [];
    }
  }

  /**
   * Settings are read-only for subagents (#103; ACP forbids set_config_option for a child) and for delegate and
   * temporary sessions (#29, #134, #203): only their caller prompts them.
   */
  private readOnly(node: SessionNode): boolean {
    return node.kind === 'subagent' || delegateOf(node.record) !== undefined || isTemporary(node);
  }

  /** Every field row of the node (#203); the working directory's is replaced by the Environment rows. */
  private fields(node: SessionNode): FieldRow[] {
    return fieldRows(node, this.locale, undefined, this.readOnly(node)).filter(
      (r) => r.field !== 'cwd',
    );
  }

  /**
   * Settings rows (#203): Model, Mode, Other Settings (shown as its options, #218); Context is under Environment
   * (#216).
   */
  private settings(node: SessionNode): FieldRow[] {
    return this.fields(node).filter((r) => r.field !== 'usage');
  }

  /** The Context row (#216), once the agent reported usage. */
  private hasContext(node: SessionNode): boolean {
    return this.fields(node).some((r) => r.field === 'usage');
  }

  /** The Last turn row (#114), when the latest finished turn did work. */
  private lastTurn(node: SessionNode) {
    return lastTurnRow(node, this.store.effectiveRoots(node.id)?.cwd, this.locale);
  }

  /**
   * Environment rows (#203): the branch (when the folder exists and is in a git repository), the working
   * directory, then each additional directory, then Context (#216), then Last turn (#114). Subagents show the
   * effective (inherited) directories (#103).
   */
  private async environment(node: SessionNode): Promise<InfoElement[]> {
    const nodeId = node.id;
    const context: InfoElement[] = [
      ...(this.hasContext(node)
        ? [{ type: 'field' as const, nodeId, field: 'usage' as const }]
        : []),
      ...(this.lastTurn(node) ? [{ type: 'lastTurn' as const, nodeId }] : []),
    ];
    const roots = this.store.effectiveRoots(nodeId);
    if (!roots?.cwd) return context;
    const exists = await isDirectory(roots.cwd);
    const branch =
      exists && (await this.safely('branch', () => this.git.branchInfo(nodeId))) !== undefined;
    // Imported sessions and subagent updates can repeat a path; one row each, so the ids stay unique.
    const additional = await Promise.all(
      [...new Set(roots.additionalDirectories)].map(async (dir): Promise<InfoElement> => ({
        type: 'directory',
        nodeId,
        path: dir,
        role: 'additional',
        exists: await isDirectory(dir),
      })),
    );
    return [
      ...(branch ? [{ type: 'branch' as const, nodeId }] : []),
      { type: 'directory', nodeId, path: roots.cwd, role: 'cwd', exists },
      ...additional,
      ...context,
    ];
  }

  /** Git lookups never throw into the tree: a failure (repository deleted, git gone) hides the git parts. */
  private async safely<T>(what: string, op: () => Promise<T>): Promise<T | undefined> {
    try {
      return await op();
    } catch (err) {
      this.log?.(
        `Session Info: ${what} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  private async sections(): Promise<InfoElement[]> {
    const focused = this.selection.focusedId;
    const node = focused ? this.node(focused) : undefined;
    if (!node) return [];
    const nodeId = node.id;
    const sections: InfoElement[] = [];
    this.shownRoots = { nodeId, key: this.rootsKey(nodeId) };
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    // Environment whenever there is a working directory (#203), Context (#216) or Last turn (#114); a missing
    // folder is flagged on its row.
    if (cwd || this.hasContext(node) || this.lastTurn(node)) {
      const branch =
        !!cwd &&
        (await isDirectory(cwd)) &&
        (await this.safely('branch', () => this.git.branchInfo(nodeId))) !== undefined;
      sections.push({ type: 'section', nodeId, section: 'environment', branch });
    }
    if (this.settings(node).length) sections.push({ type: 'section', nodeId, section: 'settings' });
    // #159: the servers a top-level session was given (subagents share them; not repeated in a drill-in).
    if (node.kind === 'session') sections.push({ type: 'section', nodeId, section: 'mcp' });
    if (visiblePlans(node).length || showNoPlan(node)) {
      sections.push({ type: 'section', nodeId, section: 'plan' });
    }
    // Subagents are listed in the Sessions panel (#103).
    sections.push({ type: 'section', nodeId, section: 'files' });
    return sections;
  }

  /**
   * Agent view: files the agent changed in this session run, with the letter Source Control shows (none when
   * the file is clean there; the tool-call kind only outside git, #41).
   * Branch view: every change vs the merge-base plus untracked files.
   */
  private async files(node: SessionNode): Promise<InfoElement[]> {
    const nodeId = node.id;
    const read = ++this.filesReadSeq;
    this.filesRead.set(nodeId, read);
    // A newer read started meanwhile, or the node is gone: its letters are not ours to set.
    const setLetters = (entries: [string, string][]) => {
      if (this.filesRead.get(nodeId) === read && this.store.get(nodeId))
        this.decorations.set(nodeId, entries);
    };
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const exists = cwd !== undefined && (await isDirectory(cwd));
    const branchView = this.showsBranchChanges;
    let rows: InfoElement[];
    if (branchView) {
      const changes: ChangedFile[] | undefined = exists
        ? await this.safely('branch changes', () => this.git.branchChanges(nodeId))
        : undefined;
      if (!changes) {
        setLetters([]);
        return [{ type: 'branchChangesUnavailable', nodeId }];
      }
      rows = changes.map((c) => ({
        type: 'file',
        nodeId,
        path: c.path,
        status: c.status,
        branchView,
      }));
    } else {
      const changes: ChangedFile[] | undefined = exists
        ? await this.safely('Source Control changes', () => this.git.workingChanges(nodeId))
        : undefined;
      const status = new Map((changes ?? []).map((c) => [c.path, c.status]));
      rows = fileRows(node, cwd).map((r) => {
        const kind = node.modifiedFiles.get(r.path)?.kind;
        const outsideGit = kind === 'added' ? 'A' : kind === 'deleted' ? 'D' : 'M';
        return {
          type: 'file',
          nodeId,
          path: r.path,
          status: changes ? status.get(r.path) : outsideGit,
          branchView,
        };
      });
    }
    setLetters(
      rows.flatMap((r) =>
        r.type === 'file' && r.status ? [[r.path, r.status] as [string, string]] : [],
      ),
    );
    return rows;
  }

  /** A checklist: one row per ACP plan entry, with its live status. A Markdown plan: its document row. */
  private planChildren(nodeId: string, plan: Plan): InfoElement[] {
    if (plan.type === 'items' && 'entries' in plan) {
      return plan.entries.map((_, index) => ({
        type: 'planEntry',
        nodeId,
        planId: plan.planId,
        index,
      }));
    }
    return [{ type: 'planDoc', nodeId, planId: plan.planId }];
  }

  getParent(): undefined {
    return undefined;
  }

  async getTreeItem(element: InfoElement): Promise<vscode.TreeItem> {
    const node = this.node(element.nodeId);
    if (!node) return new vscode.TreeItem('(removed)');
    const base = element.nodeId;
    switch (element.type) {
      case 'section':
        return this.sectionItem(node, element.section, element.branch === true);
      case 'branch': {
        const info = await this.safely('branch', () => this.git.branchInfo(node.id));
        const item = new vscode.TreeItem(info?.branch ?? info?.detachedSha ?? '—');
        item.iconPath = new vscode.ThemeIcon('git-branch');
        item.id = `${base}/environment/branch`;
        item.description = info?.baseRef
          ? `base: ${info.baseRef}`
          : info?.detachedSha
            ? 'detached HEAD'
            : '';
        item.contextValue = 'sunbeam.info.branch';
        item.command = { command: INFO_OPEN_BRANCH, title: 'Open Branch', arguments: [node.id] };
        return item;
      }
      case 'plan': {
        const plan = shownPlan(node, element.planId) ?? findPlan(node, element.planId);
        const item = new vscode.TreeItem(
          plan ? planLabel(plan) : element.planId,
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = `${base}/plan/${element.planId}`;
        item.iconPath = new vscode.ThemeIcon(plan?.type === 'markdown' ? 'markdown' : 'checklist');
        item.description = plan ? planProgress(plan) : '';
        item.contextValue = 'sunbeam.info.planGroup';
        return item;
      }
      case 'planEntry': {
        const plan = shownPlan(node, element.planId) ?? findPlan(node, element.planId);
        const entry = plan && 'entries' in plan ? plan.entries[element.index] : undefined;
        const item = new vscode.TreeItem(entry?.content ?? '');
        const icon = planEntryIcon(entry?.status);
        item.id = `${base}/plan/${element.planId}/${element.index}`;
        item.iconPath = new vscode.ThemeIcon(
          icon.icon,
          icon.color ? new vscode.ThemeColor(icon.color) : undefined,
        );
        item.description = entry ? planEntryDescription(entry) : '';
        item.tooltip = entry
          ? `${entry.content}\n\nStatus: ${entry.status ?? '—'} · Priority: ${entry.priority ?? '—'}`
          : '';
        item.contextValue = 'sunbeam.info.planEntry';
        return item;
      }
      case 'planDoc': {
        const plan = findPlan(node, element.planId);
        const proposed = isProposedPlanId(element.planId);
        const item = new vscode.TreeItem(planDocLabel(plan));
        item.id = `${base}/plan/${element.planId}/doc`;
        item.iconPath = new vscode.ThemeIcon(proposed ? 'question' : 'markdown');
        item.description = proposed
          ? 'awaiting approval'
          : plan && 'path' in plan && plan.path
            ? plan.path
            : '';
        if (proposed) item.tooltip = 'The plan the agent asks you to approve. Open it to read it.';
        item.contextValue = 'sunbeam.info.planDocument';
        item.command = {
          command: INFO_OPEN_PLAN,
          title: 'Open Plan',
          arguments: [node.id, element.planId],
        };
        return item;
      }
      case 'noPlan': {
        const item = new vscode.TreeItem('No plan');
        item.id = `${base}/plan/none`;
        item.iconPath = new vscode.ThemeIcon('circle-slash');
        return item;
      }
      case 'file':
        return this.fileItem(node, element);
      case 'branchChangesUnavailable': {
        const item = new vscode.TreeItem(
          'All branch changes are unavailable (no git repository, or Git is disabled)',
        );
        item.id = `${base}/files/unavailable`;
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
      case 'directory':
        return this.directoryItem(element);
      case 'field':
        return this.fieldItem(node, element.field);
      case 'otherOption':
        return this.optionItem(node, element.optionId);
      case 'agentInstructions':
        return this.agentInstructionsItem(node);
      case 'mcpServer':
        return this.mcpServerItem(node, element.key);
      case 'lastTurn':
        return this.lastTurnItem(node);
    }
  }

  /** #114: the last turn's walkthrough; click opens the chat at its card. */
  private lastTurnItem(node: SessionNode): vscode.TreeItem {
    const row = this.lastTurn(node);
    if (!row) return new vscode.TreeItem('(no last turn)');
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = `${node.id}/environment/lastTurn`;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.iconPath = new vscode.ThemeIcon('checklist');
    item.contextValue = 'sunbeam.info.lastTurn';
    item.command = {
      command: INFO_OPEN_LAST_TURN,
      title: 'Show in Chat',
      arguments: [node.id],
    };
    return item;
  }

  /** #159: one server of the MCP Servers section. */
  private mcpServerItem(node: SessionNode, key: string): vscode.TreeItem {
    const root = this.store.rootOf(node.id);
    const row = root ? mcpInfoRows(root).find((r) => r.key === key) : undefined;
    if (!row) return new vscode.TreeItem('(gone)');
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = `${node.id}/mcp/${key}`;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.iconPath =
      row.icon === 'warning'
        ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'))
        : new vscode.ThemeIcon(row.icon);
    item.contextValue = 'sunbeam.info.mcpServer';
    return item;
  }

  private directoryItem(element: Extract<InfoElement, { type: 'directory' }>): vscode.TreeItem {
    const row = directoryRow(element.path, element.role, element.exists);
    const item = new vscode.TreeItem(row.label);
    item.id =
      element.role === 'cwd'
        ? `${element.nodeId}/environment/cwd`
        : `${element.nodeId}/environment/dir/${element.path}`;
    item.description = row.description;
    item.tooltip = row.tooltip;
    // No `resourceUri`: with one, VS Code takes a `folder` icon from the file icon theme, and Seti (the default)
    // has no folder icons (#100).
    item.iconPath =
      row.icon === 'warning'
        ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'))
        : new vscode.ThemeIcon('folder');
    item.contextValue = `sunbeam.info.directory.${element.role}`;
    return item;
  }

  private fieldItem(
    node: SessionNode,
    field: Exclude<FieldKind, 'cwd' | 'other'>,
  ): vscode.TreeItem {
    const row = this.fields(node).find((r) => r.field === field);
    if (!row) return new vscode.TreeItem('(not available)');
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = field === 'usage' ? `${node.id}/environment/context` : `${node.id}/settings/${field}`;
    if (row.description !== undefined) item.description = row.description;
    item.tooltip = row.tooltip;
    item.contextValue = row.contextValue;
    item.iconPath = new vscode.ThemeIcon(row.icon);
    // Rows that show only their value (#98): screen readers still hear the row's name.
    if (row.label !== row.name)
      item.accessibilityInformation = { label: `${row.name}: ${row.label}` };
    if (row.config && !this.readOnly(node)) {
      item.command = {
        command: CHANGE_SETTING,
        title: 'Change',
        arguments: [node.id, row.config.option.id],
      };
    }
    return item;
  }

  private optionItem(node: SessionNode, optionId: string): vscode.TreeItem {
    const view = otherSettings(node).find((o) => o.option.id === optionId);
    if (!view) return new vscode.TreeItem('(removed)');
    const item = new vscode.TreeItem(view.option.name, vscode.TreeItemCollapsibleState.None);
    item.id = `${node.id}/settings/other/${optionId}`;
    item.description = view.currentLabel;
    item.tooltip = view.option.description ?? view.option.name;
    // Every Settings row has a codicon, so the rows line up (#100, #216).
    item.iconPath = new vscode.ThemeIcon('gear');
    if (this.readOnly(node)) {
      item.contextValue = 'sunbeam.readOnlyField.otherOption';
    } else {
      item.contextValue = 'sunbeam.field.otherOption';
      item.command = { command: CHANGE_SETTING, title: 'Change', arguments: [node.id, optionId] };
    }
    return item;
  }

  private agentInstructionsItem(node: SessionNode): vscode.TreeItem {
    const row = agentInstructionsRow(node);
    if (!row) return new vscode.TreeItem('(not available)');
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = `${node.id}/settings/instructions`;
    item.iconPath = new vscode.ThemeIcon('gear');
    item.description = row.description;
    item.tooltip = row.tooltip;
    // Read-only Settings (delegate and temporary sessions, #203): no link to the editable setting.
    if (this.readOnly(node)) {
      item.contextValue = 'sunbeam.readOnlyField.agentInstructions';
      return item;
    }
    item.contextValue = 'sunbeam.field.agentInstructions';
    item.command = {
      command: 'workbench.action.openSettings',
      title: 'Open Setting',
      arguments: ['sunbeam.agentInstructions'],
    };
    return item;
  }

  private sectionItem(node: SessionNode, section: InfoSection, branch: boolean): vscode.TreeItem {
    const item = new vscode.TreeItem(
      SECTION_LABELS[section],
      vscode.TreeItemCollapsibleState.Expanded,
    );
    item.id = `${node.id}/${section}`;
    // `branch`: the branch review actions apply.
    item.contextValue = `sunbeam.info.section.${section}${branch ? ' branch' : ''}`;
    if (section === 'settings' && this.readOnly(node)) {
      item.description = 'read-only';
      item.tooltip =
        node.kind === 'subagent'
          ? 'Read-only: subagent settings cannot be changed'
          : 'Read-only: only the calling session prompts this session';
    } else if (section === 'files') {
      item.description = this.showsBranchChanges
        ? 'all branch changes'
        : `${node.modifiedFiles.size} by the agent`;
    } else if (section === 'mcp') {
      const sent = this.store.rootOf(node.id)?.mcpSetup?.sent.length;
      item.description = sent === undefined ? '' : `${sent} sent`;
      // Collapsed: most sessions get the same servers; the count says enough.
      item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
    } else if (section === 'plan') {
      const count = visiblePlans(node).length;
      item.description = count > 1 ? `${count} plans` : '';
    }
    return item;
  }

  private fileItem(
    node: SessionNode,
    element: Extract<InfoElement, { type: 'file' }>,
  ): vscode.TreeItem {
    const filePath = element.path;
    const cwd = this.store.effectiveRoots(node.id)?.cwd;
    const agentFile = node.modifiedFiles.get(filePath);
    const row = fileRows(node, cwd).find((r) => r.path === filePath);
    const item = new vscode.TreeItem(infoFileUri(node.id, filePath));
    const rel = cwd ? path.relative(cwd, filePath) : filePath;
    item.label = row?.label ?? (rel.startsWith('..') ? filePath : rel);
    item.id = `${node.id}/files/${element.branchView ? 'branch' : 'agent'}/${filePath}`;
    item.description = element.branchView ? (agentFile ? 'agent' : '') : (row?.description ?? '');
    item.tooltip = row?.tooltip ?? filePath;
    item.contextValue = 'sunbeam.info.file';
    item.command = {
      command: INFO_OPEN_FILE,
      title: 'Open Changes',
      arguments: [node.id, filePath],
    };
    return item;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
