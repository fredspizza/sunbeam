/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { type PickItem } from './sessionPresentation';

/**
 * User prompts used by the panel commands. The VS Code implementation shows QuickPicks/InputBoxes/modal
 * confirmations; integration tests substitute a scripted prompter (the QuickPick contents themselves come
 * from pure functions that are unit-tested).
 */
export interface Prompter {
  pick(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem | undefined>;
  input(options: { title: string; value?: string; prompt?: string }): Promise<string | undefined>;
  /** Modal confirmation; resolves true only when the user chose `action`. */
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  /** Modal choice between several actions; undefined when cancelled. */
  choose(message: string, detail: string, actions: string[]): Promise<string | undefined>;
  /** Multi-select QuickPick; items with `picked` start selected. Undefined when cancelled. */
  pickMany(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem[] | undefined>;
  /** Folder dialog. */
  browseFolder(title: string): Promise<string | undefined>;
  /** File dialog opening in `defaultDir` (#131). */
  browseFile(title: string, defaultDir: string): Promise<string | undefined>;
  /** Save dialog starting at `defaultPath` (#187); it asks before replacing a file. Undefined when cancelled. */
  saveFile(title: string, defaultPath: string): Promise<string | undefined>;
  /** Hands a local file to the system's default app (#189, #188: video and audio VS Code cannot play). */
  openInDefaultApp(file: string): Promise<void>;
  /**
   * A QuickPick whose items `results` computes from the typed text, as the user types (#77). Undefined when
   * cancelled.
   */
  search(options: {
    title: string;
    placeholder: string;
    results: (query: string) => PickItem[];
  }): Promise<PickItem | undefined>;
}

function quickPickItems(items: PickItem[]): (vscode.QuickPickItem & { item: PickItem })[] {
  return items.map((item) => ({
    label: item.label,
    ...(item.separator ? { kind: vscode.QuickPickItemKind.Separator } : {}),
    ...(item.description ? { description: item.description } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    ...(item.picked ? { picked: true } : {}),
    item,
  }));
}

export class VscodePrompter implements Prompter {
  async pick(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem | undefined> {
    const picked = await vscode.window.showQuickPick(quickPickItems(items), {
      title: options.title,
      ...(options.placeholder ? { placeHolder: options.placeholder } : {}),
    });
    return picked?.item;
  }

  input(options: { title: string; value?: string; prompt?: string }): Promise<string | undefined> {
    return Promise.resolve(
      vscode.window.showInputBox({
        title: options.title,
        ...(options.value !== undefined ? { value: options.value } : {}),
        ...(options.prompt ? { prompt: options.prompt } : {}),
      }),
    );
  }

  async confirm(message: string, detail: string, action: string): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, action);
    return choice === action;
  }

  async choose(message: string, detail: string, actions: string[]): Promise<string | undefined> {
    return vscode.window.showWarningMessage(message, { modal: true, detail }, ...actions);
  }

  async pickMany(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem[] | undefined> {
    const picked = await vscode.window.showQuickPick(quickPickItems(items), {
      title: options.title,
      canPickMany: true,
      ...(options.placeholder ? { placeHolder: options.placeholder } : {}),
    });
    return picked?.map((p) => p.item);
  }

  async browseFolder(title: string): Promise<string | undefined> {
    const uris = await vscode.window.showOpenDialog({
      title,
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Use as Working Directory',
    });
    return uris?.[0]?.fsPath;
  }

  async browseFile(title: string, defaultDir: string): Promise<string | undefined> {
    const uris = await vscode.window.showOpenDialog({
      title,
      defaultUri: vscode.Uri.file(defaultDir),
      canSelectFolders: false,
      canSelectFiles: true,
      canSelectMany: false,
      openLabel: 'Choose',
    });
    return uris?.[0]?.fsPath;
  }

  async saveFile(title: string, defaultPath: string): Promise<string | undefined> {
    const uri = await vscode.window.showSaveDialog({
      title,
      defaultUri: vscode.Uri.file(defaultPath),
      saveLabel: 'Save',
    });
    return uri?.fsPath;
  }

  async openInDefaultApp(file: string): Promise<void> {
    // `false` when the system could not open it (#188 review): thrown, so the file action reports it.
    if (!(await vscode.env.openExternal(vscode.Uri.file(file))))
      throw new Error('the system has no app that opens it');
  }

  search(options: {
    title: string;
    placeholder: string;
    results: (query: string) => PickItem[];
  }): Promise<PickItem | undefined> {
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { item: PickItem }>();
    qp.title = options.title;
    qp.placeholder = options.placeholder;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    // Our own matching decides what is listed (all words, anywhere): VS Code's filter must not hide results.
    const update = () => {
      qp.items = quickPickItems(options.results(qp.value)).map((i) => ({ ...i, alwaysShow: true }));
    };
    return new Promise((resolve) => {
      let picked: PickItem | undefined;
      qp.onDidChangeValue(update);
      qp.onDidAccept(() => {
        picked = qp.selectedItems[0]?.item;
        qp.hide();
      });
      qp.onDidHide(() => {
        qp.dispose();
        resolve(picked);
      });
      update();
      qp.show();
    });
  }
}
