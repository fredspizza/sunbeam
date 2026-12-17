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
  // Tool call content wraps content blocks: `{ type: 'content', content: { type: 'image', … } }`.
  if (block['type'] === 'content' && isRecord(block['content'])) {
    const inner = stripImage(block['content']);
    return inner === block['content'] ? block : { ...block, content: inner };
  }
  return block;
}

/** Content blocks with image and audio data dropped (for the transcript cache). Returns the same array when nothing changed. */
export function withoutImageData<T extends unknown[] | undefined>(blocks: T): T {
  if (!blocks) return blocks;
  const out = blocks.map(stripImage);
  return (out.some((b, i) => b !== blocks[i]) ? out : blocks) as T;
}
