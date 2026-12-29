/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */
import type { Logger } from '../util/logger';
import type { KeyValueStore } from './persistence';
import type { PromptAttachment, QueuedPrompt, SessionLive } from './types';

/** workspaceState key for the prompts queued per session (#316). */
export const QUEUED_PROMPTS_KEY = 'sunbeam.queuedPrompts';

/**
 * A queued prompt as saved: no image data (too large; `droppedImages` names them), no turn scope (in memory only), no
 * title (the composer gets the text back without it, as after a cancel).
 */
export type SavedPrompt = Omit<QueuedPrompt, 'id' | 'turn' | 'title'>;

export const MAYBE_SENT_NOTICE =
  'A queued prompt may already have been sent before the window closed: check the chat before sending it again.';

/** Images named in a notice; the rest are counted. */
const NAMED_IMAGES = 3;

/** The composer's note for images a window reload left out of queued prompts, all of them counted. */
export function imagesNotSavedNotice(names: readonly string[]): string {
  const shown = names.slice(0, NAMED_IMAGES);
  const rest = names.length - shown.length;
  const list = rest > 0 ? [...shown, `${rest} more`] : shown;
  const joined =
    list.length === 1
      ? (list[0] ?? '')
      : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1] ?? ''}`;
  const one = names.length === 1;
  return `${joined} ${one ? 'was' : 'were'} not kept when the window closed: attach ${one ? 'it' : 'them'} again.`;
}

/** #316: what the composer says when it gets `prompt` back from a window that closed. */
export function restoreNotices(prompt: Omit<QueuedPrompt, 'id'>): string[] {
  return [
    ...(prompt.maybeSent ? [MAYBE_SENT_NOTICE] : []),
    ...(prompt.droppedImages?.length ? [imagesNotSavedNotice(prompt.droppedImages)] : []),
  ];
}

/**
 * #316: what a session's composer would get back if the window closed now, oldest first: the draft a chat panel took
 * but has not saved yet, the restored draft no panel took, the prompt being sent (it may have been sent) and the
 * queue.
 */
export function savedPrompts(node: SessionLive): SavedPrompt[] {
  const saved: SavedPrompt[] = [];
  if (node.handedDraft) saved.push(toSaved(node.handedDraft));
  if (node.restoredDraft) saved.push(toSaved(node.restoredDraft));
  if (node.sendingPrompt) saved.push(toSaved(node.sendingPrompt, true));
  for (const q of node.queuedPrompts) saved.push(toSaved(q));
  return saved;
}

function toSaved(prompt: QueuedPrompt, sending = false): SavedPrompt {
  const attachments: PromptAttachment[] = [];
  const droppedImages = [...(prompt.droppedImages ?? [])];
  for (const a of prompt.attachments) {
    if (a.image) droppedImages.push(a.name);
    else
      attachments.push({
        uri: a.uri,
        name: a.name,
        ...(a.text !== undefined ? { text: a.text } : {}),
      });
  }
  return {
    text: prompt.text,
    attachments,
    ...(droppedImages.length ? { droppedImages } : {}),
    ...(sending || prompt.maybeSent ? { maybeSent: true } : {}),
  };
}

/**
 * #316: queued prompts per top-level session in `workspaceState`, written at once on every change (no debounce: a
 * crash right after must not lose them). Removed with the session, not when the store unloads it.
 */
export class QueuePersistence {
  private saved: Map<string, SavedPrompt[]>;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly kv: KeyValueStore,
    private readonly logger?: Logger,
  ) {
    this.saved = parseSavedQueues(kv.get(QUEUED_PROMPTS_KEY));
  }

  /** The prompts a closed window left for session `id`. */
  get(id: string): SavedPrompt[] {
    return this.saved.get(id) ?? [];
  }

  /** Saves what session `node` would give back now (nothing: its entry goes). */
  save(node: SessionLive): void {
    const prompts = savedPrompts(node);
    const id = node.record.id;
    if (!prompts.length && !this.saved.has(id)) return;
    if (prompts.length) this.saved.set(id, prompts);
    else this.saved.delete(id);
    this.write();
  }

  /** The session is gone (deleted, forgotten, replaced), or no longer has a record. */
  remove(id: string): void {
    if (this.saved.delete(id)) this.write();
  }

  /** Drops entries of sessions without a record (removed by an older version or another window). */
  prune(keep: (id: string) => boolean): void {
    let changed = false;
    for (const id of [...this.saved.keys()]) {
      if (keep(id)) continue;
      this.saved.delete(id);
      changed = true;
    }
    if (changed) this.write();
  }

  /** Settles once the writes started so far are stored, or failed (logged, never thrown). */
  flush(): Promise<void> {
    return this.writing;
  }

  private write(): void {
    const snapshot = Object.fromEntries(this.saved);
    this.writing = this.writing.then(async () => {
      try {
        await this.kv.update(QUEUED_PROMPTS_KEY, snapshot);
      } catch (err) {
        // Never the prompts' text: only that saving failed.
        this.logger?.warn(
          `Could not save queued prompts: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }
}

/** Stored data is untrusted (older versions, manual edits): keeps well-formed prompts only. */
export function parseSavedQueues(raw: unknown): Map<string, SavedPrompt[]> {
  const result = new Map<string, SavedPrompt[]>();
  if (!isObject(raw)) return result;
  for (const [id, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const prompts = (value as unknown[]).flatMap((p) => {
      const prompt = parseSavedPrompt(p);
      return prompt ? [prompt] : [];
    });
    if (prompts.length) result.set(id, prompts);
  }
  return result;
}

function parseSavedPrompt(raw: unknown): SavedPrompt | undefined {
  if (!isObject(raw) || typeof raw['text'] !== 'string') return undefined;
  const attachments = Array.isArray(raw['attachments'])
    ? (raw['attachments'] as unknown[]).flatMap((a) => {
        if (!isObject(a) || typeof a['uri'] !== 'string' || typeof a['name'] !== 'string')
          return [];
        const text = typeof a['text'] === 'string' ? a['text'] : undefined;
        return [{ uri: a['uri'], name: a['name'], ...(text !== undefined ? { text } : {}) }];
      })
    : [];
  const droppedImages = Array.isArray(raw['droppedImages'])
    ? (raw['droppedImages'] as unknown[]).filter((n): n is string => typeof n === 'string')
    : [];
  if (raw['text'].trim() === '' && !attachments.length && !droppedImages.length) return undefined;
  return {
    text: raw['text'],
    attachments,
    ...(droppedImages.length ? { droppedImages } : {}),
    ...(raw['maybeSent'] === true ? { maybeSent: true } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
