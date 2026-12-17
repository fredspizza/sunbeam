/**
 * Search across session titles and transcripts (#77). Pure logic over the `SessionStore`: live transcripts of
 * connected sessions and the cached ones of disconnected and archived sessions are both in memory. Matches
 * before a node's last `/clear` prompt are skipped: the chat cannot show them.
 */
import { isClearCommand } from './commands';
import { type SessionStore } from './SessionStore';
import { type SessionNode, type TranscriptItem } from './types';

export type SearchHitKind =
  'title' | 'user' | 'agent' | 'thought' | 'tool' | 'sessionMessage' | 'notice' | 'compaction';

export interface SearchHit {
  /** The session or subagent the match is in. */
  nodeId: string;
  kind: SearchHitKind;
  /** The matching transcript item; absent for a title match. */
  item?: TranscriptItem | undefined;
  /** One line of text around the first matching word. */
  snippet: string;
}

/** Shorter queries return nothing (every chat would match). */
export const MIN_QUERY_LENGTH = 2;
const DEFAULT_SEARCH_LIMIT = 200;
const SNIPPET_WIDTH = 120;
const SNIPPET_LEAD = 40;

/** The query's words, lower-cased; empty when the query is shorter than `MIN_QUERY_LENGTH`. */
export function queryWords(query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length < MIN_QUERY_LENGTH) return [];
  return trimmed.toLowerCase().split(/\s+/);
}

/** Every word occurs in `text` (case-insensitive). */
export function matchesAll(text: string, words: readonly string[]): boolean {
  if (!words.length) return false;
  const lower = text.toLowerCase();
  return words.every((w) => lower.includes(w));
}

/**
 * One line of `text` around the earliest matching word: whitespace collapsed, at most `SNIPPET_WIDTH`
 * characters, with `…` where it was cut.
 */
export function snippet(text: string, words: readonly string[]): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const lower = line.toLowerCase();
  const positions = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0);
  const first = positions.length ? Math.min(...positions) : 0;
  const start = first > SNIPPET_LEAD ? first - SNIPPET_LEAD : 0;
  const end = Math.min(line.length, start + SNIPPET_WIDTH);
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

/** Index of the last `/clear` prompt in the transcript, or 0: the chat starts there (#38). */
export function clearedFrom(transcript: readonly TranscriptItem[]): number {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const t = transcript[i];
    if (t?.kind === 'message' && t.role === 'user' && isClearCommand(t.text)) return i;
  }
  return 0;
}

export type TurnEndItem = Extract<TranscriptItem, { kind: 'turnEnd' }>;

/**
 * The latest finished turn since the last `/clear`, when it did work (#114: the Session Info "Last turn" row): only
 * turns that did work carry a walkthrough (#73), so a chat-only last turn gives undefined. A running turn does not
 * count until it ends.
 */
export function lastTurnEnd(transcript: readonly TranscriptItem[]): TurnEndItem | undefined {
  // Backwards to the last turn end only (Session Info asks on every refresh): a `/clear` after it hides it.
  for (let i = transcript.length - 1; i >= 0; i--) {
    const t = transcript[i];
    if (t?.kind === 'turnEnd') return t.summary ? t : undefined;
    if (t?.kind === 'message' && t.role === 'user' && isClearCommand(t.text)) return undefined;
  }
  return undefined;
}

/** The searchable text of a transcript item and its hit kind; undefined for items without text. */
function searchable(
  node: SessionNode,
  t: TranscriptItem,
): { kind: SearchHitKind; text: string } | undefined {
  switch (t.kind) {
    case 'message':
      return {
        kind: t.role === 'user' ? 'user' : t.role === 'agent' ? 'agent' : 'thought',
        text: t.text,
      };
    case 'toolCall': {
      const tc = node.toolCalls.get(t.toolCallId);
      if (!tc) return undefined;
      const title = tc.title ?? tc.name ?? '';
      const paths = tc.locations.map((l) => l.path).filter((p) => !title.includes(p));
      return { kind: 'tool', text: [title, ...paths].join(' ') };
    }
    case 'sessionMessage':
      return { kind: 'sessionMessage', text: t.text };
    case 'notice':
      return { kind: 'notice', text: [t.title, t.description ?? ''].join(' ') };
    case 'compaction':
      return t.summary ? { kind: 'compaction', text: t.summary } : undefined;
    case 'delegation':
      return {
        kind: 'notice',
        text: [t.promptName, t.harness, t.reply ?? t.error ?? ''].join(' '),
      };
    case 'files': {
      // Files sent with `send_file` (#187): the caption and the files' names and paths.
      const names = (Array.isArray(t.files) ? t.files : []).map((f: unknown) => {
        const uri = f && typeof f === 'object' ? (f as Record<string, unknown>)['uri'] : undefined;
        return typeof uri === 'string' ? uri : '';
      });
      return { kind: 'agent', text: [t.caption ?? '', ...names].join(' ') };
    }
    case 'plan':
    case 'subagent':
    case 'interaction':
    case 'turnEnd':
    case 'divider':
    case 'unknown':
      return undefined;
  }
}

/** Matches in one node's visible transcript, newest first. */
export function searchNode(node: SessionNode, words: readonly string[]): SearchHit[] {
  const hits: SearchHit[] = [];
  if (!words.length) return hits;
  const from = clearedFrom(node.transcript);
  for (let i = node.transcript.length - 1; i >= from; i--) {
    const t = node.transcript[i];
    if (!t) continue;
    const s = searchable(node, t);
    if (s?.text && matchesAll(s.text, words))
      hits.push({ nodeId: node.id, kind: s.kind, item: t, snippet: snippet(s.text, words) });
  }
  return hits;
}

export interface SearchOptions {
  /** The title the panels show for a node (session title, or a subagent's). */
  titleOf: (nodeId: string) => string;
  limit?: number | undefined;
}

/**
 * Matches across every top-level session (connected, disconnected and archived) and its subagents. Sessions with
 * the latest activity come first; within a session, its title match, then its own transcript and then each
 * subagent's, newest first. At most `limit` hits.
 */
export function searchSessions(
  store: SessionStore,
  query: string,
  options: SearchOptions,
): SearchHit[] {
  const words = queryWords(query);
  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const hits: SearchHit[] = [];
  if (!words.length) return hits;
  const sessions = store
    .topLevel()
    .sort((a, b) => b.record.lastSeenAt.localeCompare(a.record.lastSeenAt));
  for (const session of sessions) {
    const title = options.titleOf(session.id);
    if (matchesAll(title, words)) hits.push({ nodeId: session.id, kind: 'title', snippet: title });
    for (const id of store.subtree(session.id)) {
      const node = store.get(id);
      if (node) hits.push(...searchNode(node, words));
      if (hits.length >= limit) return hits.slice(0, limit);
    }
  }
  return hits.slice(0, limit);
}

/**
 * A transcript entry to scroll to (#77), and how to find it again after a history replay rebuilt the transcript
 * (new objects, perhaps new message IDs): `fromEnd` counts the entries with the same content after it. It counts
 * from the end because the cache keeps only the last items, while a replay brings the whole history.
 */
export interface TranscriptTarget {
  item: TranscriptItem;
  fromEnd: number;
}

/** The same ID when both entries carry one; undefined when either has none (notices never do). */
function sameId(a: TranscriptItem, b: TranscriptItem): boolean | undefined {
  if (a.kind === 'message' && b.kind === 'message')
    return a.messageId && b.messageId ? a.messageId === b.messageId : undefined;
  if (a.kind === 'toolCall' && b.kind === 'toolCall') return a.toolCallId === b.toolCallId;
  if (a.kind === 'sessionMessage' && b.kind === 'sessionMessage')
    return a.messageId === b.messageId;
  if (a.kind === 'compaction' && b.kind === 'compaction') return a.compactionId === b.compactionId;
  return undefined;
}

/** The same content, IDs aside (tool calls carry no content here: their ID). */
function sameContent(a: TranscriptItem, b: TranscriptItem): boolean {
  switch (a.kind) {
    case 'message':
      return b.kind === 'message' && a.role === b.role && a.text === b.text;
    case 'toolCall':
      return b.kind === 'toolCall' && a.toolCallId === b.toolCallId;
    case 'sessionMessage':
      return b.kind === 'sessionMessage' && a.text === b.text;
    case 'notice':
      return b.kind === 'notice' && a.title === b.title && a.description === b.description;
    case 'compaction':
      return (
        b.kind === 'compaction' &&
        (a.summary !== undefined ? a.summary === b.summary : a.compactionId === b.compactionId)
      );
    case 'delegation':
      return b.kind === 'delegation' && a.runId === b.runId;
    case 'files':
      return b.kind === 'files' && a.caption === b.caption && a.files.length === b.files.length;
    case 'plan':
    case 'subagent':
    case 'interaction':
    case 'turnEnd':
    case 'divider':
    case 'unknown':
      return false;
  }
}

/** The target for an entry of the visible transcript (after the last `/clear`). */
export function targetOf(
  transcript: readonly TranscriptItem[],
  item: TranscriptItem,
): TranscriptTarget {
  const visible = transcript.slice(clearedFrom(transcript));
  const index = visible.indexOf(item);
  const fromEnd =
    index < 0 ? 0 : visible.slice(index + 1).filter((t) => sameContent(item, t)).length;
  return { item, fromEnd };
}

/**
 * The entry a target points to in the visible transcript, or undefined while it is not there: the same object;
 * else the entry with the same ID; else, among the entries with the same content (also when the replay issued new
 * IDs), the one `fromEnd` from the last, or the earliest when there are fewer.
 */
export function findTarget(
  transcript: readonly TranscriptItem[],
  target: TranscriptTarget,
): TranscriptItem | undefined {
  const visible = transcript.slice(clearedFrom(transcript));
  if (visible.includes(target.item)) return target.item;
  const byId = visible.find((t) => sameId(target.item, t) === true);
  if (byId) return byId;
  const same = visible.filter((t) => sameContent(target.item, t));
  return same[Math.max(0, same.length - 1 - target.fromEnd)];
}
