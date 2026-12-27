/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The Prompt Library (#131) at run time: the user library in extension state (synced with Settings Sync), the
 * repository prompts in each workspace folder's `.sunbeam/prompts/`, and the built-ins. Fires `onDidChange` when
 * any of them changes (edits, a `git pull`, workspace trust).
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type Logger } from '../util/logger';
import {
  deleteUserPrompt,
  effectiveLibrary,
  type EffectiveLibrary,
  parseUserLibrary,
  promptForBuiltin,
  resetBuiltin,
  saveUserPrompt,
  storedUserLibrary,
  type UserLibraryState,
  type WorkspacePromptFile,
  workspacePromptId,
} from './libraryModel';
import { parsePromptFile, promptFileName, serializePromptFile } from './promptFile';
import { type LibraryPrompt, type PromptContent } from './types';

/** The extension-state key of the user library; registered for Settings Sync. */
export const USER_LIBRARY_KEY = 'sunbeam.promptLibrary';
/** Repository prompts, relative to a workspace folder. */
const WORKSPACE_PROMPTS_DIR = '.sunbeam/prompts';

export interface PromptLibraryDeps {
  globalState: vscode.Memento;
  log: Logger;
}

export class PromptLibrary implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private workspaceFiles: WorkspacePromptFile[] = [];
  private library: EffectiveLibrary;
  private watchers: vscode.Disposable[] = [];
  private readonly disposables: { dispose(): void }[] = [];
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private loading: Promise<void> = Promise.resolve();

  constructor(private readonly deps: PromptLibraryDeps) {
    this.library = this.compute();
    this.disposables.push(
      this.changed,
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.watch();
        this.scheduleReload();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.refresh();
      }),
      // Settings Sync changes the stored library without an event: look again when the window gets the focus.
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) this.refreshIfChanged();
      }),
    );
    this.watch();
    this.loading = this.loadWorkspace();
  }

  /** Resolves once the repository prompts have been read (tests, and actions right after activation). */
  ready(): Promise<void> {
    return this.loading;
  }

  current(): EffectiveLibrary {
    return this.library;
  }

  get(id: string): LibraryPrompt | undefined {
    return this.library.prompts.find((p) => p.id === id);
  }

  forBuiltin(builtinId: string): LibraryPrompt | undefined {
    return promptForBuiltin(this.library, builtinId);
  }

  /** The folder new repository prompts go to: the first workspace folder's `.sunbeam/prompts`. */
  workspaceDir(): vscode.Uri | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder && vscode.Uri.joinPath(folder.uri, WORKSPACE_PROMPTS_DIR);
  }

  /**
   * Saves a prompt and returns its id. `id` undefined: a new prompt in `target`. A built-in or the user's own
   * prompt goes to the user library; a repository prompt to its file.
   */
  async save(
    id: string | undefined,
    content: PromptContent,
    target: 'user' | 'workspace' = 'user',
  ): Promise<string> {
    const existing = id === undefined ? undefined : this.get(id);
    if (id !== undefined && !existing) throw new Error('The prompt no longer exists.');
    if (existing?.source === 'workspace' || (!existing && target === 'workspace')) {
      const file = existing?.file ?? (await this.newWorkspaceFile(content.name));
      await vscode.workspace.fs.writeFile(
        vscode.Uri.file(file),
        new TextEncoder().encode(serializePromptFile(content)),
      );
      await this.loadWorkspace();
      return existing?.id ?? workspacePromptId(file);
    }
    const newId = existing?.id ?? `user:${randomUUID()}`;
    await this.writeUser(saveUserPrompt(this.user(), newId, content));
    return newId;
  }

  /** Deletes a prompt: from the user library, or a repository prompt's file (to the trash). */
  async delete(id: string): Promise<void> {
    const prompt = this.get(id);
    if (!prompt) return;
    if (prompt.required) throw new Error(`"${prompt.name}" is required and cannot be deleted.`);
    if (prompt.source === 'workspace' && prompt.file) {
      await vscode.workspace.fs.delete(vscode.Uri.file(prompt.file), { useTrash: true });
      await this.loadWorkspace();
      return;
    }
    await this.writeUser(deleteUserPrompt(this.user(), id));
  }

  /** Discards the user's edits of a built-in. */
  async reset(id: string): Promise<void> {
    await this.writeUser(resetBuiltin(this.user(), id));
  }

  /** Empties the user library: own prompts, edits and deletions of built-ins (integration test setup, #184). */
  async clearUserLibrary(): Promise<void> {
    await this.writeUser({ prompts: [], deletedBuiltins: [] });
  }

  /** Re-reads the repository prompts (also done on file changes). */
  async reloadWorkspace(): Promise<void> {
    await this.loadWorkspace();
  }

  /** Recomputes from the stored user library (e.g. after Settings Sync or a trust change). */
  refresh(): void {
    this.library = this.compute();
    this.changed.fire();
  }

  private refreshIfChanged(): void {
    const next = this.compute();
    if (JSON.stringify(next) === JSON.stringify(this.library)) return;
    this.library = next;
    this.changed.fire();
  }

  private user(): UserLibraryState {
    return parseUserLibrary(this.deps.globalState.get<unknown>(USER_LIBRARY_KEY));
  }

  private async writeUser(state: UserLibraryState): Promise<void> {
    const empty = state.prompts.length === 0 && state.deletedBuiltins.length === 0;
    await this.deps.globalState.update(
      USER_LIBRARY_KEY,
      empty ? undefined : storedUserLibrary(state),
    );
    this.refresh();
  }

  private compute(): EffectiveLibrary {
    return effectiveLibrary({
      user: this.user(),
      workspace: this.workspaceFiles,
      trusted: vscode.workspace.isTrusted,
    });
  }

  private async newWorkspaceFile(name: string): Promise<string> {
    const dir = this.workspaceDir();
    if (!dir) throw new Error('Open a folder to save repository prompts.');
    await vscode.workspace.fs.createDirectory(dir);
    let taken: string[] = [];
    try {
      taken = (await vscode.workspace.fs.readDirectory(dir)).map(([n]) => n);
    } catch {
      // A new folder: nothing taken.
    }
    return path.join(dir.fsPath, promptFileName(name, taken));
  }

  private watch(): void {
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, `${WORKSPACE_PROMPTS_DIR}/*.md`),
      );
      const reload = () => {
        this.scheduleReload();
      };
      // #133: removing (or restoring) the whole `.sunbeam/prompts` or `.sunbeam` folder (`rm -r`, a branch
      // switch) is often reported only as the folder's own event, which the `*.md` glob does not match. A delete
      // and re-create in quick succession can reach us as one change event, so changes count too.
      const folders = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, `{.sunbeam,${WORKSPACE_PROMPTS_DIR}}`),
      );
      this.watchers.push(
        watcher,
        watcher.onDidCreate(reload),
        watcher.onDidChange(reload),
        watcher.onDidDelete(reload),
        folders,
        folders.onDidCreate(reload),
        folders.onDidChange(reload),
        folders.onDidDelete(reload),
      );
    }
  }

  private scheduleReload(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      this.loading = this.loadWorkspace();
    }, 100);
  }

  private async loadWorkspace(): Promise<void> {
    const files: WorkspacePromptFile[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const dir = vscode.Uri.joinPath(folder.uri, WORKSPACE_PROMPTS_DIR);
      let entries: [string, vscode.FileType][];
      try {
        entries = await vscode.workspace.fs.readDirectory(dir);
      } catch {
        continue; // No prompts folder.
      }
      for (const [name, type] of entries) {
        if (type !== vscode.FileType.File || !name.toLowerCase().endsWith('.md')) continue;
        const uri = vscode.Uri.joinPath(dir, name);
        try {
          const parsed = parsePromptFile(
            new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)),
          );
          files.push(
            parsed.ok
              ? { file: uri.fsPath, prompt: parsed.prompt }
              : { file: uri.fsPath, error: parsed.error },
          );
        } catch (err) {
          this.deps.log.warn(`Prompt Library: cannot read ${uri.fsPath}: ${String(err)}`);
        }
      }
    }
    this.workspaceFiles = files;
    this.refresh();
  }

  dispose(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    for (const w of this.watchers) w.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
