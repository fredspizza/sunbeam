/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { errorDetail } from '../util/logger';
import { redact, redactSecrets } from './redact';

export type Direction = 'out' | 'in';
export type TrafficLevel = 'off' | 'info' | 'trace';

const MAX_PAYLOAD_BYTES = 8 * 1024;

const ARROW: Record<Direction, string> = { out: '→', in: '←' };

interface JsonRpcLike {
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** One-line summary of a JSON-RPC message, e.g. `→ #3 session/prompt (sess 1a2b3c4d)`. */
export function summarize(direction: Direction, message: unknown, methodForId?: string): string {
  const m = (asRecord(message) ?? {}) as JsonRpcLike;
  const arrow = ARROW[direction];
  const params = asRecord(m.params);
  const session =
    typeof params?.['sessionId'] === 'string' ? ` (sess ${params['sessionId'].slice(0, 8)})` : '';
  if (m.method !== undefined && m.id !== undefined && m.id !== null) {
    return `${arrow} #${String(m.id)} ${m.method}${session}`;
  }
  if (m.method !== undefined) {
    const update = asRecord(params?.['update']);
    const kind = typeof update?.['sessionUpdate'] === 'string' ? ` ${update['sessionUpdate']}` : '';
    return `${arrow} ${m.method}${kind}${session}`;
  }
  const method = methodForId ? ` ${methodForId}` : '';
  if (m.error) {
    const detail = errorDetail(m.error.data);
    const text =
      `${arrow} #${String(m.id)}${method} error ${m.error.code === undefined ? '' : String(m.error.code)} ${m.error.message ?? ''}`.trimEnd();
    // #152: the reason is often only in `data` (codex-acp: "Internal error" + data.details).
    return detail ? `${text} (${detail})` : text;
  }
  return `${arrow} #${String(m.id)}${method} ok`;
}

/**
 * `redactSecrets` on every string in `value`, one string at a time: run over the serialized JSON instead, its
 * `name: value` rule would match keys `redact` deliberately keeps (`idempotencyKey`).
 */
function redactStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (depth > 64 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactStrings(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      redactStrings(v, depth + 1),
    ]),
  );
}

/**
 * Pretty-printed, redacted payload, truncated past 8 KB with a marker. Secret-named fields, `env` and `headers` are
 * replaced; secret-looking text inside other strings (a `--token=…` argument, an `sk-…` key in a URL or an MCP tool
 * call's arguments, #158) too.
 */
export function formatPayload(message: unknown, maxBytes = MAX_PAYLOAD_BYTES): string {
  let text: string;
  try {
    text = JSON.stringify(redactStrings(redact(message)), null, 2);
  } catch {
    text = redactSecrets(String(message));
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maxBytes) return text;
  const head = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8').replace(/�$/, '');
  return `${head}\n… [truncated ${bytes - Buffer.byteLength(head, 'utf8')} of ${bytes} bytes]`;
}

export function normalizeLevel(value: unknown): TrafficLevel {
  return value === 'off' || value === 'trace' ? value : 'info';
}
