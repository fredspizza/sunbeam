/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type SessionRoots } from '../acp/types';
import { Emitter } from '../util/emitter';
import { type Logger } from '../util/logger';
import { isRecord, shiftFileOffsets } from './adapters/common';
import { type InternalEvent, type Patch, type SubagentPatch, type ToolCallPatch } from './events';
import { ModifiedFilesTracker } from './ModifiedFilesTracker';
import { nextChecklistStart } from './plans';
import {
  type DelegationItem,
  restoreCards,
  setAsideCards,
  type SetAsideCards,
} from './replayCards';
import { deriveState, mostUrgent } from './stateDeriver';
import { buildTurnSummary, currentTurnItems, turnDidWork, turnStart } from './turnSummary';
import {
  emptySessionData,
  type ConnectionIssue,
  type ElicitationAnswers,
  type Interaction,
  type InteractionDetail,
  type PendingRequest,
  type PromptAttachment,
  type QueuedPrompt,
  type RunState,
  type SessionLive,
  type SessionNode,
  type SessionRecord,
  type SubagentNode,
  type TerminalExitStatus,
  type TerminalState,
  type CachedHistory,
  type DelegationCard,
  type QuotaSnapshot,
  type ShellChanges,
  type ToolCall,
  type TranscriptItem,
  type TurnScope,
} from './types';
import { type WorktreeProbe } from './worktreeProbe';

export type ChangeKey =
  | 'title'
  | 'state'
  | 'config'
  | 'modes'
  | 'usage'
  | 'quota'
  | 'plans'
  | 'toolCalls'
  | 'files'
  | 'subagents'
  | 'pending'
  | 'transcript'
  | 'commands'
  | 'suggestions'
  | 'record'
  | 'connection'
  | 'worktree'
  | 'branch'
  | 'queue';

export interface SessionChange {
  sessionId: string;
  keys: ChangeKey[];
}

/**
 * A change the account quota of a harness depends on (#183 review): a top-level session's quota snapshot was set,
 * its connection went up or down, or it was removed. Immediate and in order, unlike the batched session changes,
 * so no snapshot or disconnect is lost between two flushes.
 */
export interface QuotaSourceChange {
  sessionId: string;
  harnessId: string;
  kind: 'quota' | 'connection' | 'removed';
}

export interface ToolCallChange {
  sessionId: string;
  toolCall: ToolCall;
}

export interface SessionStoreOptions {
  logger: Logger;
  /** UI-facing change events are coalesced for this long (default 50 ms). */
  debounceMs?: number | undefined;
  worktreeProbe?: WorktreeProbe | undefined;
  /** Max transcript items kept in memory per session (oldest dropped). */
  maxTranscript?: number | undefined;
  /** Max terminal output kept per terminal, in characters (the start is dropped; default 1 MiB). */
  maxTerminalOutput?: (() => number) | undefined;
  now?: (() => Date) | undefined;
}

type MessageItem = Extract<TranscriptItem, { kind: 'message' }>;

/** Maximum number of recent transcript items searched when merging message chunks. */
const MERGE_WINDOW = 50;
/** Default terminal output kept per terminal for the chat (the tail). */
export const DEFAULT_MAX_TERMINAL_OUTPUT = 1024 * 1024;

type SentFilesItem = Extract<TranscriptItem, { kind: 'files' }>;

/** A tool's own name (`send_file`, `mcp__sunbeam__send_file`, …) or its title, not a mention in other text. */
interface AnchorTool {
  name: RegExp;
  title: string;
}
const SEND_FILE: AnchorTool = {
  name: /(^|__|[^A-Za-z0-9_])send_file$/,
  title: 'Send file to the user',
};
/** Browser screenshots go after their own `screenshot_page` call, never a `send_file` one (#265 review). */
const SCREENSHOT_PAGE: AnchorTool = {
  name: /(^|__|[^A-Za-z0-9_])screenshot_page$/,
  title: 'Screenshot page',
};

/**
 * The tool call sent files go after (#187): a call of `tool` in the current turn (after the last prompt or turn end)
 * that is still pending or in progress and has no files yet; the newest one if several. Undefined when there is
 * none (e.g. its `tool_call` has not arrived yet): the files then go at the end.
 */
function sendFileAnchor(node: SessionNode, tool: AnchorTool = SEND_FILE): string | undefined {
  const used = new Set<string>();
  for (let i = node.transcript.length - 1; i >= 0; i--) {
    const t = node.transcript[i];
    if (!t) continue;
    if (t.kind === 'turnEnd' || t.kind === 'divider') return undefined;
    if (t.kind === 'message' && t.role === 'user') return undefined;
    if (t.kind === 'files' && t.afterToolCallId) used.add(t.afterToolCallId);
    if (t.kind !== 'toolCall' || used.has(t.toolCallId)) continue;
    const tc = node.toolCalls.get(t.toolCallId);
    if (!tc || (tc.status !== undefined && tc.status !== 'pending' && tc.status !== 'in_progress'))
      continue;
    const names = [tc.name, tc.title].map((n) => n?.trim() ?? '');
    if (names.some((n) => tool.name.test(n) || n === tool.title)) return tc.toolCallId;
  }
  return undefined;
}

/**
 * #303: the items of the turn a stop interrupted. Open: the current turn. Ended by the agent meanwhile: the turn
 * before its last turn end (and that end's index, for its walkthrough).
 */
function stoppedTurnItems(
  transcript: readonly TranscriptItem[],
  open: boolean,
): { items: TranscriptItem[]; turnEndIndex?: number | undefined } {
  if (open) return { items: currentTurnItems(transcript) };
  let end = transcript.length - 1;
  while (end >= 0 && transcript[end]?.kind !== 'turnEnd') end--;
  if (end < 0) return { items: [] };
  return { items: currentTurnItems(transcript.slice(0, end)), turnEndIndex: end };
}

/** How a reconnect treats the existing transcript: rebuilt from a replay, or kept (resume without replay). */
export type ReconnectMode = 'replay' | 'keep';

function decodeBase64(data: string): string {
  return Buffer.from(data, 'base64').toString('utf8');
}

/**
 * The single source of truth for every top-level session and every subagent (any depth). Fed by protocol
 * adapters (`apply`) and by `SessionService` (connection, prompts, pending interactions, fs writes).
 * Views read from here only.
 */
export class SessionStore {
  private readonly nodes = new Map<string, SessionNode>();
  private readonly trackers = new Map<string, ModifiedFilesTracker>();
  private readonly pendingKeys = new Map<string, Set<ChangeKey>>();
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private fsWriteSeq = 0;
  private queueSeq = 0;
  private readonly probes = new Set<Promise<void>>();
  /** Streaming UTF-8 decoders for v2 terminal output chunks, by `<nodeId>|<terminalId>`. */
  private readonly decoders = new Map<string, TextDecoder>();
  /** Echoed v1 prompt text seen so far in the turn in flight, by session. */
  private readonly echoes = new Map<string, string>();
  /** v2 steered prompts (#84) whose `user_message` has not arrived yet: message IDs per session. */
  private readonly steeredIds = new Map<string, Set<string>>();
  /**
   * v2 generated prompts (#231) sent with `session/prompt` whose `user_message` has not arrived yet: the name, and
   * the text sent, which the message must match (the agent reports the message ID only once the turn ends).
   */
  private readonly pendingTitles = new Map<string, { title: string; text: string }>();
  /** v2 user messages named by ID (#231) before they arrived (a steer response): name per message ID, per session. */
  private readonly titledIds = new Map<string, Map<string, string>>();
  /**
   * v2 user messages named from their first chunk (#231), until the turn's end confirms the ID: the message and
   * the text sent. The name is dropped when the message stops matching or the confirmed ID is another one.
   */
  private readonly provisionalTitles = new Map<string, { item: MessageItem; text: string }>();
  /** Top-level sessions whose history is being replayed (`session/load`, v2 resume with replay). */
  private readonly replaying = new Set<string>();
  /**
   * Sessions reconnected with a replay whose first live turn has not started (#352 review): until then, a subagent's
   * own `replay_complete` ends its replay. Later markers are ignored, so they never move a live child's terminals.
   */
  private readonly childReplayOpen = new Set<string>();
  /**
   * `send_file` items (#187) of sessions whose history is being replayed: the replay does not have them, so they go
   * back after their tool call when it is replayed (or at the end).
   */
  private readonly sentFilesStash = new Map<string, SentFilesItem[]>();
  /** Only the original chat owns these cards. ACP history cannot replay their findings. */
  private readonly delegationStash = new Map<string, SetAsideCards>();
  /** A v2 agent may not have echoed the user's clear command yet. */
  private readonly clearedDelegations = new WeakSet<DelegationItem>();
  /** Subagent IDs already flagged as colliding with another session's node (#20), so it is noted once. */
  private readonly collisions = new Set<string>();

  private readonly sessionEmitter = new Emitter<SessionChange>();
  private readonly treeEmitter = new Emitter<void>();
  private readonly recordEmitter = new Emitter<SessionRecord>();
  private readonly toolCallEmitter = new Emitter<ToolCallChange>();
  private readonly quotaSourceEmitter = new Emitter<QuotaSourceChange>();
  private readonly queueEmitter = new Emitter<string>();
  private readonly closeRequestEmitter = new Emitter<string>();
  /** Debounced, per-session change keys. */
  readonly onDidChangeSession = this.sessionEmitter.event;
  /** Debounced: something in the session tree changed. */
  readonly onDidChangeTree = this.treeEmitter.event;
  /** Immediate: a persisted record changed (persistence debounces its own writes). */
  readonly onDidChangeRecord = this.recordEmitter.event;
  /** Immediate: a live tool call was created or updated (not during history replay); for timing-sensitive work (#112). */
  readonly onDidUpdateToolCall = this.toolCallEmitter.event;
  /** Immediate: see `QuotaSourceChange` (#183). */
  readonly onDidChangeQuotaSource = this.quotaSourceEmitter.event;
  /**
   * Immediate (#316): the queued, restored or sending prompts of a top-level session changed (its id), so they can
   * be saved before a window that closes now takes them along.
   */
  readonly onDidChangeQueue = this.queueEmitter.event;
  /**
   * Immediate: a request card of this session got its outcome (answered or cancelled). Fired before the answer
   * reaches the agent, so the transcript cache can save it at once (#317).
   */
  readonly onDidCloseRequest = this.closeRequestEmitter.event;

  private readonly debounceMs: number;
  private readonly maxTranscript: number;
  private readonly now: () => Date;

  constructor(private readonly options: SessionStoreOptions) {
    this.debounceMs = options.debounceMs ?? 50;
    this.maxTranscript = options.maxTranscript ?? 2000;
    this.now = options.now ?? (() => new Date());
  }

  // ---------------- queries ----------------

  get(id: string): SessionNode | undefined {
    return this.nodes.get(id);
  }

  getSession(id: string): SessionLive | undefined {
    const n = this.nodes.get(id);
    return n?.kind === 'session' ? n : undefined;
  }

  topLevel(): SessionLive[] {
    return [...this.nodes.values()].filter((n): n is SessionLive => n.kind === 'session');
  }

  children(id: string): SubagentNode[] {
    return (this.nodes.get(id)?.children ?? [])
      .map((c) => this.nodes.get(c))
      .filter((n): n is SubagentNode => n?.kind === 'subagent');
  }

  /** The top-level session owning `id` (itself for a top-level session). */
  rootOf(id: string): SessionLive | undefined {
    let node = this.nodes.get(id);
    for (let i = 0; node && i < 1000; i++) {
      if (node.kind === 'session') return node;
      node = this.nodes.get(node.parentId);
    }
    return undefined;
  }

  /** IDs of `id` and all its descendants. */
  subtree(id: string): string[] {
    const out: string[] = [];
    const visit = (n: string) => {
      if (out.includes(n)) return;
      out.push(n);
      for (const c of this.nodes.get(n)?.children ?? []) visit(c);
    };
    if (this.nodes.has(id)) visit(id);
    return out;
  }

  /** Effective cwd/additionalDirectories; subagents inherit each field separately from their parent's effective value. */
  effectiveRoots(id: string): SessionRoots | undefined {
    const node = this.nodes.get(id);
    if (!node) return undefined;
    if (node.kind === 'session') {
      return { cwd: node.record.cwd, additionalDirectories: node.record.additionalDirectories };
    }
    const parent = this.effectiveRoots(node.parentId);
    return {
      cwd: node.cwd ?? parent?.cwd ?? '',
      additionalDirectories: node.additionalDirectories ?? parent?.additionalDirectories ?? [],
    };
  }

  /** Most urgent state of the session and its descendants (badges, parent icons). */
  aggregateState(id: string): RunState | undefined {
    return mostUrgent(this.subtree(id).map((n) => this.nodes.get(n)?.state));
  }

  /** "Unseen result" (§6.4): the last turn ended with `end_turn` after the user last viewed it. */
  isUnseen(id: string): boolean {
    const node = this.nodes.get(id);
    if (!node?.lastTurnEndedAt || node.stopReason !== 'end_turn' || node.state !== 'idle')
      return false;
    const viewed =
      node.kind === 'session' ? node.record.lastViewedTurnAt : this.viewedSubagents.get(id);
    return !viewed || viewed < node.lastTurnEndedAt;
  }

  private readonly viewedSubagents = new Map<string, string>();

  // ---------------- lifecycle ----------------

  addSession(
    record: SessionRecord,
    info: Partial<
      Pick<
        SessionLive,
        'protocolVersion' | 'agentInfo' | 'capabilities' | 'agentInstructions' | 'mcpSetup'
      >
    > & {
      connected: boolean;
    },
  ): SessionLive {
    const existing = this.getSession(record.id);
    const node: SessionLive = existing ?? {
      ...emptySessionData(record.id),
      kind: 'session',
      record: { ...record },
      connected: false,
      promptInFlight: false,
      queuedPrompts: [],
    };
    node.record = { ...record };
    node.title ??= record.title;
    node.protocolVersion = info.protocolVersion ?? node.protocolVersion;
    node.agentInfo = info.agentInfo ?? node.agentInfo;
    node.capabilities = info.capabilities ?? node.capabilities;
    node.agentInstructions = info.agentInstructions ?? node.agentInstructions;
    node.mcpSetup = info.mcpSetup ?? node.mcpSetup;
    node.connected = info.connected;
    this.nodes.set(record.id, node);
    this.recompute(record.id);
    this.changed(record.id, 'record', 'connection', 'state');
    return node;
  }

  /** Removes a session (or a subagent) and all its descendants; the persisted record is the caller's job. */
  removeSession(id: string): void {
    const node = this.nodes.get(id);
    if (node?.kind === 'subagent') {
      const parent = this.nodes.get(node.parentId);
      if (parent) {
        parent.children = parent.children.filter((c) => c !== id);
        this.changed(parent.id, 'subagents');
      }
    }
    for (const n of this.subtree(id)) {
      const removed = this.nodes.get(n);
      if (removed?.kind === 'session')
        this.quotaSourceEmitter.fire({
          sessionId: n,
          harnessId: removed.record.harnessId,
          kind: 'removed',
        });
      this.nodes.delete(n);
      this.trackers.delete(n);
      this.pendingKeys.delete(n);
      this.replaying.delete(n);
      this.sentFilesStash.delete(n);
      this.delegationStash.delete(n);
      this.childReplayOpen.delete(n);
    }
    this.schedule();
  }

  /** Current branch of a session or subagent (from `GitService`). */
  setBranch(id: string, branch: string | undefined): void {
    const node = this.nodes.get(id);
    if (!node || node.branch === branch) return;
    node.branch = branch;
    this.changed(id, 'branch');
  }

  /** Git state of the node's repository changed (commits, branch switch): views re-read git data. */
  gitChanged(id: string): void {
    if (this.nodes.has(id)) this.changed(id, 'branch');
  }

  updateRecord(id: string, patch: Partial<Omit<SessionRecord, 'id'>>): SessionRecord | undefined {
    const s = this.getSession(id);
    if (!s) return undefined;
    s.record = { ...s.record, ...patch };
    this.recordEmitter.fire({ ...s.record });
    this.changed(id, 'record');
    return s.record;
  }

  markViewed(id: string): void {
    const at = this.now().toISOString();
    const node = this.nodes.get(id);
    if (!node) return;
    if (node.kind === 'session') this.updateRecord(id, { lastViewedTurnAt: at });
    else this.viewedSubagents.set(id, at);
    this.changed(id, 'state');
  }

  /** Reconnect progress, or why the session is disconnected (undefined clears it). */
  setIssue(id: string, issue: ConnectionIssue | undefined): void {
    const s = this.getSession(id);
    if (!s) return;
    s.issue = issue;
    this.changed(id, 'connection', 'state');
  }

  /** Sessions currently reconnecting (status bar progress). */
  reconnectingCount(): number {
    return this.topLevel().filter((s) => s.issue?.kind === 'reconnecting').length;
  }

  /**
   * Shows a session's cached transcript (phase 8) while it is disconnected: the items, the tool calls, plans
   * and request cards they refer to. Requests that were still pending when the cache was written can no longer
   * be answered; they show "No answer recorded", not "Not answered": the answer may have reached the agent after
   * the last write (#317). Cached tool calls add no modified files and cached plans no current plan: the Session Info
   * panel shows only this session run (#41, #43).
   */
  hydrate(id: string, cached: CachedHistory): void {
    const s = this.getSession(id);
    if (!s || s.transcript.length) return;
    s.transcript = [
      { kind: 'divider', label: 'Earlier history from local cache' },
      ...cached.items.slice(-this.maxTranscript),
    ];
    for (const tc of cached.toolCalls) s.toolCalls.set(tc.toolCallId, tc);
    // Cached plans are for the chat only: the Session Info panel shows live plans (#43).
    for (const p of cached.plans) s.plans.set(p.planId, p);
    // Before #317 the fallback was "Not answered", and caches written since a restore saved it as the outcome.
    for (const i of cached.interactions)
      s.interactions.set(i.key, {
        ...i,
        outcome:
          i.outcome === undefined || i.outcome === 'Not answered'
            ? 'No answer recorded'
            : i.outcome,
      });
    // Terminal headers only (#115 review): the command and exit status, without the output.
    for (const t of cached.terminals ?? []) s.terminals.set(t.terminalId, t);
    this.markEarlierTerminals(s);
    s.history = 'cache';
    this.changed(id, 'transcript', 'toolCalls', 'plans');
  }

  /**
   * Prepares a top-level session for re-attachment (phase 8). Subagents are dropped: the agent re-announces
   * the ones that still exist, and children not re-announced are not shown. `replay` clears the transcript
   * and everything derived from it, which the agent's history replay rebuilds; until `endReplay`, subagent
   * updates are historical and grant no capabilities or confirmed state.
   */
  beginReconnect(id: string, mode: ReconnectMode): void {
    const s = this.getSession(id);
    if (!s) return;
    for (const child of [...s.children]) this.removeSession(child);
    s.children = [];
    s.pendingRequests = [];
    s.promptInFlight = false;
    s.reportedState = undefined;
    s.turnStart = undefined;
    // #88: they answered the old connection's last turn; replayed ones are ignored, so none come back.
    s.promptSuggestions = undefined;
    this.echoes.delete(id);
    this.steeredIds.delete(id);
    this.pendingTitles.delete(id);
    this.titledIds.delete(id);
    this.provisionalTitles.delete(id);
    // A restarted session starts with no modified files and no current plan, whatever the mode (#41, #43).
    s.modifiedFiles.clear();
    this.trackers.delete(id);
    s.currentPlanId = undefined;
    s.currentChecklistId = undefined;
    s.checklistStart = undefined;
    s.hasHadPlan = undefined;
    if (mode === 'replay') {
      const sent = s.transcript.filter((t): t is SentFilesItem => t.kind === 'files');
      if (sent.length) this.sentFilesStash.set(id, sent);
      else this.sentFilesStash.delete(id);
      // A replay that starts over keeps the cards of the first one: the half-replayed transcript has none.
      if (!this.delegationStash.has(id))
        this.delegationStash.set(
          id,
          setAsideCards(s.transcript, (item) => this.clearedDelegations.has(item)),
        );
      s.transcript = [];
      s.toolCalls.clear();
      s.plans.clear();
      s.terminals.clear();
      s.interactions.clear();
      for (const key of [...this.decoders.keys()])
        if (key.startsWith(`${id}|`)) this.decoders.delete(key);
      this.replaying.add(id);
      this.childReplayOpen.add(id);
    } else {
      this.childReplayOpen.delete(id);
      this.markEarlierTerminals(s);
    }
    this.recompute(id);
    this.changed(
      id,
      'transcript',
      'toolCalls',
      'plans',
      'files',
      'subagents',
      'pending',
      'state',
      'suggestions',
    );
  }

  /**
   * The replay of a reconnect ended: `completed` when the response arrived or the v2 `replay_complete` marker
   * on the root; false when it was abandoned (the transcript is incomplete and will be replaced).
   */
  endReplay(id: string, completed: boolean): void {
    const s = this.getSession(id);
    if (!s || !this.replaying.delete(id)) return;
    const sent = this.sentFilesStash.get(id) ?? [];
    this.sentFilesStash.delete(id);
    const cards = this.delegationStash.get(id);
    this.delegationStash.delete(id);
    if (completed) {
      s.history = 'replay';
      // Files whose tool call the replay did not bring back go at the end; browser screenshots are dropped (their
      // conversation is gone, e.g. after `/clear`, and the agent's history keeps its own copy; #265 review).
      for (const item of sent) if (!item.screenshot) this.pushTranscript(s, item);
      const unplaced = cards ? restoreCards(s.transcript, cards) : 0;
      if (unplaced)
        this.options.logger.info(
          `Session ${id}: the replay has no prompts; ${unplaced} run card(s) moved to the end`,
        );
      this.limitTranscript(s);
    } else {
      s.transcript = [];
      s.history = undefined;
    }
    // Replayed terminals (subagents' too) belong to the earlier process (#351, #352).
    for (const n of this.subtree(id)) {
      const node = this.nodes.get(n);
      if (node) this.markEarlierTerminals(node);
      if (n !== id) this.changed(n, 'transcript');
    }
    this.changed(id, 'transcript');
  }

  isReplaying(id: string): boolean {
    return this.replaying.has(id);
  }

  /**
   * A `/clear` prompt starts a new conversation: empties the modified files and the current plan of a node and
   * its subagents (#41, #43). Later updates of tool calls from before the clear are counted again only if they
   * bring new evidence; the chat keeps every plan.
   */
  startNewConversation(id: string): void {
    for (const nodeId of this.subtree(id)) {
      const node = this.nodes.get(nodeId);
      if (!node) continue;
      for (const t of node.transcript) if (t.kind === 'delegation') this.clearedDelegations.add(t);
      this.delegationStash.delete(nodeId);
      if (node.modifiedFiles.size) {
        node.modifiedFiles.clear();
        this.changed(nodeId, 'files');
      }
      if (
        node.currentPlanId !== undefined ||
        node.currentChecklistId !== undefined ||
        node.hasHadPlan
      ) {
        node.currentPlanId = undefined;
        node.currentChecklistId = undefined;
        node.checklistStart = undefined;
        node.hasHadPlan = undefined;
        this.changed(nodeId, 'plans');
      }
    }
  }

  /** Adds a divider line to a node's transcript (e.g. "Reconnected"). */
  addDivider(id: string, label: string): void {
    const node = this.nodes.get(id);
    if (!node) return;
    this.pushTranscript(node, { kind: 'divider', label });
    this.changed(id, 'transcript');
  }

  /**
   * Files an agent sent with `send_file` (#187), shown after the `send_file` tool call in flight, else at the end;
   * with `screenshot`, a browser screenshot after its `screenshot_page` call. Returns false for an unknown node.
   */
  addSentFiles(
    id: string,
    files: unknown[],
    caption?: string,
    opts?: { screenshot?: boolean },
  ): boolean {
    const node = this.nodes.get(id);
    if (!node) return false;
    const screenshot = opts?.screenshot === true;
    const afterToolCallId = sendFileAnchor(node, screenshot ? SCREENSHOT_PAGE : SEND_FILE);
    const item: SentFilesItem = {
      kind: 'files',
      files,
      ...(caption ? { caption } : {}),
      ...(afterToolCallId ? { afterToolCallId } : {}),
      ...(screenshot ? { screenshot: true as const } : {}),
    };
    const at = afterToolCallId
      ? node.transcript.findIndex((t) => t.kind === 'toolCall' && t.toolCallId === afterToolCallId)
      : -1;
    // Right after the tool call, behind any files it already sent.
    let insert = at < 0 ? node.transcript.length : at + 1;
    while (node.transcript[insert]?.kind === 'files') insert++;
    if (insert >= node.transcript.length) this.pushTranscript(node, item);
    else node.transcript.splice(insert, 0, item);
    this.changed(id, 'transcript');
    return true;
  }

  /** Adds the card of a temporary session's run (#134) to the original session's chat. */
  addDelegation(originId: string, card: DelegationCard): void {
    const node = this.getSession(originId);
    if (!node) return;
    const item: DelegationItem = { kind: 'delegation', ...card };
    const cards = this.delegationStash.get(originId);
    if (cards) cards.cards.set(item.runId, { item, turn: undefined });
    else this.pushTranscript(node, item);
    this.changed(originId, 'transcript');
  }

  /**
   * Updates the card of run `runId` in place (its chat item keeps its identity). An empty patch only re-renders it
   * (the temporary session's state, which the card shows, changed).
   */
  updateDelegation(originId: string, runId: string, patch: Partial<DelegationCard>): void {
    const node = this.getSession(originId);
    if (!node) return;
    const item =
      node.transcript.find(
        (t): t is DelegationItem => t.kind === 'delegation' && t.runId === runId,
      ) ?? this.delegationStash.get(originId)?.cards.get(runId)?.item;
    if (!item) return;
    Object.assign(item, patch);
    this.changed(originId, 'transcript');
  }

  /** Connection up/down for a top-level session's whole tree. Down → every session in the tree is `unknown`. */
  /** Replaces the root's quota snapshot (a full snapshot, never merged; `undefined` = unknown). Fires `quota`. */
  setQuota(rootId: string, snapshot: QuotaSnapshot | undefined): void {
    const root = this.getSession(rootId);
    if (!root || (root.quota === undefined && snapshot === undefined)) return;
    root.quota = snapshot;
    this.quotaSourceEmitter.fire({
      sessionId: rootId,
      harnessId: root.record.harnessId,
      kind: 'quota',
    });
    for (const id of this.subtree(rootId)) this.changed(id, 'quota');
  }

  setConnected(rootId: string, connected: boolean): void {
    const root = this.getSession(rootId);
    if (!root) return;
    root.connected = connected;
    if (connected) root.issue = undefined;
    if (!connected) {
      root.promptInFlight = false;
      // Never send queued prompts to a reconnected agent unasked: hand them back to the composer.
      this.restoreQueue(rootId);
    }
    this.quotaSourceEmitter.fire({
      sessionId: rootId,
      harnessId: root.record.harnessId,
      kind: 'connection',
    });
    for (const id of this.subtree(rootId)) {
      this.recompute(id);
      this.changed(id, 'connection', 'state');
    }
  }

  // ---------------- prompt queue ----------------

  /** Queues a prompt typed while the session was busy; returns its id. */
  enqueuePrompt(
    id: string,
    text: string,
    attachments: PromptAttachment[],
    title?: string,
    turn?: TurnScope,
  ): string | undefined {
    const s = this.getSession(id);
    if (!s) return undefined;
    const queuedId = `q${++this.queueSeq}`;
    s.queuedPrompts.push({
      id: queuedId,
      text,
      attachments,
      ...(title ? { title } : {}),
      ...(turn ? { turn } : {}),
    });
    this.queueChanged(id);
    return queuedId;
  }

  /**
   * Removes one queued prompt (oldest when `queuedId` is omitted) and returns it. `sending` (#316): it is about to be
   * sent; it stays `sendingPrompt` until `sentQueuedPrompt`.
   */
  takeQueuedPrompt(
    id: string,
    queuedId?: string,
    { sending = false }: { sending?: boolean } = {},
  ): QueuedPrompt | undefined {
    const s = this.getSession(id);
    if (!s) return undefined;
    const index = queuedId === undefined ? 0 : s.queuedPrompts.findIndex((q) => q.id === queuedId);
    if (index < 0 || index >= s.queuedPrompts.length) return undefined;
    const [taken] = s.queuedPrompts.splice(index, 1);
    if (sending) s.sendingPrompt = taken;
    this.queueChanged(id);
    return taken;
  }

  /**
   * #316: the prompt `takeQueuedPrompt` marked as sending is done with: its turn ended, or `handBack` when it was not
   * sent after all (`queue`: first in line again) or failed (`composer`, `maybeSent` when its request may have
   * reached the agent).
   */
  sentQueuedPrompt(
    id: string,
    queuedId: string,
    handBack?: { to: 'queue' } | { to: 'composer'; maybeSent: boolean },
  ): void {
    const s = this.getSession(id);
    const sending = s?.sendingPrompt;
    if (!s || sending?.id !== queuedId) return;
    s.sendingPrompt = undefined;
    if (handBack?.to === 'queue') s.queuedPrompts.unshift(sending);
    else if (handBack)
      s.restoredDraft = this.mergedDraft([
        ...(s.restoredDraft ? [s.restoredDraft] : []),
        { ...sending, ...(handBack.maybeSent ? { maybeSent: true } : {}) },
      ]);
    this.queueChanged(id);
  }

  /** Moves every queued prompt into the restored draft (cancel, disconnect), so none is sent unasked. */
  restoreQueue(id: string): void {
    const s = this.getSession(id);
    if (!s?.queuedPrompts.length) return;
    s.restoredDraft = this.mergedDraft([
      ...(s.restoredDraft ? [s.restoredDraft] : []),
      ...s.queuedPrompts,
    ]);
    s.queuedPrompts = [];
    this.queueChanged(id);
  }

  /**
   * #316: prompts saved by a window that closed go back to the composer, after a draft already restored (oldest
   * first). Never sent unasked.
   */
  restoreSavedPrompts(id: string, prompts: readonly Omit<QueuedPrompt, 'id'>[]): void {
    const s = this.getSession(id);
    if (!s || !prompts.length) return;
    s.restoredDraft = this.mergedDraft([...(s.restoredDraft ? [s.restoredDraft] : []), ...prompts]);
    this.queueChanged(id);
  }

  /**
   * The restored draft, taken by a chat panel to put into its composer. #316: it stays saved as the handed draft
   * until `confirmHandedDraft`.
   */
  takeRestoredDraft(id: string): QueuedPrompt | undefined {
    const s = this.getSession(id);
    const draft = s?.restoredDraft;
    if (!s || !draft) return undefined;
    s.restoredDraft = undefined;
    s.handedDraft = s.handedDraft ? this.mergedDraft([s.handedDraft, draft]) : draft;
    this.queueEmitter.fire(id);
    return s.handedDraft === draft ? draft : { ...draft, id: s.handedDraft.id };
  }

  /** #316: the composer saved its draft after taking `handedId`: the saved copy may go. */
  confirmHandedDraft(id: string, handedId: string): void {
    const s = this.getSession(id);
    if (s?.handedDraft?.id !== handedId) return;
    s.handedDraft = undefined;
    this.queueEmitter.fire(id);
  }

  /**
   * #316: everything waiting for the composer of `id` (handed, restored, queued), moved to `toId`'s restored draft
   * (a session started in its place, #152). Not the prompt being sent: it ends with its turn.
   */
  moveDrafts(id: string, toId: string): void {
    const s = this.getSession(id);
    if (!s || !this.getSession(toId)) return;
    const parts = [
      ...(s.handedDraft ? [s.handedDraft] : []),
      ...(s.restoredDraft ? [s.restoredDraft] : []),
      ...s.queuedPrompts,
    ];
    if (!parts.length) return;
    s.handedDraft = undefined;
    s.restoredDraft = undefined;
    s.queuedPrompts = [];
    this.restoreSavedPrompts(toId, parts);
    this.queueChanged(id);
  }

  /** One draft of several prompts: their texts apart by a blank line, all their attachments and notes. */
  private mergedDraft(parts: readonly Omit<QueuedPrompt, 'id'>[]): QueuedPrompt {
    const droppedImages = parts.flatMap((p) => p.droppedImages ?? []);
    return {
      id: `q${++this.queueSeq}`,
      text: parts
        .map((p) => p.text)
        .filter((t) => t.trim() !== '')
        .join('\n\n'),
      attachments: parts.flatMap((p) => p.attachments),
      ...(droppedImages.length ? { droppedImages } : {}),
      ...(parts.some((p) => p.maybeSent) ? { maybeSent: true } : {}),
    };
  }

  private queueChanged(id: string): void {
    this.changed(id, 'queue');
    this.queueEmitter.fire(id);
  }

  /** #178, #180: see `SessionLive.replacing`. */
  setReplacing(id: string, replacing: boolean): void {
    const s = this.getSession(id);
    if (!s || (s.replacing === true) === replacing) return;
    s.replacing = replacing || undefined;
    this.changed(id, 'state');
  }

  setPromptInFlight(id: string, inFlight: boolean): void {
    const s = this.getSession(id);
    if (!s) return;
    if (inFlight && !s.promptInFlight) this.beginTurn(s);
    s.promptInFlight = inFlight;
    this.echoes.delete(id);
    this.recompute(id);
    this.changed(id, 'state');
  }

  /** v1 prompt response (or any locally known turn end). */
  recordTurnEnd(id: string, stopReason: string | undefined, error?: unknown): void {
    const node = this.nodes.get(id);
    if (!node) return;
    node.stopReason = stopReason;
    node.error = error;
    node.lastTurnEndedAt = this.now().toISOString();
    this.pushTurnEnd(node, stopReason);
    this.recompute(id);
    this.changed(id, 'state', 'transcript');
  }

  /** #303: whether a node's turn is open (started and not ended yet). */
  private turnOpen(node: SessionNode): boolean {
    const reported = node.reportedState?.state;
    return !!node.turnStart || reported === 'running' || reported === 'requires_action';
  }

  /**
   * #303: the nodes of the tree whose turn is open now. Taken when a stop begins (before `session/cancel`), it is
   * the scope of `endStoppedTurns`: only the turns the stop interrupted are touched.
   */
  openTurns(rootId: string): Set<string> {
    const open = new Set<string>();
    for (const id of this.subtree(rootId)) {
      const node = this.nodes.get(id);
      if (node && this.turnOpen(node)) open.add(id);
    }
    return open;
  }

  /**
   * #303: after a stop the user asked for (Archive, Close…), ends the turns that were open when it began
   * (`openTurns`). Their tool calls still pending (or without a status) or in progress end as cancelled. A turn
   * still open gets a cancelled turn end. A turn the agent ended meanwhile (it answered the cancel) keeps its own
   * end; its walkthrough then shows those commands as cancelled. Earlier turns are never touched.
   */
  endStoppedTurns(scope: ReadonlySet<string>): void {
    for (const id of scope) {
      const node = this.nodes.get(id);
      if (!node) continue;
      const open = this.turnOpen(node);
      const { items, turnEndIndex } = stoppedTurnItems(node.transcript, open);
      const cancelled = new Set<string>();
      for (const t of items) {
        if (t.kind !== 'toolCall' || cancelled.has(t.toolCallId)) continue;
        const tc = node.toolCalls.get(t.toolCallId);
        if (
          !tc ||
          (tc.status !== undefined && tc.status !== 'pending' && tc.status !== 'in_progress')
        )
          continue;
        // Set directly, not through `apply`: the diffs it carries were tracked when they arrived.
        const updated: ToolCall = { ...tc, status: 'cancelled' };
        node.toolCalls.set(tc.toolCallId, updated);
        cancelled.add(tc.toolCallId);
        this.toolCallEmitter.fire({ sessionId: id, toolCall: updated });
      }
      if (cancelled.size) this.changed(id, 'toolCalls', 'transcript');
      if (!open) {
        this.cancelSummaryCommands(node, turnEndIndex, cancelled);
        continue;
      }
      if (node.reportedState) node.reportedState = { state: 'idle', stopReason: 'cancelled' };
      node.stopReason = 'cancelled';
      node.error = undefined;
      node.lastTurnEndedAt = this.now().toISOString();
      this.pushTurnEnd(node, 'cancelled');
      this.recompute(id);
      this.changedWithAncestors(id, 'state', 'transcript');
    }
  }

  /** #303: the walkthrough of an ended turn shows the commands the stop cancelled as cancelled, not "unknown". */
  private cancelSummaryCommands(
    node: SessionNode,
    turnEndIndex: number | undefined,
    cancelled: ReadonlySet<string>,
  ): void {
    const end = turnEndIndex === undefined ? undefined : node.transcript[turnEndIndex];
    if (end?.kind !== 'turnEnd' || !end.summary || turnEndIndex === undefined) return;
    const { summary } = end;
    if (!summary.commands.some((c) => cancelled.has(c.toolCallId) && c.outcome === 'unknown'))
      return;
    node.transcript[turnEndIndex] = {
      ...end,
      summary: {
        ...summary,
        commands: summary.commands.map((c) =>
          cancelled.has(c.toolCallId) && c.outcome === 'unknown'
            ? { ...c, outcome: 'cancelled' }
            : c,
        ),
      },
    };
    this.changed(node.id, 'transcript');
  }

  /** A pending permission / elicitation; with `detail`, also a card in the node's transcript. */
  addPending(request: PendingRequest, detail?: InteractionDetail): void {
    const node = this.nodes.get(request.sessionId);
    if (!node) {
      this.options.logger.warn(`Pending ${request.kind} for unknown session ${request.sessionId}`);
      return;
    }
    node.pendingRequests.push(request);
    if (detail) {
      node.interactions.set(request.key, {
        key: request.key,
        sessionId: request.sessionId,
        detail,
        createdAt: request.createdAt,
      });
      this.pushTranscript(node, { kind: 'interaction', key: request.key });
    }
    this.recompute(node.id);
    this.changedWithAncestors(node.id, 'pending', 'state', 'transcript');
  }

  /**
   * The request was answered (`outcome` = what the card shows) or cancelled. `answers`: the submitted
   * values of an accepted form elicitation, kept for the answered card (#95).
   */
  removePending(key: string, outcome?: string, answers?: ElicitationAnswers): void {
    for (const node of this.nodes.values()) {
      const idx = node.pendingRequests.findIndex((r) => r.key === key);
      if (idx >= 0) {
        node.pendingRequests.splice(idx, 1);
        const interaction = node.interactions.get(key);
        if (interaction) {
          interaction.outcome = outcome ?? 'Cancelled';
          if (answers) interaction.answers = answers;
        }
        this.recompute(node.id);
        this.changedWithAncestors(node.id, 'pending', 'state', 'transcript');
        if (interaction) this.closeRequestEmitter.fire(node.id);
        return;
      }
    }
  }

  /** Pending interaction by key (any node). */
  interaction(key: string): Interaction | undefined {
    for (const node of this.nodes.values()) {
      const found = node.interactions.get(key);
      if (found) return found;
    }
    return undefined;
  }

  /** `elicitation/complete`: the agent finished a URL-mode elicitation. */
  completeElicitation(elicitationId: string): void {
    for (const node of this.nodes.values()) {
      for (const i of node.interactions.values()) {
        if (i.detail.kind === 'elicitation' && i.detail.elicitationId === elicitationId) {
          i.completed = true;
          this.changed(node.id, 'transcript');
        }
      }
    }
  }

  /** A client terminal (v1 `terminal/create`) started: its command line and cwd, for its card header (#115). */
  terminalCreated(sessionId: string, terminalId: string, command: string, cwd: string): void {
    const node = this.nodes.get(sessionId);
    if (!node) return;
    const t = this.terminal(node, terminalId);
    t.command = command;
    t.cwd = cwd;
    this.changed(sessionId, 'transcript');
  }

  /** Output of a client terminal (v1 `terminal/create`), streamed into the chat. */
  terminalOutput(sessionId: string, terminalId: string, chunk: string): void {
    const node = this.nodes.get(sessionId);
    if (!node) return;
    const t = this.terminal(node, terminalId);
    this.setOutput(t, t.output + chunk);
    this.changed(sessionId, 'transcript');
  }

  terminalExit(sessionId: string, terminalId: string, exit: TerminalExitStatus): void {
    const node = this.nodes.get(sessionId);
    if (!node) return;
    this.terminal(node, terminalId).exitStatus = exit;
    this.changed(sessionId, 'transcript');
  }

  /** Keeps the tail of terminal output within the cap and marks it truncated. */
  private setOutput(t: TerminalState, text: string): void {
    const max = this.options.maxTerminalOutput?.() ?? DEFAULT_MAX_TERMINAL_OUTPUT;
    if (text.length > max) {
      t.output = text.slice(-max);
      t.truncated = true;
    } else t.output = text;
  }

  /**
   * Terminals without an exit status at a reconnect, after a replay or from the cache belong to an earlier agent
   * process and will never finish (#351). Tool calls can show terminals the store has no state for: a v1 replay
   * brings back only tool calls, and caches written before #115 have no terminals. Those get a stale entry too, or
   * their cards would count as live (#351 review).
   *
   * A v2 agent picks its terminal IDs and a new process may number them from the start again, so every terminal of
   * the earlier process moves aside to a new key, with the tool-call content that shows it (#352). A terminal ID the
   * current connection reports is then a new terminal and leaves the old cards as they were.
   */
  private markEarlierTerminals(node: SessionNode): void {
    for (const tc of node.toolCalls.values())
      for (const id of terminalIds(tc))
        if (!node.terminals.has(id)) node.terminals.set(id, { terminalId: id, output: '' });
    const moved = new Map<string, string>();
    for (const [id, t] of [...node.terminals]) {
      if (t.exitStatus === undefined) t.stale = true;
      if (t.earlier) continue;
      let key = `${id} (earlier)`;
      for (let n = 2; node.terminals.has(key); n++) key = `${id} (earlier ${n})`;
      node.terminals.delete(id);
      t.label ??= id;
      t.terminalId = key;
      t.earlier = true;
      node.terminals.set(key, t);
      moved.set(id, key);
      this.decoders.delete(`${node.id}|${id}`);
    }
    if (!moved.size) return;
    for (const tc of node.toolCalls.values())
      if (terminalIds(tc).some((id) => moved.has(id)))
        tc.content = rekeyTerminals(tc.content, moved);
  }

  /**
   * The terminal to update, created when new. Terminals of an earlier agent process have moved to their own keys
   * (#352), so an ID the current connection reports never updates one of them.
   */
  private terminal(node: SessionNode, terminalId: string): TerminalState {
    let t = node.terminals.get(terminalId);
    if (!t) node.terminals.set(terminalId, (t = { terminalId, output: '' }));
    return t;
  }

  /** Files an `execute` tool call changed, measured around the command (#112). */
  recordShellChanges(sessionId: string, toolCallId: string, changes: ShellChanges): void {
    const node = this.nodes.get(sessionId);
    const tc = node?.toolCalls.get(toolCallId);
    if (!node || !tc) return;
    tc.shellChanges = changes;
    this.addToEndedTurn(node, toolCallId, changes);
    const filesChanged =
      this.tracker(sessionId)?.onShellChanges(toolCallId, changes.files) ?? false;
    if (filesChanged) this.changed(sessionId, 'toolCalls', 'transcript', 'files');
    else this.changed(sessionId, 'toolCalls', 'transcript');
  }

  /** Shell changes measured after their turn ended (the snapshot is async): add them to its walkthrough. */
  private addToEndedTurn(node: SessionNode, toolCallId: string, changes: ShellChanges): void {
    const start = node.transcript.findIndex(
      (t) => t.kind === 'toolCall' && t.toolCallId === toolCallId,
    );
    if (start < 0) return;
    const end = node.transcript.slice(start).find((t) => t.kind === 'turnEnd');
    if (end?.kind !== 'turnEnd' || !end.summary) return;
    for (const f of changes.files) {
      if (!end.summary.files.some((g) => g.path === f.path))
        end.summary.files.push({ path: f.path, kind: f.kind });
    }
  }

  /** `fs/write_text_file` evidence (v1). */
  recordFileWrite(sessionId: string, filePath: string): void {
    const tracker = this.tracker(sessionId);
    this.nodes.get(sessionId)?.turnStart?.fsWrites.push(filePath);
    if (tracker?.onFsWrite(filePath, ++this.fsWriteSeq)) this.changed(sessionId, 'files');
  }

  // ---------------- events from adapters ----------------

  apply(sessionId: string, events: InternalEvent[]): void {
    const node = this.nodes.get(sessionId);
    if (!node) {
      this.options.logger.info(
        `Ignoring ${events.length} update(s) for unknown session ${sessionId}`,
      );
      return;
    }
    if (node.kind === 'session') node.record.lastSeenAt = this.now().toISOString();
    for (const event of events) {
      try {
        this.applyOne(node, event);
      } catch (err) {
        this.options.logger.warn(
          `Failed to apply ${event.type} to ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private applyOne(node: SessionNode, e: InternalEvent): void {
    const id = node.id;
    switch (e.type) {
      case 'MessageChunk': {
        if (this.isEchoOfLocalPrompt(node, e)) return;
        const target = this.findMessage(node, e.role, e.messageId, true);
        if (target) {
          // File cards keep their place in the text (#187): offsets count from the message's start.
          if (e.attachments)
            target.attachments = [
              ...(target.attachments ?? []),
              ...shiftFileOffsets(e.attachments, target.text.length),
            ];
          target.text += e.text;
          this.timeThought(id, target);
          this.checkProvisionalTitle(id, target);
        } else {
          const item: MessageItem = {
            kind: 'message',
            role: e.role,
            ...(e.messageId ? { messageId: e.messageId } : {}),
            text: e.text,
            ...(e.attachments ? { attachments: e.attachments } : {}),
            ...(this.takeSteered(id, e.role, e.messageId) ? { steered: true } : {}),
          };
          this.timeThought(id, item);
          this.nameNewMessage(id, item, false);
          this.pushTranscript(node, item);
        }
        this.changed(id, 'transcript');
        return;
      }
      case 'MessageUpsert': {
        const target = this.findMessage(node, e.role, e.messageId, false);
        const steered = this.takeSteered(id, e.role, e.messageId) || e.steered === true;
        if (target) {
          target.text = e.text;
          target.attachments = e.attachments;
          if (steered) target.steered = true;
          this.timeThought(id, target);
          if (e.title) target.title = e.title;
          else this.checkProvisionalTitle(id, target);
        } else {
          const item: MessageItem = {
            kind: 'message',
            role: e.role,
            messageId: e.messageId,
            text: e.text,
            ...(e.attachments ? { attachments: e.attachments } : {}),
            ...(steered ? { steered: true } : {}),
            ...(e.title ? { title: e.title } : {}),
          };
          this.timeThought(id, item);
          if (!e.title) this.nameNewMessage(id, item, true);
          this.pushTranscript(node, item);
        }
        this.changed(id, 'transcript');
        return;
      }
      case 'ToolCallUpsert': {
        const existing = node.toolCalls.get(e.toolCallId);
        const patch = e.patch.content
          ? { ...e.patch, content: relinkEarlier(node, existing, e.patch.content) }
          : e.patch;
        const tc = mergeToolCall(e.replace ? undefined : existing, e.toolCallId, patch);
        // Measured by the client, not reported by the agent: a full replacement keeps it.
        if (existing?.shellChanges && !tc.shellChanges) tc.shellChanges = existing.shellChanges;
        node.toolCalls.set(e.toolCallId, tc);
        if (!existing) this.pushTranscript(node, { kind: 'toolCall', toolCallId: e.toolCallId });
        const filesChanged = this.tracker(id)?.onToolCall(tc) ?? false;
        if (filesChanged) this.changed(id, 'toolCalls', 'transcript', 'files');
        else this.changed(id, 'toolCalls', 'transcript');
        if (!this.isReplayingTree(id)) this.toolCallEmitter.fire({ sessionId: id, toolCall: tc });
        return;
      }
      case 'ToolCallContentChunk': {
        const tc = node.toolCalls.get(e.toolCallId) ?? mergeToolCall(undefined, e.toolCallId, {});
        if (!node.toolCalls.has(e.toolCallId))
          this.pushTranscript(node, { kind: 'toolCall', toolCallId: e.toolCallId });
        tc.content = [...tc.content, ...relinkEarlier(node, tc, [e.content])];
        node.toolCalls.set(e.toolCallId, tc);
        const filesChanged = this.tracker(id)?.onToolCall(tc) ?? false;
        if (filesChanged) this.changed(id, 'toolCalls', 'files');
        else this.changed(id, 'toolCalls');
        return;
      }
      case 'PlanUpsert': {
        if (!node.plans.has(e.plan.planId))
          this.pushTranscript(node, { kind: 'plan', planId: e.plan.planId });
        const previous = node.plans.get(e.plan.planId);
        node.plans.set(e.plan.planId, e.plan);
        // A plan sent or changed live replaces the one of its kind the Session Info panel shows (#43): a
        // checklist replaces the checklist, any other plan the plan document. Both are shown (#49).
        if (!this.isReplayingTree(id)) {
          if (e.plan.type === 'items') {
            // A finished checklist followed by new entries in the same plan: show only the new ones (#58).
            node.checklistStart =
              node.currentChecklistId === e.plan.planId && 'entries' in e.plan
                ? nextChecklistStart(
                    previous && 'entries' in previous ? previous.entries : undefined,
                    e.plan.entries,
                    node.checklistStart ?? 0,
                  )
                : 0;
            node.currentChecklistId = e.plan.planId;
          } else node.currentPlanId = e.plan.planId;
          node.hasHadPlan = true;
        }
        this.changed(id, 'plans', 'transcript');
        return;
      }
      case 'PlanRemoved':
        if (node.currentChecklistId === e.planId) node.checklistStart = undefined;
        if (node.plans.delete(e.planId))
          this.pushTranscript(node, { kind: 'plan', planId: e.planId, removed: true });
        {
          this.changed(id, 'plans', 'transcript');
          return;
        }
      case 'ConfigOptionsReplaced':
        node.configOptions = e.options;
        {
          this.changed(id, 'config');
          return;
        }
      case 'ModesReplaced':
        node.modes = e.modes;
        {
          this.changed(id, 'modes');
          return;
        }
      case 'ModeChanged':
        node.modes = { current: e.modeId, available: node.modes?.available ?? [] };
        {
          this.changed(id, 'modes');
          return;
        }
      case 'TitleChanged':
        if (e.title !== undefined) {
          node.title = e.title ?? undefined;
          if (node.kind === 'session') this.updateRecord(id, { title: node.title });
        }
        {
          this.changed(id, 'title');
          return;
        }
      case 'UsageChanged':
        {
          const cost = applyPatch(node.usage?.cost, e.cost);
          node.usage = { used: e.used, size: e.size, ...(cost ? { cost } : {}) };
        }
        {
          this.changed(id, 'usage');
          return;
        }
      case 'SubagentUpsert': {
        this.upsertSubagent(node, e.childId, e.patch);
        return;
      }
      case 'SessionMessage': {
        // Merged by message id (#278 review): ACP may send the sender and recipient after the text, as a chunk or a
        // full message without content. A chunk adds its text; a full message with text replaces it; either fills in
        // the sender and recipient. A full message without an id is always new.
        const existing =
          e.chunk || e.messageId
            ? node.transcript
                .slice(-MERGE_WINDOW)
                .find(
                  (t): t is Extract<TranscriptItem, { kind: 'sessionMessage' }> =>
                    t.kind === 'sessionMessage' && t.messageId === e.messageId,
                )
            : undefined;
        if (existing) {
          if (e.chunk) existing.text += e.text;
          else if (e.text) existing.text = e.text;
          if (e.senderSessionId) existing.senderSessionId = e.senderSessionId;
          if (e.recipientSessionId) existing.recipientSessionId = e.recipientSessionId;
        } else {
          this.pushTranscript(node, {
            kind: 'sessionMessage',
            messageId: e.messageId,
            ...(e.senderSessionId ? { senderSessionId: e.senderSessionId } : {}),
            ...(e.recipientSessionId ? { recipientSessionId: e.recipientSessionId } : {}),
            text: e.text,
          });
        }
        this.changed(id, 'transcript');
        return;
      }
      case 'StateChanged': {
        const wasActive = node.state === 'running' || node.state === 'requires_action';
        node.reportedState = e.state;
        if (e.state.state === 'idle') {
          node.stopReason = e.state.stopReason;
          node.error = e.state.error;
          if (wasActive || e.state.stopReason) {
            node.lastTurnEndedAt = this.now().toISOString();
            this.pushTurnEnd(node, e.state.stopReason);
          }
        } else if (
          !wasActive &&
          (e.state.state === 'running' || e.state.state === 'requires_action')
        )
          this.beginTurn(node);
        this.recompute(id);
        this.changedWithAncestors(id, 'state', 'transcript');
        return;
      }
      case 'Notice':
        this.pushTranscript(node, {
          kind: 'notice',
          severity: e.severity,
          title: e.title,
          ...(e.description ? { description: e.description } : {}),
        });
        {
          this.changed(id, 'transcript');
          return;
        }
      case 'CompactionSummaryChunk': {
        const item = [...node.transcript]
          .reverse()
          .find(
            (t): t is Extract<TranscriptItem, { kind: 'compaction' }> =>
              t.kind === 'compaction' && t.compactionId === e.compactionId,
          );
        if (item) item.summary = (item.summary ?? '') + e.text;
        else
          this.pushTranscript(node, {
            kind: 'compaction',
            compactionId: e.compactionId,
            summary: e.text,
          });
        this.changed(id, 'transcript');
        return;
      }
      case 'TerminalUpsert': {
        const t = this.terminal(node, e.terminalId);
        if (e.command !== undefined) t.command = e.command ?? undefined;
        if (e.cwd !== undefined) t.cwd = e.cwd ?? undefined;
        if (e.outputBase64 !== undefined) {
          this.decoders.delete(`${id}|${e.terminalId}`);
          if (e.outputBase64 === null) {
            t.output = '';
            t.truncated = undefined;
          } else this.setOutput(t, decodeBase64(e.outputBase64));
        }
        if (e.exitStatus !== undefined) t.exitStatus = e.exitStatus ?? undefined;
        if (e.canCancel !== undefined) t.canCancel = e.canCancel === true;
        this.changed(id, 'transcript');
        return;
      }
      case 'TerminalOutputChunk': {
        const t = this.terminal(node, e.terminalId);
        const key = `${id}|${e.terminalId}`;
        let decoder = this.decoders.get(key);
        if (!decoder) this.decoders.set(key, (decoder = new TextDecoder('utf-8')));
        // Each chunk is decoded on its own; the streaming decoder keeps split UTF-8 sequences intact.
        this.setOutput(
          t,
          t.output + decoder.decode(Buffer.from(e.dataBase64, 'base64'), { stream: true }),
        );
        this.changed(id, 'transcript');
        return;
      }
      case 'Compaction':
        this.pushTranscript(node, {
          kind: 'compaction',
          compactionId: e.compactionId,
          ...(e.status ? { status: e.status } : {}),
          ...(e.error ? { error: e.error } : {}),
        });
        {
          this.changed(id, 'transcript');
          return;
        }
      case 'CommandsChanged':
        node.commands = e.commands;
        {
          this.changed(id, 'commands');
          return;
        }
      case 'PromptSuggestionsReplaced':
        // Agents should not replay them; any that arrive with history are stale (#88).
        if (this.isReplayingTree(id)) return;
        node.promptSuggestions = e.suggestions.length ? e.suggestions : undefined;
        node.promptSuggestionsSeq = (node.promptSuggestionsSeq ?? 0) + 1;
        this.changed(id, 'suggestions');
        return;
      case 'ReplayComplete':
        // v2: the root's marker ends its replay. A child's own marker can come after the root's, so its replayed
        // terminals are marked stale here too (#351 review).
        if (node.kind === 'session') this.endReplay(id, true);
        else if (this.isReplayingTree(id) || this.childReplayOpen.has(this.rootOf(id)?.id ?? id)) {
          this.markEarlierTerminals(node);
          this.changed(id, 'transcript');
        } else
          this.options.logger.info(`Subagent ${id}: replay_complete outside a replay; ignored`);
        return;
      case 'Unknown':
        this.pushTranscript(node, { kind: 'unknown', variant: e.variant, raw: e.raw });
        {
          this.changed(id, 'transcript');
          return;
        }
    }
  }

  /**
   * v1 agents normally do not echo the prompt during a live turn, so the prompt is recorded locally
   * (`local-<n>`). If one does echo it as `user_message_chunk`, drop the echo instead of showing it twice
   * (#18): chunks are swallowed while they spell out the local prompt of the turn in flight.
   */
  /**
   * Tags a user message as steered (#84). On v2 the agent reports the message (`user_message`) itself, and the
   * prompt response carrying its ID can come before or after that update: a message not seen yet is tagged
   * when it arrives.
   */
  markSteered(id: string, messageId: string): void {
    const node = this.nodes.get(id);
    if (!node) return;
    const target = this.findMessage(node, 'user', messageId, false);
    if (target) {
      target.steered = true;
      this.changed(id, 'transcript');
      return;
    }
    let ids = this.steeredIds.get(id);
    if (!ids) this.steeredIds.set(id, (ids = new Set()));
    ids.add(messageId);
  }

  /** Withdraws a user message shown before it was sent (a v1 steer the agent did not take, #84). */
  removeMessage(id: string, messageId: string): void {
    const node = this.nodes.get(id);
    if (!node) return;
    const idx = node.transcript.findIndex(
      (t) => t.kind === 'message' && t.role === 'user' && t.messageId === messageId,
    );
    if (idx < 0) return;
    node.transcript.splice(idx, 1);
    this.changed(id, 'transcript');
  }

  /**
   * Names the v2 user message that reports the prompt `text` just sent (#231): the next new live user message with
   * that text (a chunk: a start of it, provisionally). `undefined` drops a name no message took (the turn ended).
   */
  expectTitle(id: string, title: string | undefined, text = ''): void {
    this.provisionalTitles.delete(id);
    if (title) this.pendingTitles.set(id, { title, text });
    else this.pendingTitles.delete(id);
  }

  /**
   * Names a v2 user message by its ID (#231), once the agent reports the ID (a steer response, a turn's end). A
   * message not seen yet is named when it arrives. A message another one named provisionally under this name
   * loses it.
   */
  nameMessage(id: string, messageId: string, title: string): void {
    const node = this.nodes.get(id);
    if (!node) return;
    const provisional = this.provisionalTitles.get(id);
    if (provisional?.item.title === title) {
      this.provisionalTitles.delete(id);
      if (provisional.item.messageId !== messageId) {
        delete provisional.item.title;
        this.changed(id, 'transcript');
      }
    }
    const target = this.findMessage(node, 'user', messageId, false);
    if (!target) {
      let titles = this.titledIds.get(id);
      if (!titles) this.titledIds.set(id, (titles = new Map<string, string>()));
      titles.set(messageId, title);
      return;
    }
    if (target.title === title) return;
    target.title = title;
    this.changed(id, 'transcript');
  }

  /**
   * Names a new live user message (#231): by its ID when one was given, else the pending prompt's name when the
   * message is the text sent. `whole`: the message's full text (an upsert), which must equal it; a first chunk
   * need only start it, and is named provisionally. Replayed history is never named.
   */
  private nameNewMessage(id: string, item: MessageItem, whole: boolean): void {
    if (item.role !== 'user' || this.replaying.has(id)) return;
    const titles = item.messageId ? this.titledIds.get(id) : undefined;
    const byId = item.messageId ? titles?.get(item.messageId) : undefined;
    if (titles && item.messageId && byId !== undefined) {
      titles.delete(item.messageId);
      if (!titles.size) this.titledIds.delete(id);
      item.title = byId;
      return;
    }
    const pending = this.pendingTitles.get(id);
    if (!pending) return;
    const sent = pending.text.trim();
    const got = item.text.trim();
    if (whole ? got !== sent : !got || !sent.startsWith(got)) return;
    this.pendingTitles.delete(id);
    item.title = pending.title;
    if (!whole) this.provisionalTitles.set(id, { item, text: sent });
  }

  /**
   * A provisionally named message (#231) that grew or changed away from the text sent loses the name, which waits
   * for the next message again.
   */
  private checkProvisionalTitle(id: string, target: MessageItem): void {
    const provisional = this.provisionalTitles.get(id);
    if (provisional?.item !== target) return;
    if (provisional.text.startsWith(target.text.trim())) return;
    this.provisionalTitles.delete(id);
    if (target.title && !this.pendingTitles.has(id))
      this.pendingTitles.set(id, { title: target.title, text: provisional.text });
    delete target.title;
  }

  private takeSteered(id: string, role: string, messageId: string | undefined): boolean {
    if (role !== 'user' || !messageId) return false;
    const ids = this.steeredIds.get(id);
    if (!ids?.delete(messageId)) return false;
    if (!ids.size) this.steeredIds.delete(id);
    return true;
  }

  private isEchoOfLocalPrompt(
    node: SessionNode,
    e: Extract<InternalEvent, { type: 'MessageChunk' }>,
  ): boolean {
    if (e.role !== 'user' || node.kind !== 'session' || !node.promptInFlight) return false;
    const local = [...node.transcript]
      .reverse()
      .find((t) => t.kind === 'message' && t.role === 'user');
    if (local?.kind !== 'message' || !local.messageId?.startsWith('local-')) return false;
    const seen = (this.echoes.get(node.id) ?? '') + e.text;
    if (!local.text.startsWith(seen)) return false;
    this.echoes.set(node.id, seen);
    return true;
  }

  private upsertSubagent(parent: SessionNode, childId: string, patch: SubagentPatch): void {
    const log = this.options.logger;
    let child = this.nodes.get(childId);
    if (child?.kind === 'session' || childId === parent.id) {
      log.warn(`Rejected subagent_update: ${childId} cannot become a child of ${parent.id}`);
      return;
    }
    if (child && child.parentId !== parent.id) {
      const otherRoot = this.rootOf(child.id)?.id;
      if (otherRoot !== undefined && otherRoot !== this.rootOf(parent.id)?.id) {
        // #20: ACP IDs are only unique per agent; another session's agent already uses this ID.
        if (!this.collisions.has(childId)) {
          this.collisions.add(childId);
          log.warn(
            `Ignored subagent ${childId} announced by ${parent.id}: the ID is already used by session ${otherRoot}`,
          );
          this.pushTranscript(parent, {
            kind: 'notice',
            severity: 'warning',
            title: 'A subagent could not be shown',
            description: `Its ID (${childId}) is already used by another session.`,
          });
          this.changed(parent.id, 'transcript');
        }
        return;
      }
      log.warn(
        `Rejected subagent_update: ${childId} already belongs to ${child.parentId}, not ${parent.id} (no reparenting)`,
      );
      return;
    }
    const rootId = this.rootOf(parent.id)?.id;
    if (rootId !== undefined && this.replaying.has(rootId)) {
      // Historical (replayed) announcements grant no capabilities and no confirmed state (ACP subagents).
      patch = { ...patch, canCancel: undefined, state: undefined };
    }
    if (!child) {
      if (this.isAncestor(childId, parent.id)) {
        log.warn(`Rejected subagent_update: ${childId} under ${parent.id} would create a cycle`);
        return;
      }
      child = {
        ...emptySessionData(childId),
        kind: 'subagent',
        parentId: parent.id,
        canCancel: false,
        isWorktree: false,
      };
      this.nodes.set(childId, child);
      parent.children.push(childId);
      this.pushTranscript(parent, { kind: 'subagent', childId });
      this.changed(parent.id, 'transcript');
    }
    const before = this.effectiveRoots(childId)?.cwd;
    if (patch.title !== undefined) child.title = patch.title ?? undefined;
    if (patch.description !== undefined) child.description = patch.description ?? undefined;
    if (patch.cwd !== undefined) child.cwd = patch.cwd ?? undefined;
    if (patch.additionalDirectories !== undefined)
      child.additionalDirectories = patch.additionalDirectories ?? undefined;
    if (patch.canCancel !== undefined) child.canCancel = patch.canCancel === true;
    if (patch.state !== undefined) {
      const wasActive = child.state === 'running' || child.state === 'requires_action';
      child.reportedState = patch.state ?? undefined;
      const next = patch.state?.state;
      if (!wasActive && (next === 'running' || next === 'requires_action')) this.beginTurn(child);
      if (patch.state?.state === 'idle') {
        child.stopReason = patch.state.stopReason;
        child.error = patch.state.error;
        if (wasActive || patch.state.stopReason) child.lastTurnEndedAt = this.now().toISOString();
        // The end of a turn the subagent was seen running: its walkthrough (#73) in its own chat.
        if (wasActive && !this.isReplayingTree(childId)) {
          this.pushTurnEnd(child, patch.state.stopReason);
          this.changed(childId, 'transcript');
        }
      }
    }
    this.recompute(childId);
    if (patch.cwd !== undefined || before === undefined) this.probeWorktree(child);
    this.changed(parent.id, 'subagents');
    this.changedWithAncestors(childId, 'state', 'title');
    // Children inheriting this child's roots may have moved too.
    for (const d of this.subtree(childId).slice(1)) {
      const n = this.nodes.get(d);
      if (n?.kind === 'subagent' && n.cwd === undefined) this.probeWorktree(n);
    }
  }

  private isAncestor(candidate: string, of: string): boolean {
    let node = this.nodes.get(of);
    for (let i = 0; node && i < 1000; i++) {
      if (node.id === candidate) return true;
      node = node.kind === 'subagent' ? this.nodes.get(node.parentId) : undefined;
    }
    return false;
  }

  /** `isWorktree`: effective cwd differs from the parent's effective cwd AND is a git worktree root. */
  private probeWorktree(child: SubagentNode): void {
    const cwd = this.effectiveRoots(child.id)?.cwd;
    const parentCwd = this.effectiveRoots(child.parentId)?.cwd;
    const probe = this.options.worktreeProbe;
    if (!cwd || cwd === parentCwd || !probe) {
      if (child.isWorktree) {
        child.isWorktree = false;
        this.changed(child.id, 'worktree');
      }
      return;
    }
    const p = probe
      .isWorktreeRoot(cwd)
      .then((isRoot) => {
        // Ignore stale answers when the cwd changed meanwhile.
        if (this.nodes.get(child.id) !== child || this.effectiveRoots(child.id)?.cwd !== cwd)
          return;
        if (child.isWorktree !== isRoot) {
          child.isWorktree = isRoot;
          this.changed(child.id, 'worktree');
          this.changed(child.parentId, 'subagents');
        }
      })
      .catch(() => undefined)
      .finally(() => this.probes.delete(p));
    this.probes.add(p);
  }

  // ---------------- helpers ----------------

  /** Whether the node's root is replaying history (updates that only rebuild the past). */
  private isReplayingTree(id: string): boolean {
    const rootId = this.rootOf(id)?.id;
    return rootId !== undefined && this.replaying.has(rootId);
  }

  /** The node's file tracker; none while its root replays history, which adds no modified files (#41). */
  private tracker(id: string): ModifiedFilesTracker | undefined {
    const node = this.nodes.get(id);
    if (!node || this.isReplayingTree(id)) return undefined;
    let t = this.trackers.get(id);
    if (!t) {
      t = new ModifiedFilesTracker(node.modifiedFiles, () => this.effectiveRoots(id)?.cwd);
      this.trackers.set(id, t);
    }
    return t;
  }

  /** #293: a live thought's timing, for "Thought for 12s": not while history replays (its chunks come at once). */
  private timeThought(id: string, item: MessageItem): void {
    if (item.role !== 'thought' || this.isReplayingTree(id)) return;
    const at = this.now().toISOString();
    item.startedAt ??= at;
    item.endedAt = at;
  }

  private findMessage(
    node: SessionNode,
    role: string,
    messageId: string | undefined,
    chunk: boolean,
  ): MessageItem | undefined {
    if (messageId) {
      for (let i = node.transcript.length - 1, n = 0; i >= 0 && n < MERGE_WINDOW; i--, n++) {
        const t = node.transcript[i];
        if (t?.kind === 'message' && t.messageId === messageId && t.role === role) return t;
      }
      return undefined;
    }
    // Chunks without message IDs (older v1 agents) continue the last item when it is the same role.
    const last = node.transcript[node.transcript.length - 1];
    return chunk && last?.kind === 'message' && last.role === role && !last.messageId
      ? last
      : undefined;
  }

  /**
   * A turn starts (#73): remember the usage and completed plan steps, for the turn's walkthrough. Not while
   * history replays, and only once per turn (v2 sessions report both a prompt and a state change).
   */
  private beginTurn(node: SessionNode): void {
    if (node.turnStart || this.isReplayingTree(node.id)) return;
    if (node.kind === 'session') this.childReplayOpen.delete(node.id);
    node.turnStart = turnStart(node.plans, node.usage);
    // #88: suggestions answer the last turn; agents withdraw them on a new prompt, but not all do.
    if (node.promptSuggestions) {
      node.promptSuggestions = undefined;
      this.changed(node.id, 'suggestions');
    }
  }

  /** The turn-end item, with the turn's walkthrough (#73) when the turn did work. Replayed turns get none. */
  private pushTurnEnd(node: SessionNode, stopReason: string | undefined): void {
    const start = node.turnStart;
    node.turnStart = undefined;
    const summary = this.isReplayingTree(node.id)
      ? undefined
      : buildTurnSummary({
          transcript: node.transcript,
          toolCalls: node.toolCalls,
          terminals: node.terminals,
          plans: node.plans,
          start,
          usage: node.usage,
          cwd: this.effectiveRoots(node.id)?.cwd,
        });
    this.pushTranscript(node, {
      kind: 'turnEnd',
      stopReason,
      ...(summary && turnDidWork(summary) ? { summary } : {}),
    });
  }

  private pushTranscript(node: SessionNode, item: TranscriptItem): void {
    node.transcript.push(item);
    if (item.kind === 'toolCall') this.restoreSentFiles(node, item.toolCallId);
    this.limitTranscript(node);
  }

  private limitTranscript(node: SessionNode): void {
    if (node.transcript.length > this.maxTranscript)
      node.transcript.splice(0, node.transcript.length - this.maxTranscript);
  }

  /** A replayed tool call (#187): the `send_file` items that followed it go back after it. */
  private restoreSentFiles(node: SessionNode, toolCallId: string): void {
    const stash = this.sentFilesStash.get(node.id);
    if (!stash) return;
    const keep: SentFilesItem[] = [];
    for (const item of stash)
      if (item.afterToolCallId === toolCallId) node.transcript.push(item);
      else keep.push(item);
    if (keep.length) this.sentFilesStash.set(node.id, keep);
    else this.sentFilesStash.delete(node.id);
  }

  private recompute(id: string): void {
    const node = this.nodes.get(id);
    if (!node) return;
    const root = this.rootOf(id);
    node.state = deriveState({
      kind: node.kind,
      connected: root?.connected ?? false,
      pendingRequests: node.pendingRequests.filter((r) => !r.async).length,
      asyncRequests: node.pendingRequests.filter((r) => r.async).length,
      promptInFlight: node.kind === 'session' ? node.promptInFlight : undefined,
      reportedState: node.reportedState,
    });
  }

  private changed(id: string, ...keys: ChangeKey[]): void {
    let set = this.pendingKeys.get(id);
    if (!set) this.pendingKeys.set(id, (set = new Set()));
    for (const k of keys) set.add(k);
    this.schedule();
  }

  /** Aggregate state of every ancestor may change with a descendant's state. */
  private changedWithAncestors(id: string, ...keys: ChangeKey[]): void {
    this.changed(id, ...keys);
    let node = this.nodes.get(id);
    while (node?.kind === 'subagent') {
      this.changed(node.parentId, 'subagents');
      node = this.nodes.get(node.parentId);
    }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.flush();
    }, this.debounceMs);
    this.timer.unref();
  }

  /** Emits all pending (debounced) change events now. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const pending = [...this.pendingKeys.entries()];
    this.pendingKeys.clear();
    for (const [sessionId, keys] of pending) {
      if (this.nodes.has(sessionId)) this.sessionEmitter.fire({ sessionId, keys: [...keys] });
    }
    this.treeEmitter.fire();
  }

  /** Resolves when all pending worktree probes have finished (tests, dumps). */
  async settled(): Promise<void> {
    while (this.probes.size) await Promise.all([...this.probes]);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.sessionEmitter.dispose();
    this.treeEmitter.dispose();
    this.recordEmitter.dispose();
    this.toolCallEmitter.dispose();
    this.quotaSourceEmitter.dispose();
    this.queueEmitter.dispose();
    this.closeRequestEmitter.dispose();
  }
}

function applyPatch<T>(prev: T | undefined, patch: Patch<T>): T | undefined {
  if (patch === undefined) return prev;
  return patch ?? undefined;
}

/** Tool-call merge: omitted = unchanged, `null` = cleared, value = replaced (content/locations replaced whole). */
function mergeToolCall(prev: ToolCall | undefined, toolCallId: string, p: ToolCallPatch): ToolCall {
  const base: ToolCall = prev ? { ...prev } : { toolCallId, content: [], locations: [] };
  const tc: ToolCall = {
    ...base,
    title: applyPatch(base.title, p.title),
    name: applyPatch(base.name, p.name),
    kind: applyPatch(base.kind, p.kind),
    status: applyPatch(base.status, p.status),
    content: p.content === undefined ? base.content : (p.content ?? []),
    locations: p.locations === undefined ? base.locations : (p.locations ?? []),
    canCancel: applyPatch(base.canCancel, p.canCancel),
  };
  if ('rawInput' in p) tc.rawInput = p.rawInput ?? undefined;
  if ('rawOutput' in p) tc.rawOutput = p.rawOutput ?? undefined;
  // Drop unset fields so dumps and comparisons only show what the agent reported.
  return Object.fromEntries(
    Object.entries(tc).filter(([, v]) => v !== undefined),
  ) as unknown as ToolCall;
}

const isTerminalContent = (c: unknown): c is { type: 'terminal'; terminalId: string } =>
  isRecord(c) && c['type'] === 'terminal' && typeof c['terminalId'] === 'string';

/** Content with the terminal IDs in `keys` replaced by their new keys. */
function rekeyTerminals(content: unknown[], keys: ReadonlyMap<string, string>): unknown[] {
  return content.map((c) => {
    if (!isTerminalContent(c)) return c;
    const key = keys.get(c.terminalId);
    return key === undefined ? c : { ...c, terminalId: key };
  });
}

/**
 * Terminal content the agent sends again for a tool call whose terminal moved aside (#352 review), e.g. a resumed
 * agent reporting the interrupted call as failed: the ID it was reported with still means the moved terminal, not
 * the current connection's terminal of that ID. Other tool calls keep the IDs as sent.
 */
function relinkEarlier(
  node: SessionNode,
  existing: ToolCall | undefined,
  content: unknown[],
): unknown[] {
  if (!existing) return content;
  const keys = new Map<string, string>();
  for (const key of terminalIds(existing)) {
    const t = node.terminals.get(key);
    if (t?.earlier && t.label !== undefined) keys.set(t.label, key);
  }
  return keys.size ? rekeyTerminals(content, keys) : content;
}

/** IDs of the terminals a tool call's content shows. */
function terminalIds(tc: ToolCall): string[] {
  return tc.content.filter(isTerminalContent).map((c) => c.terminalId);
}
