/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Image attachment limits and helpers (#59), shared by the chat webview and the extension host (pure, no DOM).
 */

/** Image types accepted as attachments and rendered inline (no SVG: it can carry scripts and links). */
const IMAGE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/**
 * Largest image sent to the agent, after downscaling, measured as base64 like the API measures it: Amazon Bedrock's
 * per-image limit (the Claude API allows 10 MB), so an image fits whichever backend the agent uses.
 */
export const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
/** The limit in words: about 3.75 MB of image data. */
const IMAGE_LIMIT_TEXT = '5 MB once base64-encoded, about 3.75 MB of image data';
/** Images wider or taller than this are downscaled before they are attached. */
const MAX_IMAGE_SIDE = 2000;
/** Images attached to one prompt at most. */
export const MAX_IMAGES = 10;
/** Image files read from disk (Explorer drops) larger than this are refused before reading. */
export const MAX_IMAGE_FILE_BYTES = 40 * 1024 * 1024;

export const NO_IMAGES_NOTICE = 'This agent does not accept images.';
export const IMAGE_TYPES_NOTICE = 'Only PNG, JPEG, GIF and WebP images can be attached.';
export const TOO_MANY_IMAGES_NOTICE = `A prompt can carry at most ${MAX_IMAGES} images.`;
export const NO_CLIPBOARD_IMAGE_NOTICE = 'The clipboard holds no image.';

/**
 * Whether a paste carries text (#145): then it pastes the text only, even with images on the clipboard too (Office
 * apps and Finder put both). `isImagePasteKey` attaches the images instead. Only non-empty `text/plain` counts:
 * the composer's textarea inserts nothing else, and a browser's Copy Image puts the image with `text/html` alone
 * (#145 review).
 */
export function clipboardHasText(data: Pick<DataTransfer, 'getData'>): boolean {
  return data.getData('text/plain').trim() !== '';
}

/** Shift+Cmd+V (macOS) or Shift+Ctrl+V (elsewhere): paste the clipboard's images, not its text (#145). */
export function isImagePasteKey(
  e: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  mac: boolean,
): boolean {
  return (
    e.key.toLowerCase() === 'v' &&
    e.shiftKey &&
    !e.altKey &&
    (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
  );
}

/** The base64 length of `bytes` bytes of data (with padding). */
export function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** Whether `bytes` bytes of image data fit `MAX_IMAGE_BASE64` once base64-encoded. */
export function fitsImageLimit(bytes: number): boolean {
  return base64Length(bytes) <= MAX_IMAGE_BASE64;
}

/** Why an image of `bytes` bytes is refused (`after` adds "even after resizing"). */
export function imageTooLargeNotice(name: string, bytes: number, after = false): string {
  return `${name} is too large${after ? ', even after resizing' : ''} (${formatBytes(bytes)}; the limit is ${IMAGE_LIMIT_TEXT}).`;
}

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export function isImageMime(mimeType: string): boolean {
  return IMAGE_MIME_TYPES.includes(mimeType.toLowerCase());
}

/**
 * A table's own value for a key (#188 review): file extensions and MIME types come from agents, and a plain lookup
 * of `constructor` or `__proto__` would return `Object.prototype` members.
 */
export function ownValue(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** The image type of a file name or path by its extension, if it is an accepted image. */
export function imageMimeForName(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? undefined : ownValue(EXTENSION_TYPES, name.slice(dot + 1).toLowerCase());
}

/** The file extension for an image type (`png` for unknown types). */
export function extensionForMime(mimeType: string): string {
  return mimeType === 'image/jpeg' ? 'jpg' : (mimeType.split('/')[1] ?? 'png');
}

/** Size fitting `max` on both sides, keeping the aspect ratio; unchanged when it already fits. */
export function scaledSize(
  width: number,
  height: number,
  max = MAX_IMAGE_SIDE,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= max) return { width, height };
  const f = max / longest;
  return { width: Math.max(1, Math.round(width * f)), height: Math.max(1, Math.round(height * f)) };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function isBase64(data: string): boolean {
  return data.length % 4 === 0 && BASE64.test(data);
}

/** A `data:` URI for an accepted image type with well-formed base64 data; undefined otherwise. */
export function imageDataUri(mimeType: string, data: string): string | undefined {
  return isImageMime(mimeType) && data !== '' && isBase64(data)
    ? `data:${mimeType.toLowerCase()};base64,${data}`
    : undefined;
}

/**
 * Audio types the chat plays inline (#188), with the extension a file of that type gets. Aliases agents send map to
 * the same extension. Only these become `data:` URIs: the type is written into the URI.
 */
export const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/x-aac': 'aac',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

/** Whether the chat plays an audio type inline (#188); MIME parameters are not accepted here. */
export function isAudioMime(mimeType: string): boolean {
  return Object.hasOwn(AUDIO_EXTENSIONS, mimeType.toLowerCase());
}

/** A `data:` URI for an inline audio type (#188) with well-formed base64 data; undefined otherwise. */
export function audioDataUri(mimeType: string, data: string): string | undefined {
  return isAudioMime(mimeType) && data !== '' && isBase64(data)
    ? `data:${mimeType.toLowerCase()};base64,${data}`
    : undefined;
}

/** `1.2 MB`, `340 KB`. */
export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
