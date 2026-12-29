/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Image content blocks in the transcript (#59). Image data is kept in memory for the live chat, but the transcript
 * cache stores only the MIME type, URI and size, so a reloaded chat shows a placeholder instead of the image.
 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Bytes a base64 string decodes to. */
export function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/**
 * An ACP `image` or `audio` (#188) block without its data: `bytes` records how large it was. Other values are returned
 * as is.
 */
function stripImage(block: unknown): unknown {
  if (!isRecord(block)) return block;
  if (
    (block['type'] === 'image' || block['type'] === 'audio') &&
    typeof block['data'] === 'string'
  ) {
    const { data, ...rest } = block;
    return { ...rest, bytes: base64Bytes(data) };
  }
  // Embedded media resources (#188 review): their blob goes too, as for image and audio blocks; `bytes` on the
  // resource records how large it was. Other blobs are kept.
  if (block['type'] === 'resource' && isRecord(block['resource'])) {
    const res = block['resource'];
    if (typeof res['blob'] !== 'string' || !isMediaResource(res, block['mimeType'])) return block;
    const { blob, ...rest } = res;
    return { ...block, resource: { ...rest, bytes: base64Bytes(blob) } };
  }
  // Tool call content wraps content blocks: `{ type: 'content', content: { type: 'image', … } }`.
  if (block['type'] === 'content' && isRecord(block['content'])) {
    const inner = stripImage(block['content']);
    return inner === block['content'] ? block : { ...block, content: inner };
  }
  return block;
}

/** Media file extensions (images, audio #188, video #189), for resources without a media MIME type. */
const MEDIA_NAME =
  /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|mp3|wav|ogg|oga|opus|m4a|aac|flac|mp4|webm|mov|m4v)$/i;

/** The last segment of a URI, decoded, as the file cards name it (`baseName` in `fileCards.ts`). */
function uriName(uri: string): string {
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

/**
 * An embedded resource holding an image, audio or video, by its MIME type or its name's extension, as the file cards
 * see it (#278 review): the resource's type, else the block's (`outerType`), trimmed; the URI's last segment decoded.
 */
function isMediaResource(res: Record<string, unknown>, outerType: unknown): boolean {
  // An empty type counts as none, as in `fileSource`.
  const raw =
    typeof res['mimeType'] === 'string' && res['mimeType']
      ? res['mimeType']
      : typeof outerType === 'string'
        ? outerType
        : '';
  const type = raw.trim().toLowerCase();
  if (/^(image|audio|video)\//.test(type)) return true;
  return typeof res['uri'] === 'string' && MEDIA_NAME.test(uriName(res['uri']));
}

/** Content blocks with image, audio and media resource data dropped (for the transcript cache). Returns the same array when nothing changed. */
export function withoutImageData<T extends unknown[] | undefined>(blocks: T): T {
  if (!blocks) return blocks;
  const out = blocks.map(stripImage);
  return (out.some((b, i) => b !== blocks[i]) ? out : blocks) as T;
}
