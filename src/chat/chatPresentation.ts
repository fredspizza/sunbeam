/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Chat view model (overview §6.3, phase 6 §2): maps a session or subagent node to what the webview renders.
 * Pure — no VS Code API — so it is unit-tested in plain Node. Item ids are stable across updates (one id per
 * transcript item object), so the host can send only changed items.
 */
import path from 'node:path';
import { getConfig, modelLabel, nextMode, resolvedLabel } from '../model/config';
import { turnActive } from '../model/stateDeriver';
import { clearedFrom, settingsCommandArgument } from '../model/commands';
import { findTarget, type TranscriptTarget } from '../model/transcriptSearch';
import { type SessionStore } from '../model/SessionStore';
import {
  type ElicitationAnswer,
  type ElicitationAnswers,
  type ElicitationSchema,
  type Interaction,
  type SessionLive,
  type SessionNode,
  type TemporaryInfo,
  temporaryOf,
  delegateOf,
  userDriven,
  type TerminalState,
  type ToolCall,
  type TranscriptItem,
  type TurnCommand,
  type TurnSummary,
  type Usage,
} from '../model/types';
import { filePatch } from '../links/patch';
import { isWithinRoots } from '../util/roots';
import {
  formatCost,
  formatTokens,
  formatUsage,
  harnessName,
  sessionTitle,
  statusOf,
} from '../views/sessionPresentation';
import { delegateTurnLabel } from '../views/delegatePresentation';
import { base64Bytes } from '../model/images';
import { fileOffset } from '../model/adapters/common';
import {
  DEFAULT_INLINE_LIMIT_MB,
  fileCard,
  fileSource,
  fileSourceRef,
  isFileBlock,
  type FileFacts,
  type FileSource,
  PREVIEW_CHAT_MAX_CHARS,
  PREVIEW_ITEM_MAX_CHARS,
  PreviewBudget,
} from './fileCards';
import { type ImageRegistry } from './imageRegistry';
import { unifiedDiff } from './lineDiff';
import { commandSegments, shellCommand, shellDescription, shellTitle } from './shellCommand';
import { isReviewPrompt } from './reviewCommands';
import { thoughtLabel } from './thinking';
import { findingFingerprint, parseReview, type ReviewFinding } from './reviewFindings';
import {
  type ChatItem,
  type ChatLocation,
  type ChatView,
  type CommitteeButton,
  type ComposerPrompt,
  type ConnectionBanner,
  type ElicitationFieldView,
  type FileCardView,
  type HeaderSetting,
  type ImageView,
  type MessageFile,
  type ReviewPart,
  type TitlePart,
  type ToolBlock,
} from './webview/protocol';

const ERROR_STOP_REASONS = new Set(['error', 'refusal', 'max_tokens', 'max_turn_requests']);
const MAX_DIFF_LINES = 400;
const MAX_SUMMARY = 400;
/** Prompts the composer can recall with ArrowUp (#62). */
const MAX_HISTORY = 100;
/** A walkthrough with more rows than this starts collapsed (#73). */
const WALKTHROUGH_OPEN_ROWS = 8;
const MAX_COMMAND = 120;
const MAX_COMMAND_TOOLTIP = 2000;

let nextId = 1;
const ids = new WeakMap<object, string>();

/** Stable id for a transcript item object (items are mutated in place, never replaced). */
function idOf(item: object): string {
  let id = ids.get(item);
  if (!id) ids.set(item, (id = `i${nextId++}`));
  return id;
}

export interface ChatContext {
  store: SessionStore;
  harnessDisplayName(harnessId: string): string | undefined;
  locale?: string | undefined;
  /**
   * Whether an absolute path is an existing file inside the roots: true / false, or undefined while unknown
   * (the host checks asynchronously and re-renders). Without it, titles have no file links.
   */
  fileExists?: FileExists | undefined;
  /** The Prompt Library prompts the composer offers after `//` (#131) in session `sessionId`. */
  prompts?: ((sessionId: string) => ComposerPrompt[]) | undefined;
  /** #248: the Review Branch Committee button of session `sessionId`; without it, disabled. */
  committee?: ((sessionId: string) => CommitteeButton) | undefined;
  /** Keys for image data (#59); without it, images show as placeholders. */
  images?: ImageRegistry | undefined;
  /** File sizes, existence and thumbnails for file cards (#187); without it, cards show what the block says. */
  fileFacts?: FileFacts | undefined;
  /** `sunbeam.chat.inlineContentLimit` in MB (#187). */
  inlineLimitMb?: number | undefined;
  /** A remote window (`vscode.env.remoteName`, #189 review): no Open in Default App. */
  remote?: boolean | undefined;
}

/** See `ChatContext.fileExists`; `roots` are the session's absolute roots (for the symlink check). */
export type FileExists = (absPath: string, roots: readonly string[]) => boolean | undefined;

type Roots = { cwd: string; additionalDirectories: readonly string[] } | undefined;

/** The session's roots as absolute paths, cwd first. */
function rootList(roots: Roots): string[] {
  return roots ? [roots.cwd, ...roots.additionalDirectories].filter((r) => path.isAbsolute(r)) : [];
}

/** Display title of any node: session fallback chain, subagent title, else a short id. */
export function nodeTitle(store: SessionStore, id: string): string {
  const node = store.get(id);
  if (!node) return id.slice(0, 8);
  if (node.kind === 'session') return sessionTitle(node);
  return node.title ?? node.description ?? id.slice(0, 8);
}

function relative(cwd: string | undefined, file: string): string {
  if (!cwd) return file;
  const rel = path.relative(cwd, file);
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel;
}

function summarize(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  return text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY)}…` : text;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A string (or number) field of untyped agent data; `fallback` otherwise. */
function text(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === 'string') return c;
    if (typeof c === 'number' || typeof c === 'boolean') return String(c);
  }
  return '';
}

function isImageBlock(block: unknown): block is Record<string, unknown> {
  return isRecord(block) && block['type'] === 'image';
}

/**
 * The chip label of a user message's attachment: its title, name or URI; blocks without one (an ACP `audio` block
 * replayed from history, #188 review) by their type, `[audio]`, as their text used to read.
 */
function attachmentLabel(a: unknown): string {
  if (!isRecord(a)) return '';
  const res = isRecord(a['resource']) ? a['resource'] : undefined;
  return text(a['title'], a['name'], a['uri'], res?.['uri']) || `[${text(a['type'], 'file')}]`;
}

/** An ACP image block for the chat (#59): its data by key, or a placeholder (cached blocks keep `bytes`). */
function imageView(ctx: ChatContext, block: Record<string, unknown>): ImageView {
  const key = ctx.images?.key(block);
  const data = block['data'];
  const bytes =
    typeof data === 'string'
      ? base64Bytes(data)
      : typeof block['bytes'] === 'number'
        ? block['bytes']
        : undefined;
  return {
    mimeType: text(block['mimeType'], 'image'),
    ...(key ? { key } : {}),
    ...(bytes === undefined ? {} : { bytes }),
  };
}

/**
 * The images among a message's attachments (#59) that have no place in the text: a user's attachments, and agent
 * images cached before #187. Agent images with an offset are file cards (`messageFiles`).
 */
function messageImages(
  ctx: ChatContext,
  attachments: unknown[] | undefined,
  all = false,
): ImageView[] | undefined {
  const images = (attachments ?? [])
    .filter(isImageBlock)
    .filter((b) => all || fileOffset(b) === undefined)
    .map((b) => imageView(ctx, b));
  return images.length ? images : undefined;
}

/** The inline limit in bytes of base64 (#187). */
function inlineLimitBytes(ctx: ChatContext): number {
  const mb = ctx.inlineLimitMb;
  return Math.round((mb !== undefined && mb > 0 ? mb : DEFAULT_INLINE_LIMIT_MB) * 1024 * 1024);
}

/**
 * The card of a file block (#187); `send_file` cards show their content inline (#241), their texts taken from
 * `budget`.
 */
function cardOf(
  ctx: ChatContext,
  roots: Roots,
  source: FileSource,
  index: number,
  budget?: PreviewBudget,
): FileCardView {
  return fileCard(
    {
      roots: rootList(roots),
      limitBytes: inlineLimitBytes(ctx),
      images: ctx.images,
      facts: ctx.fileFacts,
      ...(budget ? { preview: true, budget } : {}),
      ...(ctx.remote ? { remote: true } : {}),
    },
    source,
    index,
  );
}

/** The file blocks of a message that have a place in its text (#187), in card order. */
function messageFileBlocks(
  attachments: unknown[] | undefined,
): { at: number; source: FileSource }[] {
  const out: { at: number; source: FileSource }[] = [];
  for (const a of attachments ?? []) {
    const at = fileOffset(a);
    const source = at === undefined ? undefined : fileSource(a);
    if (at !== undefined && source) out.push({ at, source });
  }
  return out;
}

/** A message's file cards at their place in its text (#187). */
function messageFiles(
  ctx: ChatContext,
  roots: Roots,
  attachments: unknown[] | undefined,
): MessageFile[] | undefined {
  const files = messageFileBlocks(attachments).map((f, i) => ({
    at: f.at,
    card: cardOf(ctx, roots, f.source, i),
  }));
  return files.length ? files : undefined;
}

/** The file blocks of a tool call's content (#187), in card order. */
function toolFileBlocks(tc: ToolCall): FileSource[] {
  return tc.content.flatMap((raw) => {
    const inner = isRecord(raw) && raw['type'] === 'content' ? raw['content'] : undefined;
    const source = isFileBlock(inner) ? fileSource(inner) : undefined;
    return source ? [source] : [];
  });
}

/** The sources of the files a `send_file` item shows (#187). */
function sentFileBlocks(files: unknown): FileSource[] {
  // Cached items are read back unchecked.
  if (!Array.isArray(files)) return [];
  return files.flatMap((f: unknown) => {
    const source = fileSource(f);
    return source ? [source] : [];
  });
}

/**
 * The file behind card `index` of chat item `itemId` (#187), for its actions, with the session's roots. The webview
 * is untrusted: callers re-check paths against the roots before reading or opening them.
 *
 * `ref` is what the card showed (`fileSourceRef`, #210): `'changed'` if the card now resolves to something else or is
 * gone (a `tool_call_update` or message update replaced or removed it after it was shown); undefined if the item is
 * gone. `confirmKey` remembers a yes to opening a file outside the session's folders: per item and path, so a
 * replaced card asks again.
 */
export function fileCardSource(
  ctx: ChatContext,
  node: SessionNode,
  itemId: string,
  index: number,
  ref: string,
): { source: FileSource; roots: string[]; confirmKey: string } | 'changed' | undefined {
  const roots = rootList(ctx.store.effectiveRoots(node.id));
  for (const t of node.transcript) {
    if (idOf(t) !== itemId) continue;
    let sources: FileSource[] = [];
    if (t.kind === 'message') sources = messageFileBlocks(t.attachments).map((f) => f.source);
    else if (t.kind === 'files') sources = sentFileBlocks(t.files);
    else if (t.kind === 'toolCall') {
      const tc = node.toolCalls.get(t.toolCallId);
      sources = tc ? toolFileBlocks(tc) : [];
    }
    const source = sources[index];
    // The item is still there but the card is gone: an update removed it after it was shown.
    if (!source) return 'changed';
    const now = fileSourceRef(source);
    return now === ref ? { source, roots, confirmKey: `${itemId}/${now}` } : 'changed';
  }
  return undefined;
}

/** Thumbnail image keys of file cards (#187) and their HTML previews' images (#243). */
function cardImageKeys(cards: readonly (FileCardView | undefined)[]): string[] {
  return cards.flatMap((c) => [
    ...(c?.image?.key ? [c.image.key] : []),
    // Inline audio (#188) takes the same path.
    ...(c?.audio?.key ? [c.audio.key] : []),
    // An HTML preview's local images (#243).
    ...Object.values(c?.htmlImages ?? {}),
  ]);
}

/** Image keys the items show (#59), so their data can be sent first. */
export function chatImageKeys(items: readonly ChatItem[]): string[] {
  const keys: string[] = [];
  const add = (images: readonly ImageView[] | undefined) => {
    for (const i of images ?? []) if (i.key) keys.push(i.key);
  };
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'agent' || item.kind === 'thought') add(item.images);
    if (item.kind === 'agent' || item.kind === 'thought')
      keys.push(...cardImageKeys((item.files ?? []).map((f) => f.card)));
    else if (item.kind === 'files') keys.push(...cardImageKeys(item.files));
    else if (item.kind === 'tool') {
      add(item.blocks.filter((b) => b.type === 'image'));
      keys.push(...cardImageKeys(item.blocks.map((b) => (b.type === 'file' ? b.card : undefined))));
    }
  }
  return keys;
}

/**
 * One ACP content block of a tool call: text as Markdown; images, audio (#188), resource links and embedded resources
 * as file cards (#187). `fileIndex`: the block's position among the call's file cards.
 */
function blockText(ctx: ChatContext, roots: Roots, block: unknown, fileIndex: number): ToolBlock {
  if (!isRecord(block)) return { type: 'other', text: String(block) };
  if (block['type'] === 'text') return { type: 'markdown', text: text(block['text']) };
  const source = fileSource(block);
  if (source) return { type: 'file', card: cardOf(ctx, roots, source, fileIndex) };
  return { type: 'other', text: `[${text(block['type'])}]` };
}

function capLines(lines: string[]): string[] {
  return lines.length > MAX_DIFF_LINES
    ? [...lines.slice(0, MAX_DIFF_LINES), `@… ${lines.length - MAX_DIFF_LINES} more lines`]
    : lines;
}

function terminalBlock(
  terminalId: string,
  t: TerminalState | undefined,
  connected: boolean,
): ToolBlock {
  const noExit = t?.exitStatus === undefined;
  // A stale terminal (an earlier agent process, #351) reads like one seen while disconnected.
  const live = connected && !t?.stale;
  return {
    type: 'terminal',
    // A terminal moved aside keeps the ID it was reported with (#352 review): its header and collapse key.
    terminalId: t?.label ?? terminalId,
    command: t?.command,
    output: t?.output ?? '',
    running: noExit && live,
    exitCode: t?.exitStatus?.exitCode,
    signal: t?.exitStatus?.signal,
    ...(t?.truncated ? { truncated: true } : {}),
    ...(noExit && !live ? { detached: true } : {}),
  };
}

/** Blocks of a tool call's content (v1 and v2 shapes). */
function toolBlocks(
  ctx: ChatContext,
  store: SessionStore,
  node: SessionNode,
  tc: ToolCall,
  roots: Roots,
): ToolBlock[] {
  const cwd = roots?.cwd;
  const blocks: ToolBlock[] = [];
  let fileIndex = 0;
  // A shell command (#112): the command as code first; the description is the title, so its echo as a text
  // block (Claude Agent) is dropped.
  const command = shellCommand(tc);
  const description = command === undefined ? undefined : shellDescription(tc);
  if (command !== undefined) blocks.push({ type: 'command', segments: commandSegments(command) });
  if (tc.shellChanges?.files.length)
    blocks.push({
      type: 'changes',
      files: tc.shellChanges.files.map((f) => ({
        label: relative(cwd, f.path),
        kind: f.kind,
        diff: !!(f.repo && f.before && f.after),
      })),
      overlap: tc.shellChanges.overlap === true,
    });
  tc.content.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    switch (raw['type']) {
      case 'content':
        if (
          description &&
          isRecord(raw['content']) &&
          raw['content']['type'] === 'text' &&
          text(raw['content']['text']).trim() === description
        )
          return;
        {
          const block = blockText(ctx, roots, raw['content'], fileIndex);
          if (block.type === 'file') fileIndex++;
          blocks.push(block);
        }
        return;
      case 'diff': {
        if (typeof raw['path'] === 'string') {
          // v1: old/new text.
          const oldText = typeof raw['oldText'] === 'string' ? raw['oldText'] : '';
          const diff = unifiedDiff(oldText, text(raw['newText']));
          blocks.push({
            type: 'diff',
            path: raw['path'],
            label: `${relative(cwd, raw['path'])}${raw['oldText'] == null ? ' (new file)' : ''}`,
            lines: capLines(diff.lines),
            index,
            added: diff.added,
            removed: diff.removed,
          });
          return;
        }
        // v2: changes + optional git patch.
        const changes = Array.isArray(raw['changes']) ? raw['changes'] : [];
        const patch = isRecord(raw['patch']) ? raw['patch'] : undefined;
        const patchText =
          patch?.['format'] === 'git_patch' && typeof patch['text'] === 'string'
            ? patch['text']
            : undefined;
        for (const change of changes) {
          if (!isRecord(change) || typeof change['path'] !== 'string') continue;
          const file = patchText ? filePatch(patchText, change['path']) : undefined;
          const lines = file?.hunks.flatMap((h) => h.lines) ?? [];
          const op = text(change['operation'], 'modify');
          const oldPath = typeof change['oldPath'] === 'string' ? change['oldPath'] : undefined;
          blocks.push({
            type: 'diff',
            path: change['path'],
            label: `${oldPath ? `${relative(cwd, oldPath)} → ` : ''}${relative(cwd, change['path'])}${op === 'modify' ? '' : ` (${op})`}`,
            lines: capLines(lines),
            index,
            added: lines.filter((l) => l.startsWith('+')).length,
            removed: lines.filter((l) => l.startsWith('-')).length,
          });
        }
        return;
      }
      case 'terminal': {
        const terminalId = text(raw['terminalId']);
        blocks.push(
          terminalBlock(
            terminalId,
            node.terminals.get(terminalId),
            store.rootOf(node.id)?.connected === true,
          ),
        );
        return;
      }
      case 'session': {
        const sessionId = text(raw['sessionId']);
        blocks.push({ type: 'session', sessionId, title: nodeTitle(store, sessionId) });
        return;
      }
      default:
        blocks.push({ type: 'other', text: `[${text(raw['type'])}]` });
    }
  });
  return blocks;
}

const MAX_TITLE_TOKENS = 10;
const LEADING_MARKS = /^[`'"([{<]+/;
const TRAILING_MARKS = /[`'")\]}>;:,.!?]+$/;
/** A bare file name with an extension (`README.md`) or a dotfile (`.gitignore`). */
const FILE_NAME = /^(?:[\w.-]*\w\.[A-Za-z0-9]{1,10}|\.[\w][\w.-]*)$/;

/** A path-like token in a tool-call title (`src/a.ts`, `/abs/b.ts:12`, `README.md`), by offset. */
export interface TitleToken {
  start: number;
  end: number;
  path: string;
  line?: number | undefined;
}

/** Path-like tokens of a title; pure text analysis, nothing is resolved or checked. */
export function titlePathTokens(title: string): TitleToken[] {
  const tokens: TitleToken[] = [];
  for (const m of title.matchAll(/\S+/g)) {
    if (tokens.length >= MAX_TITLE_TOKENS) break;
    const raw = m[0];
    const lead = LEADING_MARKS.exec(raw)?.[0].length ?? 0;
    let body = raw.slice(lead).replace(TRAILING_MARKS, '');
    const start = m.index + lead;
    const end = start + body.length;
    let line: number | undefined;
    const withLine = /^(.+?):(\d+)(?::\d+)?$/.exec(body);
    if (withLine?.[1] && withLine[2]) {
      body = withLine[1];
      line = Number(withLine[2]);
    }
    if (!body || body.includes('://') || body.startsWith('-')) continue;
    if (!/[/\\]/.test(body) && !FILE_NAME.test(body)) continue;
    tokens.push({ start, end, path: body, ...(line ? { line } : {}) });
  }
  return tokens;
}

/** Absolute candidates for a title path inside the session's roots (cwd first, then extra directories). */
function titlePathCandidates(p: string, roots: Roots): string[] {
  const all = rootList(roots);
  const candidates = path.isAbsolute(p) ? [path.normalize(p)] : all.map((r) => path.resolve(r, p));
  return [...new Set(candidates)].filter((c) => isWithinRoots(c, all));
}

/**
 * The title split into text and file links: a token becomes link `n` (its index among the title's links)
 * when one of its candidates is known to be an existing file. Undefined when the title has no links.
 */
export function titleParts(
  title: string,
  roots: Roots,
  fileExists: FileExists | undefined,
): TitlePart[] | undefined {
  if (!fileExists) return undefined;
  const all = rootList(roots);
  const parts: TitlePart[] = [];
  let pos = 0;
  let index = 0;
  for (const token of titlePathTokens(title)) {
    const file = titlePathCandidates(token.path, roots).find((c) => fileExists(c, all) === true);
    if (!file) continue;
    if (token.start > pos) parts.push({ text: title.slice(pos, token.start) });
    parts.push({
      text: title.slice(token.start, token.end),
      link: { index: index++, path: file, ...(token.line ? { line: token.line } : {}) },
    });
    pos = token.end;
  }
  if (!index) return undefined;
  if (pos < title.length) parts.push({ text: title.slice(pos) });
  return parts;
}

function toolTitle(tc: ToolCall): string {
  const command = shellCommand(tc);
  if (command !== undefined) return shellTitle(command, shellDescription(tc));
  return tc.title ?? tc.name ?? 'Tool call';
}

/**
 * Link `index` of a tool call's title, resolved again on the host (the webview sends only the index), with
 * the roots to re-check it against.
 */
export function titleLink(
  ctx: ChatContext,
  node: SessionNode,
  toolCallId: string,
  index: number,
): { path: string; line?: number | undefined; roots: string[] } | undefined {
  const tc = node.toolCalls.get(toolCallId);
  if (!tc) return undefined;
  const roots = ctx.store.effectiveRoots(node.id);
  const link = titleParts(toolTitle(tc), roots, ctx.fileExists)?.find(
    (p) => p.link?.index === index,
  )?.link;
  return link ? { path: link.path, line: link.line, roots: rootList(roots) } : undefined;
}

/** A finding's file: absolute, or relative to the working directory; undefined when it cannot be placed. */
function findingPath(roots: Roots, file: string): string | undefined {
  if (path.isAbsolute(file)) return file;
  return roots && path.isAbsolute(roots.cwd) ? path.resolve(roots.cwd, file) : undefined;
}

function reviewParts(
  ctx: ChatContext,
  roots: Roots,
  text: string,
  fixable: boolean,
): ReviewPart[] | undefined {
  const segments = parseReview(text);
  if (!segments) return undefined;
  let index = 0;
  return segments.map((s): ReviewPart => {
    if (s.kind === 'text') return s;
    const f = s.finding;
    const abs = findingPath(roots, f.path);
    const link =
      abs !== undefined &&
      isWithinRoots(abs, rootList(roots)) &&
      ctx.fileExists?.(abs, rootList(roots)) === true;
    const where = `${abs ? relative(roots?.cwd, abs) : f.path}:${f.line}${f.endLine ? `-${f.endLine}` : ''}`;
    return {
      kind: 'finding',
      index: index++,
      key: findingFingerprint(f),
      severity: f.severity,
      level: f.level,
      title: f.title,
      body: f.body,
      location: where,
      link,
      fixable,
    };
  });
}

/**
 * Finding `index` of agent item `itemId`, resolved again on the host (the webview sends only ids), with its
 * absolute path and the roots to re-check it against. Undefined unless the item answers a review prompt.
 */
export function reviewFinding(
  ctx: ChatContext,
  node: SessionNode,
  itemId: string,
  index: number,
): { finding: ReviewFinding; path?: string | undefined; roots: string[] } | undefined {
  const roots = ctx.store.effectiveRoots(node.id);
  const finding = reviewFindings(node, itemId)?.[index];
  if (!finding) return undefined;
  const abs = findingPath(roots, finding.path);
  return { finding, ...(abs ? { path: abs } : {}), roots: rootList(roots) };
}

/**
 * Every finding of agent item `itemId`, in card order (#164: Fix All / Fix Selected); undefined unless the item
 * answers a review prompt (or is a finished delegated review) and has findings.
 */
export function reviewFindings(node: SessionNode, itemId: string): ReviewFinding[] | undefined {
  let inReview = false;
  for (const t of node.transcript.slice(clearedFrom(node.transcript))) {
    // A review run on a temporary session (#134): its answer is on the card.
    const delegated = t.kind === 'delegation' && t.purpose === 'review' && t.state === 'done';
    if (t.kind !== 'message' && !delegated) continue;
    if (t.kind === 'message' && t.role === 'user') inReview = isReviewPrompt(t.text);
    if (idOf(t) !== itemId) continue;
    const answer =
      t.kind === 'delegation' ? t.reply : t.role === 'agent' && inReview ? t.text : undefined;
    if (answer === undefined) return undefined;
    return parseReview(answer)?.flatMap((s) => (s.kind === 'finding' ? [s.finding] : []));
  }
  return undefined;
}

type DelegationItem = Extract<TranscriptItem, { kind: 'delegation' }>;

/** The card of temporary-session run `itemId` in a node's chat (#134). */
export function delegationOf(node: SessionNode, itemId: string): DelegationItem | undefined {
  return node.transcript.find(
    (t): t is DelegationItem => t.kind === 'delegation' && idOf(t) === itemId,
  );
}

/** The number of findings in a review answer (#134: the temporary session's result line). */
export function findingCount(answer: string): number {
  return parseReview(answer)?.filter((s) => s.kind === 'finding').length ?? 0;
}

/** What a temporary session's run card shows (#134); its state is read live from the temporary session. */
function delegationItem(
  ctx: ChatContext,
  roots: Roots,
  t: DelegationItem,
): Omit<Extract<ChatItem, { kind: 'delegation' }>, 'id'> {
  const temp = t.tempId ? ctx.store.getSession(t.tempId) : undefined;
  const pending = temp?.pendingRequests.find((r) => !r.async);
  const review = t.purpose === 'review';
  const running = t.state === 'running';
  const base = { kind: 'delegation' as const, canOpen: temp !== undefined, canCancel: running };
  if (running && pending)
    return {
      ...base,
      title: `${t.harness} is waiting for you`,
      state: 'waiting',
      detail: `${pending.title} — open the temporary session to answer.`,
    };
  switch (t.state) {
    case 'running':
      return {
        ...base,
        title: review ? `${t.harness} is reviewing…` : `${t.harness} is running "${t.promptName}"…`,
        state: 'running',
      };
    case 'done': {
      if (!review)
        return {
          ...base,
          title: `${t.promptName} · ${t.harness}`,
          state: 'done',
          detail: t.outcome ?? 'Result received',
        };
      const reply = t.reply ?? '';
      const parts = reviewParts(ctx, roots, reply, true);
      return {
        ...base,
        title: `Review from ${t.harness}`,
        state: 'done',
        ...(parts ? { review: parts } : { text: reply || '(The agent did not answer.)' }),
      };
    }
    case 'failed':
      return {
        ...base,
        title: `${t.promptName} · ${t.harness} failed`,
        state: 'failed',
        detail: t.error ?? 'The run failed.',
      };
    case 'cancelled':
      return { ...base, title: `${t.promptName} · ${t.harness} was cancelled`, state: 'cancelled' };
    case 'interrupted':
      return {
        ...base,
        title: `${t.promptName} · ${t.harness} was interrupted`,
        state: 'interrupted',
        detail: t.error ?? 'Interrupted by a window reload.',
      };
  }
}

function locations(tc: ToolCall, cwd: string | undefined): ChatLocation[] {
  return tc.locations.map((l) => ({
    path: l.path,
    line: l.line,
    label: `${relative(cwd, l.path)}${l.line ? `:${l.line}` : ''}`,
  }));
}

function options(schema: Record<string, unknown>): { value: string; label: string }[] | undefined {
  if (Array.isArray(schema['enum'])) {
    const names = Array.isArray(schema['enumNames']) ? schema['enumNames'] : [];
    return schema['enum'].map((v, i) => ({ value: String(v), label: String(names[i] ?? v) }));
  }
  const alts = Array.isArray(schema['oneOf'])
    ? schema['oneOf']
    : Array.isArray(schema['anyOf'])
      ? schema['anyOf']
      : undefined;
  return alts
    ?.filter(isRecord)
    .map((a) => ({ value: String(a['const']), label: String(a['title'] ?? a['const']) }));
}

/** Form fields of a flat elicitation schema (string / number / integer / boolean / enum / multi-select). */
export function elicitationFields(schema: ElicitationSchema | undefined): ElicitationFieldView[] {
  if (!schema) return [];
  return Object.entries(schema.properties).map(([name, p]): ElicitationFieldView => {
    const base = {
      name,
      title: typeof p['title'] === 'string' ? p['title'] : name,
      description: typeof p['description'] === 'string' ? p['description'] : undefined,
      required: schema.required.includes(name),
    };
    const type = p['type'];
    if (type === 'array') {
      const items = isRecord(p['items']) ? p['items'] : {};
      return {
        ...base,
        type: 'multi',
        options: options(items) ?? [],
        default: Array.isArray(p['default']) ? p['default'].map(String) : undefined,
      };
    }
    const choices = options(p);
    if (choices)
      return {
        ...base,
        type: 'enum',
        options: choices,
        default: typeof p['default'] === 'string' ? p['default'] : undefined,
      };
    if (type === 'number' || type === 'integer')
      return {
        ...base,
        type,
        default: typeof p['default'] === 'number' ? p['default'] : undefined,
      };
    if (type === 'boolean')
      return {
        ...base,
        type: 'boolean',
        default: typeof p['default'] === 'boolean' ? p['default'] : undefined,
      };
    return {
      ...base,
      type: 'string',
      format: typeof p['format'] === 'string' ? p['format'] : undefined,
      default: typeof p['default'] === 'string' ? p['default'] : undefined,
    };
  });
}

/** Display text of a submitted elicitation value: option labels, Yes/No, comma-separated selections. */
function answerText(field: ElicitationFieldView | undefined, value: ElicitationAnswer): string {
  const label = (v: string) =>
    field && (field.type === 'enum' || field.type === 'multi')
      ? (field.options.find((o) => o.value === v)?.label ?? v)
      : v;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.map(label).join(', ');
  return typeof value === 'string' ? label(value) : String(value);
}

/** The recorded answers of an elicitation as display text by field name (#95). */
function elicitationAnswerTexts(
  fields: ElicitationFieldView[],
  answers: ElicitationAnswers | undefined,
): Record<string, string> | undefined {
  if (!answers) return undefined;
  const texts: Record<string, string> = {};
  for (const [name, value] of Object.entries(answers)) {
    const text = answerText(
      fields.find((f) => f.name === name),
      value,
    );
    if (text !== '') texts[name] = text;
  }
  return texts;
}

function interactionItem(node: SessionNode, i: Interaction, id: string): ChatItem {
  if (i.detail.kind === 'permission') {
    const tc = i.detail.toolCallId ? node.toolCalls.get(i.detail.toolCallId) : undefined;
    return {
      id,
      kind: 'permission',
      key: i.key,
      title: i.detail.title,
      description: i.detail.description,
      toolTitle: tc?.title,
      inputSummary: summarize(tc?.rawInput),
      options: i.detail.options,
      outcome: i.outcome,
    };
  }
  const fields = elicitationFields(i.detail.schema);
  return {
    id,
    kind: 'elicitation',
    key: i.key,
    message: i.detail.message,
    mode: i.detail.mode,
    fields,
    url: i.detail.url,
    outcome: i.outcome,
    completed: i.completed === true,
    answers: elicitationAnswerTexts(fields, i.answers),
  };
}

function planTitle(type: string): string {
  return type === 'markdown' ? 'Plan document' : 'Plan';
}

/**
 * The prompts the user sent, oldest first, for the composer's history (#62): from the whole transcript (before a
 * `/clear` too), blank ones dropped and repeats in a row kept once. Settings commands are notices, not prompts.
 */
export function promptHistory(transcript: readonly TranscriptItem[], max: number): string[] {
  const out: string[] = [];
  for (const t of transcript) {
    if (t.kind !== 'message' || t.role !== 'user' || t.text.trim() === '' || out.at(-1) === t.text)
      continue;
    out.push(t.text);
  }
  return out.slice(-max);
}

/**
 * The chat item ID of a transcript entry the chat shows (#77: a search result), or undefined while it is not
 * there (yet: a history replay may still be on its way). See `findTarget`.
 */
export function chatItemIdOf(node: SessionNode, target: TranscriptTarget): string | undefined {
  const found = findTarget(node.transcript, target);
  if (!found || (found.kind === 'toolCall' && !node.toolCalls.has(found.toolCallId)))
    return undefined;
  // A turn end with a walkthrough stands for its card (#114: the Session Info "Last turn" row).
  if (found.kind === 'turnEnd' && found.summary) return `${idOf(found)}w`;
  return idOf(found);
}

/**
 * Items in transcript order, from the last `/clear` prompt on; items that render nothing (end_turn, unknown
 * variants) are left out.
 */
export function chatItems(ctx: ChatContext, node: SessionNode): ChatItem[] {
  const { store } = ctx;
  const roots = store.effectiveRoots(node.id);
  const cwd = roots?.cwd;
  const transcript = node.transcript.slice(clearedFrom(node.transcript));
  const lastPlanItem = new Map<string, TranscriptItem>();
  for (const t of transcript) if (t.kind === 'plan') lastPlanItem.set(t.planId, t);
  const items: ChatItem[] = [];
  /** Chat item id of each tool call shown, so a walkthrough's commands can reveal their cards (#73). */
  const toolItemIds = new Map<string, string>();
  /** The answer to a review prompt is parsed for findings (#82). */
  let inReview = false;
  // `send_file` cards newest first (#241 review): the newest previews get the chat's budget, before anything is read.
  const sentCards = new Map<TranscriptItem, FileCardView[]>();
  const chatBudget = new PreviewBudget(PREVIEW_CHAT_MAX_CHARS);
  for (let i = transcript.length - 1; i >= 0; i--) {
    const t = transcript[i];
    if (t?.kind !== 'files') continue;
    const budget = new PreviewBudget(PREVIEW_ITEM_MAX_CHARS, chatBudget);
    sentCards.set(
      t,
      sentFileBlocks(t.files).map((f, index) => cardOf(ctx, roots, f, index, budget)),
    );
  }
  // #260: this node's subagents, from its own transcript too: a restored, archived or reconnected session has no
  // live subagent nodes, but keeps their announcements (and walkthroughs) in its transcript.
  const childIds = new Set(node.children);
  for (const t of node.transcript) {
    if (t.kind === 'subagent') childIds.add(t.childId);
    else if (t.kind === 'turnEnd') for (const c of t.summary?.subagents ?? []) childIds.add(c);
  }
  // #293: a thought is still being written while it is the latest item of a running turn that the chat draws: an
  // unrecognized update arriving mid-thought (an `unknown` item, drawn as nothing) does not end it.
  const latest = turnActive(node) ? transcript.findLast((t) => t.kind !== 'unknown') : undefined;
  for (const t of transcript) {
    const id = idOf(t);
    switch (t.kind) {
      case 'message': {
        if (t.role === 'user') inReview = isReviewPrompt(t.text);
        const images = messageImages(ctx, t.attachments, t.role === 'user');
        const files = t.role === 'user' ? undefined : messageFiles(ctx, roots, t.attachments);
        if (t.role === 'user')
          items.push({
            id,
            kind: 'user',
            text: t.text,
            attachments: (t.attachments ?? []).filter((a) => !isImageBlock(a)).map(attachmentLabel),
            ...(images ? { images } : {}),
            ...(t.steered ? { steered: true } : {}),
            ...(t.title ? { title: t.title } : {}),
          });
        else if (t.role === 'agent') {
          const review = inReview
            ? reviewParts(ctx, roots, t.text, node.kind === 'session' && userDriven(node.record))
            : undefined;
          items.push({
            id,
            kind: 'agent',
            text: t.text,
            ...(review ? { review } : {}),
            ...(images ? { images } : {}),
            ...(files ? { files } : {}),
          });
        } else
          items.push({
            id,
            kind: 'thought',
            text: t.text,
            label: thoughtLabel(t.text, t === latest, t.startedAt, t.endedAt),
            streaming: t === latest,
            ...(images ? { images } : {}),
            ...(files ? { files } : {}),
          });
        break;
      }
      case 'toolCall': {
        const tc = node.toolCalls.get(t.toolCallId);
        if (!tc) break;
        const title = toolTitle(tc);
        const parts = titleParts(title, roots, ctx.fileExists);
        toolItemIds.set(tc.toolCallId, id);
        items.push({
          id,
          kind: 'tool',
          toolCallId: tc.toolCallId,
          title,
          ...(parts ? { titleParts: parts } : {}),
          toolKind: tc.kind ?? 'other',
          status: tc.status ?? 'pending',
          blocks: toolBlocks(ctx, store, node, tc, roots),
          locations: locations(tc, cwd),
          canCancel: tc.canCancel === true,
        });
        break;
      }
      case 'plan': {
        const plan = node.plans.get(t.planId);
        const latest = lastPlanItem.get(t.planId) === t;
        if (t.removed || !plan) {
          items.push({
            id,
            kind: 'plan',
            planId: t.planId,
            title: 'Plan removed',
            latest,
            removed: true,
          });
          break;
        }
        items.push({
          id,
          kind: 'plan',
          planId: t.planId,
          title: planTitle(plan.type),
          latest,
          removed: false,
          ...(plan.type === 'items' && 'entries' in plan
            ? {
                entries: plan.entries.map((e) => ({
                  content: e.content,
                  status: e.status ?? 'pending',
                  priority: e.priority,
                })),
              }
            : {}),
          ...(plan.type === 'markdown' && 'content' in plan ? { markdown: plan.content } : {}),
        });
        break;
      }
      case 'sessionMessage': {
        const outgoing = t.senderSessionId === node.id;
        const otherId = outgoing ? t.recipientSessionId : t.senderSessionId;
        items.push({
          id,
          kind: 'sessionMessage',
          direction: outgoing ? 'to' : 'from',
          otherId,
          otherTitle: otherId ? nodeTitle(store, otherId) : 'unknown session',
          text: t.text,
          subagent:
            (otherId !== undefined && childIds.has(otherId)) ||
            (node.kind === 'subagent' && otherId === node.parentId),
        });
        break;
      }
      case 'subagent':
        items.push({
          id,
          kind: 'subagent',
          childId: t.childId,
          title: nodeTitle(store, t.childId),
        });
        break;
      case 'notice':
        items.push({
          id,
          kind: 'notice',
          severity: t.severity,
          title: t.title,
          description: t.description,
        });
        break;
      case 'compaction':
        items.push({
          id,
          kind: 'compaction',
          status: t.status ?? 'in_progress',
          error: t.error,
          summary: t.summary,
        });
        break;
      case 'turnEnd':
        if (t.summary) items.push(walkthroughItem(ctx, `${id}w`, t.summary, cwd, toolItemIds));
        if (t.stopReason && t.stopReason !== 'end_turn')
          items.push({
            id,
            kind: 'turnEnd',
            stopReason: t.stopReason,
            error: ERROR_STOP_REASONS.has(t.stopReason),
          });
        break;
      case 'interaction': {
        const interaction = node.interactions.get(t.key);
        if (interaction) items.push(interactionItem(node, interaction, id));
        break;
      }
      case 'files':
        items.push({
          id,
          kind: 'files',
          ...(t.caption ? { caption: t.caption } : {}),
          files: sentCards.get(t) ?? [],
        });
        break;
      case 'divider':
        items.push({ id, kind: 'divider', label: t.label });
        break;
      case 'delegation':
        items.push({ id, ...delegationItem(ctx, roots, t) });
        break;
      case 'unknown':
        break;
    }
  }
  return items;
}

/** The chat banner of a disconnected top-level session (phase 8). */
function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A command's first line, cut to fit a row. */
export function shortCommand(command: string): string {
  const lines = command.trim().split('\n');
  const first = lines[0] ?? '';
  return first.length > MAX_COMMAND || lines.length > 1
    ? `${first.slice(0, MAX_COMMAND).trimEnd()}…`
    : first;
}

/** How a command ended, e.g. `exit 1`, `killed (SIGTERM)`, `done`. */
export function commandStatus(c: TurnCommand): string {
  if (c.signal) return `killed (${c.signal})`;
  if (typeof c.exitCode === 'number') return `exit ${c.exitCode}`;
  switch (c.outcome) {
    case 'ok':
      return 'done';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'unknown':
      return 'no exit status';
  }
}

/** The cost a turn added: both ends known in one currency, else `—` (never `$0`). */
export function costDifference(
  before: Usage | undefined,
  after: Usage | undefined,
  locale?: string,
): string {
  const a = before?.cost;
  const b = after?.cost;
  if (!a || b?.currency !== a.currency) return '—';
  const d = b.amount - a.amount;
  return `${d < 0 ? '−' : '+'}${formatCost({ amount: Math.abs(d), currency: b.currency }, locale)}`;
}

/** Context in use at the end of the turn, with its change (may shrink after compaction). */
export function contextDifference(
  before: Usage | undefined,
  after: Usage | undefined,
): string | undefined {
  if (!after) return undefined;
  const now = `${formatTokens(after.used)} / ${formatTokens(after.size)}`;
  if (!before) return now;
  const d = after.used - before.used;
  return `${now} (${d === 0 ? '±0' : `${d < 0 ? '−' : '+'}${formatTokens(Math.abs(d))}`})`;
}

/**
 * What a turn did, in one line (#73): changed files, commands (with failures) and completed steps; also the Session
 * Info "Last turn" row (#114).
 */
export function walkthroughHeadline(s: TurnSummary): string {
  const failed = s.commands.filter((c) => c.outcome === 'failed').length;
  return [
    s.files.length ? `${plural(s.files.length, 'file')} changed` : '',
    s.commands.length
      ? `${plural(s.commands.length, 'command')}${failed ? ` (${failed} failed)` : ''}`
      : '',
    s.completedSteps.length ? `${plural(s.completedSteps.length, 'step')} done` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function walkthroughItem(
  ctx: ChatContext,
  id: string,
  s: TurnSummary,
  cwd: string | undefined,
  toolItemIds: ReadonlyMap<string, string>,
): ChatItem {
  const headline = walkthroughHeadline(s);
  const context = contextDifference(s.usageBefore, s.usageAfter);
  const subagents = s.subagents.map((childId) => ({
    childId,
    title: nodeTitle(ctx.store, childId),
  }));
  const rows = s.files.length + s.commands.length + s.completedSteps.length + subagents.length;
  return {
    id,
    kind: 'walkthrough',
    headline,
    files: s.files.map((f) => ({
      label: relative(cwd, f.path),
      path: f.path,
      ...(f.kind ? { change: f.kind } : {}),
    })),
    commands: s.commands.map((c) => {
      const toolItemId = toolItemIds.get(c.toolCallId);
      return {
        command: shortCommand(c.command),
        full:
          c.command.length > MAX_COMMAND_TOOLTIP
            ? `${c.command.slice(0, MAX_COMMAND_TOOLTIP)}…`
            : c.command,
        ok: c.outcome === 'ok',
        status: commandStatus(c),
        ...(toolItemId ? { toolItemId } : {}),
      };
    }),
    steps: s.completedSteps,
    subagents,
    cost: costDifference(s.usageBefore, s.usageAfter, ctx.locale),
    ...(context ? { context } : {}),
    open: rows <= WALKTHROUGH_OPEN_ROWS,
  };
}

/** The changed file `index` of walkthrough `itemId` (#73), resolved on the host (the webview sends indices). */
export function walkthroughFile(
  node: SessionNode,
  itemId: string,
  index: number,
): string | undefined {
  for (const t of node.transcript.slice(clearedFrom(node.transcript)))
    if (t.kind === 'turnEnd' && t.summary && `${idOf(t)}w` === itemId)
      return t.summary.files[index]?.path;
  return undefined;
}

function connectionBanner(node: SessionLive): ConnectionBanner | undefined {
  if (node.connected) return undefined;
  const issue = node.issue;
  const cached = node.history === 'cache' ? ' The history below is from the local cache.' : '';
  switch (issue?.kind) {
    case 'reconnecting':
      return { message: 'Reconnecting to the agent…', canReconnect: false, busy: true };
    case 'missingFolder':
      return {
        message: `The working directory ${issue.path} no longer exists, so the agent cannot be started.${cached}`,
        canReconnect: true,
        busy: false,
      };
    case 'cannotReconnect':
      return {
        message: `This agent cannot resume or load sessions, so this session is read-only.${cached}`,
        canReconnect: false,
        busy: false,
      };
    case 'exited':
      return {
        message: `Agent exited (${issue.signal ? `signal ${issue.signal}` : `code ${issue.code ?? 'unknown'}`}).`,
        canReconnect: true,
        busy: false,
      };
    case 'failed':
      return {
        // #152: a remembered failure is not retried on the next window load.
        message: node.record.reconnectFailed
          ? `Reconnecting failed: ${issue.message}. Sunbeam will not retry automatically.${cached}`
          : `Reconnecting failed: ${issue.message}`,
        canReconnect: true,
        busy: false,
        canStartNew: true,
        canArchive: !node.record.archived,
      };
    case undefined:
      return {
        message: node.record.archived
          ? `Archived — the agent is not running.${cached}`
          : `Disconnected — the agent for this session is not running.${cached}`,
        canReconnect: true,
        busy: false,
      };
  }
}

/** Header settings (#37), in the Sessions panel's order: Model, Thought Level, Mode, then Speed (#88). */
const HEADER_SETTINGS = [
  ['model', 'Model', 'Model'],
  ['thought_level', 'Thought Level', 'Thought'],
  ['mode', 'Mode', 'Mode'],
  ['speed', 'Speed', 'Speed'],
] as const;

function headerSettings(node: SessionNode, editable: boolean): HeaderSetting[] {
  return HEADER_SETTINGS.flatMap(([category, label, short]) => {
    const view = getConfig(node, category);
    return view
      ? [{ optionId: view.option.id, label, short, value: resolvedLabel(view), editable }]
      : [];
  });
}

/** The banner of a temporary session's chat (#134). */
function temporaryBanner(
  store: SessionStore,
  info: TemporaryInfo,
): { originId: string; originTitle: string; state: string } {
  const origin = store.getSession(info.originId);
  const state =
    info.state === 'running' ? 'running' : info.state === 'done' ? 'finished' : info.state;
  return {
    originId: info.originId,
    originTitle: origin ? nodeTitle(store, origin.id) : 'a removed session',
    state,
  };
}

/** Why a session's composer is disabled (disconnected, reconnecting, read-only); undefined when it is enabled. */
export function composerDisabledReason(session: SessionLive): string | undefined {
  // #180: what is typed meanwhile would be lost with the tab, which shows the new session next.
  if (session.replacing) return 'Starting a new session in place of this one…';
  if (session.connected) return undefined;
  if (session.issue?.kind === 'reconnecting') return 'Reconnecting…';
  if (session.issue?.kind === 'cannotReconnect')
    return 'Read-only: this agent cannot resume sessions. Start a New Session to chat.';
  return 'Disconnected — reconnect to continue this session.';
}

/** The most prompt suggestions the composer shows (#88 review): the agent's first ones; more could crowd it out. */
export const PROMPT_SUGGESTIONS_MAX = 6;

/** Header, composer and pending cards of a node's chat; the host adds the settings (`showToolCalls`, `showWalkthroughs`, `showPlans`). */
export function chatView(
  ctx: ChatContext,
  node: SessionNode,
): Omit<ChatView, 'showToolCalls' | 'showWalkthroughs' | 'showPlans' | 'testMode'> {
  const { store } = ctx;
  const status = statusOf(store, node);
  const root = store.rootOf(node.id);
  const harness = root ? harnessName(root, ctx.harnessDisplayName(root.record.harnessId)) : '';
  const connected = root?.connected === true;
  // Temporary and delegate sessions (#134, #29) keep the settings they were started with.
  const settings = headerSettings(
    node,
    connected && node.kind === 'session' && userDriven(node.record),
  );
  // The model is in the settings when the node exposes one; a subagent without its own shows its parent's.
  const model = settings.some((s) => s.label === 'Model')
    ? undefined
    : root
      ? modelLabel(root)
      : undefined;
  // An async question left open after the turn (#84) is not a running turn.
  const running = turnActive(node);
  const isSession = node.kind === 'session';
  const temporary = node.kind === 'session' ? temporaryOf(node.record) : undefined;
  const delegate = node.kind === 'session' ? delegateOf(node.record) : undefined;
  const caller = delegate && store.getSession(delegate.callerId);
  const inFlight = node.kind === 'session' && node.promptInFlight;
  return {
    sessionId: node.id,
    header: {
      title: nodeTitle(store, node.id),
      statusIcon: status.icon,
      statusColor: status.color,
      statusLabel: status.label,
      subtitle: [harness, model].filter((p) => !!p).join(' · '),
      usage: node.usage
        ? {
            used: node.usage.used,
            size: node.usage.size,
            text: formatUsage(node.usage, ctx.locale),
          }
        : undefined,
      settings,
      canCancel: connected && running && (node.kind === 'session' || node.canCancel),
      subagentOf:
        node.kind === 'subagent'
          ? { parentId: node.parentId, parentTitle: nodeTitle(store, node.parentId) }
          : undefined,
      temporaryOf: temporary ? temporaryBanner(store, temporary) : undefined,
      delegateOf:
        delegate && node.kind === 'session'
          ? {
              callerId: delegate.callerId,
              callerTitle: caller ? nodeTitle(store, caller.id) : 'a removed session',
              state: delegateTurnLabel(node),
            }
          : undefined,
      // A delegate (#29) is resumed by its caller's next prompt: being disconnected between turns is normal.
      connection:
        node.kind === 'session' && !temporary && !delegate ? connectionBanner(node) : undefined,
    },
    composer: {
      // A temporary session takes one prompt (#134), a delegate only its caller's (#29): no composer.
      visible: isSession && !temporary && !delegate,
      // While a turn runs the composer stays open: prompts sent then are queued (see `SessionService.submit`).
      enabled: isSession && connected && root.replacing !== true,
      disabledReason: root ? composerDisabledReason(root) : undefined,
      running: inFlight || running,
      queued:
        node.kind === 'session'
          ? node.queuedPrompts.map((q) => ({
              id: q.id,
              text: q.text,
              attachments: q.attachments.map((a) => a.name),
            }))
          : [],
      commands: node.commands.map((c) => ({
        name: c.name,
        description: c.description ?? '',
        hint: c.inputHint,
        setting: node.kind === 'session' ? settingsCommandArgument(node, c.name) : undefined,
      })),
      prompts: isSession && root ? (ctx.prompts?.(root.id) ?? []) : [],
      history: isSession ? promptHistory(node.transcript, MAX_HISTORY) : [],
      canCycleMode:
        isSession && connected && userDriven(node.record) && nextMode(node) !== undefined,
      canSteer:
        node.kind === 'session' &&
        connected &&
        (inFlight || running) &&
        node.capabilities?.steering === true,
      acceptsImages: node.kind === 'session' && node.capabilities?.images === true,
      committee:
        isSession && root && ctx.committee
          ? ctx.committee(root.id)
          : { enabled: false, title: 'Review branch with committee' },
      // #88: they answer the last turn; the host drops them when the setting is off.
      promptSuggestions:
        node.kind === 'session' && !temporary && !delegate && connected && !(inFlight || running)
          ? (node.promptSuggestions ?? []).slice(0, PROMPT_SUGGESTIONS_MAX)
          : [],
      promptSuggestionsSeq: node.promptSuggestionsSeq ?? 0,
    },
    pendingKeys: node.pendingRequests.map((r) => r.key),
  };
}
