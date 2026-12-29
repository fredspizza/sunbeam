/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Image data for the chat webviews (#59). Chat items are compared as JSON on every update, so they carry only a
 * short key per image; each panel sends an image's data once (`images` message). Keys follow the image's content
 * (type and a hash of the data), so an agent re-sending the same image (a `tool_call_update` with the same content,
 * a v2 message upsert) keeps its key: the item's JSON does not change and the data is not sent again. The hash is
 * computed once per block object. Blocks are held weakly: images leave memory with their session.
 */
import { createHash } from 'node:crypto';
import { audioDataUri, imageDataUri } from './webview/images';

/** Dead references are swept after this many new keys. */
const SWEEP_EVERY = 64;

export class ImageRegistry {
  /** Block → key; '' for blocks that are not acceptable images (checked once, the data can be large). */
  private readonly keys = new WeakMap<object, string>();
  /**
   * Key → the live blocks with that content, held weakly. Every one is kept, not only the first: the data must stay
   * while any of them lives (a file card's cached copy can go while a chat item still shows the same image; #356).
   */
  private readonly blocks = new Map<string, WeakRef<Record<string, unknown>>[]>();
  private added = 0;

  /** The key of an image block with valid data of an accepted type; undefined otherwise. */
  key(block: Record<string, unknown>): string | undefined {
    return this.register(block)?.key;
  }

  /**
   * Like `key`, and whether the data is new: no live block had this content before (#187: a thumbnail read again
   * after it left its cache needs no re-render when its data is still here).
   */
  register(block: Record<string, unknown>): { key: string; fresh: boolean } | undefined {
    let key = this.keys.get(block);
    if (key === undefined) {
      key = contentKey(block);
      this.keys.set(block, key);
    }
    if (!key) return undefined;
    const live = this.live(key);
    const fresh = live.length === 0;
    if (!live.some((ref) => ref.deref() === block)) live.push(new WeakRef(block));
    this.blocks.set(key, live);
    if (fresh && ++this.added % SWEEP_EVERY === 0) this.sweep();
    return { key, fresh };
  }

  /** The image behind a key, while a block with its content is alive. */
  get(key: string): { mimeType: string; data: string } | undefined {
    const block = this.live(key)[0]?.deref();
    if (!block) {
      this.blocks.delete(key);
      return undefined;
    }
    return { mimeType: String(block['mimeType']).toLowerCase(), data: String(block['data']) };
  }

  /** The references of a key whose blocks are still alive (dead ones are dropped). */
  private live(key: string): WeakRef<Record<string, unknown>>[] {
    const refs = (this.blocks.get(key) ?? []).filter((ref) => ref.deref() !== undefined);
    if (refs.length > 0) this.blocks.set(key, refs);
    return refs;
  }

  private sweep(): void {
    for (const key of [...this.blocks.keys()])
      if (this.live(key).length === 0) this.blocks.delete(key);
  }
}

/**
 * `img-<type>-<hash>` for an acceptable image block, `aud-<type>-<hash>` for inline audio (#188: audio data takes the
 * same path to the webview); '' otherwise.
 */
function contentKey(block: Record<string, unknown>): string {
  const { data, mimeType } = block;
  if (typeof data !== 'string' || typeof mimeType !== 'string') return '';
  const image = imageDataUri(mimeType, data) !== undefined;
  if (!image && !audioDataUri(mimeType, data)) return '';
  const type = mimeType.toLowerCase().replace(/^(image|audio)\//, '');
  const hash = createHash('sha256').update(data).digest('base64url').slice(0, 22);
  return `${image ? 'img' : 'aud'}-${type}-${hash}`;
}

/**
 * What a panel sends with a snapshot or update (#59): the data for keys the changed items show that the webview
 * does not have yet, and the keys it holds that no item shows any more (so it can drop their data).
 */
export function imageSync(
  sent: ReadonlySet<string>,
  /** Keys every current item shows. */
  shown: readonly string[],
  /** Keys the items being sent show. */
  changed: readonly string[],
): { send: string[]; drop: string[] } {
  const all = new Set(shown);
  return {
    send: [...new Set(changed)].filter((k) => !sent.has(k)),
    drop: [...sent].filter((k) => !all.has(k)),
  };
}
