/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { Emitter } from '../util/emitter';

/**
 * The "current session" selected in the Sessions Panel plus the Session Info Panel's drill-in stack
 * (`[rootSessionId, childId, grandchildId…]`, overview §6.2). Selecting a session resets the stack; the
 * selection never opens a chat tab by itself.
 */
export class SelectionService {
  private stack: string[] = [];
  private readonly emitter = new Emitter<void>();
  /** Fires when the selected session or the drill stack changes. */
  readonly onDidChange = this.emitter.event;

  /** The session selected in the Sessions Panel (root of the drill stack). */
  get sessionId(): string | undefined {
    return this.stack[0];
  }

  /** The node the Session Info Panel shows: the deepest drilled subagent, else the selected session. */
  get focusedId(): string | undefined {
    return this.stack.at(-1);
  }

  /** Copy of the drill stack, root first. */
  get path(): readonly string[] {
    return [...this.stack];
  }

  get drilled(): boolean {
    return this.stack.length > 1;
  }

  /** Selects a session and resets the drill stack (no-op when it is already the selected root). */
  set(sessionId: string | undefined): void {
    if (sessionId === this.stack[0] && this.stack.length <= 1) return;
    this.stack = sessionId === undefined ? [] : [sessionId];
    this.emitter.fire();
  }

  /**
   * Shows a node chosen in the Sessions panel (#103): `path` runs from the top-level session down to it, so the
   * Info Panel drills into a subagent with Back to each ancestor. No-op when the stack already equals it.
   */
  focus(path: readonly string[]): void {
    if (path.length === this.stack.length && path.every((id, i) => id === this.stack[i])) return;
    this.stack = [...path];
    this.emitter.fire();
  }

  /** Re-roots the Info Panel on a child of the focused node. */
  drill(childId: string): void {
    if (!this.stack.length || this.focusedId === childId) return;
    this.stack = [...this.stack, childId];
    this.emitter.fire();
  }

  /** Pops one level; returns false when already at the session. */
  back(): boolean {
    if (this.stack.length <= 1) return false;
    this.stack = this.stack.slice(0, -1);
    this.emitter.fire();
    return true;
  }

  backToRoot(): void {
    if (this.stack.length <= 1) return;
    this.stack = this.stack.slice(0, 1);
    this.emitter.fire();
  }

  /**
   * Keeps the stack valid: drops entries from the first one that `exists` rejects (a removed subagent or
   * session), so the panel shows the nearest existing ancestor. `keepDepth` caps the depth (e.g. 1 when
   * the session closed).
   */
  prune(exists: (id: string) => boolean, keepDepth = Number.POSITIVE_INFINITY): void {
    let n = this.stack.findIndex((id) => !exists(id));
    if (n < 0) n = this.stack.length;
    n = Math.min(n, keepDepth);
    if (n === this.stack.length) return;
    this.stack = this.stack.slice(0, n);
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
