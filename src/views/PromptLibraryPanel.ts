/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The Prompt Library view (#131, TreeView `sunbeam.prompts` under AI Sessions): every prompt with where it comes
 * from, plus repository prompts that are not used and why. Add, Edit (a click), Delete (not for required prompts,
 * with confirmation) and Open Prompt File (repository prompts). Grouped by source (Built-in, User, Repository, Not
 * used) or a flat list (#146); the title-bar toggle's choice is kept in workspaceState.
 */
import * as vscode from 'vscode';
import { type KeyValueStore } from '../model/persistence';
import { type PromptLibrary } from '../prompts/PromptLibrary';
import {
  ignoredRow,
  type PromptGroup,
  promptGroups,
  promptRow,
  type PromptRow,
} from '../prompts/presentation';
import { type PromptLibraryEditors } from './PromptLibraryEditors';
import { type Prompter } from './Prompter';

const VIEW_ID = 'sunbeam.prompts';
/** workspaceState key: `false` when the user switched to the flat list (grouped is the default). */
const GROUPED_KEY = 'sunbeam.prompts.grouped';
/** Context key for the title-bar toggle. */
const GROUPED_CONTEXT = 'sunbeam.prompts.grouped';

export interface PromptLibraryPanelDeps {
  library: PromptLibrary;
  editors: PromptLibraryEditors;
  prompter(): Prompter;
  workspaceState: KeyValueStore;
}

/** A row; `file` for repository prompts and ignored files. */
interface PromptElement {
  row: PromptRow;
  file?: string | undefined;
}

/** A group header when grouped by source. */
interface GroupElement {
  group: PromptGroup;
}

type Element = PromptElement | GroupElement;

const isGroup = (e: Element): e is GroupElement => 'group' in e;

export class PromptLibraryPanel implements vscode.TreeDataProvider<Element>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Element | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly treeView: vscode.TreeView<Element>;
  private readonly disposables: { dispose(): void }[] = [];
  private groupedState: boolean;

  constructor(private readonly deps: PromptLibraryPanelDeps) {
    this.groupedState = deps.workspaceState.get(GROUPED_KEY) !== false;
    void vscode.commands.executeCommand('setContext', GROUPED_CONTEXT, this.groupedState);
    this.treeView = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
    this.disposables.push(
      this.changed,
      this.treeView,
      deps.library.onDidChange(() => {
        this.changed.fire(undefined);
      }),
      vscode.commands.registerCommand('sunbeam.prompts.groupBySource', () => this.setGrouped(true)),
      vscode.commands.registerCommand('sunbeam.prompts.showAsList', () => this.setGrouped(false)),
      vscode.commands.registerCommand('sunbeam.prompts.add', () => {
        deps.editors.open();
      }),
      vscode.commands.registerCommand('sunbeam.prompts.edit', (arg?: unknown) => {
        const id = this.idOf(arg);
        if (id) deps.editors.open(id);
      }),
      vscode.commands.registerCommand('sunbeam.prompts.delete', (arg?: unknown) =>
        this.delete(this.idOf(arg)),
      ),
      vscode.commands.registerCommand('sunbeam.prompts.openFile', async (arg?: unknown) => {
        const file = this.fileOf(arg);
        if (file) await vscode.window.showTextDocument(vscode.Uri.file(file));
      }),
    );
  }

  /** Whether the view is grouped by source. */
  get grouped(): boolean {
    return this.groupedState;
  }

  /** Switches between grouped and the flat list, and remembers the choice for this workspace. */
  async setGrouped(grouped: boolean): Promise<void> {
    this.groupedState = grouped;
    void vscode.commands.executeCommand('setContext', GROUPED_CONTEXT, grouped);
    this.changed.fire(undefined);
    await this.deps.workspaceState.update(GROUPED_KEY, grouped);
  }

  /** The top-level elements: the groups, or every row when not grouped (tests). */
  roots(): Element[] {
    const lib = this.deps.library.current();
    if (this.groupedState) return promptGroups(lib).map((group) => ({ group }));
    return [
      ...lib.prompts.map((p) => ({ row: promptRow(p, lib), file: p.file })),
      ...lib.ignored.map((i) => ({ row: ignoredRow(i), file: i.file })),
    ];
  }

  /** The prompt and ignored-file rows, in display order, without group headers (tests). */
  elements(): PromptElement[] {
    return this.roots().flatMap((e) => (isGroup(e) ? this.groupChildren(e.group) : [e]));
  }

  private groupChildren(group: PromptGroup): PromptElement[] {
    const lib = this.deps.library.current();
    return [
      ...group.prompts.map((p) => ({ row: promptRow(p, lib, true), file: p.file })),
      ...group.ignored.map((i) => ({ row: ignoredRow(i), file: i.file })),
    ];
  }

  getChildren(element?: Element): Element[] {
    if (!element) return this.roots();
    return isGroup(element) ? this.groupChildren(element.group) : [];
  }

  getTreeItem(element: Element): vscode.TreeItem {
    if (isGroup(element)) {
      const { group } = element;
      const item = new vscode.TreeItem(group.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = group.id;
      item.description = String(group.prompts.length + group.ignored.length);
      item.contextValue = `sunbeam.promptGroup.${group.kind}`;
      return item;
    }
    const { row } = element;
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = row.id;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.iconPath = new vscode.ThemeIcon(row.icon);
    item.contextValue = row.contextValue;
    item.command =
      row.contextValue === 'sunbeam.prompt.ignored'
        ? { command: 'sunbeam.prompts.openFile', title: 'Open Prompt File', arguments: [element] }
        : { command: 'sunbeam.prompts.edit', title: 'Edit Prompt', arguments: [element] };
    return item;
  }

  private idOf(arg: unknown): string | undefined {
    if (typeof arg === 'string') return arg;
    const row = (arg as Partial<PromptElement> | undefined)?.row;
    return row && row.contextValue !== 'sunbeam.prompt.ignored' ? row.id : undefined;
  }

  private fileOf(arg: unknown): string | undefined {
    return (arg as PromptElement | undefined)?.file;
  }

  /** Deletes a prompt after the user confirmed; a repository prompt's file goes to the trash. */
  async delete(id: string | undefined): Promise<void> {
    const prompt = id === undefined ? undefined : this.deps.library.get(id);
    if (!prompt) return;
    if (prompt.required) {
      void vscode.window.showInformationMessage(
        `"${prompt.name}" is required by Sunbeam and cannot be deleted. You can edit it instead.`,
      );
      return;
    }
    const detail =
      prompt.source === 'workspace' && prompt.file
        ? `Its file ${vscode.workspace.asRelativePath(prompt.file)} is moved to the trash.`
        : prompt.source === 'builtin'
          ? 'It is a built-in prompt; it does not come back unless you add it again.'
          : 'It is removed from your prompt library.';
    const ok = await this.deps
      .prompter()
      .confirm(`Delete the prompt "${prompt.name}"?`, detail, 'Delete');
    if (!ok) return;
    try {
      await this.deps.library.delete(prompt.id);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Could not delete "${prompt.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
