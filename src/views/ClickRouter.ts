/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Double-click detection for tree rows (overview D4): a TreeItem's command fires on every click, so two
 * clicks on the same id within `doubleClickMs` count as a double click. The Sessions panel opens the chat on
 * every click and moves the focus into it on a double click only (#98).
 */
export class ClickRouter {
  private last: { id: string; at: number } | undefined;

  constructor(
    private readonly doubleClickMs: () => number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a click; returns true when it completes a double click (the pair is then consumed). */
  click(id: string): boolean {
    const at = this.now();
    const last = this.last;
    if (last?.id === id && at - last.at <= this.doubleClickMs()) {
      this.last = undefined;
      return true;
    }
    this.last = { id, at };
    return false;
  }
}
