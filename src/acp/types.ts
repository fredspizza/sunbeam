/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import type { McpServer } from '@modelcontextprotocol/server';

/**
 * Version-neutral shapes exposed by `AcpConnection`. Protocol drivers translate v1/v2 wire shapes into these;
 * phase 2's adapters translate session updates into the internal model.
 */

export type ProtocolVersion = 1 | 2;

export interface AgentInfo {
  name: string;
  title?: string | undefined;
  version?: string | undefined;
}

/** Agent capabilities normalized across v1 and v2 (v2 makes list/resume/close baseline). */
export interface NormalizedAgentCapabilities {
  loadSession: boolean;
  listSessions: boolean;
  resumeSession: boolean;
  closeSession: boolean;
  deleteSession: boolean;
  additionalDirectories: boolean;
  promptImage: boolean;
  promptEmbeddedContext: boolean;
  /**
   * Initial `configOptions` on `session/new` (RFD "Session options", unstable `unstable_session_options`; v1
   * `sessionCapabilities.options`, v2 `capabilities.session.options`).
   */
  sessionOptions: boolean;
  /** Account quota (`quota/status`, `quota/status_update`; unstable, #51). v1 `agentCapabilities.quota`, v2 `capabilities.quota`. */
  quota: boolean;
  /**
   * Mid-turn steering (#84): input sent into the running turn instead of after it. v1: the `_session/steering`
   * extension, advertised in the initialize response's top-level `_meta.steering.supported`. v2: always, since a
   * client may send `session/prompt` in any state and the agent inserts it into the running work.
   */
  steering: boolean;
  /**
   * Client-provided system prompt on `session/new`, `session/load` and `session/resume` (#55). v1
   * `sessionCapabilities.systemPrompt`, v2 `capabilities.session.systemPrompt`. Advertised means `append` works;
   * we never use `override`.
   */
  systemPrompt: boolean;
  /** MCP server transports accepted in `mcpServers` on session setup (#66). */
  mcp: McpSupport;
}

/**
 * MCP transports an agent accepts on `session/new`, `session/load` and `session/resume` (#66). v1: `stdio` is
 * baseline, `http`/`sse` from `agentCapabilities.mcpCapabilities`, and the unstable MCP-over-ACP `acp`. v2:
 * `capabilities.session.mcp.stdio`/`http`; v2 has no `sse` and (in SDK 2.13.2) no `acp`.
 */
export interface McpSupport {
  stdio: boolean;
  http: boolean;
  sse: boolean;
  acp: boolean;
}

export type McpTransport = keyof McpSupport;

/**
 * A configured MCP server, resolved and ready to send (#66): templates expanded and a stdio `command` made
 * absolute. Version-neutral; the protocol drivers turn it into the v1/v2 wire shape.
 */
export type McpServerSpec =
  | {
      transport: 'stdio';
      name: string;
      command: string;
      args: string[];
      env: Record<string, string>;
    }
  | {
      transport: 'http' | 'sse';
      name: string;
      url: string;
      headers: Record<string, string>;
    }
  /** MCP over ACP (#66): a server Sunbeam serves on the connection itself (`mcp/message`). */
  | { transport: 'acp'; name: string; serverId: string };

/** Builds the MCP SDK server that answers one MCP request (MCP 2026-07-28 servers are per request). */
export type McpServerFactory = () => McpServer;

/** A server registered on a connection for MCP over ACP; dispose it when the session no longer needs it. */
export interface McpServerHandle {
  spec: McpServerSpec;
  dispose(): Promise<void>;
}

export interface AuthMethodInfo {
  id: string;
  name: string;
  description?: string | undefined;
  /** `agent` (protocol-driven login), `terminal` (interactive login in a terminal), or an unknown type. */
  type: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface InitializeOutcome {
  protocolVersion: ProtocolVersion;
  agentInfo?: AgentInfo | undefined;
  /** Raw, version-specific capabilities object as sent by the agent. */
  agentCapabilities: unknown;
  capabilities: NormalizedAgentCapabilities;
  authMethods: AuthMethodInfo[];
}

/** A `session/update` payload; `sessionUpdate` is the variant tag. Unknown variants are passed through. */
export interface RawSessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export interface SessionUpdateEvent {
  sessionId: string;
  protocolVersion: ProtocolVersion;
  update: RawSessionUpdate;
  /** False for variants the SDK/protocol version does not know. */
  known: boolean;
}

/**
 * One measurement of a quota pool (a 5-hour window, a weekly window, a balance, a spend cap). Every value is
 * optional: agents report only what their provider reports. Unknown `status` strings are kept as sent.
 */
export interface QuotaMeterInfo {
  meterId: string;
  label?: string | undefined;
  /** 0–100; may exceed 100 when the provider reports usage over the limit. */
  usedPercent?: number | undefined;
  used?: number | undefined;
  limit?: number | undefined;
  remaining?: number | undefined;
  /** ISO 4217 currency code (`USD`) or a lowercase unit (`tokens`, `credits`). */
  unit?: string | undefined;
  /** ISO 8601 duration (`PT5H`, `P7D`). */
  window?: string | undefined;
  /** RFC 3339 timestamp. */
  resetsAt?: string | undefined;
  /** `ok` | `warning` | `exceeded` | unknown. */
  status?: string | undefined;
}

/** An allowance usage counts against (plan allowance, per-model allowance, credit balance, extra-usage budget). */
export interface QuotaPoolInfo {
  poolId: string;
  label?: string | undefined;
  description?: string | undefined;
  /** `available` | `exhausted` | `unavailable` | unknown. */
  state?: string | undefined;
  meters: QuotaMeterInfo[];
}

/** A full quota snapshot (`quota/status` response or `quota/status_update`); replaces the previous one. */
export interface QuotaSnapshot {
  pools: QuotaPoolInfo[];
  /** Epoch ms when the client received it. */
  receivedAt: number;
  /**
   * The agent sent no `pools` list, or none of its pools was valid (#183 review): not a report that the limits are
   * gone (that is an explicit `pools: []`), so it never clears what was shown.
   */
  malformed?: true | undefined;
}

export interface SessionRoots {
  cwd: string;
  additionalDirectories: string[];
}

/** One initial config option (#28): applied in list order, as by `session/set_config_option`. */
export interface InitialConfigEntry {
  configId: string;
  value: string | boolean;
}

export interface NewSessionParams {
  cwd: string;
  additionalDirectories?: string[] | undefined;
  /** Sent only when the agent advertises `sessionOptions`; otherwise left out (the caller applies them). */
  configOptions?: InitialConfigEntry[] | undefined;
  /** Agent-specific `_meta` (passed through unchanged). */
  meta?: Record<string, unknown> | undefined;
  /** Text appended to the agent's system prompt (#55); sent only when the agent advertises `systemPrompt`. */
  systemPrompt?: string | undefined;
  /** MCP servers (#66), already filtered to the transports the agent advertises. */
  mcpServers?: McpServerSpec[] | undefined;
}

/** What `session/load` and `session/resume` send again besides the roots (#28, #55). */
export interface SetupExtras {
  /** Agent-specific `_meta`. */
  meta?: Record<string, unknown> | undefined;
  /** Text appended to the agent's system prompt; sent only when the agent advertises `systemPrompt`. */
  systemPrompt?: string | undefined;
  /** MCP servers (#66), already filtered to the transports the agent advertises. */
  mcpServers?: McpServerSpec[] | undefined;
}

export interface SessionSetupResult {
  sessionId: string;
  /** Raw config options / modes as returned (version-specific shapes; adapters normalize in phase 2). */
  configOptions?: unknown[] | undefined;
  modes?: unknown;
  raw: unknown;
}

export interface ListedSession {
  sessionId: string;
  cwd: string;
  title?: string | undefined;
  updatedAt?: string | undefined;
  additionalDirectories?: string[] | undefined;
}

export interface ListSessionsResult {
  sessions: ListedSession[];
  nextCursor?: string | undefined;
}

export interface PromptResult {
  stopReason?: string | undefined;
  /** v2: ID of the inserted user message. */
  messageId?: string | undefined;
  /** v2: error reported on the idle state update (stop reason `error`). */
  error?: unknown;
}

/** Content blocks a client may send in `session/prompt` (text and resource links are baseline). */
export type PromptBlock =
  | { type: 'text'; text: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string }
  /** Embedded context: only when the agent advertises `embeddedContext`. */
  | { type: 'resource'; resource: { uri: string; text: string; mimeType?: string } }
  /** Base64 image (#59): only when the agent advertises `image` (v1 `promptCapabilities`, v2 `session.prompt`). */
  | { type: 'image'; data: string; mimeType: string; uri?: string };

export type PromptInput = string | PromptBlock[];

/**
 * What a steer did (#84). `injected`: the input joined the running turn. `startedNewTurn`: no turn was running and
 * the agent started one with it. `promptRequired`: no turn was running and nothing was sent (the client sends the
 * input as a normal prompt). v2 reports `messageId`, the inserted user message.
 */
export type SteerOutcome =
  | { outcome: 'injected' | 'startedNewTurn'; messageId?: string | undefined }
  | { outcome: 'promptRequired' };

// ---- Agent → client interactions (routed to the InteractionBroker) ----

interface PermissionOptionInfo {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRequest {
  sessionId: string;
  title: string;
  description?: string | undefined;
  toolCallId?: string | undefined;
  options: PermissionOptionInfo[];
  raw: unknown;
}

export type PermissionOutcome =
  { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

export interface ElicitationRequest {
  sessionId?: string | undefined;
  message: string;
  mode: string;
  /** Form mode: JSON-schema-like description of the fields. */
  requestedSchema?: {
    title?: string | null | undefined;
    description?: string | null | undefined;
    properties?: Record<string, Record<string, unknown>> | undefined;
    required?: string[] | null | undefined;
  };
  /** URL mode. */
  url?: string | undefined;
  elicitationId?: string | undefined;
  /**
   * Non-blocking question (#84): the agent keeps working while it is open, and steers the answer into the turn
   * itself. Codex ACP marks its async questions with `_meta.codex.delivery: "async"`.
   */
  async?: boolean | undefined;
  raw: unknown;
}

export type ElicitationResult =
  | { action: 'accept'; content?: Record<string, unknown> }
  | { action: 'decline' }
  | { action: 'cancel' };
