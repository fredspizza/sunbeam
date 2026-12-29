/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The Sessions panel's manual order (#98): sessions keep their place while they run, new ones go to the end, and
 * drag and drop moves them. Pure logic; the order (session ids) is kept in `workspaceState`.
 */

export const SESSION_ORDER_KEY = 'sunbeam.sessionOrder';

/** Reads a stored order (untrusted): the session ids, without duplicates. */
export function parseOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((v): v is string => typeof v === 'string'))];
}

/**
 * Sessions in the manual order. Sessions not in it yet (new, imported, or from before #98) follow in creation
 * order, so a new session appears last.
 */
export function orderSessions<T extends { id: string; record: { createdAt: string } }>(
  sessions: readonly T[],
  order: readonly string[],
): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  return [...sessions].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.record.createdAt.localeCompare(b.record.createdAt);
  });
}

/**
 * The order after dropping `moving` (in their current order) on `target`. `current` is the full order as shown.
 * Moving down puts them after the target, moving up before it, like dragging a tab; no target (the empty space
 * below the list) puts them at the end. A target among the moved ones changes nothing.
 */
export function moveSessions(
  current: readonly string[],
  moving: readonly string[],
  target: string | undefined,
): string[] {
  const moved = current.filter((id) => moving.includes(id));
  if (!moved.length || (target !== undefined && moved.includes(target))) return [...current];
  const rest = current.filter((id) => !moving.includes(id));
  if (target === undefined || !rest.includes(target)) return [...rest, ...moved];
  const downward = current.indexOf(moved[0] ?? '') < current.indexOf(target);
  const at = rest.indexOf(target) + (downward ? 1 : 0);
  return [...rest.slice(0, at), ...moved, ...rest.slice(at)];
}

/** #152: a session replaced by a new one (reconnect of a session that never ran a prompt) keeps its place. */
export function replaceInOrder(order: readonly string[], oldId: string, newId: string): string[] {
  return order.includes(oldId)
    ? order.filter((id) => id !== newId).map((id) => (id === oldId ? newId : id))
    : [...order];
}
