/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Manage Presets (#240): drag and drop order. Pure: no DOM, so unit tests can run it. */

/**
 * #240: where a drag and drop puts a preset among the movable presets `ids` (in order): the id it goes right before,
 * undefined for the end, or null when it stays where it is (no move to write). `after`: dropped on the lower half of
 * `target`. Uses the full order, so presets hidden by a filter are not skipped over.
 */
export function moveTarget(
  ids: readonly string[],
  dragged: string,
  target: string,
  after: boolean,
): string | undefined | null {
  const from = ids.indexOf(dragged);
  const rest = ids.filter((id) => id !== dragged);
  const at = rest.indexOf(target);
  if (from < 0 || at < 0) return null;
  const before = after ? rest[at + 1] : target;
  return before === ids[from + 1] ? null : before;
}
