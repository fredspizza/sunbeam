/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * File cards (#187): images, links and embedded resources an agent returns, shown as cards with actions. This module
 * reads ACP blocks into a `FileSource`, builds the card a webview shows, and keeps the asynchronous file facts
 * (size, existence, image thumbnails) behind synchronous lookups so the chat can render without waiting.
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { base64Bytes } from '../model/images';
import { isAllowedPath, isWithinRoots } from '../util/roots';
import { type ImageRegistry } from './imageRegistry';
import {
  AUDIO_EXTENSIONS,
  base64Length,
  extensionForMime,
  imageDataUri,
  imageMimeForName,
  isAudioMime,
  isImageMime,
  ownValue,
} from './webview/images';
import { type FileCardView, type FilePreviewKind, type ImageView } from './webview/protocol';

/** The default inline limit (`sunbeam.chat.inlineContentLimit`, MB): the #59 image limit, 5 MB of base64. */
export const DEFAULT_INLINE_LIMIT_MB = 5;

/** Where a card's content lives; see `FileCardSource`. */
export type FileSource =
  | {
      kind: 'file';
      path: string;
      name: string;
      mimeType?: string | undefined;
      bytes?: number | undefined;
    }
  | {
      kind: 'remote' | 'link';
      uri: string;
      name: string;
      mimeType?: string | undefined;
      bytes?: number | undefined;
    }
  | {
      kind: 'embedded';
      name: string;
      mimeType?: string | undefined;
      /** Embedded text. */
      text?: string | undefined;
      /** Embedded base64 data (an image, audio or a blob). */
      data?: string | undefined;
      /** The size, also when the data was not kept (cached images keep `bytes`). */
      bytes?: number | undefined;
      /** The `file://` URI it names, if any (shown, never read). */
      uri?: string | undefined;
      /**
       * The ACP image or audio block itself: the image registry keys blocks by identity and holds them weakly (#59,
       * #188).
       */
      block?: Record<string, unknown> | undefined;
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Whether an ACP block is one the chat shows as a file card. */
export function isFileBlock(block: unknown): block is Record<string, unknown> {
  return (
    isRecord(block) &&
    (block['type'] === 'image' ||
      block['type'] === 'audio' ||
      block['type'] === 'resource_link' ||
      block['type'] === 'resource')
  );
}

/** The last path segment of a URI or path, decoded. */
function baseName(uri: string): string {
  const tail =
    uri
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '')
      .split('/')
      .pop() ?? '';
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

/** A UNC or other network-style path (`\\host\share`, `//host/share`, `\\?\…`, `\\.\…`), either slash (#209). */
const NETWORK_PATH = /^[\\/]{2}/;

/** Whether a URI or path names a file: a `file:` URI or a path, local or not. */
function isFileReference(uri: string): boolean {
  return /^file:/i.test(uri) || NETWORK_PATH.test(uri) || path.isAbsolute(uri);
}

/**
 * A local path for a `file:` URI (or an absolute path); undefined for anything else. Network locations are not
 * local (#209): a `file:` URI with a host other than `localhost`, or a path that is a UNC path (also once
 * converted). Looking at them (even `fs.stat`) could connect to the host with the user's credentials.
 */
function localPath(uri: string): string | undefined {
  if (NETWORK_PATH.test(uri)) return undefined;
  if (path.isAbsolute(uri)) return normalizedLocal(uri);
  if (!/^file:/i.test(uri)) return undefined;
  try {
    const host = new URL(uri).hostname.toLowerCase();
    if (host && host !== 'localhost') return undefined;
    return normalizedLocal(fileURLToPath(uri));
  } catch {
    return undefined;
  }
}

/**
 * A local path without `.`/`..` segments, the one every check and file-system call uses (#209 review): the roots
 * check normalizes, but the file system walks `/net/host/../../repo/x` through the network mount first.
 */
function normalizedLocal(file: string): string | undefined {
  const normal = path.normalize(file);
  return NETWORK_PATH.test(file) || NETWORK_PATH.test(normal) ? undefined : normal;
}

/** A URI as a source: a local file, an http(s) link, or another link that can only be copied. */
function uriSource(
  uri: string,
  name: string | undefined,
  mimeType: string | undefined,
  bytes: number | undefined,
): FileSource {
  const file = localPath(uri);
  if (file) return { kind: 'file', path: file, name: name ?? path.basename(file), mimeType, bytes };
  const kind = /^https?:/i.test(uri) ? 'remote' : 'link';
  return { kind, uri, name: name ?? (baseName(uri) || uri), mimeType, bytes };
}

/**
 * A media block for a blob resource (an image, or audio #188), one per resource object, so the image registry keeps
 * one key for it.
 */
const blobBlocks = new WeakMap<object, Record<string, unknown>>();
function blobImageBlock(
  res: Record<string, unknown>,
  mimeType: string,
  data: string,
): Record<string, unknown> {
  let block = blobBlocks.get(res);
  if (!block) blobBlocks.set(res, (block = { type: 'image', mimeType, data }));
  return block;
}

/** The source of an `image`, `audio`, `resource_link` or `resource` block; undefined for other blocks. */
export function fileSource(block: unknown): FileSource | undefined {
  if (!isFileBlock(block)) return undefined;
  const mimeType = str(block['mimeType']);
  switch (block['type']) {
    case 'image': {
      const data = str(block['data']);
      const uri = str(block['uri']);
      // An image without data but with a file URI (allowed by ACP) is the file itself (a link when not local).
      if (!data && uri && isFileReference(uri))
        return uriSource(uri, undefined, mimeType, num(block['bytes']));
      const ext = mimeType?.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png';
      return {
        kind: 'embedded',
        name: uri ? baseName(uri) || `image.${ext}` : `image.${ext}`,
        mimeType: mimeType ?? 'image/png',
        data,
        bytes: data ? base64Bytes(data) : num(block['bytes']),
        uri,
        block,
      };
    }
    case 'audio': {
      // ACP audio (#188): base64 data and a MIME type, no URI. Cached blocks keep only `bytes`.
      const data = str(block['data']);
      const type = audioType('', mimeType);
      return {
        kind: 'embedded',
        name: `audio.${audioExtension(type)}`,
        mimeType: mimeType ?? type,
        data,
        bytes: data ? base64Bytes(data) : num(block['bytes']),
        block,
      };
    }
    case 'resource_link': {
      const uri = str(block['uri']) ?? '';
      return uriSource(
        uri,
        str(block['title']) ?? str(block['name']),
        mimeType,
        num(block['size']),
      );
    }
    default: {
      const res = isRecord(block['resource']) ? block['resource'] : {};
      const uri = str(res['uri']);
      const text = typeof res['text'] === 'string' ? res['text'] : undefined;
      const blob = str(res['blob']);
      const resMime = str(res['mimeType']) ?? mimeType;
      return {
        kind: 'embedded',
        // Embedded text keeps its own name (#278 review): no media extension added.
        name:
          text !== undefined && blob === undefined
            ? (uri && baseName(uri)) || 'resource'
            : mediaName((uri && baseName(uri)) || 'resource', resMime),
        mimeType: resMime,
        text,
        data: blob,
        // A cached media resource keeps only `bytes` (#188 review).
        bytes:
          text !== undefined
            ? Buffer.byteLength(text)
            : blob
              ? base64Bytes(blob)
              : num(res['bytes']),
        uri,
        // Also without a type (#188 review): the card keys its media from a block held by the resource itself.
        ...(blob ? { block: blobImageBlock(res, resMime ?? '', blob) } : {}),
      };
    }
  }
}

/** A file name safe to create: the last segment, without characters file systems refuse. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  let clean = '';
  for (let i = 0; i < base.length; i++) {
    const c = base.charAt(i);
    clean += base.charCodeAt(i) < 0x20 || '<>:"|?*'.includes(c) ? '_' : c;
  }
  clean = clean.replace(/^\.+/, '');
  return clean.trim() || 'file';
}

/** The bytes of embedded content, or undefined when it was not kept. */
export function embeddedBytes(
  source: Extract<FileSource, { kind: 'embedded' }>,
): Buffer | undefined {
  if (source.text !== undefined) return Buffer.from(source.text, 'utf8');
  if (source.data !== undefined) return Buffer.from(source.data, 'base64');
  return undefined;
}

/**
 * Embedded content is written to a private folder to open it (#187): created once per window with `mkdtemp`
 * (owner-only, unpredictable name), one subfolder per content hash keeping the file's name. Nobody else can plant a
 * file or symlink there, and files are created exclusively (`wx`). Removed by `disposeEmbeddedFiles`.
 */
let embeddedDir: Promise<string> | undefined;

function embeddedFolder(): Promise<string> {
  if (!embeddedDir) {
    const dir = fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-files-'));
    embeddedDir = dir;
    // A failure is not kept: the next file tries again (#188 review).
    dir.catch(() => {
      if (embeddedDir === dir) embeddedDir = undefined;
    });
  }
  return embeddedDir;
}

/** Removes the folder embedded content was written to (on shutdown); never rejects. */
export async function disposeEmbeddedFiles(): Promise<void> {
  const dir = embeddedDir;
  embeddedDir = undefined;
  if (dir) await dir.then((d) => fs.rm(d, { recursive: true, force: true })).catch(() => undefined);
}

/**
 * Writes embedded content under the private folder; the same content and name reuse the file written before. The
 * bytes go to an exclusive temp name first and are renamed into place, so the file is never seen half-written, even
 * when the same content is opened twice at once (#145 review).
 */
export async function writeEmbedded(bytes: Buffer, name: string): Promise<string> {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const folder = path.join(await embeddedFolder(), hash);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, safeFileName(name));
  if (await exists(file)) return file;
  const temp = path.join(folder, `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    // Same hash, same content: replacing a file another write just renamed into place changes nothing.
    await fs.rename(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
  return file;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes an inline chat image (#59) to open it in VS Code's image preview: under the private folder of
 * `writeEmbedded` (#145; it used to be a fixed, shared `sunbeam-images` temp folder), named by its content hash so
 * opening it again reuses the file. Only accepted image types with valid base64 are written: `undefined` otherwise.
 */
export async function writeChatImage(mimeType: string, data: string): Promise<string | undefined> {
  if (!imageDataUri(mimeType, data)) return undefined;
  return writeEmbedded(
    Buffer.from(data, 'base64'),
    `image.${extensionForMime(mimeType.toLowerCase())}`,
  );
}

const MARKDOWN = /\.(md|markdown|mdx)$/i;
const CODE =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|swift|sh|zsh|yaml|yml|toml|xml|html|css|scss|sql)$/i;

function isMarkdown(name: string, mimeType: string | undefined): boolean {
  return mimeType === 'text/markdown' || MARKDOWN.test(name);
}

/** Plain text files besides code and Markdown that `send_file` previews show (#241). */
const PLAIN_TEXT = /\.(txt|text|log|csv|tsv|diff|patch|ini|cfg|conf|properties)$/i;
/** HTML files get a sanitized rendered preview (#243). */
const HTML = /\.html?$/i;
/** SVG is not previewed as text or rendered (left out of #243). */
const NOT_PREVIEWED = /\.svg$/i;
/**
 * Files that usually hold secrets keep only the card, so nothing shows on screen without a click (#241 review):
 * `.env` and `*.env*`, `.envrc`, package-manager and netrc credentials, `credentials*`, keys and certificates.
 */
const SECRET_FILE =
  /(^\.env(\..*)?$|\.env$|^\.envrc$|^\.(npmrc|pypirc|netrc|pgpass)$|^credentials|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|key|p12|pfx|jks|keystore)$)/i;

/** Whether a file name or path names a file that usually holds secrets (`SECRET_FILE`, by its last segment). */
function isSecretFile(nameOrPath: string): boolean {
  return SECRET_FILE.test(path.basename(nameOrPath));
}

/** The largest part of a text file a `send_file` preview reads and shows (#241); the rest stays in the file. */
export const PREVIEW_TEXT_MAX_BYTES = 256 * 1024;
/**
 * The most preview text one `send_file` item carries (#241 review): chat items are serialized on every update, so
 * later cards past this get no text and say why.
 */
export const PREVIEW_ITEM_MAX_CHARS = 512 * 1024;
/** The most preview text one chat carries across its `send_file` items, newest first (#241 review). */
export const PREVIEW_CHAT_MAX_CHARS = 1024 * 1024;

/**
 * What `send_file` previews may still carry (#241 review), checked before a text is read so nothing past it is
 * loaded. An item's budget has the chat's as its parent. Sticky: once something does not fit, nothing after it does
 * (later cards of an item; older items of a chat, which are budgeted newest first).
 */
export class PreviewBudget {
  private over = false;

  constructor(
    private left: number,
    private readonly parent?: PreviewBudget,
  ) {}

  /** Takes `chars` when it fits here and in the parent; false (and from then on) when it does not. */
  take(chars: number): boolean {
    if (this.over || chars > this.left || (this.parent && !this.parent.take(chars))) {
      this.over = true;
      return false;
    }
    this.left -= chars;
    return true;
  }

  /**
   * Takes `chars` when it fits here and in the parent; false when it does not, without making the budget sticky
   * (#243 review): an HTML preview's image that does not fit is left out alone, and later previews are not.
   */
  tryTake(chars: number): boolean {
    if (!this.fits(chars)) return false;
    this.left -= chars;
    this.parent?.tryTake(chars);
    return true;
  }

  private fits(chars: number): boolean {
    return !this.over && chars <= this.left && (this.parent?.fits(chars) ?? true);
  }
}

/** How a `send_file` card shows its content inline (#241); undefined for types that keep only the card. */
export function previewKind(
  name: string,
  mimeType: string | undefined,
): FilePreviewKind | undefined {
  if (imageType(name, mimeType)) return 'image';
  if (isSecretFile(name)) return undefined;
  if (HTML.test(name) || mimeType === 'text/html') return 'html';
  if (NOT_PREVIEWED.test(name) || mimeType === 'image/svg+xml') return undefined;
  if (isMarkdown(name, mimeType)) return 'markdown';
  if (
    CODE.test(name) ||
    PLAIN_TEXT.test(name) ||
    mimeType?.startsWith('text/') ||
    mimeType === 'application/json'
  )
    return 'text';
  return undefined;
}

/** The image type of a source, by MIME type or name; undefined when it is not an inline image type. */
function imageType(name: string, mimeType: string | undefined): string | undefined {
  if (mimeType && isImageMime(mimeType)) return mimeType.toLowerCase();
  // An explicit audio or video type wins over an image name (#188 review): never both a thumbnail and a player.
  const base = mimeType?.split(';', 1)[0]?.trim().toLowerCase();
  if (base?.startsWith('audio/') || base?.startsWith('video/')) return undefined;
  return imageMimeForName(name);
}

/** Video files (#189) by extension; animated GIF and WebP stay images. */
const VIDEO_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
};
/** The extension for a video type (#189), also for the aliases agents send. */
const VIDEO_EXTENSIONS: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/m4v': 'm4v',
};
/**
 * Media VS Code's built-in previews cannot play: videos other than `.mp4` and `.webm` (#189), audio other than `.mp3`,
 * `.wav`, `.ogg` and `.oga` (#188; both checked in VS Code 1.151). Their cards also offer Open in Default App. By
 * extension only, as the system opens a file by its extension.
 */
const DEFAULT_APP_MEDIA = /\.(mov|m4v|opus|m4a|aac|flac)$/i;

/** Audio files (#188) by extension. */
const AUDIO_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
};

/**
 * The video type of a source by MIME type (`video/*`, without parameters such as `; codecs=vp9`, #189 review) or
 * extension; undefined for images and other files.
 */
export function videoType(name: string, mimeType: string | undefined): string | undefined {
  const type = mimeType?.split(';', 1)[0]?.trim().toLowerCase();
  // Text by its type is never video by its name (#278 review).
  if (type?.startsWith('text/')) return undefined;
  if (imageType(name, type) || type?.startsWith('image/')) return undefined;
  if (type?.startsWith('video/')) return type;
  // An audio type rules out video (#188 review): `recording.mp4` typed `audio/mp4` is audio.
  if (type?.startsWith('audio/')) return undefined;
  const dot = name.lastIndexOf('.');
  // Own keys only (#188 review): `x.constructor` must not find `Object.prototype.constructor`.
  return dot < 0 ? undefined : ownValue(VIDEO_TYPES, name.slice(dot + 1).toLowerCase());
}

/**
 * Whether a local media file opens in the system's default app: `.mov` and `.m4v` video (#189), `.opus`, `.m4a`,
 * `.aac` and `.flac` audio (#188), by its path.
 */
export function opensInDefaultApp(file: string): boolean {
  return DEFAULT_APP_MEDIA.test(file);
}

/**
 * The audio type of a source (#188) by MIME type (`audio/*`, without parameters) or extension; undefined for other
 * files. `audio/ogg` names are kept as they are, so `.oga` stays `.oga`.
 */
export function audioType(name: string, mimeType: string | undefined): string | undefined {
  const type = mimeType?.split(';', 1)[0]?.trim().toLowerCase();
  if (type?.startsWith('audio/')) return type;
  // Text by its type is never audio by its name (#278 review).
  if (type?.startsWith('image/') || type?.startsWith('video/') || type?.startsWith('text/'))
    return undefined;
  const dot = name.lastIndexOf('.');
  return dot < 0 ? undefined : ownValue(AUDIO_TYPES, name.slice(dot + 1).toLowerCase());
}

/** Video types VS Code's built-in video preview plays (`*.mp4`, `*.webm`, checked in VS Code 1.151). */
const PREVIEW_VIDEO: ReadonlySet<string> = new Set(['video/mp4', 'video/webm']);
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
/** Files VS Code's media previews open by name (`vscode.open`): its audio and video types (VS Code 1.151). */
const VS_CODE_PLAYS = /\.(mp3|wav|ogg|oga|mp4|webm)$/i;

/** How a local file opens in an editor (#278 review). */
export type EditorChoice = 'open' | 'videoPreview' | 'audioPreview' | 'cannotPlay';

/**
 * How a local file opens in an editor (#278 review): by name (`vscode.open`) when VS Code's media previews take its
 * extension, or when it is not media; else a video or audio type the preview plays opens in that preview by its editor
 * id; other media gets a message instead of a binary text editor (#188 review), whatever its type and extension say.
 */
export function editorChoice(
  filePath: string,
  video: string | undefined,
  audio: string | undefined,
): EditorChoice {
  if (VS_CODE_PLAYS.test(filePath) || (!video && !audio)) return 'open';
  if (video) return PREVIEW_VIDEO.has(video) ? 'videoPreview' : 'cannotPlay';
  return audio && PREVIEW_AUDIO.has(audio) ? 'audioPreview' : 'cannotPlay';
}

/**
 * The extension for an audio type (#188): a known type's, else its subtype when it is a plain word (`audio/x-aiff`
 * → `aiff`, #188 review), else `bin`; never `audio`.
 */
function audioExtension(type: string | undefined): string {
  if (!type) return 'bin';
  const known = ownValue(AUDIO_EXTENSIONS, type);
  if (known) return known;
  const sub = /^audio\/(?:x-)?([a-z0-9]{1,10})$/.exec(type)?.[1];
  return sub ?? 'bin';
}

/** Embedded text without data (#278 review): never media, whatever its name says. */
function isEmbeddedText(source: FileSource): boolean {
  return source.kind === 'embedded' && source.data === undefined && source.text !== undefined;
}

/** A local or embedded source's audio type (#188): by its name or type, then a local file's own path. */
export function sourceAudio(source: FileSource): string | undefined {
  if (source.kind === 'remote' || source.kind === 'link' || isEmbeddedText(source))
    return undefined;
  const type = audioType(source.name, source.mimeType);
  // An image by its name or type is never audio by its path (#188 review), as for video.
  if (source.kind === 'file' && !type && !imageType(source.name, source.mimeType))
    return audioType(source.path, source.mimeType);
  return type;
}

/**
 * The type the chat plays a source's audio as (#188): its audio type when the chat plays it, else the type its
 * extension names (an agent's `audio/x-unknown` for a `.mp3`); undefined when it plays neither.
 */
function playableAudio(source: FileSource, type: string): string | undefined {
  if (isAudioMime(type)) return type;
  const byName =
    audioType(source.name, undefined) ??
    (source.kind === 'file' ? audioType(source.path, undefined) : undefined);
  return byName && isAudioMime(byName) ? byName : undefined;
}

/**
 * A local or embedded source's video type (#189): by its name or type, then a local file's own path (with the type
 * still ruling out images, also ones not shown inline such as `image/avif`, #189 review).
 */
export function sourceVideo(source: FileSource): string | undefined {
  if (source.kind === 'remote' || source.kind === 'link' || isEmbeddedText(source))
    return undefined;
  const type = videoType(source.name, source.mimeType);
  if (source.kind === 'file' && !type && !imageType(source.name, source.mimeType))
    return videoType(source.path, source.mimeType);
  return type;
}

/**
 * The path of the file Open in Default App would hand to the system (#189 review): a local file's own path, or
 * embedded content's name as `writeEmbedded` writes it.
 */
function defaultAppPath(source: FileSource): string | undefined {
  if (source.kind === 'file') return source.path;
  if (source.kind === 'embedded') return safeFileName(source.name);
  return undefined;
}

/**
 * The name for embedded video (#189) or audio (#188) with the extension of its MIME type when it has none of its
 * own, so the file written to open it plays in VS Code's preview or the system's player. Other names are kept.
 */
function mediaName(name: string, mimeType: string | undefined): string {
  const video = videoType(name, mimeType);
  if (video) {
    if (videoType(name, undefined)) return name;
    const ext = ownValue(VIDEO_EXTENSIONS, video);
    return ext ? `${name}.${ext}` : name;
  }
  const audio = audioType(name, mimeType);
  if (!audio || audioType(name, undefined)) return name;
  return `${name}.${audioExtension(audio)}`;
}

/** A codicon for a source's type. */
function iconFor(source: FileSource): string {
  if (source.kind === 'remote' || source.kind === 'link') return 'link-external';
  const { name, mimeType } = source;
  if (imageType(name, mimeType) || mimeType?.startsWith('image/')) return 'file-media';
  if (sourceVideo(source)) return 'device-camera-video';
  if (sourceAudio(source)) return 'music';
  if (isMarkdown(name, mimeType)) return 'markdown';
  if (mimeType === 'application/pdf' || /\.pdf$/i.test(name)) return 'file-pdf';
  if (CODE.test(name)) return 'file-code';
  if (/\.(zip|tar|gz|tgz|7z)$/i.test(name)) return 'file-zip';
  return 'file';
}

/** What a card needs from the host's file checks (synchronous; undefined while unknown). */
export interface FileFacts {
  /**
   * `fs.stat` of a local file: its size, `null` when it does not exist (only metadata is read). Not used for files
   * outside the session's folders until the user acted on them (`checked`, #209).
   */
  stat(absPath: string): { bytes: number } | null | undefined;
  /** Whether the user acted on a file outside the session's folders, so it may be checked (#209). */
  checked(absPath: string): boolean;
  /** Records that the user acted on a file outside the session's folders (#209), and re-renders. */
  markChecked(absPath: string): void;
  /**
   * The image key of a thumbnail of a local image file inside `roots` within `limitBytes`; with `mimeType`, the key of
   * a local file of that type (inline audio, #188).
   */
  thumbnail(
    absPath: string,
    roots: readonly string[],
    limitBytes: number,
    mimeType?: string,
  ): string | undefined;
  /**
   * The text of a local text file inside `roots` within `limitBytes`, at most `PREVIEW_TEXT_MAX_BYTES` of it
   * (`truncated` when there is more), for `send_file` previews (#241); undefined while unknown or when it is not
   * shown (refused, unreadable or binary).
   */
  text(
    absPath: string,
    roots: readonly string[],
    limitBytes: number,
  ): { text: string; truncated: boolean } | undefined;
}

/** Inputs to `fileCard` besides the block. */
export interface FileCardContext {
  /** The session's absolute roots, cwd first. */
  roots: readonly string[];
  /** Inline limit in bytes of base64 (thumbnails, inline text). */
  limitBytes: number;
  images?: ImageRegistry | undefined;
  facts?: FileFacts | undefined;
  /** A `send_file` card (#241): shows images, Markdown and text inline, large. */
  preview?: boolean | undefined;
  /** The budget preview texts are taken from (#241 review); without it, texts are not limited. */
  budget?: PreviewBudget | undefined;
  /**
   * A remote window (SSH, WSL, container, #189 review): files live on the remote host, where the system's default
   * app cannot open them, so no card offers Open in Default App.
   */
  remote?: boolean | undefined;
}

/** The detail line of a local path: relative to the first root it is in, else absolute. */
function pathDetail(file: string, roots: readonly string[]): string {
  for (const root of roots) {
    if (!isWithinRoots(file, [root])) continue;
    const rel = path.relative(root, file);
    return rel || file;
  }
  return file;
}

/** Content hashes of embedded blocks that carry their ACP block (images, image blobs), so a re-render does not rehash. */
const embeddedHashes = new WeakMap<object, string>();

/** A short hash of embedded content and its type (#210); the same for content that was not kept. */
function embeddedHash(source: Extract<FileSource, { kind: 'embedded' }>): string {
  const cached = source.block && embeddedHashes.get(source.block);
  if (cached) return cached;
  const content =
    source.text !== undefined
      ? `t:${source.text}`
      : source.data !== undefined
        ? `d:${source.data}`
        : '-';
  const hash = createHash('sha256')
    .update(`${source.mimeType ?? ''}\0${content}`)
    .digest('hex')
    .slice(0, 16);
  if (source.block) embeddedHashes.set(source.block, hash);
  return hash;
}

/**
 * What a card shows of its source (#210): its kind and the path of a local file, the URI of a link, or the name and a
 * content hash of embedded content. The webview sends it back with an action, so the host can refuse one whose card
 * now resolves to something else (another file, or other content under the same name).
 */
export function fileSourceRef(source: FileSource): string {
  switch (source.kind) {
    case 'file':
      return `file:${source.path}`;
    case 'remote':
    case 'link':
      return `${source.kind}:${source.uri}`;
    case 'embedded':
      return `embedded:${embeddedHash(source)}:${source.name}`;
  }
}

/** The card for a file block (#187); `index` is its position among its item's cards. */
export function fileCard(ctx: FileCardContext, source: FileSource, index: number): FileCardView {
  // Video (#189) and audio (#188): the type shows on the card also when only the extension tells it; types VS
  // Code's previews do not play (`.mov`, `.m4a`, …) also open in the system's player (Open in Default App).
  const video = sourceVideo(source);
  const audio = video ? undefined : sourceAudio(source);
  const mimeType = source.mimeType ?? video ?? audio;
  const appPath = defaultAppPath(source);
  const defaultApp =
    (video ?? audio) !== undefined &&
    !ctx.remote &&
    appPath !== undefined &&
    opensInDefaultApp(appPath);
  // Audio the chat plays inline (#188), within the same limits as thumbnails.
  const playable = audio === undefined ? undefined : playableAudio(source, audio);
  const base = {
    index,
    ref: fileSourceRef(source),
    name: source.name,
    source: source.kind,
    icon: iconFor(source),
    ...(mimeType ? { mimeType } : {}),
    ...(defaultApp ? { defaultApp: true } : {}),
  };
  const markdown =
    source.kind !== 'remote' && source.kind !== 'link' && isMarkdown(source.name, source.mimeType);
  switch (source.kind) {
    case 'remote':
    case 'link':
      return {
        ...base,
        detail: source.uri,
        ...(source.bytes === undefined ? {} : { bytes: source.bytes }),
      };
    case 'file': {
      const outside = !isWithinRoots(source.path, ctx.roots);
      // Outside the session's folders nothing is looked at until the user acts on the card (#209): the path could
      // be a network mount (`/net/<host>/…`, a mapped drive) that a stat would connect to.
      const stat =
        outside && !ctx.facts?.checked(source.path) ? undefined : ctx.facts?.stat(source.path);
      const bytes = stat?.bytes ?? source.bytes;
      const type = imageType(source.name, source.mimeType);
      const preview = ctx.preview ? previewKind(source.name, source.mimeType) : undefined;
      const textual = preview === 'markdown' || preview === 'text' || preview === 'html';
      // Never read a file that usually holds secrets (#188 review): an agent may label `.env` as audio.
      const secret = isSecretFile(source.path) || isSecretFile(source.name);
      // Flagged only when inline content is what the limit withholds (#211): an image (or, on a `send_file` card, a
      // text file, #241) inside the folders that is not known to be gone. Other files are never shown inline, and
      // neither is a secret at any size (#278 review).
      const tooLarge =
        (type !== undefined || playable !== undefined || textual) &&
        !secret &&
        !outside &&
        stat !== null &&
        bytes !== undefined &&
        base64Length(bytes) > ctx.limitBytes;
      // Thumbnails and previews only for files inside the session's folders, within the limit (#187, #241).
      const key =
        type && stat && !outside && !tooLarge
          ? ctx.facts?.thumbnail(source.path, ctx.roots, ctx.limitBytes)
          : undefined;
      const image: ImageView | undefined = type
        ? { mimeType: type, ...(key ? { key } : {}), ...(bytes === undefined ? {} : { bytes }) }
        : undefined;
      const audioKey =
        playable && stat && !outside && !tooLarge && !secret
          ? ctx.facts?.thumbnail(source.path, ctx.roots, ctx.limitBytes, playable)
          : undefined;
      // Taken from the budget before reading: by the size (UTF-8 text has at most as many characters as bytes).
      const wanted = textual && stat && !outside && !tooLarge;
      const allowed =
        wanted && (ctx.budget?.take(Math.min(stat.bytes, PREVIEW_TEXT_MAX_BYTES)) ?? true);
      const content = allowed ? ctx.facts?.text(source.path, ctx.roots, ctx.limitBytes) : undefined;
      const htmlImages =
        preview === 'html' && content ? localHtmlImages(ctx, source.path, content.text) : undefined;
      return {
        ...base,
        detail: pathDetail(source.path, ctx.roots),
        ...(bytes === undefined ? {} : { bytes }),
        ...(markdown ? { markdown: true } : {}),
        ...(outside ? { outside: true } : {}),
        ...(stat === null ? { missing: true } : {}),
        ...(tooLarge ? { tooLarge: true } : {}),
        ...(image && stat && !outside && !tooLarge ? { image } : {}),
        ...(playable && stat && !outside && !tooLarge && !secret
          ? { audio: mediaView(playable, audioKey, bytes) }
          : {}),
        ...(preview ? { preview } : {}),
        ...(content ? { text: content.text } : {}),
        ...(content?.truncated ? { truncated: true } : {}),
        ...(wanted && !allowed ? { previewOmitted: true } : {}),
        ...(htmlImages ? { htmlImages } : {}),
      };
    }
    case 'embedded': {
      const { bytes, data, text } = source;
      const preview = ctx.preview ? previewKind(source.name, source.mimeType) : undefined;
      const unavailable = data === undefined && text === undefined;
      const type = imageType(source.name, source.mimeType);
      // Flagged only for what would be shown inline (#211): image or audio data, or text that is not an image.
      // By the content it carries (#188 review): a text resource named `notes.mp3` is limited as text.
      const tooLarge =
        data !== undefined
          ? (type !== undefined || playable !== undefined) && data.length > ctx.limitBytes
          : text !== undefined && base64Length(Buffer.byteLength(text)) > ctx.limitBytes;
      // Audio blocks are keyed as they are; a blob resource gets its own block (#188), under the type it plays as.
      const audioKey =
        playable && data && !tooLarge
          ? ctx.images?.key(typedBlock(source, 'audio', playable, data))
          : undefined;
      let image: ImageView | undefined;
      if (type) {
        // Image blocks are keyed as they are (#59); a blob resource that is an image gets its own block.
        const key =
          data && !tooLarge ? ctx.images?.key(typedBlock(source, 'image', type, data)) : undefined;
        image = {
          mimeType: type,
          ...(key ? { key } : {}),
          ...(bytes === undefined ? {} : { bytes }),
        };
      }
      return {
        ...base,
        ...(source.uri ? { detail: source.uri } : {}),
        ...(bytes === undefined ? {} : { bytes }),
        ...(markdown ? { markdown: true } : {}),
        ...(unavailable ? { unavailable: true } : {}),
        ...(tooLarge ? { tooLarge: true } : {}),
        ...(image ? { image } : {}),
        ...(playable && !tooLarge && data !== undefined
          ? { audio: mediaView(playable, audioKey, bytes) }
          : {}),
        ...(preview ? { preview } : {}),
        ...(text !== undefined && !tooLarge && !type
          ? preview && ctx.budget && !ctx.budget.take(text.length)
            ? { previewOmitted: true }
            : { text }
          : {}),
      };
    }
  }
}

/**
 * Media blocks under the type they are shown as (#188), one per source block, so a re-render does not rehash and the
 * image registry's weak reference stays alive as long as the source block does (#188 review).
 */
const typedBlocks = new WeakMap<object, Record<string, unknown>>();

/**
 * The block whose data an embedded image or audio card shows: its own block when it has that type, else one held by
 * it. Every embedded source with data has a block (ACP image and audio blocks, blob resources).
 */
function typedBlock(
  source: Extract<FileSource, { kind: 'embedded' }>,
  kind: 'image' | 'audio',
  mimeType: string,
  data: string,
): Record<string, unknown> {
  const own = source.block;
  if (own?.['mimeType'] === mimeType && own['data'] === data) return own;
  if (!own) return { type: kind, mimeType, data };
  let block = typedBlocks.get(own);
  if (block?.['type'] !== kind || block['mimeType'] !== mimeType || block['data'] !== data)
    typedBlocks.set(own, (block = { type: kind, mimeType, data }));
  return block;
}

/** An inline media view (#188): its type, the key of its data when there is some, and its size. */
function mediaView(
  mimeType: string,
  key: string | undefined,
  bytes: number | undefined,
): ImageView {
  return { mimeType, ...(key ? { key } : {}), ...(bytes === undefined ? {} : { bytes }) };
}

/** The most local images one HTML preview shows (#243); later ones show as missing. */
export const HTML_PREVIEW_MAX_IMAGES = 16;

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

/** Decodes the character references an attribute value may hold, as the browser does when it parses it. */
function decodeAttribute(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code =
        ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** An HTML tag's attributes: quoted values may hold `>`, `<!--` or `src=` (#243 review). */
const TAG_ATTRIBUTES = String.raw`(?:[^>"']|"[^"]*"|'[^']*')*`;

/**
 * An HTML text's comments, elements whose content the preview never shows (`<template>`, `<script>`, `<noscript>`,
 * `<style>`, `<textarea>`, `<title>`; an unclosed one runs to the end, as the browser parses it) and other tags, in
 * order, so a scan reads each tag whole (#243 review).
 */
const HTML_TOKEN = new RegExp(
  String.raw`<!--[\s\S]*?(?:-->|$)` +
    String.raw`|<(template|script|noscript|style|textarea|title)(?=[\s/>])${TAG_ATTRIBUTES}>?[\s\S]*?(?:<\/\1\s*>|$)` +
    String.raw`|<(img)(?=[\s/>])(${TAG_ATTRIBUTES})>?` +
    String.raw`|<[a-z][^\s/>]*${TAG_ATTRIBUTES}>?`,
  'gi',
);

/** One HTML attribute: its name and its value, quoted or not. */
const HTML_ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

/** The raw `src` value of an `<img>` tag's attributes (the first one, as the browser keeps it). */
function srcAttribute(attributes: string): string | undefined {
  for (const m of attributes.matchAll(HTML_ATTRIBUTE)) {
    if (m[1]?.toLowerCase() === 'src') return m[2] ?? m[3] ?? m[4] ?? '';
  }
  return undefined;
}

/**
 * The `src` values of an HTML text's shown `<img>` elements that name a relative local file, decoded and trimmed
 * as the webview reads them (DOMPurify trims attribute values; the webview trims too), in order and without repeats.
 * URLs with a scheme (`http:`, `data:`, `file:`, …), protocol relative (`//host`) and root-relative (`/x`) ones are
 * left out: the preview never loads them (#243).
 */
export function htmlImageSources(html: string): string[] {
  const found = new Set<string>();
  for (const m of html.matchAll(HTML_TOKEN)) {
    if (m[2] === undefined) continue;
    const raw = srcAttribute(m[3] ?? '');
    if (raw === undefined) continue;
    const src = decodeAttribute(raw).trim();
    if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('/') || src.startsWith('\\'))
      continue;
    found.add(src);
  }
  return [...found];
}

/** The local file a relative image `src` names, next to the HTML file; undefined when it cannot be decoded. */
function imagePath(htmlFile: string, src: string): string | undefined {
  const bare = src.replace(/[?#].*$/, '');
  try {
    return path.resolve(path.dirname(htmlFile), decodeURIComponent(bare));
  } catch {
    return undefined;
  }
}

/**
 * The most local image paths one HTML preview looks at (#243 review), missing ones included: a page with many
 * references cannot stat past this, nor overflow the stat cache (whose clearing would render again, endlessly).
 */
export const HTML_PREVIEW_MAX_LOOKUPS = 64;

/**
 * The images an HTML preview shows (#243): its relative `<img>` sources that are image files inside the session's
 * folders, within the limit, by `src` → image key. Each takes a place (of `HTML_PREVIEW_MAX_IMAGES`) while its size
 * is unknown or once it fits the preview budget, before anything is read (#243 review); one that does not fit shows
 * as missing without taking from the budget, so later previews keep theirs. Undefined when there are none.
 */
function localHtmlImages(
  ctx: FileCardContext,
  htmlFile: string,
  html: string,
): Record<string, string> | undefined {
  const images: Record<string, string> = {};
  let places = 0;
  let lookups = 0;
  for (const src of htmlImageSources(html)) {
    if (places >= HTML_PREVIEW_MAX_IMAGES || lookups >= HTML_PREVIEW_MAX_LOOKUPS) break;
    const file = imagePath(htmlFile, src);
    if (!file || !imageMimeForName(file) || !isWithinRoots(file, ctx.roots)) continue;
    lookups++;
    const stat = ctx.facts?.stat(file);
    if (stat === null || (stat && base64Length(stat.bytes) > ctx.limitBytes)) continue;
    if (stat && ctx.budget && !ctx.budget.tryTake(base64Length(stat.bytes))) continue;
    places++;
    // Read only once known to fit; until then the image shows as missing.
    const key = stat && ctx.facts?.thumbnail(file, ctx.roots, ctx.limitBytes);
    if (key) images[src] = key;
  }
  return Object.keys(images).length ? images : undefined;
}

/** Stat results are re-checked after this long, missing files sooner. */
const FOUND_TTL_MS = 30_000;
const MISSING_TTL_MS = 3_000;
const MAX_STATS = 2_000;
/**
 * Thumbnails held (their data is kept alive here; the image registry holds blocks weakly). Above this many, the least
 * recently used ones go, but never one a render used in the last `THUMBNAIL_IN_USE_MS`: what the chats show stays.
 */
const MAX_THUMBNAILS = 64;
const THUMBNAIL_IN_USE_MS = 10_000;
/**
 * Preview texts held (#241): least recently used ones above `MAX_TEXTS` go first unless a render used them lately;
 * above `MAX_TEXT_CHARS` in all (#241 review) they go whatever their use, so the cache stays bounded. The chat budget
 * (`PREVIEW_CHAT_MAX_CHARS`) keeps what one chat shows well below that.
 */
const MAX_TEXTS = 16;
const MAX_TEXT_CHARS = 8 * 1024 * 1024;

/**
 * The host's `FileFacts`: `fs.stat` and thumbnail reads behind synchronous lookups. A lookup answers from the cache
 * and starts a check when the entry is missing or stale; `onChange` fires when a check changes what a render shows.
 */
export class FileFactsCache implements FileFacts {
  private readonly stats = new Map<
    string,
    { value: { bytes: number; mtime: number } | null; at: number }
  >();
  private readonly statPending = new Set<string>();
  /**
   * Thumbnails by file, modification time, session folders and limit (a refusal for one session or limit says
   * nothing about another), in least recently used order: the block (strong reference), its key ('' when it was
   * refused or could not be read) and when a render last asked for it.
   */
  private readonly thumbs = new Map<
    string,
    { block?: Record<string, unknown>; key: string; used: number }
  >();
  private readonly thumbPending = new Set<string>();
  /** Preview texts (#241), keyed like thumbnails: the text, or none when it is not shown. */
  private readonly texts = new Map<
    string,
    { value?: { text: string; truncated: boolean }; used: number }
  >();
  private readonly textPending = new Set<string>();
  /** Characters of the texts held. */
  private textChars = 0;
  /** Texts evicted while in use (#241 review): reading one again does not re-render. */
  private readonly forcedOut = new Set<string>();
  /** Files outside the session's folders the user acted on (#209); only these are stat-ed there. */
  private readonly checkedPaths = new Set<string>();
  /** The keys of thumbnails that left the cache, so reading one again does not re-render for nothing. */
  private readonly evictedKeys = new Map<string, string>();

  constructor(
    private readonly onChange: () => void,
    private readonly images: ImageRegistry | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  checked(absPath: string): boolean {
    return this.checkedPaths.has(absPath);
  }

  markChecked(absPath: string): void {
    if (this.checkedPaths.has(absPath)) return;
    if (this.checkedPaths.size >= MAX_STATS) this.checkedPaths.clear();
    this.checkedPaths.add(absPath);
    this.onChange();
  }

  stat(absPath: string): { bytes: number } | null | undefined {
    const entry = this.stats.get(absPath);
    const ttl = entry?.value ? FOUND_TTL_MS : MISSING_TTL_MS;
    if ((!entry || this.now() - entry.at >= ttl) && !this.statPending.has(absPath)) {
      this.statPending.add(absPath);
      void fs
        .stat(absPath)
        .then(
          (s) => (s.isFile() ? { bytes: s.size, mtime: s.mtimeMs } : null),
          () => null,
        )
        .then((value) => {
          this.statPending.delete(absPath);
          const before = this.stats.get(absPath);
          const changed =
            !before || before.value?.bytes !== value?.bytes || before.value?.mtime !== value?.mtime;
          if (this.stats.size >= MAX_STATS) this.stats.clear();
          this.stats.set(absPath, { value, at: this.now() });
          if (changed) this.onChange();
        });
    }
    return entry ? (entry.value ? { bytes: entry.value.bytes } : null) : undefined;
  }

  thumbnail(
    absPath: string,
    roots: readonly string[],
    limitBytes: number,
    mimeType?: string,
  ): string | undefined {
    const stat = this.stats.get(absPath)?.value;
    const type = mimeType ?? imageMimeForName(absPath);
    if (!stat || !type || base64Length(stat.bytes) > limitBytes || !this.images) return undefined;
    // The size too (#188 review): a file replaced with its modification time kept has a new size.
    const id = [absPath, type, stat.mtime, stat.bytes, limitBytes, ...roots].join('\0');
    const cached = this.thumbs.get(id);
    if (cached) {
      // Most recently used last.
      this.thumbs.delete(id);
      this.thumbs.set(id, { ...cached, used: this.now() });
      // Registered again: the registry may point the key at a block that is gone (#188 review).
      if (cached.block) this.images.register(cached.block);
      return cached.key || undefined;
    }
    // A thumbnail that left this cache whose data the registry still has: shown now (the render must not miss it,
    // and its read below would not re-render; #188 review), and read again to be cached.
    const evicted = this.evictedKeys.get(id);
    const shown = evicted && this.images.get(evicted) ? evicted : undefined;
    if (!this.thumbPending.has(id)) {
      this.thumbPending.add(id);
      void readThumbnail(absPath, roots, stat.bytes, limitBytes).then((data) => {
        this.thumbPending.delete(id);
        const block = data
          ? { type: type.startsWith('audio/') ? 'audio' : 'image', mimeType: type, data }
          : undefined;
        const added = block && this.images?.register(block);
        const key = added ? added.key : '';
        // A render is needed for a new thumbnail, not for one read again after it left the cache with the same
        // key, unless its data was gone from the image registry meanwhile (#187: no endless re-render).
        const known = this.evictedKeys.get(id) === key && !added?.fresh;
        this.evictedKeys.delete(id);
        this.thumbs.set(id, { ...(block ? { block } : {}), key, used: this.now() });
        this.evictThumbnails();
        if (key && !known) this.onChange();
      });
    }
    return shown;
  }

  text(
    absPath: string,
    roots: readonly string[],
    limitBytes: number,
  ): { text: string; truncated: boolean } | undefined {
    const stat = this.stats.get(absPath)?.value;
    if (!stat || base64Length(stat.bytes) > limitBytes) return undefined;
    // The size too: a file replaced with its modification time kept has a new size (the stat cache sees it).
    const id = [absPath, stat.mtime, stat.bytes, limitBytes, ...roots].join('\0');
    const cached = this.texts.get(id);
    if (cached) {
      this.texts.delete(id);
      this.texts.set(id, { ...cached, used: this.now() });
      return cached.value;
    }
    if (!this.textPending.has(id)) {
      this.textPending.add(id);
      void readPreviewText(absPath, roots, stat.bytes, limitBytes).then((value) => {
        this.textPending.delete(id);
        this.texts.set(id, { ...(value ? { value } : {}), used: this.now() });
        this.textChars += value?.text.length ?? 0;
        this.evictTexts();
        // A text evicted while in use (the cache was full) is not shown again by this re-render: no endless
        // re-render when more is in use than the cache holds.
        const forced = this.forcedOut.has(id);
        this.forcedOut.delete(id);
        if (value && !forced) this.onChange();
      });
    }
    return undefined;
  }

  /**
   * Drops least recently used texts: above `MAX_TEXTS` only those not rendered lately, above `MAX_TEXT_CHARS` (or
   * `MAX_STATS` entries) any, remembering those so reading them again does not re-render.
   */
  private evictTexts(): void {
    const now = this.now();
    const drop = (id: string, entry: { value?: { text: string } }) => {
      this.texts.delete(id);
      this.textChars -= entry.value?.text.length ?? 0;
    };
    for (const [id, entry] of this.texts) {
      if (this.texts.size <= MAX_TEXTS) break;
      if (now - entry.used >= THUMBNAIL_IN_USE_MS) drop(id, entry);
    }
    for (const [id, entry] of this.texts) {
      if (this.textChars <= MAX_TEXT_CHARS && this.texts.size <= MAX_STATS) break;
      drop(id, entry);
      if (now - entry.used < THUMBNAIL_IN_USE_MS) {
        if (this.forcedOut.size >= MAX_STATS) this.forcedOut.clear();
        this.forcedOut.add(id);
      }
    }
  }

  /** Drops least recently used thumbnails above `MAX_THUMBNAILS`, keeping those in use. */
  private evictThumbnails(): void {
    const now = this.now();
    for (const [id, entry] of this.thumbs) {
      if (this.thumbs.size <= MAX_THUMBNAILS) return;
      if (now - entry.used < THUMBNAIL_IN_USE_MS) continue;
      this.thumbs.delete(id);
      if (this.evictedKeys.size >= MAX_STATS) this.evictedKeys.clear();
      this.evictedKeys.set(id, entry.key);
    }
  }
}

/**
 * The start of a local text file (#241), when it is inside the roots (symlinks resolved), not a secret by its
 * resolved name, and within the limit: at most `PREVIEW_TEXT_MAX_BYTES`, decoded as UTF-8 without a split character
 * at the cut. Undefined for binary content (a NUL byte) or when it cannot be read.
 */
async function readPreviewText(
  absPath: string,
  roots: readonly string[],
  bytes: number,
  limitBytes: number,
): Promise<{ text: string; truncated: boolean } | undefined> {
  try {
    if (base64Length(bytes) > limitBytes || !(await isAllowedPath(absPath, roots)))
      return undefined;
    // The file itself, symlinks resolved (#241 review): `notes.txt` linking to `.env` is a secret too. The resolved
    // path (inside the resolved roots, checked above) is the one opened, so the name checked is the file read.
    const real = await fs.realpath(absPath);
    if (isSecretFile(real)) return undefined;
    const handle = await fs.open(real, 'r');
    try {
      const shown = Math.min(bytes, PREVIEW_TEXT_MAX_BYTES);
      const buffer = Buffer.alloc(shown + 1);
      // One read may return less than asked before the end of the file: read until full or at the end.
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const r = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (r.bytesRead === 0) break;
        bytesRead += r.bytesRead;
      }
      // More than the stat said (the file grew since) or than a preview shows: only the start, cut cleanly.
      const truncated = bytesRead > shown;
      const data = buffer.subarray(0, Math.min(bytesRead, shown));
      if (data.includes(0)) return undefined;
      // `stream` holds back an incomplete character at the end instead of decoding it as U+FFFD.
      const text = new TextDecoder('utf-8').decode(data, { stream: truncated });
      return { text: text.replace(/^\uFEFF/, ''), truncated };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/** A local image's data as base64, when it is inside the roots (symlinks resolved) and within the limit. */
async function readThumbnail(
  absPath: string,
  roots: readonly string[],
  bytes: number,
  limitBytes: number,
): Promise<string | undefined> {
  try {
    if (
      base64Length(bytes) > limitBytes ||
      isSecretFile(absPath) ||
      !(await isAllowedPath(absPath, roots))
    )
      return undefined;
    // The file itself, symlinks resolved (#188 review, as #241's previews): `clip.mp3` linking to `.env` is a secret
    // too. The resolved path, checked inside the resolved roots, is the one read.
    const real = await fs.realpath(absPath);
    const realRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
    if (isSecretFile(real) || !isWithinRoots(real, realRoots)) return undefined;
    const data = await fs.readFile(real);
    return base64Length(data.length) > limitBytes ? undefined : data.toString('base64');
  } catch {
    return undefined;
  }
}
