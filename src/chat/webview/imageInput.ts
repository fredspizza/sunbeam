/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Pasted and dropped images (#59): decoded in the webview, downscaled when wider or taller than `MAX_IMAGE_SIDE`,
 * and re-encoded (as JPEG as a last resort) when their base64 is still over `MAX_IMAGE_BASE64`.
 */
import {
  extensionForMime,
  fitsImageLimit,
  IMAGE_TYPES_NOTICE,
  imageMimeForName,
  imageTooLargeNotice,
  isImageMime,
  scaledSize,
} from './images';

export interface PreparedImage {
  name: string;
  mimeType: string;
  /** Base64, without the `data:` prefix. */
  data: string;
}

/** A Blob's contents as base64. */
function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === 'string' ? reader.result : '';
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('read failed'));
    };
    reader.readAsDataURL(blob);
  });
}

/** Base64 data (from the host) as a Blob. */
export function fromBase64(data: string, mimeType: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

function encode(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(resolve, type, quality);
  });
}

function renamed(name: string, mimeType: string): string {
  const dot = name.lastIndexOf('.');
  return `${dot > 0 ? name.slice(0, dot) : name}.${extensionForMime(mimeType)}`;
}

/** The image ready to attach, or why it cannot be. */
export async function prepareImage(blob: Blob, name: string): Promise<PreparedImage | string> {
  const mimeType = (blob.type || imageMimeForName(name) || '').toLowerCase();
  if (!isImageMime(mimeType)) return IMAGE_TYPES_NOTICE;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return `${name} could not be read as an image.`;
  }
  try {
    const size = scaledSize(bitmap.width, bitmap.height);
    const fits = size.width === bitmap.width && size.height === bitmap.height;
    // Small enough already: sent unchanged (GIFs keep their animation).
    if (fits && fitsImageLimit(blob.size)) return { name, mimeType, data: await toBase64(blob) };
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) return `${name} could not be resized.`;
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    // GIFs become PNGs (a canvas cannot write GIF); others keep their type, then JPEG if still too large.
    const first = mimeType === 'image/gif' ? 'image/png' : mimeType;
    let smallest = Infinity;
    for (const [type, quality] of [
      [first, 0.92],
      ['image/jpeg', 0.85],
    ] as const) {
      const out = await encode(canvas, type, quality);
      if (out) smallest = Math.min(smallest, out.size);
      if (out && fitsImageLimit(out.size))
        return {
          name: renamed(name, out.type || type),
          mimeType: out.type || type,
          data: await toBase64(out),
        };
    }
    return imageTooLargeNotice(name, Number.isFinite(smallest) ? smallest : blob.size, true);
  } finally {
    bitmap.close();
  }
}

/** Image files among dropped or pasted files. */
export function imageFiles(files: Iterable<File>): File[] {
  return [...files].filter((f) => isImageMime(f.type || imageMimeForName(f.name) || ''));
}

/**
 * The images on the system clipboard (#145, Shift+Cmd/Ctrl+V), read with the async Clipboard API: VS Code's
 * webview keeps that shortcut from firing a `paste` event. One image per clipboard item, in its first image type.
 */
export async function clipboardImages(): Promise<{ blob: Blob; name: string }[]> {
  const images: { blob: Blob; name: string }[] = [];
  for (const item of await navigator.clipboard.read()) {
    const type = item.types.find((t) => isImageMime(t));
    if (type)
      images.push({ blob: await item.getType(type), name: `image.${extensionForMime(type)}` });
  }
  return images;
}

/** URIs in a drag from VS Code (Explorer, editor tabs): `application/vnd.code.uri-list` or `text/uri-list`. */
export function droppedUris(data: DataTransfer): string[] {
  const code = data.getData('application/vnd.code.uri-list');
  if (code) {
    try {
      const parsed: unknown = JSON.parse(code);
      if (Array.isArray(parsed)) return parsed.filter((u): u is string => typeof u === 'string');
    } catch {
      // Not JSON: newline-separated like text/uri-list.
    }
  }
  return (code || data.getData('text/uri-list'))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}
