/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Internal data model (overview §5). Version-neutral: protocol adapters translate v1/v2 into these shapes. */

import { type QuotaSnapshot } from '../acp/types';

// Account quota (#51): version-neutral already; re-exported so views read it from the model.
export type { QuotaMeterInfo, QuotaPoolInfo, QuotaSnapshot } from '../acp/types';

export type RunState = 'running' | 'idle' | 'requires_action' | 'unknown';

/** Persisted per top-level session (workspaceState). Subagents are never persisted. */
export interface SessionRecord {
  id: string;
  harnessId: string;
  cwd: string;
  additionalDirectories: string[];
  /** User rename, or the title set when the session was created or imported (#34). */
  titleOverride?: string | undefined;
  /**
   * #34: the title was set at creation / import, so the agent's title is never shown (also not after a rename
   * to empty: the folder name is). Absent on older records, which keep the agent's title as fallback.
   */
  fixedTitle?: boolean | undefined;
  /** Last title reported by the agent (`session_info_update`), so disconnected sessions keep their title. */
  title?: string | undefined;
  baseRef?: string | undefined;
  startCommit?: string | undefined;
  /** Worktree the extension created for this session (phase 7); only these are ever removed by cleanup. */
  createdWorktree?: string | undefined;
  /** Branch the extension created with that worktree; the only branch cleanup may delete. */
  createdBranch?: string | undefined;
  /** Main repository root of `createdWorktree` (where `git worktree` commands run). */
  worktreeRepo?: string | undefined;
  /** Start preset chosen in New Session (#28); reconnects re-send its `_meta` and re-run its marked commands. */
  startPresetId?: string | undefined;
  /**
   * #222: the Remote Control checkbox of New Session: turns the harness's Remote Control command on or off over the
   * preset's. Undefined (older records, harnesses without the command): as the preset has it.
   */
  startRemoteControl?: boolean | undefined;
  /** #212: settings chosen in New Session (model, effort, mode, …), sent again when a never-prompted session starts fresh. */
  startConfigOptions?: { configId: string; value: string | boolean }[] | undefined;
  /**
   * #159: the session's Custom list of MCP server names (user, workspace and managed servers), sent again on every
   * reconnect, reset and "New session from this one". Undefined: Default, the default set as it is at each setup.
   */
  startMcpServers?: string[] | undefined;
  archived: boolean;
  group?: string | undefined;
  createdAt: string;
  /** Last activity seen from the session (any update), ISO time. */
  lastSeenAt: string;
  /** When the user last viewed a finished turn (chat tab visible after the turn ended), ISO time (§6.4, #16). */
  lastViewedTurnAt?: string | undefined;
  /** A temporary session (#134): one Prompt Library prompt run for another session. Validate with `temporaryOf`. */
  temporary?: TemporaryInfo | undefined;
  /**
   * A delegate session (#29): started by another session (its caller) through the delegation tools, shown nested
   * under it. Validate with `delegateOf`.
   */
  delegate?: DelegateInfo | undefined;
  /**
   * #152: Sunbeam started this session and no prompt was sent yet. Agents may keep nothing for such a session
   * (codex-acp writes its rollout only at the first turn), so a reconnect starts a new session in its place
   * instead of resuming it. Cleared by the first prompt; absent on older records (treated as prompted).
   */
  neverPrompted?: true | undefined;
  /**
   * #152: the last reconnect failed with an error from the agent (`session/resume` / `session/load`). Window loads
   * and Open Chat no longer reconnect it automatically; a manual Reconnect that succeeds clears it.
   */
  reconnectFailed?: { at: string; message: string } | undefined;
  /**
   * #150: the implementation of a built-in with a local CLI that created the session (`agy acp` or the registry
   * binary); they keep separate session stores, so reconnects use the same one. Absent on older records.
   */
  launchVariant?: 'local' | 'registry' | undefined;
}

/** What a temporary session is for (#134): a review whose findings go back, or a transform of the editor's text. */
export type TemporaryPurpose = 'review' | 'transform';

/**
 * How a temporary session's run stands (#134). `interrupted`: the window reloaded while it ran (never reconnected).
 */
export type TemporaryState = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

const TEMPORARY_STATES: readonly TemporaryState[] = [
  'running',
  'done',
  'failed',
  'cancelled',
  'interrupted',
];

/** Persisted with a temporary session's record (#134). */
export interface TemporaryInfo {
  /** The session the prompt was run for. */
  originId: string;
  promptName: string;
  purpose: TemporaryPurpose;
  /** The start preset's label, when one was chosen. */
  presetLabel?: string | undefined;
  state: TemporaryState;
  /** For the tooltip: "4 findings", "Prompt replaced", or the error. */
  result?: string | undefined;
  finishedAt?: string | undefined;
  /** The run's cost when it ended (the agent's last report; the live usage is not kept across reloads). */
  cost?: Cost | undefined;
}

/** A record's temporary-session info when it is well-formed (records are untrusted stored data). */
export function temporaryOf(record: SessionRecord): TemporaryInfo | undefined {
  const t: unknown = record.temporary;
  if (typeof t !== 'object' || t === null) return undefined;
  const r = t as Record<string, unknown>;
  const state = TEMPORARY_STATES.find((s) => s === r['state']);
  if (typeof r['originId'] !== 'string' || typeof r['promptName'] !== 'string' || !state)
    return undefined;
  const cost = r['cost'] as Record<string, unknown> | undefined;
  return {
    originId: r['originId'],
    promptName: r['promptName'],
    purpose: r['purpose'] === 'transform' ? 'transform' : 'review',
    ...(typeof r['presetLabel'] === 'string' ? { presetLabel: r['presetLabel'] } : {}),
    state,
    ...(typeof r['result'] === 'string' ? { result: r['result'] } : {}),
    ...(typeof r['finishedAt'] === 'string' ? { finishedAt: r['finishedAt'] } : {}),
    ...(typeof cost?.['amount'] === 'number' && typeof cost['currency'] === 'string'
      ? { cost: { amount: cost['amount'], currency: cost['currency'] } }
      : {}),
  };
}

/**
 * Whether the user prompts and configures the session: not a temporary session (#134, one prompt) nor a delegate
 * (#29, only its caller prompts it). Those chats are read-only: the user watches, answers requests and cancels.
 */
export function userDriven(record: SessionRecord): boolean {
  return !record.temporary && !record.delegate;
}

/** How a delegate's last turn stands (#29). `interrupted`: the window reloaded while it ran. */
export type DelegateTurnState = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

const DELEGATE_TURN_STATES: readonly DelegateTurnState[] = TEMPORARY_STATES;

/** Persisted with a delegate session's record (#29). */
export interface DelegateInfo {
  /** The session that started it; it is shown under that session. */
  callerId: string;
  /** The last turn the caller started (persisted, so that a window reload reports it interrupted). */
  turn?:
    { state: DelegateTurnState; startedAt: string; finishedAt?: string | undefined } | undefined;
  /**
   * #236: `true` when it was archived because its caller was (unarchiving the caller restores it); `false` when
   * the user unarchived it while its caller stayed archived or was gone (it is not archived again for that).
   */
  archivedWithCaller?: boolean | undefined;
}

/** A record's delegate info when it is well-formed (records are untrusted stored data). */
export function delegateOf(record: SessionRecord): DelegateInfo | undefined {
  const d: unknown = record.delegate;
  if (typeof d !== 'object' || d === null) return undefined;
  const r = d as Record<string, unknown>;
  if (typeof r['callerId'] !== 'string' || !r['callerId']) return undefined;
  const t = r['turn'] as Record<string, unknown> | undefined;
  const state = DELEGATE_TURN_STATES.find((s) => s === t?.['state']);
  return {
    callerId: r['callerId'],
    ...(state && typeof t?.['startedAt'] === 'string'
      ? {
          turn: {
            state,
            startedAt: t['startedAt'],
            ...(typeof t['finishedAt'] === 'string' ? { finishedAt: t['finishedAt'] } : {}),
          },
        }
      : {}),
    ...(typeof r['archivedWithCaller'] === 'boolean'
      ? { archivedWithCaller: r['archivedWithCaller'] }
      : {}),
  };
}

/**
 * The card of a temporary session's run in the original session's chat (#134; chat-only, never sent to the agent).
 * Updated in place while the run goes on.
 */
export interface DelegationCard {
  /** Stable for the run, also before the temporary session exists. */
  runId: string;
  /** The temporary session, once started (absent when starting it failed). */
  tempId?: string | undefined;
  /** The harness's display name. */
  harness: string;
  promptName: string;
  purpose: TemporaryPurpose;
  state: TemporaryState;
  /** The agent's answer (reviews: shown with finding cards). */
  reply?: string | undefined;
  /** What went wrong, for `failed` / `interrupted`. */
  error?: string | undefined;
  /** Transforms: what became of the editor's text ("Prompt replaced"). */
  outcome?: string | undefined;
}

export type ConfigCategory =
  'mode' | 'model' | 'model_config' | 'speed' | 'thought_level' | 'other';
export const KNOWN_CONFIG_CATEGORIES: readonly ConfigCategory[] = [
  'mode',
  'model',
  'model_config',
  'speed',
  'thought_level',
  'other',
];

export interface ConfigSelectChoice {
  value: string;
  name: string;
  description?: string | undefined;
  groupId?: string | undefined;
  groupName?: string | undefined;
}

export interface ConfigOption {
  /** v1 `id`, v2 `configId`. */
  id: string;
  name: string;
  description?: string | undefined;
  /** Normalized category; unknown or missing categories become `other` (#10). */
  category: ConfigCategory;
  /** The category as the agent sent it, when it was not one of the known values. */
  rawCategory?: string | undefined;
  /** `select`, `boolean`, or an unknown type (kept, shown read-only). */
  type: string;
  currentValue: unknown;
  /** Select choices, flattened (group info kept per choice). */
  choices: ConfigSelectChoice[];
  grouped: boolean;
}

interface SessionMode {
  id: string;
  name: string;
  description?: string | undefined;
}

export interface ModesState {
  current: string;
  available: SessionMode[];
}

export interface Cost {
  amount: number;
  currency: string;
}

export interface Usage {
  used: number;
  size: number;
  /** Undefined = unknown (never display as 0). */
  cost?: Cost | undefined;
}

export interface PlanEntry {
  content: string;
  priority?: string | undefined;
  status?: string | undefined;
}

export type Plan =
  | { planId: string; type: 'items'; entries: PlanEntry[] }
  | { planId: string; type: 'markdown'; content: string; path?: string | undefined }
  | { planId: string; type: string; raw: unknown };

export const LEGACY_PLAN_ID = '__legacy';

export interface ToolCallLocation {
  path: string;
  line?: number | undefined;
}

export interface ToolCall {
  toolCallId: string;
  title?: string | undefined;
  name?: string | undefined;
  kind?: string | undefined;
  status?: string | undefined;
  /** Raw content items (version-specific shapes: v1 diff has old/new text, v2 diff has changes + patch). */
  content: unknown[];
  locations: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** v2 `capabilities.cancel`. */
  canCancel?: boolean | undefined;
  /** Files a shell command changed (#112), measured by the client around an `execute` tool call. */
  shellChanges?: ShellChanges | undefined;
}

/** A file an `execute` tool call changed (#112). */
export interface ShellChangedFile {
  path: string;
  kind: FileChangeKind;
  /** Git snapshots of the repository (`repo`) before and after the command: the exact diff. Absent outside git. */
  repo?: string | undefined;
  before?: string | undefined;
  after?: string | undefined;
}

/** What an `execute` tool call changed (#112). */
export interface ShellChanges {
  files: ShellChangedFile[];
  /** Another command ran in the same repository or folder at the same time: its changes may be included. */
  overlap?: boolean | undefined;
}

export type FileChangeKind = 'added' | 'modified' | 'deleted';

export interface ModifiedFile {
  path: string;
  firstToolCallId?: string | undefined;
  lastToolCallId?: string | undefined;
  editCount: number;
  kind?: FileChangeKind | undefined;
  /** Last per-edit texts (v1 diffs), for per-edit diffs in chat. */
  lastOldText?: string | null | undefined;
  lastNewText?: string | undefined;
  /** Last v2 git patch touching this file. */
  lastPatch?: string | undefined;
  /** Evidence kinds seen: `diff`, `location`, `fs_write`, `shell` (#112). */
  sources: string[];
}

export interface AvailableCommand {
  name: string;
  description?: string | undefined;
  inputHint?: string | undefined;
}

export interface PendingRequest {
  key: string;
  sessionId: string;
  kind: 'permission' | 'elicitation';
  title: string;
  createdAt: string;
  /**
   * Non-blocking question (#84, Codex async questions): the agent keeps working, so the session stays `running`;
   * it needs the user only once the turn ended with the question still open.
   */
  async?: boolean | undefined;
}

interface PermissionChoice {
  optionId: string;
  name: string;
  /** `allow_once`, `allow_always`, `reject_once`, `reject_always`, or a custom (`_…`) kind. */
  kind: string;
}

/** What an agent → user request asks, version-neutral (chat cards, fallback QuickPick). */
export type InteractionDetail =
  | {
      kind: 'permission';
      title: string;
      description?: string | undefined;
      toolCallId?: string | undefined;
      options: PermissionChoice[];
    }
  | {
      kind: 'elicitation';
      mode: string;
      message: string;
      /** Form mode: flat JSON schema (`properties`, `required`). */
      schema?: ElicitationSchema | undefined;
      url?: string | undefined;
      elicitationId?: string | undefined;
    };

export interface ElicitationSchema {
  title?: string | undefined;
  description?: string | undefined;
  properties: Record<string, Record<string, unknown>>;
  required: string[];
}

/** A permission / elicitation request and, once answered, how (kept for the transcript card). */
export interface Interaction {
  key: string;
  sessionId: string;
  detail: InteractionDetail;
  createdAt: string;
  /** Set when answered: the chosen option's name, "Accepted", "Declined" or "Cancelled". */
  outcome?: string | undefined;
  /** URL-mode elicitation reported complete by the agent (`elicitation/complete`). */
  completed?: boolean | undefined;
  /** Accepted form elicitation: the submitted values by field name (#95). */
  answers?: ElicitationAnswers | undefined;
}

/** A submitted elicitation value: the flat-schema field types (string / number / boolean / multi-select). */
export type ElicitationAnswer = string | number | boolean | string[];
export type ElicitationAnswers = Record<string, ElicitationAnswer>;

/** The well-formed values of submitted elicitation content; others are dropped (agent or cache input). */
export function elicitationAnswers(content: unknown): ElicitationAnswers | undefined {
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return undefined;
  const answers: ElicitationAnswers = {};
  for (const [name, value] of Object.entries(content)) {
    if (
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      answers[name] = value;
    else if (Array.isArray(value) && value.every((v) => typeof v === 'string'))
      answers[name] = value;
  }
  return answers;
}

export interface TerminalExitStatus {
  exitCode?: number | null | undefined;
  signal?: string | null | undefined;
}

/** Terminal output shown in the chat: v1 client terminals (`terminal/create`) and v2 agent terminals. */
export interface TerminalState {
  terminalId: string;
  command?: string | undefined;
  cwd?: string | undefined;
  output: string;
  /** The start of the output was dropped to stay within the output cap. */
  truncated?: boolean | undefined;
  /** Set once the command exited. */
  exitStatus?: TerminalExitStatus | undefined;
  canCancel?: boolean | undefined;
  /**
   * From an earlier agent process and without an exit status (#351): kept by a reconnect without replay, restored
   * from the transcript cache or replayed. It will never finish, so its card shows no spinner.
   */
  stale?: boolean | undefined;
  /**
   * From an earlier agent process (#352), moved aside to its own key (`<id> (earlier)`) with the tool-call content
   * that shows it, so a v2 agent that reuses the ID starts a new terminal instead of taking over the old card.
   */
  earlier?: boolean | undefined;
  /** The ID the terminal was reported with, once moved aside (#352): its card shows this, not the key. */
  label?: string | undefined;
}

export type MessageRole = 'user' | 'agent' | 'thought';

// ---- Per-turn walkthrough (#73); built by `turnSummary.ts` ----

/** How a command ended: exit 0 / completed, non-zero exit / signal / failed, cancelled, or not known. */
export type CommandOutcome = 'ok' | 'failed' | 'cancelled' | 'unknown';

export interface TurnCommand {
  toolCallId: string;
  command: string;
  outcome: CommandOutcome;
  exitCode?: number | null | undefined;
  signal?: string | null | undefined;
}

interface TurnFile {
  /** Absolute path. */
  path: string;
  kind?: FileChangeKind | undefined;
}

/** Stored on the turn's `turnEnd` transcript item (JSON-safe, so the transcript cache keeps it). */
export interface TurnSummary {
  files: TurnFile[];
  commands: TurnCommand[];
  /** Plan entries completed during the turn (content). */
  completedSteps: string[];
  /** Subagents started during the turn (ids). */
  subagents: string[];
  /** Usage when the turn started; undefined when unknown. */
  usageBefore?: Usage | undefined;
  /** Usage when the turn ended; undefined when unknown. */
  usageAfter?: Usage | undefined;
}

/** What a node remembers when a turn starts (in memory only). */
export interface TurnStart {
  usage?: Usage | undefined;
  /** Keys (`completedStepKeys`) of the plan entries already completed at the start. */
  completed: string[];
  /** Paths written through `fs/write_text_file` during the turn. */
  fsWrites: string[];
}

export type TranscriptItem =
  | {
      kind: 'message';
      role: MessageRole;
      messageId?: string | undefined;
      text: string;
      attachments?: unknown[] | undefined;
      /** A user message sent into the running turn (#84), shown with a "Steered" tag. */
      steered?: boolean | undefined;
      /**
       * A generated prompt (#231: the slash-command fallback, a review, a fix of review findings): the chat shows
       * it collapsed under this name. Not known for a message the agent replays.
       */
      title?: string | undefined;
      /** #293: a live thought's first and latest chunk (ISO), for "Thought for 12s"; replayed ones have none. */
      startedAt?: string | undefined;
      endedAt?: string | undefined;
    }
  | { kind: 'toolCall'; toolCallId: string }
  | { kind: 'plan'; planId: string; removed?: boolean | undefined }
  | {
      kind: 'sessionMessage';
      messageId: string;
      senderSessionId?: string | undefined;
      recipientSessionId?: string | undefined;
      text: string;
    }
  | { kind: 'notice'; severity: string; title: string; description?: string | undefined }
  | {
      kind: 'compaction';
      compactionId: string;
      status?: string | undefined;
      error?: string | undefined;
      /** `compaction_summary_chunk` text. */
      summary?: string | undefined;
    }
  /** A subagent appeared under this node. */
  | { kind: 'subagent'; childId: string }
  /** A permission / elicitation card (`SessionData.interactions`). */
  | { kind: 'interaction'; key: string }
  /** `summary`: the turn's walkthrough (#73), only when the turn did work. */
  | { kind: 'turnEnd'; stopReason?: string | undefined; summary?: TurnSummary | undefined }
  /**
   * Files an agent sent with Sunbeam's `send_file` tool (#187), as ACP `resource_link` blocks, with its caption.
   * Kept by Sunbeam (the agent's history does not have it), so it is in the transcript cache.
   */
  | {
      kind: 'files';
      caption?: string | undefined;
      files: unknown[];
      /** The `send_file` tool call it follows, so a history replay can put it back in place. */
      afterToolCallId?: string | undefined;
      /**
       * A browser screenshot (#71), anchored to its `screenshot_page` call. A replay that does not bring that call
       * back (a `/clear`, or no anchor) drops it instead of adding it at the end (review finding on #265).
       */
      screenshot?: true | undefined;
    }
  /** A marker line in the chat: where cached history ends, where a reconnect happened (phase 8). */
  | { kind: 'divider'; label: string }
  /** A prompt run on a temporary session for this one (#134). */
  | ({ kind: 'delegation' } & DelegationCard)
  | { kind: 'unknown'; variant: string; raw: unknown };

/** State reported by the agent (v2 `state_update`, or a subagent's `state`). */
export interface ReportedState {
  state: string;
  stopReason?: string | undefined;
  error?: unknown;
}

/** Live data every session — top-level or subagent — has (child updates arrive under the child's own id). */
export interface SessionData {
  id: string;
  title?: string | undefined;
  /** Derived by `StateDeriver`; undefined for a subagent with no reported state ("—"). */
  state?: RunState | undefined;
  /** Last turn stop reason (v1 prompt response, v2 idle state, subagent idle state). */
  stopReason?: string | undefined;
  error?: unknown;
  /** ISO time the last turn ended (for the "unseen result" icon). */
  lastTurnEndedAt?: string | undefined;
  configOptions: ConfigOption[];
  modes?: ModesState | undefined;
  usage?: Usage | undefined;
  plans: Map<string, Plan>;
  toolCalls: Map<string, ToolCall>;
  modifiedFiles: Map<string, ModifiedFile>;
  commands: AvailableCommand[];
  /**
   * Prompts the agent predicts the user sends next (#88, `prompt_suggestions_update`), as composer text, most
   * likely first. Not part of history: replayed updates are ignored and a new turn clears them.
   */
  promptSuggestions?: string[] | undefined;
  /** #88: counts the agent's suggestion updates, so the chat can tell a resent identical list from the old one. */
  promptSuggestionsSeq?: number | undefined;
  pendingRequests: PendingRequest[];
  /** Permission / elicitation requests of this node, pending and answered (by key). */
  interactions: Map<string, Interaction>;
  /** Terminals referenced by tool calls (`{type: 'terminal', terminalId}` content). */
  terminals: Map<string, TerminalState>;
  transcript: TranscriptItem[];
  /** IDs of direct children (subagents). */
  children: string[];
  reportedState?: ReportedState | undefined;
  /** Current git branch of the node's cwd (from `GitService`); undefined when detached or unknown. */
  branch?: string | undefined;
  /**
   * The agent has sent a plan in this conversation (even if it was removed since). Reset with `currentPlanId`.
   */
  hasHadPlan?: boolean | undefined;
  /**
   * The plan document the Session Info panel shows (#43): the Markdown (or other non-checklist) plan the agent
   * sent or changed last, live. A `/clear` prompt and any reconnect reset it; replayed or cached history never
   * sets it. `plans` keeps every plan for the chat.
   */
  currentPlanId?: string | undefined;
  /**
   * The checklist (`items` plan: TodoWrite / Task tools) the Session Info panel shows next to the plan document
   * (#49), with the same rules as `currentPlanId`. Its entries carry the step statuses.
   */
  currentChecklistId?: string | undefined;
  /**
   * First entry of the current checklist that Session Info shows (#58). Claude Agent keeps one checklist whose
   * finished tasks stay in it; entries added after every shown one was completed start a new checklist, and the
   * earlier ones are hidden. Reset with `currentChecklistId`.
   */
  checklistStart?: number | undefined;
  /** Snapshot taken when the running turn started (#73), for its walkthrough; cleared when it ends. */
  turnStart?: TurnStart | undefined;
}

interface SessionCapabilities {
  close: boolean;
  delete: boolean;
  /** `quota/status` (unstable, #51). */
  quota?: boolean | undefined;
  /** Input can be sent into the running turn (#84). */
  steering?: boolean | undefined;
  /** Prompts can carry images (#59): `image` in v1 `promptCapabilities` / v2 `session.prompt`. */
  images?: boolean | undefined;
  /** The session can be taken up again after its process ends: `session/resume` or `session/load` (#29). */
  resume?: boolean | undefined;
  /** #248: the built-in Sunbeam MCP server was passed at the last setup (its tools can be used). */
  sunbeamMcp?: boolean | undefined;
}

/**
 * What became of the agent instructions (#55) when the session was last set up: `sent` (appended to the agent's
 * system prompt), `unsupported` (the agent does not advertise `systemPrompt`) or `off` (turned off in the
 * settings). `text`: what was sent or would have been.
 */
export interface AgentInstructionsState {
  status: 'sent' | 'unsupported' | 'off';
  text?: string | undefined;
}

/**
 * Why a top-level session is not connected, or that it is reconnecting (phase 8). Undefined while
 * connected, and for a session that was never reconnected in this window and has no known problem.
 */
export type ConnectionIssue =
  | { kind: 'reconnecting' }
  /** The session's working directory no longer exists. */
  | { kind: 'missingFolder'; path: string }
  /** The agent supports neither `session/resume` nor `session/load`. */
  | { kind: 'cannotReconnect' }
  /** The agent process ended unexpectedly. */
  | { kind: 'exited'; code?: number | null | undefined; signal?: string | null | undefined }
  /** Launching or re-attaching failed. */
  | { kind: 'failed'; message: string };

/** Where the transcript shown for a session came from. */
type HistorySource = 'live' | 'replay' | 'cache';

/** A file, selection or image attached to a prompt. */
export interface PromptAttachment {
  /** `file:` URI; empty for a pasted image. */
  uri: string;
  /** Display name (relative path, or `file.ts:10-20` for a selection). */
  name: string;
  /** Selection text (embedded context); omitted for a file reference. */
  text?: string | undefined;
  /** Image (#59), sent as an ACP `image` block: base64 `data` (no `data:` prefix) and its MIME type. */
  image?: { data: string; mimeType: string } | undefined;
}

/** A prompt typed while the agent was busy; sent when the session is idle again. */
/**
 * What a prompt carries to the turn that runs it (#248: a cap allowance of the Review Branch Committee): `start` when
 * the turn starts on session `sessionId`, `end` once it ended (also after a failure). A prompt dropped from the queue
 * never starts. In memory only.
 */
export interface TurnScope {
  start(sessionId: string): void;
  end(): void;
}

export interface QueuedPrompt {
  id: string;
  text: string;
  attachments: PromptAttachment[];
  /** A generated prompt's name (#231): its message shows collapsed. */
  title?: string | undefined;
  /** #248: handed to the turn that sends it. */
  turn?: TurnScope | undefined;
  /** #316: names of images a window reload left out; the composer asks to attach them again. */
  droppedImages?: string[] | undefined;
  /** #316: a window closed while it was being sent: the agent may have it already; the composer says so. */
  maybeSent?: boolean | undefined;
}

export interface SessionLive extends SessionData {
  kind: 'session';
  record: SessionRecord;
  protocolVersion?: 1 | 2 | undefined;
  agentInfo?:
    { name: string; title?: string | undefined; version?: string | undefined } | undefined;
  connected: boolean;
  promptInFlight: boolean;
  /**
   * #178, #180: a new session is starting in this one's place (`SessionService.whileReplacing`, in memory only).
   * The session counts as busy and its composer is disabled, so nothing typed meanwhile is lost with its tab.
   */
  replacing?: boolean | undefined;
  /** Prompts waiting for the current turn to end, oldest first (saved across reloads by `QueuePersistence`, #316). */
  queuedPrompts: QueuedPrompt[];
  /**
   * Queued prompts handed back to the composer (cancel, disconnect, window reload) until a chat panel takes them
   * (saved across reloads, #316).
   */
  restoredDraft?: QueuedPrompt | undefined;
  /**
   * #316: the restored draft a chat panel took, until the panel reports its composer draft saved (#281). Saved
   * across reloads meanwhile, so a window that closes before that still gives it back.
   */
  handedDraft?: QueuedPrompt | undefined;
  /**
   * #316: the queued prompt being sent, from leaving the queue until its turn ends (or the window closes in order:
   * the request is out by then). A window that crashes meanwhile gives it back to the composer, noting that it may
   * have been sent; a failed send gives it back at once.
   */
  sendingPrompt?: QueuedPrompt | undefined;
  /** Session operations the agent supports (known once connected). */
  capabilities?: SessionCapabilities | undefined;
  /**
   * Account quota of the agent process serving this session (#51). Connection-scoped, so it lives on the root;
   * subagents show their root's. In memory only; cleared when a connection attaches or ends.
   */
  quota?: QuotaSnapshot | undefined;
  /** Agent instructions at the last setup (#55); in memory only, unknown until connected. */
  agentInstructions?: AgentInstructionsState | undefined;
  /** #159: the MCP servers sent at the last setup, and those left out; in memory only, unknown until connected. */
  mcpSetup?: McpSetupState | undefined;
  /** Reconnect progress or the reason the session is disconnected (phase 8). */
  issue?: ConnectionIssue | undefined;
  /** `cache`: the transcript was restored from the local cache, not replayed by the agent. */
  history?: HistorySource | undefined;
}

/** #159: where a server sent at setup came from. */
export type McpSetupSource = 'mcp.json' | 'settings' | 'managed' | 'harness' | 'builtin';

/** #159: the MCP servers a session's last setup sent (Session Info), and those left out with the reason. */
export interface McpSetupState {
  sent: { name: string; transport: string; source: McpSetupSource }[];
  skipped: { name: string; reason: string }[];
}

export interface SubagentNode extends SessionData {
  kind: 'subagent';
  parentId: string;
  description?: string | undefined;
  /** Reported values; undefined = never reported or cleared (inherit from parent). */
  cwd?: string | undefined;
  additionalDirectories?: string[] | undefined;
  canCancel: boolean;
  isWorktree: boolean;
}

export type SessionNode = SessionLive | SubagentNode;

export function emptySessionData(id: string): SessionData {
  return {
    id,
    configOptions: [],
    plans: new Map(),
    toolCalls: new Map(),
    modifiedFiles: new Map(),
    commands: [],
    pendingRequests: [],
    interactions: new Map(),
    terminals: new Map(),
    transcript: [],
    children: [],
  };
}

/** What a session restored from the local transcript cache brings back (phase 8). */
export interface CachedHistory {
  items: TranscriptItem[];
  toolCalls: ToolCall[];
  plans: Plan[];
  interactions: Interaction[];
  /**
   * The terminals the cached tool calls show, for their card headers (#115 review): command, cwd and exit status.
   * Their output is not cached. Absent in files written before.
   */
  terminals?: TerminalState[] | undefined;
}
