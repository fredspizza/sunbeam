/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Scroll position of the transcript list. */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** How close to the bottom (px) still counts as "at the bottom". */
export const BOTTOM_SLOP = 16;

export function distanceFromBottom(m: ScrollMetrics): number {
  return m.scrollHeight - m.scrollTop - m.clientHeight;
}

/**
 * Whether following the bottom would scroll an element at `top` (its offset in the content) above the view: the
 * bottom of the content is then more than a view's height below it. A group line that was just expanded (#118) must
 * not jump out of view.
 */
export function followingHides(top: number, m: Omit<ScrollMetrics, 'scrollTop'>): boolean {
  return m.scrollHeight - m.clientHeight > top;
}

/**
 * Whether the transcript follows new content (#30). Pure: the webview feeds it scroll positions.
 *
 * Reaching the bottom pins; scrolling up unpins. Content growing below the view does not change
 * `scrollTop`, so it never unpins by itself. When content shrinks, the browser clamps `scrollTop`,
 * which lands at the bottom and keeps the view pinned. Scroll anchoring makes up for items above
 * the view changing height, which keeps the distance from the bottom.
 */
export class ScrollPin {
  private pinnedNow = true;
  private lastTop = 0;

  get pinned(): boolean {
    return this.pinnedNow;
  }

  /** A `scroll` event, whether the user or the webview scrolled. */
  onScroll(m: ScrollMetrics): void {
    if (distanceFromBottom(m) <= BOTTOM_SLOP) this.pinnedNow = true;
    else if (m.scrollTop < this.lastTop) this.pinnedNow = false;
    this.lastTop = m.scrollTop;
  }

  /** A new snapshot starts at the bottom. */
  pin(): void {
    this.pinnedNow = true;
  }

  /** Jumping to an item (for example a pending request card) stops following, unless that lands at the bottom. */
  unpin(): void {
    this.pinnedNow = false;
  }
}
