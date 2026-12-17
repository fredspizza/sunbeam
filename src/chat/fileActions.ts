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
  audioType,
  embeddedBytes,
  opensInDefaultApp,
  safeFileName,
  sourceAudio,
  sourceVideo,
  videoType,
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
  let confirmed = false;
  if (outside && OPENING.has(action)) {
    if (!(await host.confirmOutside(file))) return;
    confirmed = true;
  }
  if (outside) host.checked?.(file);
  if (!(await isFile(file))) {
    void vscode.window.showWarningMessage(`${source.name} no longer exists at ${file}.`);
    return;
  }
  // Inside by its path: checked again with symlinks resolved, since a link may lead out of the folders.
  if (OPENING.has(action) && !outside && !(await isAllowedPath(file, roots))) {
    if (!(await host.confirmOutside(file))) return;
    confirmed = true;
  }
  const uri = vscode.Uri.file(file);
  if (action === 'saveAs') {
    const target = await saveTarget(host, source.name);
    if (target) await vscode.workspace.fs.copy(uri, target, { overwrite: true });
    return;
  }
  // Open in Default App checks the path it hands the system itself (#188 review): unless the user already said yes,
  // against the session's folders.
  await show(uri, source, action, host, confirmed ? undefined : roots);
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
  // Sunbeam's own private copy: no folder check.
  await show(vscode.Uri.file(file), source, action, host);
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

/** Video types VS Code's built-in video preview plays (`*.mp4`, `*.webm`, checked in VS Code 1.151). */
const PREVIEW_VIDEO: ReadonlySet<string> = new Set(['video/mp4', 'video/webm']);
const VIDEO_PREVIEW_EDITOR = 'vscode.videoPreview';
/** Audio types VS Code's built-in audio preview plays (`*.{mp3,wav,ogg,oga}`, checked in VS Code 1.151, #188). */
const PREVIEW_AUDIO: ReadonlySet<string> = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
  'audio/ogg',
]);
const AUDIO_PREVIEW_EDITOR = 'vscode.audioPreview';
/** Files VS Code's media previews open by name (`vscode.open`): its audio and video types (VS Code 1.151). */
const VS_CODE_PLAYS = /\.(mp3|wav|ogg|oga|mp4|webm)$/i;

/**
 * Opens a local file in an editor. A video (#189 review) or audio (#188) VS Code's preview plays that only its MIME
 * type tells (no extension of its own) opens in that preview by its editor id, as `vscode.open` picks the editor by
 * file name. Audio VS Code plays neither way gets a message instead of a binary text editor (#188 review).
 */
async function openEditor(
  uri: vscode.Uri,
  source: FileSource,
  options: vscode.TextDocumentShowOptions,
): Promise<void> {
  const video = sourceVideo(source);
  const audio = video ? undefined : sourceAudio(source);
  if (video && PREVIEW_VIDEO.has(video) && !videoType(uri.fsPath, undefined))
    await vscode.commands.executeCommand('vscode.openWith', uri, VIDEO_PREVIEW_EDITOR, options);
  else if (audio && PREVIEW_AUDIO.has(audio) && !audioType(uri.fsPath, undefined))
    await vscode.commands.executeCommand('vscode.openWith', uri, AUDIO_PREVIEW_EDITOR, options);
  else if (audio && !PREVIEW_AUDIO.has(audio) && !VS_CODE_PLAYS.test(uri.fsPath))
    // Not as binary in a text editor (#188 review): say what does play it.
    void vscode.window.showInformationMessage(
      `VS Code cannot play ${source.name} (${audio}). ${
        opensInDefaultApp(uri.fsPath) && vscode.env.remoteName === undefined
          ? 'Use Open in Default App or Save As.'
          : 'Use Save As to keep it.'
      }`,
    );
  else await vscode.commands.executeCommand('vscode.open', uri, options);
}

/**
 * Open in Default App (#189): hands a `.mov`/`.m4v` video or `.opus`/`.m4a`/`.aac`/`.flac` audio file (#188) to the
 * system's player. The webview is untrusted and the system would run anything else it is handed, so the host checks
 * it itself (#189 review): the path is resolved once, both the path and its target must have one of these extensions, and the resolved path is what the system gets, so a
 * symlink with another name or one changed after the check is never opened. Remote windows refuse: the file is on
 * the remote host.
 */
async function openInDefaultApp(
  uri: vscode.Uri,
  name: string,
  host: FileActionHost,
  roots: readonly string[] | undefined,
): Promise<void> {
  if (vscode.env.remoteName !== undefined) {
    void vscode.window.showWarningMessage(
      `${name} cannot be opened in the default app from a remote window: the file is on the remote host.`,
    );
    return;
  }
  const real = await fs.realpath(uri.fsPath);
  if (!opensInDefaultApp(uri.fsPath) || !opensInDefaultApp(real)) {
    host.logger.warn(`Open in Default App refused for ${uri.fsPath} (resolves to ${real})`);
    void vscode.window.showWarningMessage(
      `${name} cannot be opened in the default app: only .mov, .m4v, .opus, .m4a, .aac and .flac files are.`,
    );
    return;
  }
  // The path is resolved once (#188 review): the folder check runs on the very path the system gets, so a symlink
  // re-pointed outside the folders after `fileAction`'s check asks first.
  if (roots) {
    const realRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
    if (!isWithinRoots(real, realRoots) && !(await host.confirmOutside(real))) return;
  }
  await host.prompter.openInDefaultApp(real);
}

/** Preview, Open, Open to the Side, Open in Default App and Reveal for a local file. */
async function show(
  uri: vscode.Uri,
  source: FileSource,
  action: FileCardAction,
  host: FileActionHost,
  /** The session's folders Open in Default App checks the resolved path against; undefined: no check. */
  roots?: readonly string[],
): Promise<void> {
  const { name, mimeType } = source;
  switch (action) {
    case 'preview':
      // Markdown in its preview; images, videos and audio in VS Code's media previews; text and code in
      // a preview tab.
      if (mimeType === 'text/markdown' || /\.(md|markdown|mdx)$/i.test(name))
        await vscode.commands.executeCommand('markdown.showPreview', uri);
      else await openEditor(uri, source, { preview: true });
      return;
    case 'open':
      await openEditor(uri, source, { preview: false });
      return;
    case 'openSide':
      await openEditor(uri, source, { preview: false, viewColumn: vscode.ViewColumn.Beside });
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
      await openInDefaultApp(uri, name, host, roots);
      return;
    case 'saveAs':
    case 'copyPath':
      return;
  }
}
