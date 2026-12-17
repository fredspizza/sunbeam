/**
 * File card actions (#187): Preview, Open, Open to the Side, Save As, Reveal in Explorer / the file manager, and
 * Copy Path. Local files outside the session's folders ask once per item and path (#210) before they are opened or
 * revealed, and before the file system is touched (#209); http(s) links open in the browser only on click; embedded
 * content is written to a temporary file to open it.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type Logger } from '../util/logger';
import { type Prompter } from '../views/Prompter';
import { isAllowedPath, isWithinRoots } from '../util/roots';
import {
  embeddedBytes,
  opensInDefaultApp,
  safeFileName,
  writeEmbedded,
  type FileSource,
} from './fileCards';
import { type FileCardAction } from './webview/protocol';

/** Actions that open or show a local file, so a file outside the session's folders asks first. */
const OPENING: ReadonlySet<FileCardAction> = new Set([
  'preview',
  'open',
  'openSide',
  'openDefault',
  'revealExplorer',
  'revealOs',
]);

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether a local path is a regular file. */
async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

/** What `runFileAction` needs from its panel. */
export interface FileActionHost {
  logger: Logger;
  /** The session's folder, for Save As's default location. */
  cwd?: string | undefined;
  /** The save dialog. */
  prompter: Prompter;
  /**
   * Asks whether a file outside the session's folders may be opened; the panel remembers a yes for the item and
   * path, so it asks once per file a card shows (#210).
   */
  confirmOutside(file: string): Promise<boolean>;
  /** The user acted on a file outside the session's folders: its card may now show its size or Missing (#209). */
  checked?(file: string): void;
}

/** Runs a card's action. Failures are shown as a warning and logged, never thrown. */
export async function runFileAction(
  source: FileSource,
  roots: readonly string[],
  action: FileCardAction,
  host: FileActionHost,
): Promise<void> {
  try {
    switch (source.kind) {
      case 'link':
        if (action === 'copyPath') await copy(source.uri);
        return;
      case 'remote':
        if (action === 'copyPath') await copy(source.uri);
        else if (action === 'open') await openRemote(source.uri);
        return;
      case 'file':
        await fileAction(source, roots, action, host);
        return;
      case 'embedded':
        await embeddedAction(source, action, host);
        return;
    }
  } catch (err) {
    host.logger.warn(`File card action ${action} failed: ${errorMessage(err)}`);
    void vscode.window.showWarningMessage(
      `Could not ${actionVerb(action)} ${source.name}: ${errorMessage(err)}`,
    );
  }
}

function actionVerb(action: FileCardAction): string {
  switch (action) {
    case 'preview':
      return 'preview';
    case 'open':
    case 'openSide':
    case 'openDefault':
      return 'open';
    case 'saveAs':
      return 'save';
    case 'revealExplorer':
    case 'revealOs':
      return 'reveal';
    case 'copyPath':
      return 'copy the path of';
  }
}

async function copy(text: string): Promise<void> {
  await vscode.env.clipboard.writeText(text);
  vscode.window.setStatusBarMessage('Copied', 2000);
}

/** Opens an http(s) URI in the browser; anything else is refused (the webview is untrusted). */
async function openRemote(uri: string): Promise<void> {
  const parsed = vscode.Uri.parse(uri, true);
  if (parsed.scheme === 'http' || parsed.scheme === 'https') await vscode.env.openExternal(parsed);
}

async function fileAction(
  source: Extract<FileSource, { kind: 'file' }>,
  roots: readonly string[],
  action: FileCardAction,
  host: FileActionHost,
): Promise<void> {
  const file = source.path;
  if (action === 'copyPath') {
    await copy(file);
    return;
  }
  // Outside the session's folders (by the path alone): ask before the file system is touched at all (#209).
  const outside = !isWithinRoots(file, roots);
  if (outside && OPENING.has(action) && !(await host.confirmOutside(file))) return;
  if (outside) host.checked?.(file);
  if (!(await isFile(file))) {
    void vscode.window.showWarningMessage(`${source.name} no longer exists at ${file}.`);
    return;
  }
  // Inside by its path: checked again with symlinks resolved, since a link may lead out of the folders.
  if (
    OPENING.has(action) &&
    !outside &&
    !(await isAllowedPath(file, roots)) &&
    !(await host.confirmOutside(file))
  )
    return;
  const uri = vscode.Uri.file(file);
  if (action === 'saveAs') {
    const target = await saveTarget(host, source.name);
    if (target) await vscode.workspace.fs.copy(uri, target, { overwrite: true });
    return;
  }
  await show(uri, source.name, source.mimeType, action, host);
}

async function embeddedAction(
  source: Extract<FileSource, { kind: 'embedded' }>,
  action: FileCardAction,
  host: FileActionHost,
): Promise<void> {
  const bytes = embeddedBytes(source);
  if (!bytes) {
    void vscode.window.showInformationMessage(
      `${source.name} is no longer available: embedded content is not kept after a reload.`,
    );
    return;
  }
  if (action === 'copyPath' || action === 'revealExplorer' || action === 'revealOs') return;
  if (action === 'saveAs') {
    const target = await saveTarget(host, source.name);
    // The save dialog already asked before replacing an existing file.
    if (target) await vscode.workspace.fs.writeFile(target, bytes);
    return;
  }
  const file = await writeEmbedded(bytes, source.name);
  await show(vscode.Uri.file(file), source.name, source.mimeType, action, host);
}

/** Save As: VS Code's save dialog, starting in the session's folder; it confirms before replacing a file. */
async function saveTarget(host: FileActionHost, name: string): Promise<vscode.Uri | undefined> {
  const folder = host.cwd ?? os.homedir();
  const target = await host.prompter.saveFile(
    `Save ${name} As`,
    path.join(folder, safeFileName(name)),
  );
  return target === undefined ? undefined : vscode.Uri.file(target);
}

/** Preview, Open, Open to the Side, Open in Default App and Reveal for a local file. */
async function show(
  uri: vscode.Uri,
  name: string,
  mimeType: string | undefined,
  action: FileCardAction,
  host: FileActionHost,
): Promise<void> {
  switch (action) {
    case 'preview':
      // Markdown in its preview; images in VS Code's image preview; text and code in a preview tab.
      if (mimeType === 'text/markdown' || /\.(md|markdown|mdx)$/i.test(name))
        await vscode.commands.executeCommand('markdown.showPreview', uri);
      else await vscode.commands.executeCommand('vscode.open', uri, { preview: true });
      return;
    case 'open':
      await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
      return;
    case 'openSide':
      await vscode.commands.executeCommand('vscode.open', uri, {
        preview: false,
        viewColumn: vscode.ViewColumn.Beside,
      });
      return;
    case 'revealExplorer':
      if (vscode.workspace.getWorkspaceFolder(uri)) {
        await vscode.commands.executeCommand('revealInExplorer', uri);
        return;
      }
      // The Explorer only shows workspace folders: offer the file manager instead.
      if (
        (await vscode.window.showInformationMessage(
          `${name} is not in a workspace folder, so the Explorer cannot show it.`,
          'Reveal in File Manager',
        )) === 'Reveal in File Manager'
      )
        await vscode.commands.executeCommand('revealFileInOS', uri);
      return;
    case 'revealOs':
      await vscode.commands.executeCommand('revealFileInOS', uri);
      return;
    case 'openDefault':
      // The system's player for videos VS Code cannot play (#189). Checked here by the file's own extension, not the
      // card's flag: the webview is untrusted, and the system would run anything else it is handed. Resolved first,
      // so a `.mov` symlink to something else is refused.
      if (opensInDefaultApp(await fs.realpath(uri.fsPath)))
        await host.prompter.openInDefaultApp(uri.fsPath);
      return;
    case 'saveAs':
    case 'copyPath':
      return;
  }
}
