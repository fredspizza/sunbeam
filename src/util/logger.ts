/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { redactSecrets } from '../acp/redact';

/** Minimal logging surface used by non-UI modules, so they can be unit-tested without VS Code. */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

const MAX_DETAIL = 300;

/**
 * A short, redacted reason from a JSON-RPC error's `data` (#152): the string itself, or its `details` / `message`.
 * codex-acp, for example, answers `Internal error` with `data.details` "no rollout found for thread id …".
 */
export function errorDetail(data: unknown): string | undefined {
  let text: unknown = data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    text = typeof d['details'] === 'string' ? d['details'] : d['message'];
  }
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  const short = trimmed.length > MAX_DETAIL ? `${trimmed.slice(0, MAX_DETAIL - 1)}…` : trimmed;
  return redactSecrets(short);
}

/** The error's message, plus the reason from its JSON-RPC `data` when it adds something (#152). */
export function errorMessage(err: unknown): string {
  let message: string;
  if (err instanceof Error) message = err.message;
  else if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string')
    message = err.message;
  else return String(err);
  const detail = typeof err === 'object' && 'data' in err ? errorDetail(err.data) : undefined;
  return detail && !message.includes(detail) ? `${message}: ${detail}` : message;
}
