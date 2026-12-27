/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Drawn tooltips for the chat's buttons (#125). VS Code webviews do not show native `title` tooltips, so a button's
 * `title` is moved to `data-tooltip` as soon as it is set (no native tooltip can double it) and shown in a hover like
 * VS Code's: theme hover colors, after a short delay, below the button (above it near the bottom edge), inside the
 * window. Mouse hover only; links and other elements keep their native `title`.
 */

/** The elements that get a drawn tooltip: buttons. */
const BUTTONS = 'button, [role="button"]';
/** VS Code's hover delay. */
const TOOLTIP_DELAY_MS = 500;
/** Space between the button and the tooltip, and between the tooltip and the window's edge. */
const GAP = 4;
const MARGIN = 4;

/**
 * The tooltip text of an element: a `title` just set (the observer moves it a microtask later), else its drawn
 * tooltip.
 */
export function tooltipOf(el: HTMLElement): string {
  return el.hasAttribute('title') ? el.title : (el.dataset['tooltip'] ?? '');
}

interface ShownTooltip {
  text: string;
  anchor: HTMLElement;
  box: DOMRect;
}

export interface Tooltips {
  /** The tooltip on screen, if any. */
  shown(): ShownTooltip | undefined;
  /**
   * Moves the titles set since the observer last ran, now rather than a microtask later, so a report sent in the
   * same task sees no native `title` the user could never see either (#276).
   */
  flush(): void;
}

/** Takes over the `title` of every button under `root` and draws the tooltip; `onChange` runs on show and hide. */
export function installTooltips(root: HTMLElement, onChange: () => void): Tooltips {
  const tip = document.createElement('div');
  tip.className = 'tooltip';
  tip.id = 'sunbeam-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.append(tip);

  let anchor: HTMLElement | undefined;
  let pending: HTMLElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Moves a button's `title` to its drawn tooltip; true when it is the shown one's, which must then follow. */
  function adopt(el: Element): boolean {
    if (!(el instanceof HTMLElement) || !el.hasAttribute('title') || !el.matches(BUTTONS))
      return false;
    const text = el.getAttribute('title') ?? '';
    el.removeAttribute('title');
    if (text) el.dataset['tooltip'] = text;
    else delete el.dataset['tooltip'];
    // A button with neither a label nor text keeps an accessible name; one we gave follows the tooltip.
    if (
      el.dataset['tooltipLabel'] === 'true' ||
      (!el.hasAttribute('aria-label') && !el.textContent.trim())
    ) {
      el.dataset['tooltipLabel'] = 'true';
      el.setAttribute('aria-label', text);
    }
    return el === anchor;
  }

  function adoptTree(node: Node): boolean {
    if (!(node instanceof Element)) return false;
    let shown = adopt(node);
    for (const el of node.querySelectorAll('[title]')) shown = adopt(el) || shown;
    return shown;
  }

  function place(el: HTMLElement): void {
    tip.textContent = el.dataset['tooltip'] ?? '';
    tip.hidden = false;
    tip.style.left = '0px';
    tip.style.top = '0px';
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const maxLeft = window.innerWidth - t.width - MARGIN;
    const left = Math.max(MARGIN, Math.min(r.left + r.width / 2 - t.width / 2, maxLeft));
    let top = r.bottom + GAP;
    if (top + t.height > window.innerHeight - MARGIN) top = r.top - GAP - t.height;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(Math.max(MARGIN, top))}px`;
  }

  function show(el: HTMLElement): void {
    clearTimeout(timer);
    pending = undefined;
    if (!el.isConnected || !el.dataset['tooltip']) return;
    anchor = el;
    place(el);
    onChange();
  }

  function hide(notify = true): void {
    clearTimeout(timer);
    pending = undefined;
    if (!anchor) return;
    anchor = undefined;
    tip.hidden = true;
    if (notify) onChange();
  }

  function buttonAt(target: EventTarget | null): HTMLElement | undefined {
    const el = target instanceof Element ? target.closest<HTMLElement>(BUTTONS) : null;
    return el?.dataset['tooltip'] ? el : undefined;
  }

  document.addEventListener(
    'mouseover',
    (e) => {
      const el = buttonAt(e.target);
      if (!el || el === anchor || el === pending) return;
      if (anchor) {
        // Moving from one button to the next, as in VS Code: no new delay.
        show(el);
        return;
      }
      clearTimeout(timer);
      pending = el;
      timer = setTimeout(() => {
        show(el);
      }, TOOLTIP_DELAY_MS);
    },
    true,
  );
  document.addEventListener(
    'mouseout',
    (e) => {
      const from = buttonAt(e.target);
      if (!from || (from !== anchor && from !== pending)) return;
      if (e.relatedTarget instanceof Node && from.contains(e.relatedTarget)) return;
      hide();
    },
    true,
  );
  for (const type of ['pointerdown', 'click', 'wheel'] as const)
    document.addEventListener(
      type,
      () => {
        hide();
      },
      true,
    );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide();
  });
  window.addEventListener('blur', () => {
    hide();
  });
  // The list scrolls under a card's button; header and composer buttons stay put (the list follows new content).
  document.addEventListener(
    'scroll',
    (e) => {
      if (anchor && e.target instanceof Node && e.target.contains(anchor)) hide();
    },
    true,
  );

  /**
   * Moves the titles of a batch of mutations, then settles the shown tooltip once (#276 review): `onChange` reports,
   * and a report from inside the loop would show the titles not moved yet. `notify` is false from `flush`, whose
   * caller reports next.
   */
  function handle(records: MutationRecord[], notify: boolean): void {
    let shownChanged = false;
    for (const r of records) {
      if (r.type === 'attributes') shownChanged = adopt(r.target as Element) || shownChanged;
      else for (const n of r.addedNodes) shownChanged = adoptTree(n) || shownChanged;
    }
    if (pending && !pending.isConnected) {
      clearTimeout(timer);
      pending = undefined;
    }
    if (!anchor) return;
    if (!anchor.isConnected || !anchor.dataset['tooltip']) hide(notify);
    else if (shownChanged) {
      place(anchor);
      if (notify) onChange();
    }
  }

  const observer = new MutationObserver((records) => {
    handle(records, true);
  });
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['title'],
  });
  adoptTree(root);

  return {
    shown: () =>
      anchor ? { text: tip.textContent, anchor, box: tip.getBoundingClientRect() } : undefined,
    flush: () => {
      handle(observer.takeRecords(), false);
    },
  };
}
