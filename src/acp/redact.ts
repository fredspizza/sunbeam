/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

export const REDACTED = '«redacted»';

const SECRET_KEY = /token|key|secret|password|passwd|authorization|cookie|credential/i;

/** Keys whose names contain "key" but are protocol identifiers, not secrets. */
const NOT_SECRET = new Set(['idempotencyKey', 'sessionUpdate', 'groupId', 'configId']);

export function isSecretKey(key: string): boolean {
  return !NOT_SECRET.has(key) && SECRET_KEY.test(key);
}

/** A command-line flag whose next argument is a secret: `--api-key`, `--token`, `-password` (#158). */
export const SECRET_FLAG =
  /^--?[A-Za-z0-9_-]*(?:token|key|secret|password|passwd|credential)[A-Za-z0-9_-]*$/i;

/** Whether `items[i]` follows a secret flag (`["--token", "<secret>"]`). */
function afterSecretFlag(items: readonly unknown[], i: number): boolean {
  const previous = i > 0 ? items[i - 1] : undefined;
  return typeof previous === 'string' && SECRET_FLAG.test(previous);
}

/** Redacts every value of an `env` container: `{NAME: value}` maps and `[{name, value}]` arrays. */
function redactEnv(env: unknown): unknown {
  if (Array.isArray(env)) {
    return env.map((e) =>
      e && typeof e === 'object'
        ? { ...(e as Record<string, unknown>), value: REDACTED }
        : REDACTED,
    );
  }
  if (env && typeof env === 'object') {
    return Object.fromEntries(Object.keys(env).map((k) => [k, REDACTED]));
  }
  return env === undefined || env === null ? env : REDACTED;
}

/**
 * Returns a deep copy with secret-looking values and all `env` values (and HTTP `headers` values)
 * replaced by a marker, and the array element after a `--token` style flag (#158). Never mutates the input.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 64) return '…';
  if (Array.isArray(value))
    return value.map((v, i) =>
      typeof v === 'string' && afterSecretFlag(value, i) ? REDACTED : redact(v, depth + 1),
    );
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'env' || k === 'headers') out[k] = redactEnv(v);
    else if (isSecretKey(k) && v !== null && v !== undefined) out[k] = REDACTED;
    else out[k] = redact(v, depth + 1);
  }
  return out;
}

/**
 * `name<sep>value` where the name looks secret. The value is a double- or single-quoted string (backslash escapes
 * allowed; an unterminated one runs to the end of the line, as when output was cut; a JSON-escaped `\"` quote,
 * as in protocol log payloads, too) or an unquoted run. The closing quote is checked before escapes, so a
 * JSON-escaped `\"` ends the value instead of being read as an escape that runs to the end of the line.
 */
const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_-]*(?:token|key|secret|password|passwd|authorization|cookie|credential)[A-Za-z0-9_-]*)(\s*[=:]\s*|"\s*:\s*")(?:(\\?["'])(?:(?!\3)(?:\\.|[^\\\n]))*\3?|(?:Bearer\s+)?[^\s"',;)\]}]+)/gi;

/**
 * Redacts `name=value` / `name: value` / `"name": "value"` secrets in free text such as agent stderr, quoted
 * values included (`TOKEN="…"`, `password: '…'`); the quotes are kept around the marker.
 */
export function redactText(text: string): string {
  return text.replace(
    SECRET_ASSIGNMENT,
    (_m, name: string, sep: string, quote: string | undefined) =>
      quote ? `${name}${sep}${quote}${REDACTED}${quote}` : `${name}${sep}${REDACTED}`,
  );
}

// cspell:ignore glpat bxox abprs AKIA
/** Well-known token shapes (API keys, GitHub/GitLab/Slack tokens, AWS key ids, JWTs, private key blocks). */
const TOKEN_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Cut-off blocks: a body whose BEGIN line is gone, or a BEGIN whose END has not arrived (yet).
  /(?:^[A-Za-z0-9+/=]{40,}\r?\n)+-----END [A-Z ]*PRIVATE KEY-----/gm,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?![\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)[\s\S]*$/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:(?:ghp|gho|ghu|ghs|ghr|github_pat)_|glpat-)[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

/**
 * `redactText` plus well-known token shapes, for free text that leaves Sunbeam again (#134: a session's
 * transcript sent to another agent).
 */
export function redactSecrets(text: string): string {
  let out = redactText(text);
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, REDACTED);
  return out;
}
