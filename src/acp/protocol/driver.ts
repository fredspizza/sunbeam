/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type Logger } from '../../util/logger';
import { type ClientServices } from '../ClientHandlers';
import { type TapObserver } from '../streamTap';
import {
  type AgentInfo,
  type InitializeOutcome,
  type McpServerFactory,
  type McpServerHandle,
  type ListSessionsResult,
  type NewSessionParams,
  type PromptBlock,
  type PromptInput,
  type PromptResult,
  type ProtocolVersion,
  type QuotaMeterInfo,
  type QuotaPoolInfo,
  type QuotaSnapshot,
  type SessionRoots,
  type SessionSetupResult,
  type SessionUpdateEvent,
  type SetupExtras,
  type SteerOutcome,
} from '../types';

export interface ByteStreams {
  /** Agent stdin. */
  output: WritableStream<Uint8Array>;
  /** Agent stdout. */
  input: ReadableStream<Uint8Array>;
}

export interface DriverOptions {
  bytes: ByteStreams;
  services: ClientServices;
  clientInfo: { name: string; title: string; version: string };
  /** #88: advertise the `session.promptSuggestions` client capability (draft ACP). */
  promptSuggestions: boolean;
  onUpdate(event: SessionUpdateEvent): void;
  /** `quota/status_update` (a full snapshot). */
  onQuota(snapshot: QuotaSnapshot): void;
  /** Observes raw JSON-RPC messages for the traffic log. */
  observer: TapObserver<unknown>;
  logger: Logger;
}

/**
 * One protocol version's view of an ACP connection, built on the official SDK's client app for that version.
 * All wire-shape differences between v1 and v2 live behind this interface.
 */
export interface ProtocolDriver {
  readonly version: ProtocolVersion;
  readonly closed: Promise<void>;
  initialize(): Promise<InitializeOutcome>;
  authenticate(methodId: string): Promise<void>;
  newSession(params: NewSessionParams): Promise<SessionSetupResult>;
  /** `extras`: agent-specific `_meta` and the system prompt addition, sent again on every setup request. */
  loadSession(
    sessionId: string,
    roots: SessionRoots,
    extras?: SetupExtras,
  ): Promise<SessionSetupResult>;
  resumeSession(
    sessionId: string,
    roots: SessionRoots,
    replay: boolean,
    extras?: SetupExtras,
  ): Promise<SessionSetupResult>;
  listSessions(cwd?: string, cursor?: string): Promise<ListSessionsResult>;
  closeSession(sessionId: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  prompt(sessionId: string, prompt: PromptInput): Promise<PromptResult>;
  /**
   * Sends input into the running turn (#84). v1: `_session/steering` with `idleBehavior: "promptRequired"`, so an
   * idle session starts nothing. v2: `session/prompt`, which the agent inserts into the running work. Callers
   * check `capabilities.steering` first.
   */
  steer(sessionId: string, prompt: PromptInput): Promise<SteerOutcome>;
  cancel(sessionId: string): Promise<void>;
  setMode(sessionId: string, modeId: string): Promise<void>;
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<unknown[] | undefined>;
  /** `quota/status` (unstable). Callers check `capabilities.quota` first. */
  quotaStatus(): Promise<QuotaSnapshot>;
  /**
   * Serves an MCP server over this connection (MCP over ACP, `mcp/message`; #66). Undefined when this protocol
   * version cannot; callers check `capabilities.mcp.acp` first.
   */
  registerMcpServer(name: string, factory: McpServerFactory): McpServerHandle | undefined;
  close(): void;
}

/** Thrown by the v2 driver when the agent selected protocol v1; the connection must be re-established with v1. */
export class ProtocolDowngradeError extends Error {
  constructor(readonly selectedVersion: number) {
    super(`Agent selected ACP protocol v${selectedVersion}`);
    this.name = 'ProtocolDowngradeError';
  }
}

export class UnsupportedOperationError extends Error {
  constructor(operation: string, reason: string) {
    super(`${operation} is not supported: ${reason}`);
    this.name = 'UnsupportedOperationError';
  }
}

export function toContentBlocks(prompt: PromptInput): PromptBlock[] {
  return typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt;
}

/** `_meta` for a setup request, when there is any. */
export function metaField(meta: Record<string, unknown> | undefined): {
  _meta?: Record<string, unknown>;
} {
  return meta && Object.keys(meta).length ? { _meta: meta } : {};
}

/**
 * `systemPrompt` for a setup request (#55): the text in `append` mode, only when the agent advertises the
 * capability and there is text. Never `override`: the agent keeps its own instructions. Same shape in v1 and v2.
 */
export function systemPromptField(
  text: string | undefined,
  advertised: boolean,
): { systemPrompt?: { mode: 'append'; content: [{ type: 'text'; text: string }] } } {
  return advertised && text?.trim()
    ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text }] } }
    : {};
}

/** A `{NAME: value}` map as the `{name, value}` list ACP uses for MCP `env` and `headers` (#66). */
export function namedValues(record: Record<string, string>): { name: string; value: string }[] {
  return Object.entries(record).map(([name, value]) => ({ name, value }));
}

/** Whether an elicitation's raw params mark it as non-blocking (Codex async questions, #84). */
export function isAsyncElicitation(params: unknown): boolean {
  const meta = (params as { _meta?: unknown } | null | undefined)?._meta;
  const codex = (meta as { codex?: unknown } | null | undefined)?.codex;
  return (codex as { delivery?: unknown } | null | undefined)?.delivery === 'async';
}

/** Whether the initialize response's top-level `_meta` advertises `_session/steering` (#84). */
export function advertisesSteering(response: unknown): boolean {
  const meta = (response as { _meta?: unknown } | null | undefined)?._meta;
  const steering = (meta as { steering?: unknown } | null | undefined)?.steering;
  return (steering as { supported?: unknown } | null | undefined)?.supported === true;
}

/** ACP support markers: present (non-null, non-false) means supported. */
export function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

/** Maps an ACP `Implementation` (v1 `agentInfo`, v2 `info`) to our `AgentInfo`. */
export function toAgentInfo(
  impl: { name: string; title?: string | null; version?: string | null } | null | undefined,
): AgentInfo | undefined {
  if (!impl) return undefined;
  return { name: impl.name, title: impl.title ?? undefined, version: impl.version ?? undefined };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/**
 * Normalizes a `quota/status` response or `quota/status_update` payload (same shape in v1 and v2). Never throws:
 * pools and meters without an id are dropped with a log line; wrongly typed optional fields read as unreported.
 */
export function toQuotaSnapshot(
  raw: unknown,
  logger: Pick<Logger, 'warn'>,
  now = Date.now(),
): QuotaSnapshot {
  const pools = (raw as { pools?: unknown } | null | undefined)?.pools;
  if (!Array.isArray(pools)) {
    logger.warn('Quota snapshot without a pools list; ignoring it');
    return { pools: [], receivedAt: now, malformed: true };
  }
  const out: QuotaPoolInfo[] = [];
  for (const p of pools as unknown[]) {
    const pool = (p ?? {}) as Record<string, unknown>;
    const poolId = str(pool['poolId']);
    if (!poolId) {
      logger.warn('Ignoring a quota pool without a poolId');
      continue;
    }
    const meters: QuotaMeterInfo[] = [];
    for (const m of Array.isArray(pool['meters']) ? (pool['meters'] as unknown[]) : []) {
      const meter = (m ?? {}) as Record<string, unknown>;
      const meterId = str(meter['meterId']);
      if (!meterId) {
        logger.warn(`Ignoring a meter without a meterId in quota pool "${poolId}"`);
        continue;
      }
      meters.push({
        meterId,
        label: str(meter['label']),
        usedPercent: num(meter['usedPercent']),
        used: num(meter['used']),
        limit: num(meter['limit']),
        remaining: num(meter['remaining']),
        unit: str(meter['unit']),
        window: str(meter['window']),
        resetsAt: str(meter['resetsAt']),
        status: str(meter['status']),
      });
    }
    out.push({
      poolId,
      label: str(pool['label']),
      description: str(pool['description']),
      state: str(pool['state']),
      meters,
    });
  }
  if (pools.length > 0 && out.length === 0) {
    logger.warn('Quota snapshot without a valid pool; ignoring it');
    return { pools: [], receivedAt: now, malformed: true };
  }
  return { pools: out, receivedAt: now };
}
