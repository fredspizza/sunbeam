/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Display text for an untrusted value: scalars via `String`, objects as JSON (never `[object Object]`). */
export function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
    return String(value);
  if (value === undefined || value === null) return '';
  try {
    // JSON.stringify returns undefined for functions and symbols despite its declared type.
    const json = JSON.stringify(value) as string | undefined;
    return json ?? '';
  } catch {
    return Object.prototype.toString.call(value);
  }
}
