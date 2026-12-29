/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import { type AcpConnection } from '../acp/AcpConnection';
import {
  type ListedSession,
  type PromptBlock,
  type PromptResult,
  type SessionSetupResult,
  type SessionUpdateEvent,
  type SteerOutcome,
} from '../acp/types';
import { Emitter, type Disposable } from '../util/emitter';
import { Limiter } from '../util/limiter';
import { type InternalEvent } from './events';
import { errorMessage, type Logger } from '../util/logger';
import { commandLine } from '../util/shellQuote';
import { createAdapter, type ProtocolAdapter } from './adapters/adapters';
import {
  agentRefusesNewConversation,
  isClearCommand,
  isNewConversationRefusal,
  newConversationCommand,
  settingsCommand,
} from './commands';
import { normalizeConfigOptions } from './adapters/common';
import {
  type InitialConfigOption,
  type StartOptions,
  storedRemoteControl,
  withChosenOptions,
} from '../harness/startOptions';
import { type McpServerSpec, type SessionRoots } from '../acp/types';
import { filterBySupport, type McpSelection, type SkippedMcpServer } from '../mcp/mcpServers';
import { type ResolvedMcpServers } from '../mcp/resolveMcpServers';
import { LEGACY_MODE_OPTION_ID, recordStartConfig, recordStartMcpServers } from './config';
import {
  cacheSnapshot,
  DEFAULT_TRANSCRIPT_CACHE_ITEMS,
  type RecordPersistence,
  type TranscriptCache,
} from './persistence';
import { type SessionStore } from './SessionStore';
import { type QueuePersistence } from './queuePersistence';
import { turnActive } from './stateDeriver';
import { replacementPatches, type SessionOrigin } from './replaceSession';
import {
  type AgentInstructionsState,
  type PromptAttachment,
  type QueuedPrompt,
  type SessionLive,
  type SessionRecord,
  type DelegateInfo,
  delegateOf,
  type TemporaryInfo,
  temporaryOf,
  type McpSetupState,
  type TurnScope,
} from './types';

/**
 * A prompt's content blocks. Attachments become `resource_link` blocks (baseline in ACP), or embedded `resource`
 * blocks when they carry text and the agent advertises `embeddedContext`; otherwise their text is appended to the
 * prompt as a fenced block. Images (#59) become `image` blocks when the agent advertises `image`; otherwise they
 * are left out and counted in `skippedImages` (the composer refuses them first, so this is a fallback).
 */
export function promptContent(
  capabilities: { promptEmbeddedContext: boolean; promptImage: boolean },
  text: string,
  attachments: PromptAttachment[],
): { body: string; blocks: PromptBlock[]; input: PromptBlock[]; skippedImages: number } {
  const blocks: PromptBlock[] = [];
  let body = text;
  let skippedImages = 0;
  for (const a of attachments) {
    if (a.image) {
      if (!capabilities.promptImage) skippedImages++;
      else
        blocks.push({
          type: 'image',
          data: a.image.data,
          mimeType: a.image.mimeType,
          ...(a.uri ? { uri: a.uri } : {}),
        });
    } else if (a.text === undefined) {
      blocks.push({ type: 'resource_link', uri: a.uri, name: a.name });
    } else if (capabilities.promptEmbeddedContext) {
      blocks.push({ type: 'resource', resource: { uri: a.uri, text: a.text } });
    } else {
      body += `\n\n${a.name}:\n\`\`\`\n${a.text}\n\`\`\``;
    }
  }
  return { body, blocks, input: [{ type: 'text', text: body }, ...blocks], skippedImages };
}

/**
 * Whether nothing is left to send (#145): only images were attached, with no text, and the agent does not accept
 * images. Sending would start a turn with an empty prompt, so nothing is sent; the "not sent" notice says why. The
 * prompt is not handed back to the composer: its images could not be put back either (#145 review).
 */
function nothingToSend(content: {
  body: string;
  blocks: PromptBlock[];
  skippedImages: number;
}): boolean {
  return content.skippedImages > 0 && content.body.trim() === '' && content.blocks.length === 0;
}

/** A notice for images left out of a prompt because the agent does not accept them (#59). */
function skippedImagesNotice(count: number): InternalEvent[] {
  return count
    ? [
        {
          type: 'Notice',
          severity: 'warning',
          title: `${count === 1 ? 'An image was' : `${count} images were`} not sent`,
          description: 'This agent does not accept images.',
        },
      ]
    : [];
}

/** JSON-RPC "invalid params": a v2 agent rejecting an unsupported `replayFrom`. */
const INVALID_PARAMS = -32602;
/** Pages of `session/list` read at most per folder when importing. */
const MAX_LIST_PAGES = 20;
/** #303: how long a stop waits for the agent to end a running turn after `session/cancel`, before closing. */
const STOP_TURN_WAIT_MS = 1000;

function errorCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === 'number' ? code : undefined;
}

/** #152: the persisted resume failure of a record, if it is well-formed (records come from storage). */
function reconnectFailureOf(record: SessionRecord): { at: string; message: string } | undefined {
  const f: unknown = record.reconnectFailed;
  if (!f || typeof f !== 'object') return undefined;
  const { at, message } = f as Record<string, unknown>;
  return typeof at === 'string' && typeof message === 'string' ? { at, message } : undefined;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** The part of `ConnectionManager` the service needs (keeps this module VS Code-free and testable). */
interface ConnectionProvider {
  /** `variant`: the implementation that created the session (#150); undefined = the harness's preferred one. */
  connect(
    harnessId: string,
    sessionCwd: string,
    forSession?: string,
    variant?: LaunchVariant,
    options?: { skipReadyWait?: boolean },
  ): Promise<AcpConnection>;
  /**
   * #182: waits for the harness's initial registry load / local CLI detection when needed, called before
   * acquiring a reconnect concurrency slot so non-registry sessions never queue behind a slow fetch.
   */
  ensureHarnessReady?(harnessId: string, variant?: LaunchVariant): Promise<void>;
}

type LaunchVariant = NonNullable<SessionRecord['launchVariant']>;

/** #150: the recorded implementation of a record, if well-formed (records come from storage). */
function launchVariantOf(record: SessionRecord): LaunchVariant | undefined {
  const v: unknown = record.launchVariant;
  return v === 'local' || v === 'registry' ? v : undefined;
}

/**
 * #150: a resume/load the local CLI refused for a record from before `launchVariant` was recorded; the session
 * may come from the registry binary, so the reconnect is tried once more with it before the failure is kept.
 */
interface LegacyRetry {
  error: unknown;
}

/**
 * Records where a session starts (overview §7): the current branch (`baseRef`) and HEAD (`startCommit`) of
 * its cwd. Implemented by `git/`; the model only knows this port.
 */
export interface BaseRefSource {
  capture(cwd: string): Promise<{ baseRef?: string; startCommit?: string }>;
}

export interface SessionServiceOptions {
  store: SessionStore;
  connections: ConnectionProvider;
  records: RecordPersistence;
  transcripts?: TranscriptCache | undefined;
  /** #316: queued prompts saved across window reloads (none in tests that do not need them). */
  queues?: QueuePersistence | undefined;
  /** Records base branch and start commit at session creation (phase 5 `GitService`). */
  baseRefs?: BaseRefSource | undefined;
  logger: Logger;
  now?: (() => Date) | undefined;
  /** Items kept in the transcript cache per session (setting `transcript.cacheItems`). */
  cacheItems?: (() => number) | undefined;
  /** Agent launches allowed at once when reconnecting (default 3). */
  reconnectConcurrency?: (() => number) | undefined;
  /** Whether a working directory still exists (tests replace it). */
  directoryExists?: ((dir: string) => Promise<boolean>) | undefined;
  /**
   * Why a harness may not start new sessions (#160: `"enabled": false`), else undefined. Reconnecting is not
   * affected, so existing sessions of a disabled harness keep working.
   */
  startBlocked?: ((harnessId: string) => string | undefined) | undefined;
  /**
   * #178: starts a session in place of `id` for a `/clear` (or `/reset`, `/new`) the agent refuses, with
   * `firstPrompt` (the text after the command, may be empty) as its first prompt. `refused`: the agent already
   * answered with its refusal, so the user is asked first. Unset: the command goes to the agent as typed.
   */
  newConversation?:
    | ((id: string, firstPrompt: string, how: 'intercepted' | 'refused') => Promise<void>)
    | undefined;
  /**
   * Start options of a harness (#28): its defaults merged with preset `presetId`, with Remote Control turned on or
   * off by `remoteControl` (#222; undefined: as the preset has it). Read again at every reconnect, so `_meta` and
   * re-run commands follow the current settings.
   */
  startOptions?:
    | ((
        harnessId: string,
        presetId: string | undefined,
        remoteControl: boolean | undefined,
      ) => StartOptions)
    | undefined;
  /**
   * Agent instructions of a harness (#55): text appended to the agent's system prompt, undefined when turned off.
   * Read at every setup (new, load, resume), so a reconnect sends the current text.
   */
  agentInstructions?: ((harnessId: string) => string | undefined) | undefined;
  /**
   * MCP servers of a harness for a session in `cwd` (#66). Read at every setup (new, load, resume), so a
   * reconnect sends the current configuration.
   */
  mcpServers?:
    | ((harnessId: string, cwd: string, selection: McpSelection) => Promise<ResolvedMcpServers>)
    | undefined;
  /** Configured MCP servers that were not sent (unsupported transport, command not found), per setup. */
  onMcpServersSkipped?: ((harnessId: string, skipped: SkippedMcpServer[]) => void) | undefined;
  /**
   * The built-in Sunbeam MCP server for a setup (#66): its `mcpServers` entry bound to the session's roots, or
   * undefined when off. Read at every setup; the registration ends with the connection. `caller` names the
   * session once known (#158: a new session's id arrives with the `session/new` answer); a `delegate` (#29) gets
   * no delegation tools.
   */
  builtinMcp?:
    | ((
        connection: AcpConnection,
        roots: SessionRoots,
        session: { caller: () => string | undefined; delegate: boolean },
      ) => Promise<McpServerSpec | undefined>)
    | undefined;
}

/** How reconnecting a session ended. */
export type ReconnectOutcome =
  | 'resumed'
  | 'loaded'
  /** #152: the session never ran a prompt, so a new session took its place (see `onDidReplaceSession`). */
  | 'startedFresh'
  | 'alreadyConnected'
  | 'missingFolder'
  | 'cannotReconnect'
  /** #302: archived while it reconnected; the reconnect was abandoned and the session stays closed. */
  | 'archived'
  | 'failed';

/** #302: a reconnect in flight. */
interface ReconnectAttempt {
  /**
   * The archived flag last seen. Archiving (false → true) abandons the attempt; a session already archived when
   * its reconnect began is reconnected on purpose (e.g. from its chat) until it is archived again.
   */
  archived: boolean;
  abandoned: boolean;
  /** The agent while `session/load` or `session/resume` runs: shut down when the attempt is abandoned. */
  loading?: AcpConnection | undefined;
}

/** #152: a session that never ran a prompt was replaced by a new one on reconnect. */
export interface SessionReplacement {
  oldId: string;
  newId: string;
}

/**
 * Feeds the `SessionStore` from ACP connections and performs session actions on behalf of the UI. Views read
 * from the store and call this service; they never talk to connections directly.
 */
export class SessionService {
  private readonly connections = new Map<string, AcpConnection>();
  private readonly adapters = new Map<string, ProtocolAdapter>();
  private readonly subscriptions = new Map<string, Disposable[]>();
  private readonly disposables: Disposable[] = [];
  private readonly now: () => Date;
  private promptSeq = 0;
  /**
   * Distinguishes this run's local prompt IDs from those in cached transcripts (#46): the counter restarts
   * after a reload, and a reused `local-<n>` would update an old prompt instead of adding the new one.
   */
  private readonly runId = Date.now().toString(36);
  private readonly reconnects = new Map<string, Promise<ReconnectOutcome>>();
  /** #302: the reconnects in flight; archiving the session abandons one (see `noteArchive`). */
  private readonly attempts = new Map<string, ReconnectAttempt>();
  /** Sessions whose reconnect leaves the `rerunOnReconnect` commands to the caller (#29). */
  private readonly deferredStartup = new Set<string>();
  /** Sessions restored from an earlier window that no reconnect was attempted for yet. */
  private readonly restored = new Set<string>();
  private readonly limiter: Limiter;
  private readonly reconnectEmitter = new Emitter<void>();
  /** Reconnects started, finished or queued (status bar progress). */
  readonly onDidChangeReconnects = this.reconnectEmitter.event;
  private readonly replaceEmitter = new Emitter<SessionReplacement>();
  /** #152: a reconnect started a new session in place of one that never ran a prompt (chat tabs follow it). */
  readonly onDidReplaceSession = this.replaceEmitter.event;
  private readonly stopEmitter = new Emitter<string>();
  /** #183: the last turn end seen per top-level session, to refresh the quota once per turn. */
  private readonly turnEnds = new Map<string, string>();
  /** #180: old session → the session taking its place, from the hand-off until the replacement ends. */
  private readonly handOffs = new Map<string, string>();
  /** #180: replacements whose queue waits for their startup (first prompt) before it drains. */
  private readonly held = new Set<string>();
  /** #316: sessions whose next queued prompt waits for its "being sent" mark to be stored (they count as busy). */
  private readonly persisting = new Set<string>();
  /** The user (or Sunbeam) asked a top-level session's turn to stop: Cancel or Close (#29 records it as cancelled). */
  readonly onDidRequestStop = this.stopEmitter.event;
  /** #303: connections shut down on purpose (Archive, Close, Delete, Forget): a prompt they cut off is no error. */
  private readonly stopped = new WeakSet<AcpConnection>();

  constructor(private readonly options: SessionServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.limiter = new Limiter(options.reconnectConcurrency ?? (() => 3));
    const { store, records, queues } = options;
    this.disposables.push(
      store.onDidChangeRecord((r) => {
        records.upsert(r);
        this.noteArchive(r.id, r.archived);
      }),
      store.onDidChangeQueue((id) => {
        const node = store.getSession(id);
        if (node) queues?.save(node);
      }),
      store.onDidChangeSession((c) => {
        // A replay in progress must not overwrite the cache: if it fails, the cache is shown again.
        if (c.keys.includes('transcript') && !store.isReplaying(c.sessionId))
          this.scheduleCache(c.sessionId);
        if (c.keys.some((k) => k === 'state' || k === 'queue' || k === 'connection'))
          this.drainQueue(c.sessionId);
        if (c.keys.includes('state')) this.noteTurn(c.sessionId);
      }),
      // #317: an answer goes to the agent at once; save it without waiting for both debounce windows. Not during a
      // reconnect attempt (#317 review): a failed load cancels its open requests after `endReplay` emptied the
      // transcript and before `rehydrate` refilled it, which would write an empty cache. A reconnect that succeeds
      // schedules its own write.
      store.onDidCloseRequest((id) => {
        if (!store.isReplaying(id) && !this.attempts.has(id)) this.scheduleCache(id, true);
      }),
    );
  }

  /**
   * #183: a turn of a top-level session ended: ask its agent for a fresh quota snapshot (the agent also pushes
   * updates, but not every agent after every turn).
   */
  private noteTurn(id: string): void {
    const node = this.options.store.getSession(id);
    // The end time, not the running state: change events are batched, so a short turn may never show as running.
    const ended = node?.lastTurnEndedAt;
    if (!node || !ended || this.turnEnds.get(id) === ended) return;
    this.turnEnds.set(id, ended);
    if (node.connected && node.capabilities?.quota) void this.refreshQuota(id);
  }

  /** Busy: a turn is running or waits for the user; a prompt sent now is queued instead. */
  private isBusy(node: SessionLive): boolean {
    return (
      node.replacing === true ||
      this.held.has(node.record.id) ||
      this.persisting.has(node.record.id) ||
      turnActive(node) ||
      this.isStopping(node.record.id)
    );
  }

  /** #303: the session's connection is being shut down on purpose: no new prompt may reach it. */
  private isStopping(id: string): boolean {
    const connection = this.connections.get(id);
    return connection !== undefined && this.stopped.has(connection);
  }

  /** #180: the session that now takes input sent to `id` (itself, unless a replacement took it over). */
  private target(id: string): string {
    const seen = new Set<string>();
    let current = id;
    for (
      let next = this.handOffs.get(current);
      next && !seen.has(next);
      next = this.handOffs.get(current)
    ) {
      seen.add(current);
      current = next;
    }
    return current;
  }

  /**
   * Sends a prompt now when the session is idle, else queues it until the current turn ends (like a CLI
   * agent's type-ahead). Prompts already queued go first, so the order is kept. A settings command typed
   * during a turn (`/model sonnet`) is applied at once as a config change instead, and the turn goes on (#56).
   * `title`: a generated prompt's name (#231), its message shown collapsed.
   */
  async submit(
    sentTo: string,
    text: string,
    attachments: PromptAttachment[] = [],
    { title, turn }: { title?: string | undefined; turn?: TurnScope | undefined } = {},
  ): Promise<void> {
    const id = this.target(sentTo);
    const node = this.requireTopLevel(id, 'Prompting');
    // #178: a second `/clear` while the first one's replacement starts would replace the new session again.
    if ((node.replacing || sentTo !== id) && newConversationCommand(text)) {
      this.options.logger.info(
        `Session ${id}: ${text.trim()} ignored; a new session is already starting`,
      );
      return;
    }
    if (this.isBusy(node) || node.queuedPrompts.length > 0) {
      // #303: queued for the composer, which gets it back once the session has closed.
      if (this.isStopping(id)) {
        this.options.store.enqueuePrompt(id, text, attachments, title, turn);
        return;
      }
      if (!attachments.length && (await this.applySettingsCommand(id, text))) return;
      this.options.store.enqueuePrompt(id, text, attachments, title, turn);
      return;
    }
    await this.prompt(id, text, attachments, { userInput: true, title, turn });
  }

  /**
   * Applies a settings command (`/model sonnet`) as a config change, with a notice in the chat (#56); false when
   * the text is not one. Also used for a value picked from the composer's completion list, idle or not (#80).
   */
  async applySettingsCommand(id: string, text: string): Promise<boolean> {
    const node = this.requireTopLevel(id, 'Changing a setting');
    const command = settingsCommand(node, text);
    if (!command) return false;
    const busy = this.isBusy(node);
    await this.setConfig(id, command.optionId, command.value);
    this.options.store.apply(id, [
      {
        type: 'Notice',
        severity: 'info',
        title: `${command.optionName} set to ${command.valueName}`,
        description: busy
          ? `${text.trim()} was applied now; the running turn goes on.`
          : `${text.trim()} was applied as a setting.`,
      },
    ]);
    return true;
  }

  /** Removes a queued prompt and returns it (to edit it, or to drop it). */
  takeQueuedPrompt(id: string, queuedId: string): QueuedPrompt | undefined {
    this.requireTopLevel(id, 'Editing the queue');
    return this.options.store.takeQueuedPrompt(id, queuedId);
  }

  /** Sends the oldest queued prompt once the session is connected and idle. */
  private drainQueue(id: string): void {
    const { store, logger } = this.options;
    const node = store.getSession(id);
    if (!node?.connected || !node.queuedPrompts.length || store.isReplaying(id)) return;
    // `requires_action` without being busy: only async questions are open (#84).
    if (this.isBusy(node) || (node.state !== 'idle' && node.state !== 'requires_action')) return;
    // #316: saved as being sent until its turn ends, so a window that crashes meanwhile gives it back (it may have
    // been sent). The mark is stored before the prompt goes out; the session counts as busy until then.
    const next = store.takeQueuedPrompt(id, undefined, { sending: true });
    if (!next) return;
    const send = () => {
      this.persisting.delete(id);
      const now = store.getSession(id);
      if (!now || now.sendingPrompt?.id !== next.id) return;
      if (!now.connected || this.isStopping(id)) {
        store.sentQueuedPrompt(id, next.id, { to: 'composer', maybeSent: false });
        return;
      }
      if (
        store.isReplaying(id) ||
        this.isBusy(now) ||
        (now.state !== 'idle' && now.state !== 'requires_action')
      ) {
        store.sentQueuedPrompt(id, next.id, { to: 'queue' });
        return;
      }
      let sent = false;
      // `prompt` marks the turn in flight before its first await, so the next change does not send another.
      void this.prompt(id, next.text, next.attachments, {
        userInput: true,
        title: next.title,
        turn: next.turn,
        onSent: () => {
          sent = true;
        },
      }).then(
        () => {
          store.sentQueuedPrompt(id, next.id);
        },
        (err: unknown) => {
          logger.error(`Queued prompt failed for ${id}: ${errorMessage(err)}`);
          // Back to the composer, not dropped: the user decides whether to send it again.
          store.sentQueuedPrompt(id, next.id, { to: 'composer', maybeSent: sent });
        },
      );
    };
    const { queues } = this.options;
    if (!queues) {
      send();
      return;
    }
    this.persisting.add(id);
    void queues.flush().then(send);
  }

  /** `now`: write at once instead of at the end of the debounce window (#317). */
  private scheduleCache(id: string, now = false): void {
    const { store, transcripts } = this.options;
    const node = store.getSession(id);
    if (!node || !transcripts) return;
    const limit = this.options.cacheItems?.() ?? DEFAULT_TRANSCRIPT_CACHE_ITEMS;
    if (limit <= 0) return;
    const snapshot = () => cacheSnapshot(node, limit);
    if (now) void transcripts.writeNow(id, snapshot);
    else transcripts.schedule(id, snapshot);
  }

  /** Reconnects running and waiting for a launch slot. */
  get reconnectProgress(): { running: number; waiting: number } {
    return { running: this.limiter.running, waiting: this.limiter.waiting };
  }

  get store(): SessionStore {
    return this.options.store;
  }

  /**
   * Launches the harness, creates a session in `cwd` and starts tracking it. `origin` overrides what git
   * capture records (a new worktree's base is its source branch, not its own branch).
   */
  async startSession(
    harnessId: string,
    cwd: string,
    additionalDirectories: string[] = [],
    origin: Pick<
      SessionRecord,
      'baseRef' | 'startCommit' | 'createdWorktree' | 'createdBranch' | 'worktreeRepo'
    > = {},
    start: {
      presetId?: string | undefined;
      /** #222: the New Session Remote Control checkbox; undefined: as the preset has it. */
      remoteControl?: boolean | undefined;
      title?: string | undefined;
      /** A temporary session (#134). */
      temporary?: TemporaryInfo | undefined;
      /** A delegate session (#29). */
      delegate?: DelegateInfo | undefined;
      /** #212: settings chosen in New Session; they win over the preset's per option. */
      configOptions?: InitialConfigOption[] | undefined;
      /** #159: the MCP servers chosen in New Session (Default or a Custom list); undefined: as the preset has it. */
      mcpServers?: McpSelection | undefined;
    } = {},
  ): Promise<SessionLive> {
    const blocked = this.options.startBlocked?.(harnessId);
    if (blocked) throw new Error(blocked);
    const connection = await this.options.connections.connect(harnessId, cwd);
    return this.createSession(connection, harnessId, cwd, additionalDirectories, origin, start);
  }

  /** `session/new` on a launched agent and the new session's record; stops the agent when it fails. */
  private async createSession(
    connection: AcpConnection,
    harnessId: string,
    cwd: string,
    additionalDirectories: string[],
    origin: SessionOrigin,
    start: {
      presetId?: string | undefined;
      /** #222: the New Session Remote Control checkbox; undefined: as the preset has it. */
      remoteControl?: boolean | undefined;
      title?: string | undefined;
      temporary?: TemporaryInfo | undefined;
      delegate?: DelegateInfo | undefined;
      configOptions?: InitialConfigOption[] | undefined;
      mcpServers?: McpSelection | undefined;
    },
  ): Promise<SessionLive> {
    const opts = withChosenOptions(
      this.startOptionsFor(harnessId, start.presetId, start.remoteControl),
      start.configOptions,
    );
    // #212: a legacy mode chosen in New Session is no config option: it is set once the session exists.
    // A chosen legacy mode is the final word on the mode: a preset's `mode` (the same setting under the presets'
    // name) is neither sent in `session/new` nor applied before it.
    const legacyMode = opts.configOptions.filter((o) => o.configId === LEGACY_MODE_OPTION_ID);
    const initialOptions = opts.configOptions.filter(
      (o) =>
        o.configId !== LEGACY_MODE_OPTION_ID && !(legacyMode.length > 0 && o.configId === 'mode'),
    );
    const instructions = this.agentInstructionsFor(harnessId, connection);
    // #159: the session's choice, else the preset's Custom list, else Default.
    const mcpSelection: McpSelection = start.mcpServers ?? opts.mcpServers ?? 'default';
    // The built-in MCP server learns the session's id once `session/new` answers.
    const created: { id?: string } = {};
    const {
      servers: mcpServers,
      builtin: sunbeamMcp,
      setup: mcpSetup,
    } = await this.mcpServersFor(
      harnessId,
      { cwd, additionalDirectories },
      connection,
      mcpSelection,
      undefined,
      () => created.id,
      start.delegate !== undefined,
    );
    // Updates can follow the `session/new` response before the session is attached (e.g. Claude Agent's
    // slash commands, ~2 ms later, while the base ref is read): keep them and apply them on attach (#56).
    const early: SessionUpdateEvent[] = [];
    const buffering = connection.onSessionUpdate((e) => early.push(e));
    let setup: SessionSetupResult;
    try {
      setup = await connection.newSession({
        cwd,
        additionalDirectories,
        configOptions: initialOptions,
        meta: opts.meta,
        systemPrompt: instructions.systemPrompt,
        mcpServers,
      });
    } catch (err) {
      buffering.dispose();
      await connection.shutdown();
      throw err;
    }
    created.id = setup.sessionId;
    const at = this.now().toISOString();
    const base =
      origin.baseRef !== undefined
        ? {}
        : ((await this.options.baseRefs?.capture(cwd).catch(() => undefined)) ?? {});
    const record: SessionRecord = {
      id: setup.sessionId,
      harnessId,
      cwd,
      additionalDirectories,
      ...base,
      ...Object.fromEntries(Object.entries(origin).filter(([, v]) => v !== undefined)),
      ...(start.presetId ? { startPresetId: start.presetId } : {}),
      ...(start.remoteControl !== undefined ? { startRemoteControl: start.remoteControl } : {}),
      ...(start.configOptions?.length ? { startConfigOptions: start.configOptions } : {}),
      ...(mcpSelection !== 'default' ? { startMcpServers: [...mcpSelection] } : {}),
      // #34: new sessions keep the title they were created with; the agent's title is not used.
      ...(start.title?.trim() ? { titleOverride: start.title.trim() } : {}),
      ...(start.temporary ? { temporary: start.temporary } : {}),
      ...(start.delegate ? { delegate: start.delegate } : {}),
      ...(connection.launchVariant ? { launchVariant: connection.launchVariant } : {}),
      fixedTitle: true,
      archived: false,
      createdAt: at,
      lastSeenAt: at,
      neverPrompted: true,
    };
    this.options.records.upsert(record);
    const node = this.options.store.addSession(record, {
      protocolVersion: connection.protocolVersion,
      agentInfo: connection.agentInfo,
      capabilities: {
        close: connection.capabilities.closeSession,
        delete: connection.capabilities.deleteSession,
        quota: connection.capabilities.quota,
        steering: connection.capabilities.steering,
        images: connection.capabilities.promptImage,
        resume: connection.capabilities.resumeSession || connection.capabilities.loadSession,
        sunbeamMcp,
      },
      agentInstructions: instructions.state,
      mcpSetup,
      connected: true,
    });
    buffering.dispose();
    this.attach(connection, setup, early);
    // Agents without initial `configOptions` (RFD "Session options"): set them one by one, as the user would.
    if (!connection.capabilities.sessionOptions && initialOptions.length)
      await this.applyConfigOptions(node.id, initialOptions);
    if (legacyMode.length) await this.applyConfigOptions(node.id, legacyMode);
    return node;
  }

  /**
   * The MCP servers for a setup request (#66): the configured ones the agent advertises a transport for. The rest
   * are logged and reported to `onMcpServersSkipped`. Never throws: a failing resolution sends none.
   */
  private async mcpServersFor(
    harnessId: string,
    roots: SessionRoots,
    connection: AcpConnection,
    selection: McpSelection,
    sessionId?: string,
    caller: () => string | undefined = () => sessionId,
    delegate = false,
  ): Promise<{ servers: McpServerSpec[]; builtin: boolean; setup: McpSetupState }> {
    const subject = sessionId ? `Session ${sessionId}` : `New ${harnessId} session`;
    let resolved: ResolvedMcpServers = { servers: [], skipped: [] };
    try {
      if (this.options.mcpServers)
        resolved = await this.options.mcpServers(harnessId, roots.cwd, selection);
    } catch (err) {
      this.options.logger.warn(`${subject}: MCP servers not sent: ${errorMessage(err)}`);
    }
    const filtered = filterBySupport(resolved.servers, connection.capabilities.mcp);
    const sent = filtered.sent;
    const skipped = filtered.skipped;
    const builtin = await this.options.builtinMcp?.(connection, roots, { caller, delegate });
    if (builtin) {
      // Names must be unique in `mcpServers`: the built-in server takes its name.
      const clash = sent.findIndex((s) => s.name === builtin.name);
      if (clash >= 0) {
        sent.splice(clash, 1);
        skipped.push({
          name: builtin.name,
          reason: 'the name is reserved for the built-in Sunbeam server',
        });
      }
      sent.push(builtin);
    }
    const all = [...resolved.skipped, ...skipped];
    for (const s of all)
      this.options.logger.warn(`${subject}: MCP server "${s.name}" not sent: ${s.reason}.`);
    if (sent.length)
      this.options.logger.info(
        `${subject}: MCP servers: ${sent.map((s) => `${s.name} (${s.transport})`).join(', ')}`,
      );
    if (all.length) this.options.onMcpServersSkipped?.(harnessId, all);
    const setup: McpSetupState = {
      sent: sent.map((s) => ({
        name: s.name,
        transport: s.transport,
        source: builtin && s === builtin ? 'builtin' : (resolved.sources?.[s.name] ?? 'settings'),
      })),
      skipped: all.map((s) => ({ name: s.name, reason: s.reason })),
    };
    return { servers: sent, builtin: builtin !== undefined, setup };
  }

  /**
   * The agent instructions for a setup request (#55): the text to send (only when the agent advertises
   * `systemPrompt`) and the state Session Info shows. An agent without support is logged at info level.
   */
  private agentInstructionsFor(
    harnessId: string,
    connection: AcpConnection,
    sessionId?: string,
  ): { systemPrompt?: string; state: AgentInstructionsState } {
    const text = this.options.agentInstructions?.(harnessId);
    if (!text) return { state: { status: 'off' } };
    if (connection.capabilities.systemPrompt)
      return { systemPrompt: text, state: { status: 'sent', text } };
    this.options.logger.info(
      `${sessionId ? `Session ${sessionId}` : `New ${harnessId} session`}: agent instructions not sent; ` +
        'the agent does not advertise systemPrompt support.',
    );
    return { state: { status: 'unsupported', text } };
  }

  private startOptionsFor(
    harnessId: string,
    presetId: string | undefined,
    remoteControl?: boolean,
  ): StartOptions {
    return (
      this.options.startOptions?.(harnessId, presetId, remoteControl) ?? {
        configOptions: [],
        startupCommands: [],
      }
    );
  }

  /**
   * Initial config options through `session/set_config_option` (or `set_mode` for agents with legacy modes only).
   * Options the agent does not have, and refused values, are logged and skipped; the rest still apply.
   */
  private async applyConfigOptions(
    id: string,
    entries: StartOptions['configOptions'],
  ): Promise<void> {
    const { store, logger } = this.options;
    for (const entry of entries) {
      const node = store.getSession(id);
      if (!node) return;
      try {
        if (node.configOptions.some((o) => o.id === entry.configId))
          await this.setConfig(id, entry.configId, entry.value);
        else if (
          (entry.configId === 'mode' || entry.configId === LEGACY_MODE_OPTION_ID) &&
          node.modes &&
          typeof entry.value === 'string'
        )
          await this.setConfig(id, LEGACY_MODE_OPTION_ID, entry.value);
        else logger.info(`Session ${id}: start option "${entry.configId}" is not offered; skipped`);
      } catch (err) {
        logger.warn(
          `Session ${id}: start option "${entry.configId}" = ${String(entry.value)} refused: ${errorMessage(err)}`,
        );
      }
    }
  }

  /**
   * Sends the session's startup commands (#28) in order, then `initialPrompt`. After a reconnect only the
   * commands marked `rerunOnReconnect` run. A failing command is reported in the transcript and the rest still
   * run, so the initial prompt is never lost.
   */
  async runStartup(
    id: string,
    options: {
      initialPrompt?: string | undefined;
      reconnect?: boolean;
      /** Checked before each command: false stops the startup (a delegate turn was cancelled, #29). */
      shouldContinue?: (() => boolean) | undefined;
    } = {},
  ): Promise<void> {
    const node = this.requireTopLevel(id, 'Starting');
    const { startupCommands } = this.startOptionsFor(
      node.record.harnessId,
      node.record.startPresetId,
      storedRemoteControl(node.record),
    );
    const commands = options.reconnect
      ? startupCommands.filter((c) => c.rerunOnReconnect)
      : startupCommands;
    for (const command of commands) {
      if (options.shouldContinue && !options.shouldContinue()) return;
      if (this.startupStopped(id)) {
        this.keepInitialPrompt(id, options.initialPrompt);
        return;
      }
      try {
        const { stopReason } = await this.prompt(id, command.text);
        // #303: Stop, Archive or Close during a startup command ends the startup.
        if (stopReason === 'cancelled') {
          this.keepInitialPrompt(id, options.initialPrompt);
          return;
        }
      } catch (err) {
        this.options.logger.warn(
          `Session ${id}: startup command ${command.text} failed: ${errorMessage(err)}`,
        );
        if (!this.options.store.getSession(id)?.connected) return;
        this.options.store.apply(id, [
          {
            type: 'Notice',
            severity: 'warning',
            title: `Startup command ${command.text} failed`,
            description: errorMessage(err),
          },
        ]);
      }
    }
    if (!options.initialPrompt) return;
    if (this.startupStopped(id)) {
      this.keepInitialPrompt(id, options.initialPrompt);
      return;
    }
    await this.prompt(id, options.initialPrompt);
  }

  /** #303: the session closed or is closing: the rest of its startup is not sent. */
  private startupStopped(id: string): boolean {
    return !this.options.store.getSession(id)?.connected || this.isStopping(id);
  }

  /** #303: an initial prompt the startup did not send goes back to the composer instead of being lost. */
  private keepInitialPrompt(id: string, text: string | undefined): void {
    const { store } = this.options;
    if (!text || !store.getSession(id)) return;
    store.enqueuePrompt(id, text, []);
    store.restoreQueue(id);
  }

  /** Starts feeding updates of `setup.sessionId` (and its subagents) from `connection` into the store. */
  /** Listens for the session's updates and applies its setup, then any updates that arrived before (#56). */
  attach(
    connection: AcpConnection,
    setup: SessionSetupResult,
    early: readonly SessionUpdateEvent[] = [],
  ): void {
    this.listen(connection, setup.sessionId);
    this.applySetup(setup);
    const adapter = this.adapters.get(setup.sessionId);
    for (const e of early) {
      if (adapter && e.sessionId === setup.sessionId)
        this.options.store.apply(e.sessionId, adapter.adapt(e.update));
    }
  }

  private applySetup(setup: SessionSetupResult): void {
    const adapter = this.adapters.get(setup.sessionId);
    if (adapter) this.options.store.apply(setup.sessionId, adapter.adaptSetup(setup));
  }

  /**
   * Subscribes to `connection` for session `id` and its subagents. Done before `session/load` or a replaying
   * resume, because the agent replays history before it responds.
   */
  private listen(connection: AcpConnection, id: string): void {
    const { store, logger } = this.options;
    this.detach(id);
    const adapter = createAdapter(connection.protocolVersion, logger);
    this.adapters.set(id, adapter);
    this.connections.set(id, connection);
    // Quota is connection-scoped (#51): a new connection starts without a snapshot.
    store.setQuota(id, undefined);
    const subs: Disposable[] = [
      connection.onQuotaStatus((q) => {
        if (this.connections.get(id) === connection) store.setQuota(id, q);
      }),
      connection.onSessionUpdate((e) => {
        // Updates arrive under the id of the session they belong to (a child's under the child id).
        if (store.rootOf(e.sessionId)?.id === id || e.sessionId === id)
          store.apply(e.sessionId, adapter.adapt(e.update));
      }),
      connection.onDidWriteFile((e) => {
        store.recordFileWrite(e.sessionId, e.path);
      }),
      // v1 client terminals (`terminal/create`): show their command and stream their output into the chat.
      connection.onTerminalCreate((e) => {
        if (store.rootOf(e.sessionId)?.id === id)
          store.terminalCreated(e.sessionId, e.terminalId, commandLine(e.command, e.args), e.cwd);
      }),
      connection.onTerminalOutput((e) => {
        if (store.rootOf(e.sessionId)?.id === id)
          store.terminalOutput(e.sessionId, e.terminalId, e.chunk);
      }),
      connection.onTerminalExit((e) => {
        if (store.rootOf(e.sessionId)?.id === id)
          store.terminalExit(e.sessionId, e.terminalId, { exitCode: e.exitCode, signal: e.signal });
      }),
      connection.onDisconnected((e) => {
        logger.info(`Session ${id} disconnected: ${e.reason}`);
        store.setConnected(id, false);
        store.setQuota(id, undefined);
        // A crash: tool calls stay as last reported; pending requests were cancelled by the connection.
        if (!e.expected) {
          store.setIssue(
            id,
            e.exit?.error
              ? { kind: 'failed', message: e.exit.error.message }
              : { kind: 'exited', code: e.exit?.code, signal: e.exit?.signal },
          );
        }
        this.detach(id);
      }),
    ];
    this.subscriptions.set(id, subs);
    if (connection.capabilities.quota) void this.refreshQuota(id);
  }

  /**
   * Asks the session's agent for a quota snapshot (`quota/status`, #51). A failure leaves the quota unknown and
   * is only logged (RFD "Quotas and Limits": nothing else fails). Returns whether a snapshot arrived.
   */
  async refreshQuota(id: string): Promise<boolean> {
    const { store, logger } = this.options;
    const rootId = store.rootOf(id)?.id ?? id;
    const connection = this.connections.get(rootId);
    if (!connection?.capabilities.quota) return false;
    try {
      const snapshot = await connection.quotaStatus();
      // The connection may have been replaced or closed meanwhile.
      if (this.connections.get(rootId) !== connection) return false;
      store.setQuota(rootId, snapshot);
      return true;
    } catch (err) {
      logger.warn(`Session ${id}: quota/status failed: ${errorMessage(err)}`);
      return false;
    }
  }

  private detach(id: string): void {
    for (const s of this.subscriptions.get(id) ?? []) s.dispose();
    this.subscriptions.delete(id);
    this.connections.delete(id);
    this.adapters.delete(id);
  }

  // ---------------- restore and reconnect (phase 8) ----------------

  private directoryExists(dir: string): Promise<boolean> {
    return (this.options.directoryExists ?? isDirectory)(dir);
  }

  /**
   * Shows every persisted session as disconnected, with its cached transcript (window reload). Sessions whose
   * working directory is gone are marked "missing folder".
   */
  async restore(): Promise<void> {
    const { store, records, transcripts, queues } = this.options;
    queues?.prune((id) => records.get(id) !== undefined);
    for (const loaded of records.load()) {
      if (store.get(loaded.id)) continue;
      let record = loaded;
      // A temporary session still running in the window that closed is interrupted, never reconnected (#134).
      const temporary = temporaryOf(record);
      if (temporary?.state === 'running') {
        record = {
          ...record,
          temporary: {
            ...temporary,
            state: 'interrupted',
            result: 'Interrupted by a window reload',
            finishedAt: this.now().toISOString(),
          },
        };
        records.upsert(record);
      }
      // A delegate's turn still running in the window that closed is interrupted (#29). Delegates are taken up again
      // only by their caller (`continue`), never by a window load or Open Chat.
      const delegate = delegateOf(record);
      if (delegate?.turn?.state === 'running') {
        record = {
          ...record,
          delegate: {
            ...delegate,
            turn: { ...delegate.turn, state: 'interrupted', finishedAt: this.now().toISOString() },
          },
        };
        records.upsert(record);
      }
      store.addSession(record, { connected: false });
      // #316: prompts queued in the window that closed go back to the composer, never sent unasked.
      if (queues) store.restoreSavedPrompts(record.id, queues.get(record.id));
      // #152: a session whose resume failed before shows why and waits for a manual Reconnect.
      const failed = reconnectFailureOf(record);
      if (failed) store.setIssue(record.id, { kind: 'failed', message: failed.message });
      else if (!temporary && !delegate) this.restored.add(record.id);
    }
    await Promise.all(
      store.topLevel().map(async (s) => {
        if (s.connected) return;
        if (!(await this.directoryExists(s.record.cwd)))
          store.setIssue(s.id, { kind: 'missingFolder', path: s.record.cwd });
        const cached = await transcripts?.load(s.id);
        // Re-read: a reconnect may have finished while the cache was loading.
        if (cached && !store.getSession(s.id)?.connected) store.hydrate(s.id, cached);
      }),
    );
  }

  /**
   * Reconnects every non-archived, disconnected session (at most `reconnectConcurrency` launches at once). With
   * `auto` (window load, workspace trust), sessions whose last resume failed are skipped (#152).
   */
  async reconnectAll(options: { auto?: boolean } = {}): Promise<ReconnectOutcome[]> {
    const targets = this.options.store
      .topLevel()
      .filter(
        (s) =>
          !s.connected &&
          !s.record.archived &&
          !s.record.temporary &&
          !s.record.delegate &&
          s.issue?.kind !== 'missingFolder' &&
          !(options.auto && reconnectFailureOf(s.record)),
      );
    return Promise.all(targets.map((s) => this.reconnect(s.id)));
  }

  /**
   * Re-attaches a disconnected session: launches its harness in the recorded cwd, then `session/resume` (v2
   * with history replay) or else `session/load` (history replay). An agent with neither marks the session
   * "cannot reconnect" and its cached transcript stays read-only. Concurrent calls share one attempt.
   */
  reconnect(id: string, options: { deferStartup?: boolean } = {}): Promise<ReconnectOutcome> {
    // #29: a delegate runs the reconnect startup commands itself, awaited before its prompt.
    if (options.deferStartup) this.deferredStartup.add(id);
    const running = this.reconnects.get(id);
    if (running) {
      // #302 review: a Reconnect asked for while the session is archived is on purpose. If it joins an attempt that
      // archiving abandoned, it reconnects again afterwards.
      const archived = this.options.store.getSession(id)?.record.archived === true;
      return archived ? this.afterAttempt(id, running, true, options) : running;
    }
    this.restored.delete(id);
    const node = this.options.store.getSession(id);
    // One turn each (#134): a temporary session is never resumed. Return before it is marked reconnecting, which
    // nothing would clear.
    if (node?.record.temporary && !node.connected) return Promise.resolve('cannotReconnect');
    this.attempts.set(id, { archived: node?.record.archived === true, abandoned: false });
    // Shown as reconnecting while it waits for the registry or a launch slot too.
    if (node && !node.connected) this.options.store.setIssue(id, { kind: 'reconnecting' });
    const attempt = (async (): Promise<ReconnectOutcome> => {
      if (node && !node.connected && this.options.connections.ensureHarnessReady) {
        await this.options.connections.ensureHarnessReady(
          node.record.harnessId,
          launchVariantOf(node.record),
        );
      }
      return this.limiter.run(() => this.doReconnect(id));
    })()
      .catch((err: unknown): ReconnectOutcome => {
        if (this.archivedDuringReconnect(id)) return this.abandonArchived(id);
        this.options.logger.warn(`Reconnecting ${id} failed: ${errorMessage(err)}`);
        this.options.store.setIssue(id, { kind: 'failed', message: errorMessage(err) });
        return 'failed';
      })
      .finally(() => {
        this.reconnects.delete(id);
        this.attempts.delete(id);
        this.deferredStartup.delete(id);
        this.reconnectEmitter.fire();
      });
    // Callers share one promise, which also covers reconnecting again after an abandoned attempt (`afterAttempt`).
    const shared = this.afterAttempt(id, attempt, false, options);
    this.reconnects.set(id, shared);
    this.reconnectEmitter.fire();
    return shared;
  }

  /**
   * #302 review: after a reconnect that archiving abandoned, reconnects again when the session is no longer
   * archived (archived, then unarchived while it reconnected) or when the caller asked on purpose (`onPurpose`).
   */
  private async afterAttempt(
    id: string,
    attempt: Promise<ReconnectOutcome>,
    onPurpose: boolean,
    options: { deferStartup?: boolean },
  ): Promise<ReconnectOutcome> {
    const outcome = await attempt;
    if (outcome !== 'archived') return outcome;
    const node = this.options.store.getSession(id);
    if (!node || node.connected || (node.record.archived && !onPurpose)) return outcome;
    return this.reconnect(id, options);
  }

  /**
   * Without auto-reconnect, the first Open Chat of a session restored from an earlier window reconnects it.
   * Undefined when nothing was started (already attempted, connected, archived, or not restored).
   */
  reconnectIfRestored(id: string): Promise<ReconnectOutcome> | undefined {
    const node = this.options.store.getSession(id);
    if (!this.restored.has(id) || !node || node.connected || node.record.archived) return undefined;
    if (node.issue?.kind === 'missingFolder') return undefined;
    return this.reconnect(id);
  }

  private async doReconnect(id: string, legacyRetry?: LegacyRetry): Promise<ReconnectOutcome> {
    const { store, logger, transcripts } = this.options;
    const node = this.requireTopLevel(id, 'Reconnecting');
    if (node.connected) return 'alreadyConnected';
    // #302: archived while it waited for the registry or a launch slot: nothing is launched.
    if (this.archivedDuringReconnect(id)) return this.abandonArchived(id);
    const { harnessId, cwd, additionalDirectories } = node.record;
    if (!(await this.directoryExists(cwd))) {
      store.setIssue(id, { kind: 'missingFolder', path: cwd });
      return 'missingFolder';
    }
    const recordedVariant = launchVariantOf(node.record);
    let connection: AcpConnection;
    try {
      connection = await this.options.connections.connect(
        harnessId,
        cwd,
        id,
        recordedVariant ?? (legacyRetry ? 'registry' : undefined),
        // #182: `reconnect()` already awaited `ensureHarnessReady` outside the limiter for the initial variant;
        // skipping a second wait avoids doubling the 5 s cold-start bound or holding a slot. `legacyRetry`
        // switches to `'registry'`, so it still waits if needed.
        legacyRetry ? undefined : { skipReadyWait: true },
      );
    } catch (err) {
      if (this.archivedDuringReconnect(id)) return this.abandonArchived(id);
      logger.warn(`Reconnecting ${id} failed: ${errorMessage(err)}`);
      // #150: the registry binary cannot start either; the local CLI's refusal is the answer.
      if (legacyRetry) return this.rememberRefusal(id, legacyRetry.error);
      store.setIssue(id, { kind: 'failed', message: errorMessage(err) });
      return 'failed';
    }
    // #302: archived while the agent started: it stops again before anything is resumed.
    if (this.archivedDuringReconnect(id)) {
      await connection.shutdown();
      return this.abandonArchived(id);
    }
    // #152: nothing to resume yet (codex-acp: "no rollout found"); start a new session in its place.
    if (node.record.neverPrompted) return this.startFresh(node.record, connection);
    const caps = connection.capabilities;
    const method = caps.resumeSession ? 'resume' : caps.loadSession ? 'load' : undefined;
    if (!method) {
      await connection.shutdown();
      store.setIssue(id, { kind: 'cannotReconnect' });
      return 'cannotReconnect';
    }
    const roots = { cwd, additionalDirectories };
    // `_meta` again: the agent starts a new process for the session (Claude Code reads its options then).
    const { meta } = this.startOptionsFor(
      harnessId,
      node.record.startPresetId,
      storedRemoteControl(node.record),
    );
    // ACP: send the same system prompt again on load/resume (Claude Agent keeps the one recorded with the
    // conversation until the next compaction).
    const instructions = this.agentInstructionsFor(harnessId, connection, id);
    const {
      servers: mcpServers,
      builtin: sunbeamMcp,
      setup: mcpSetup,
    } = await this.mcpServersFor(
      harnessId,
      roots,
      connection,
      recordStartMcpServers(node.record),
      id,
      () => id,
      delegateOf(node.record) !== undefined,
    );
    const extras = { meta, systemPrompt: instructions.systemPrompt, mcpServers };
    // v1 resume never replays; v2 resume replays from the start; load always replays.
    let replay = method === 'load' || connection.protocolVersion === 2;
    store.beginReconnect(id, replay ? 'replay' : 'keep');
    this.listen(connection, id);
    // #302 review: archiving stops an agent that does not answer the load or resume.
    this.setLoading(id, connection);
    try {
      let setup: SessionSetupResult;
      if (method === 'load') setup = await connection.loadSession(id, roots, extras);
      else {
        try {
          setup = await connection.resumeSession(id, roots, { ...extras, replay });
        } catch (err) {
          if (!replay || errorCode(err) !== INVALID_PARAMS || !connection.isConnected) throw err;
          // The agent does not support this `replayFrom`: resume without history, show the cache instead.
          logger.info(`Session ${id}: resume with replay refused (${errorMessage(err)}); retrying`);
          replay = false;
          store.endReplay(id, false);
          await this.rehydrate(id);
          setup = await connection.resumeSession(id, roots, { ...extras, replay: false });
        }
      }
      this.setLoading(id, undefined);
      if (replay) store.endReplay(id, true);
      const current = store.getSession(id);
      if (!current) {
        await connection.shutdown();
        return 'failed';
      }
      // #302: archived during the load or resume: the agent stops again and the replayed history stays readable.
      if (this.archivedDuringReconnect(id)) {
        this.detach(id);
        await connection.shutdown();
        this.scheduleCache(id);
        store.setConnected(id, false);
        return this.abandonArchived(id);
      }
      store.addSession(current.record, {
        protocolVersion: connection.protocolVersion,
        agentInfo: connection.agentInfo,
        capabilities: {
          close: connection.capabilities.closeSession,
          delete: connection.capabilities.deleteSession,
          quota: connection.capabilities.quota,
          steering: connection.capabilities.steering,
          images: connection.capabilities.promptImage,
          resume: connection.capabilities.resumeSession || connection.capabilities.loadSession,
          sunbeamMcp,
        },
        agentInstructions: instructions.state,
        mcpSetup,
        connected: true,
      });
      store.setConnected(id, true);
      if (current.record.reconnectFailed) store.updateRecord(id, { reconnectFailed: undefined });
      // #150: an older record learns which implementation holds it.
      if (connection.launchVariant && connection.launchVariant !== recordedVariant)
        store.updateRecord(id, { launchVariant: connection.launchVariant });
      this.applySetup({ ...setup, sessionId: id });
      store.addDivider(id, replay ? 'History replayed by the agent — reconnected' : 'Reconnected');
      this.scheduleCache(id);
      // State that ended with the old process (e.g. Remote Control): not awaited, a turn may take long. A caller
      // that asked to defer them (a delegate, #29) runs and awaits them itself.
      if (!this.deferredStartup.has(id))
        this.runStartup(id, { reconnect: true }).catch((err: unknown) => {
          logger.warn(
            `Session ${id}: startup commands after reconnect failed: ${errorMessage(err)}`,
          );
        });
      return method === 'load' ? 'loaded' : 'resumed';
    } catch (err) {
      this.setLoading(id, undefined);
      this.detach(id);
      await connection.shutdown();
      store.endReplay(id, false);
      transcripts?.cancel(id);
      if (replay) await this.rehydrate(id);
      store.setConnected(id, false);
      // #302 review: archived meanwhile (also the load or resume failing because archiving stopped the agent).
      if (this.archivedDuringReconnect(id)) return this.abandonArchived(id);
      logger.warn(`Reconnecting ${id} (${method}) failed: ${errorMessage(err)}`);
      const refused = errorCode(err) !== undefined;
      // #150: an older record the local CLI refused may belong to the registry binary; try it once.
      if (refused && !recordedVariant && !legacyRetry && connection.launchVariant === 'local') {
        logger.info(`Session ${id}: the local CLI refused it; trying the registry binary`);
        return this.doReconnect(id, { error: err });
      }
      // #152: the agent refused (e.g. codex-acp "no rollout found"); retrying on every load would fail again.
      // A crash or a closed connection has no JSON-RPC error code and may well work next time.
      if (refused) return this.rememberRefusal(id, err);
      store.setIssue(id, { kind: 'failed', message: errorMessage(err) });
      return 'failed';
    }
  }

  /** #302: archiving a reconnecting session abandons its reconnect; an agent still loading it is shut down. */
  private noteArchive(id: string, archived: boolean): void {
    const attempt = this.attempts.get(id);
    if (!attempt) return;
    if (archived && !attempt.archived && !attempt.abandoned) {
      attempt.abandoned = true;
      // A load or resume may never be answered (#302 review): it fails once its agent is gone.
      void attempt.loading?.shutdown();
    }
    attempt.archived = archived;
  }

  /** #302: the agent loading or resuming session `id` (`undefined` once it answered). */
  private setLoading(id: string, connection: AcpConnection | undefined): void {
    const attempt = this.attempts.get(id);
    if (!attempt) return;
    attempt.loading = connection;
    if (connection && attempt.abandoned) void connection.shutdown();
  }

  /** #302: the session was archived after its reconnect began, so the reconnect is abandoned. */
  private archivedDuringReconnect(id: string): boolean {
    const record = this.options.store.getSession(id)?.record;
    if (record) this.noteArchive(id, record.archived);
    return this.attempts.get(id)?.abandoned === true;
  }

  /** #302: ends an abandoned reconnect: no "Reconnecting…" left, the chat shows the session as archived. */
  private abandonArchived(id: string): ReconnectOutcome {
    this.options.logger.info(
      `Session ${id} was archived while it reconnected; reconnect abandoned`,
    );
    this.options.store.setIssue(id, undefined);
    return 'archived';
  }

  /** #152: shows the agent's refusal and keeps it, so automatic reconnects stop retrying the session. */
  private rememberRefusal(id: string, err: unknown): ReconnectOutcome {
    const message = errorMessage(err);
    this.options.store.setIssue(id, { kind: 'failed', message });
    this.options.store.updateRecord(id, {
      reconnectFailed: { at: this.now().toISOString(), message },
    });
    return 'failed';
  }

  /**
   * #152: replaces a session that never ran a prompt with a new one on the launched agent: same folders, preset,
   * title, group, archive state and origin (base ref, extension-created worktree). The old record and its cache
   * are forgotten (there was no conversation); chat tabs follow via `onDidReplaceSession`.
   */
  private async startFresh(
    old: SessionRecord,
    connection: AcpConnection,
  ): Promise<ReconnectOutcome> {
    const { store, records, logger, transcripts } = this.options;
    let fresh: SessionLive;
    try {
      fresh = await this.createSession(
        connection,
        old.harnessId,
        old.cwd,
        old.additionalDirectories,
        {
          baseRef: old.baseRef,
          startCommit: old.startCommit,
          createdWorktree: old.createdWorktree,
          createdBranch: old.createdBranch,
          worktreeRepo: old.worktreeRepo,
        },
        // A delegate (#29) stays one, under the same caller.
        {
          presetId: old.startPresetId,
          remoteControl: storedRemoteControl(old),
          title: old.titleOverride,
          delegate: delegateOf(old),
          configOptions: recordStartConfig(old),
          // #159: the session's own choice; Default stays Default even when the preset is Custom now.
          mcpServers: recordStartMcpServers(old),
        },
      );
    } catch (err) {
      if (this.archivedDuringReconnect(old.id)) return this.abandonArchived(old.id);
      logger.warn(`Starting a new session in place of ${old.id} failed: ${errorMessage(err)}`);
      store.setIssue(old.id, { kind: 'failed', message: errorMessage(err) });
      return 'failed';
    }
    // The record as it is now: it may have been archived, renamed or regrouped while the session was created
    // (#236 review: archiving a reconnecting delegate must not be lost).
    const latest = store.getSession(old.id)?.record ?? old;
    // #302: archived after the reconnect began: the new session takes its place, archived and closed.
    const abandon = this.archivedDuringReconnect(old.id);
    const delegate = delegateOf(latest);
    store.updateRecord(fresh.id, {
      group: latest.group,
      archived: latest.archived,
      fixedTitle: latest.fixedTitle,
      ...(latest.titleOverride !== old.titleOverride
        ? { titleOverride: latest.titleOverride }
        : {}),
      ...(latest.title !== undefined ? { title: latest.title } : {}),
      ...(delegate ? { delegate } : {}),
    });
    // Its delegates (#29) follow it: a caller that is gone takes its delegates with it.
    for (const s of store.topLevel()) {
      const info = delegateOf(s.record);
      if (info?.callerId === old.id)
        store.updateRecord(s.id, { delegate: { ...info, callerId: fresh.id } });
    }
    // Closed before anything else, so no tab shows it connected and a failing cache removal can't leave it running.
    if (abandon && store.getSession(fresh.id)?.connected) {
      logger.info(`Session ${fresh.id} was archived while it started; closing it`);
      await this.close(fresh.id);
    }
    // #316: prompts waiting for the old session's composer (restored after a reload, queued) go to the new one.
    store.moveDrafts(old.id, fresh.id);
    store.removeSession(old.id);
    records.remove(old.id);
    this.options.queues?.remove(old.id);
    await transcripts?.remove(old.id);
    logger.info(`Session ${old.id} never ran a prompt; started ${fresh.id} in its place`);
    store.addDivider(fresh.id, 'New session — the previous one never ran a prompt');
    this.replaceEmitter.fire({ oldId: old.id, newId: fresh.id });
    if (abandon) return 'startedFresh';
    // A delegate's runner sends them before its caller's prompt (#29).
    if (!delegateOf(old))
      this.runStartup(fresh.id).catch((err: unknown) => {
        logger.warn(`Session ${fresh.id}: startup commands failed: ${errorMessage(err)}`);
      });
    return 'startedFresh';
  }

  /** Shows the cached transcript again after a replay was abandoned. */
  private async rehydrate(id: string): Promise<void> {
    const { store, transcripts } = this.options;
    const cached = await transcripts?.load(id);
    if (cached) store.hydrate(id, cached);
  }

  /**
   * Sessions the harness knows for `cwds` (`session/list`, through a short-lived connection), minus the ones
   * already in the panel. Throws when the agent does not support listing.
   */
  async listHarnessSessions(harnessId: string, cwds: string[]): Promise<ListedSession[]> {
    const first = cwds[0];
    if (!first) return [];
    const connection = await this.options.connections.connect(harnessId, first);
    try {
      if (!connection.capabilities.listSessions)
        throw new Error(`${connection.displayName} cannot list its sessions (no session/list).`);
      const found = new Map<string, ListedSession>();
      for (const cwd of cwds) {
        let cursor: string | undefined;
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const res = await connection.listSessions(cwd, cursor);
          for (const s of res.sessions)
            if (!this.options.store.get(s.sessionId)) found.set(s.sessionId, s);
          cursor = res.nextCursor;
          if (cursor === undefined) break;
        }
      }
      return [...found.values()];
    } finally {
      await connection.shutdown();
    }
  }

  /**
   * Adds a session found by `session/list` (e.g. started in a CLI) to the panel and reconnects it. The base
   * branch is the current branch of its cwd, as for a new session.
   */
  async importSession(harnessId: string, listed: ListedSession): Promise<ReconnectOutcome> {
    const { store, records } = this.options;
    if (store.get(listed.sessionId)) return this.reconnect(listed.sessionId);
    const at = this.now().toISOString();
    const base = (await this.options.baseRefs?.capture(listed.cwd).catch(() => undefined)) ?? {};
    const record: SessionRecord = {
      id: listed.sessionId,
      harnessId,
      cwd: listed.cwd,
      additionalDirectories: listed.additionalDirectories ?? [],
      // #34: the title from the list is kept, fixed, as if the user had typed it.
      ...(listed.title?.trim() ? { title: listed.title, titleOverride: listed.title.trim() } : {}),
      fixedTitle: true,
      ...base,
      archived: false,
      createdAt: at,
      lastSeenAt: listed.updatedAt ?? at,
    };
    records.upsert(record);
    store.addSession(record, { connected: false });
    return this.reconnect(record.id);
  }

  private connectionFor(id: string): AcpConnection {
    const root = this.options.store.rootOf(id);
    const connection = root && this.connections.get(root.id);
    if (!connection?.isConnected) throw new Error(`Session ${id} is not connected`);
    return connection;
  }

  private requireTopLevel(id: string, action: string): SessionLive {
    const node = this.options.store.get(id);
    if (!node) throw new Error(`Unknown session ${id}`);
    if (node.kind !== 'session') throw new Error(`${action} is not allowed for subagent ${id}`);
    return node;
  }

  /**
   * Sends a prompt (attachments: see `promptContent`). `userInput`: the user sent it (typed, queued), so a `/clear`
   * the agent refuses starts a session in this one's place (#178); startup commands and initial prompts never do.
   * `title`: a generated prompt's name (#231). `turn` (#248): started with the turn, ended when it ends.
   */
  async prompt(
    id: string,
    text: string,
    attachments: PromptAttachment[] = [],
    options: {
      userInput?: boolean;
      title?: string | undefined;
      turn?: TurnScope | undefined;
      /** #316: the `session/prompt` request is being sent (not called when the prompt is not sent). */
      onSent?: (() => void) | undefined;
    } = {},
  ): Promise<PromptResult> {
    const node = this.requireTopLevel(id, 'Prompting');
    const connection = this.connectionFor(id);
    if (this.stopped.has(connection)) throw new Error(`Session ${id} is closing`);
    const { store } = this.options;
    // #178: a `/clear` the agent would refuse starts a session in this one's place instead.
    const replacement = options.userInput
      ? this.newConversationFor(node, text, attachments)
      : undefined;
    if (replacement && agentRefusesNewConversation(node, replacement.name)) {
      await this.whileReplacing(id, () => replacement.start('intercepted'));
      return { stopReason: 'end_turn' };
    }
    const content = promptContent(connection.capabilities, text, attachments);
    const { body, blocks, input, skippedImages } = content;
    store.apply(id, skippedImagesNotice(skippedImages));
    if (nothingToSend(content)) return { stopReason: 'cancelled' };
    if (node.record.neverPrompted) store.updateRecord(id, { neverPrompted: undefined });
    // `/clear` starts a new conversation: Modified Files and the plan start over too (#41, #43).
    if (isClearCommand(text)) store.startNewConversation(id);
    store.setPromptInFlight(id, true);
    if (connection.protocolVersion === 1) {
      // v1 agents do not echo the prompt during a live turn; v2 reports it as a `user_message` upsert.
      store.apply(id, [
        {
          type: 'MessageUpsert',
          role: 'user',
          messageId: `local-${this.runId}-${++this.promptSeq}`,
          text: body,
          ...(blocks.length ? { attachments: blocks } : {}),
          ...(options.title ? { title: options.title } : {}),
        },
      ]);
    } else store.expectTitle(id, options.title, body);
    options.turn?.start(id);
    try {
      const pending = connection.prompt(id, attachments.length ? input : text);
      options.onSent?.();
      const result = await pending;
      // v2: the message ID arrives with the turn's end; name it in case its text did not match (#231).
      if (connection.protocolVersion !== 1 && options.title && result.messageId)
        store.nameMessage(id, result.messageId, options.title);
      // v2 turn ends arrive as idle state_updates; v1 ends with the prompt response.
      if (connection.protocolVersion === 1) store.recordTurnEnd(id, result.stopReason);
      return result;
    } catch (err) {
      if (replacement && isNewConversationRefusal(err)) {
        // Another agent with the same refusal: offer a new session instead of an error (#178).
        this.options.logger.info(`Session ${id}: the agent refused ${text.trim()}`);
        void replacement.start('refused').catch((e: unknown) => {
          this.options.logger.error(`Starting a new session failed: ${errorMessage(e)}`);
        });
        return { stopReason: 'refusal' };
      }
      // #303: the user stopped the session (Archive, Close…); `close` ends the turn as cancelled.
      if (this.stopped.has(connection)) return { stopReason: 'cancelled' };
      // A crash: the request can fail before the exit is reported. Never invent a turn end for it.
      await connection.settle();
      if (connection.protocolVersion === 1 && connection.isConnected)
        store.recordTurnEnd(id, 'error', errorMessage(err));
      throw err;
    } finally {
      options.turn?.end();
      store.setPromptInFlight(id, false);
      if (connection.protocolVersion !== 1) store.expectTitle(id, undefined);
    }
  }

  /**
   * #178: gives session `toId` the settings `from` had (model, mode, …): every select or boolean option and the
   * legacy mode that differ. Options the new session lacks and refused values are logged and skipped.
   */
  async copySettings(from: SessionLive, toId: string): Promise<void> {
    const to = this.requireTopLevel(toId, 'Copying settings');
    const entries: StartOptions['configOptions'] = [];
    for (const option of from.configOptions) {
      const value = option.currentValue;
      if (option.type !== 'select' && option.type !== 'boolean') continue;
      if (typeof value !== 'string' && typeof value !== 'boolean') continue;
      const current = to.configOptions.find((o) => o.id === option.id)?.currentValue;
      if (current !== value) entries.push({ configId: option.id, value });
    }
    await this.applyConfigOptions(toId, entries);
    const mode = from.modes?.current;
    const target = this.options.store.getSession(toId);
    if (mode && target?.modes && target.modes.current !== mode) {
      try {
        await this.setConfig(toId, LEGACY_MODE_OPTION_ID, mode);
      } catch (err) {
        this.options.logger.warn(`Session ${toId}: mode "${mode}" refused: ${errorMessage(err)}`);
      }
    }
  }

  /**
   * #178: runs `replace` (a new session taking `id`'s place) while `id` counts as busy, so typed and queued prompts
   * wait instead of reaching a session that is about to close. A second replacement of the same session is ignored.
   * Afterwards the queue drains again: into nothing when the session was replaced, normally when it was not.
   */
  async whileReplacing(id: string, replace: () => Promise<void>): Promise<void> {
    const { store } = this.options;
    const node = store.getSession(id);
    if (!node) return;
    if (node.replacing) {
      this.options.logger.info(`Session ${id}: a new session is already starting in its place`);
      return;
    }
    store.setReplacing(id, true);
    try {
      await replace();
    } finally {
      this.handOffs.delete(id);
      store.setReplacing(id, false);
      this.drainQueue(id);
    }
  }

  /**
   * #180: from now on `newId` takes the input sent to `oldId` (typed, queued, steered, or from a prompt editor still
   * open on it): the old queue moves over now (see `takeQueuedPrompts`), and later submissions follow until the
   * replacement ends. The moved prompts wait (`newId` counts as busy) until `releaseHandOff`, so the replacement's
   * startup (its first prompt) goes first. Call it inside `whileReplacing(oldId, …)`.
   */
  handOff(oldId: string, newId: string): void {
    this.requireTopLevel(newId, 'Replacing');
    // #316: the new session's record is stored before its saved queue, so a crash right after does not drop the queue
    // as one without a record.
    void this.options.records.flush();
    const moved = this.takeQueuedPrompts(oldId);
    this.held.add(newId);
    this.handOffs.set(oldId, newId);
    this.enqueuePrompts(newId, moved);
  }

  /** #180: the replacement's startup is over: the prompts handed to it drain now. */
  releaseHandOff(newId: string): void {
    if (!this.held.delete(newId)) return;
    this.drainQueue(newId);
  }

  /**
   * #178: takes all prompts queued for `id`, oldest first, to send them to the session replacing it. `/clear`,
   * `/reset` and `/new` are dropped: the replacement already is the new conversation.
   */
  takeQueuedPrompts(id: string): QueuedPrompt[] {
    this.requireTopLevel(id, 'Editing the queue');
    const taken: QueuedPrompt[] = [];
    for (
      let next = this.options.store.takeQueuedPrompt(id);
      next;
      next = this.options.store.takeQueuedPrompt(id)
    ) {
      if (!next.attachments.length && newConversationCommand(next.text)) {
        this.options.logger.info(
          `Session ${id}: queued ${next.text.trim()} dropped by the replacement`,
        );
        continue;
      }
      taken.push(next);
    }
    return taken;
  }

  /** #178: queues `prompts` for `id` in order; they are sent as its turns end. */
  enqueuePrompts(id: string, prompts: readonly QueuedPrompt[]): void {
    this.requireTopLevel(id, 'Editing the queue');
    for (const p of prompts)
      this.options.store.enqueuePrompt(id, p.text, p.attachments, p.title, p.turn);
  }

  /** Whether `text` is a `/clear` that would start a session in `node`'s place (#178). */
  private replacesSession(
    node: SessionLive,
    text: string,
    attachments: readonly PromptAttachment[],
  ): boolean {
    const replacement = this.newConversationFor(node, text, attachments);
    return !!replacement && agentRefusesNewConversation(node, replacement.name);
  }

  /**
   * The replacement for a `/clear`, `/reset` or `/new` prompt (#178), when the host can start one: user sessions
   * only (not temporary or delegate ones) and without attachments (with them, the command is not the message's
   * last text block, so the agent does not read it as a command).
   */
  private newConversationFor(
    node: SessionLive,
    text: string,
    attachments: readonly PromptAttachment[],
  ): { name: string; start: (how: 'intercepted' | 'refused') => Promise<void> } | undefined {
    const hook = this.options.newConversation;
    if (!hook || attachments.length || node.record.temporary || node.record.delegate)
      return undefined;
    const command = newConversationCommand(text);
    if (!command) return undefined;
    return { name: command.name, start: (how) => hook(node.id, command.rest, how) };
  }

  /**
   * Sends input into the running turn without cancelling it (#84): `_session/steering` on v1, an immediate
   * `session/prompt` on v2. Falls back to `submit` (send now, or queue) when no turn is running, the agent cannot
   * steer, or the agent finds no turn to steer (`promptRequired`). A settings command is applied at once, as by
   * `submit`. When steering fails, the prompt is queued instead, with a notice. `title`: as for `submit` (#231).
   */
  async steer(
    sentTo: string,
    text: string,
    attachments: PromptAttachment[] = [],
    { title }: { title?: string | undefined } = {},
  ): Promise<void> {
    const id = this.target(sentTo);
    const node = this.requireTopLevel(id, 'Steering');
    // #178: the agent refuses a steered `/clear` too: it waits for the turn's end and then replaces the session.
    if (
      !this.isBusy(node) ||
      this.isStopping(id) ||
      !node.capabilities?.steering ||
      this.replacesSession(node, text, attachments)
    ) {
      await this.submit(id, text, attachments, { title });
      return;
    }
    if (!attachments.length && (await this.applySettingsCommand(id, text))) return;
    const connection = this.connectionFor(id);
    const { store, logger } = this.options;
    const content = promptContent(connection.capabilities, text, attachments);
    const { body, blocks, input, skippedImages } = content;
    if (nothingToSend(content)) {
      store.apply(id, skippedImagesNotice(skippedImages));
      return;
    }
    // v1 agents do not echo steered input, and may answer it before the steer response: show it first.
    const localId =
      connection.protocolVersion === 1 ? `local-${this.runId}-${++this.promptSeq}` : undefined;
    if (localId)
      store.apply(id, [
        {
          type: 'MessageUpsert',
          role: 'user',
          messageId: localId,
          text: body,
          ...(blocks.length ? { attachments: blocks } : {}),
          steered: true,
          ...(title ? { title } : {}),
        },
      ]);
    let outcome: SteerOutcome;
    try {
      outcome = await connection.steer(id, attachments.length ? input : text);
    } catch (err) {
      if (localId) store.removeMessage(id, localId);
      logger.warn(`Steering failed for ${id}: ${errorMessage(err)}`);
      store.apply(id, [
        {
          type: 'Notice',
          severity: 'warning',
          title: 'Steering failed; the prompt was queued instead',
          description: errorMessage(err),
        },
      ]);
      store.enqueuePrompt(id, text, attachments, title);
      return;
    }
    if (outcome.outcome === 'promptRequired') {
      // The turn ended before the steer arrived: send it as a normal prompt (or queue it behind one).
      if (localId) store.removeMessage(id, localId);
      await this.submit(id, text, attachments, { title });
      return;
    }
    // Only now was the input sent; a queued or resubmitted prompt gets the notice when `prompt` sends it.
    store.apply(id, skippedImagesNotice(skippedImages));
    // v2 reports the steered input as a `user_message`: tag and name it by its ID (#84, #231), whether it
    // arrived before the response or comes after it.
    if (!localId && outcome.messageId) {
      store.markSteered(id, outcome.messageId);
      if (title) store.nameMessage(id, outcome.messageId, title);
    }
  }

  /** `session/cancel`: top-level sessions, and subagents that advertise `capabilities.cancel`. */
  async cancel(id: string): Promise<void> {
    const node = this.options.store.get(id);
    if (!node) throw new Error(`Unknown session ${id}`);
    // Stopping the turn must not start the queued ones: they go back to the composer to edit or send.
    if (node.kind === 'session') this.options.store.restoreQueue(id);
    if (node.kind === 'subagent' && !node.canCancel)
      throw new Error(`Subagent ${id} cannot be cancelled`);
    if (node.kind === 'session') this.stopEmitter.fire(id);
    await this.connectionFor(id).cancel(id);
  }

  /** Changes a config option (or a legacy mode); the response replaces the full option set. Refused for subagents. */
  async setConfig(id: string, optionId: string, value: string | boolean): Promise<void> {
    this.requireTopLevel(id, 'Changing settings');
    const connection = this.connectionFor(id);
    const { store, logger } = this.options;
    if (optionId === LEGACY_MODE_OPTION_ID) {
      await connection.setMode(id, String(value));
      store.apply(id, [{ type: 'ModeChanged', modeId: String(value) }]);
      return;
    }
    const options = await connection.setConfigOption(id, optionId, value);
    if (options)
      store.apply(id, [
        { type: 'ConfigOptionsReplaced', options: normalizeConfigOptions(options, logger) },
      ]);
  }

  rename(id: string, title: string | undefined): void {
    this.requireTopLevel(id, 'Renaming');
    this.options.store.updateRecord(id, { titleOverride: title?.trim() || undefined });
  }

  /** Archiving closes the session's connection first (phase 7); callers confirm when it is running. */
  async setArchived(id: string, archived: boolean): Promise<void> {
    const node = this.requireTopLevel(id, 'Archiving');
    if (archived && node.connected) await this.close(id);
    this.options.store.updateRecord(id, { archived });
  }

  /** Moves a session to a custom group (`undefined` = no group). */
  setGroup(id: string, group: string | undefined): void {
    this.requireTopLevel(id, 'Grouping');
    this.options.store.updateRecord(id, { group: group?.trim() || undefined });
  }

  /**
   * "New session from this one" (#33), after the new session started: it takes the old one's place (group,
   * rename) and the old one is archived (closed first if it is connected). `worktreeMoved`: the new
   * session works in the old one's extension-created worktree and now owns it.
   */
  async replaceSession(
    oldId: string,
    newId: string,
    worktreeMoved: boolean,
    /** #178: announce it on `onDidReplaceSession` (its chat tab, place and selection follow the new one). */
    announce = false,
  ): Promise<void> {
    const old = this.requireTopLevel(oldId, 'Replacing');
    this.requireTopLevel(newId, 'Replacing');
    const { forNew, forOld } = replacementPatches(old.record, worktreeMoved);
    if (old.connected) await this.close(oldId);
    this.options.store.updateRecord(newId, forNew);
    this.options.store.updateRecord(oldId, forOld);
    if (announce) this.replaceEmitter.fire({ oldId, newId });
  }

  /** Forgets the worktree a session created, after cleanup removed it. */
  forgetWorktree(id: string): void {
    this.requireTopLevel(id, 'Worktree cleanup');
    this.options.store.updateRecord(id, {
      createdWorktree: undefined,
      createdBranch: undefined,
      worktreeRepo: undefined,
    });
  }

  /** The user viewed the session's latest result (chat tab visible after the turn ended, §6.4). */
  markViewed(id: string): void {
    this.options.store.markViewed(id);
  }

  /** `session/close` (when supported) and stop the agent process. The record stays (persisted). */
  async close(id: string): Promise<void> {
    const node = this.requireTopLevel(id, 'Closing');
    const { store } = this.options;
    const connection = this.connections.get(id);
    this.stopEmitter.fire(id);
    // #303: the turns this stop interrupts. None when the agent is gone already (a crash keeps its last state).
    let interrupted: Set<string> | undefined;
    if (connection) {
      if (connection.isConnected) interrupted = store.openTurns(id);
      this.stopped.add(connection);
      await this.cancelBeforeStop(id, connection);
      await connection.shutdown();
    }
    // Forgotten while its process stopped (a delegate whose caller was deleted): nothing to keep.
    if (!store.getSession(id)) return;
    // #303: they end as cancelled, with no tool call left in progress.
    if (interrupted?.size) store.endStoppedTurns(interrupted);
    store.setConnected(id, false);
    this.options.records.upsert(store.getSession(id)?.record ?? node.record);
  }

  /**
   * #303: before a running session closes, `session/cancel` and up to STOP_TURN_WAIT_MS for the agent to end the
   * turn, so its own `cancelled` end and last tool-call updates reach the transcript. Queued prompts go back to the
   * composer first: the turn's end must not send them. A failed cancel is only logged; the close goes on.
   */
  private async cancelBeforeStop(id: string, connection: AcpConnection): Promise<void> {
    const { store, logger } = this.options;
    const node = store.getSession(id);
    if (!node || !connection.isConnected || !turnActive(node)) return;
    store.restoreQueue(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sub: Disposable | undefined;
    const ended = new Promise<void>((resolve) => {
      sub = store.onDidChangeSession((e) => {
        const s = e.sessionId === id ? store.getSession(id) : undefined;
        if (s && !turnActive(s)) resolve();
      });
    });
    // The time limit covers sending the cancel too: an agent that stops reading its input must not hold the close.
    const cancelled = connection.cancel(id).then(
      () => ended,
      (err: unknown) => {
        logger.warn(`Session ${id}: session/cancel before closing failed: ${errorMessage(err)}`);
      },
    );
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, STOP_TURN_WAIT_MS);
    });
    try {
      await Promise.race([cancelled, timedOut]);
    } finally {
      clearTimeout(timer);
      sub?.dispose();
    }
  }

  /**
   * `session/delete` (agent must support it): removes the session from the agent's history, stops its process
   * and forgets the session locally (record and transcript cache). Irreversible — callers confirm first.
   */
  async delete(id: string): Promise<void> {
    const node = this.requireTopLevel(id, 'Deleting');
    if (!node.capabilities?.delete)
      throw new Error('This agent does not support deleting sessions');
    const connection = this.connectionFor(id);
    this.stopped.add(connection);
    try {
      await connection.deleteSession(id);
    } catch (err) {
      // #303: refused: the session goes on, and prompts typed meanwhile are sent.
      this.stopped.delete(connection);
      this.drainQueue(id);
      throw err;
    }
    await connection.shutdown();
    this.detach(id);
    this.options.store.removeSession(id);
    this.options.records.remove(id);
    this.options.queues?.remove(id);
    await this.options.transcripts?.remove(id);
  }

  /**
   * Ends a temporary session after its turn (#134): `session/delete` where the agent supports it, so the session
   * does not show in the agent's history or Import Sessions, else `session/close`; then the agent process stops.
   * The record and the transcript stay, so its chat remains readable.
   */
  async endTemporary(id: string): Promise<void> {
    const node = this.requireTopLevel(id, 'Ending');
    const connection = this.connections.get(id);
    if (connection?.isConnected && node.capabilities?.delete) {
      try {
        await connection.deleteSession(id);
      } catch (err) {
        this.options.logger.warn(
          `Temporary session ${id}: session/delete failed: ${errorMessage(err)}`,
        );
      }
    }
    await this.close(id);
    this.scheduleCache(id);
  }

  /**
   * Forgets a session Sunbeam created without asking the agent (#134: the oldest temporary sessions beyond the
   * cap, or Delete on one): stops its process if it runs, and removes the record and the transcript cache.
   */
  async forget(id: string): Promise<void> {
    this.requireTopLevel(id, 'Forgetting');
    const connection = this.connections.get(id);
    if (connection) {
      this.stopped.add(connection);
      await connection.shutdown();
    }
    this.detach(id);
    this.options.store.removeSession(id);
    this.options.records.remove(id);
    this.options.queues?.remove(id);
    await this.options.transcripts?.remove(id);
  }

  /** Stops listening and writes pending records and transcript caches (deactivate; connections close after). */
  async dispose(): Promise<void> {
    const { store } = this.options;
    // Changes still inside the store's debounce window must reach the cache too.
    for (const s of store.topLevel())
      if (s.transcript.length && !store.isReplaying(s.id)) this.scheduleCache(s.id);
    // #316: a window closing in order: a queued prompt whose turn runs was sent (no "maybe sent" after the reload);
    // one still waiting to go out is first in the queue again.
    for (const s of store.topLevel()) {
      const sending = s.sendingPrompt;
      if (!sending) continue;
      if (s.promptInFlight) store.sentQueuedPrompt(s.id, sending.id);
      else store.sentQueuedPrompt(s.id, sending.id, { to: 'queue' });
    }
    for (const d of this.disposables) d.dispose();
    for (const id of [...this.subscriptions.keys()]) this.detach(id);
    this.reconnectEmitter.dispose();
    this.replaceEmitter.dispose();
    this.stopEmitter.dispose();
    await this.options.records.flush();
    await this.options.queues?.flush();
    await this.options.transcripts?.flush();
  }
}
