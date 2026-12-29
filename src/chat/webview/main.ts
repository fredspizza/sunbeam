/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Chat webview (overview §6.3): renders one session's transcript from host snapshots and updates, and sends
 * user intents back. Runs in the browser sandbox; all actions go through `postMessage` to the host.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
// Badged codicons for prompt-powered buttons (#140).
import './promptIcons.css';
import {
  completionContext,
  highlightParts,
  type MatchRange,
  rankMatches,
  type Ranked,
} from './completion';
import {
  DICTATE_TITLE,
  h,
  icon,
  isPromptIcon,
  promptIcon,
  steeringWheelIcon,
  untitledButtons,
} from './dom';
import { clipboardImages, droppedUris, fromBase64, imageFiles, prepareImage } from './imageInput';
import {
  clipboardHasText,
  isImagePasteKey,
  MAX_IMAGES,
  NO_CLIPBOARD_IMAGE_NOTICE,
  NO_IMAGES_NOTICE,
  TOO_MANY_IMAGES_NOTICE,
} from './images';
import {
  type AttachmentView,
  type ChatItem,
  type ChatView,
  type ComposerCommand,
  type ComposerPrompt,
  type HeaderSetting,
  type HostMessage,
  type QueuedPromptView,
  type RenderedButton,
  type RenderedComposer,
  type RenderedFileCard,
  type RenderedHeaderToggle,
  type RenderedUsage,
  type RenderedTooltip,
  type RenderedComposerButton,
  type RenderedItem,
  type RenderedMarkdown,
  type RenderedScroll,
  type RenderedSuggestions,
  type RenderedTheme,
  type RenderedToolGroup,
  type WebviewMessage,
} from './protocol';
import {
  filterHistory,
  type HistoryMatch,
  onFirstLine,
  onLastLine,
  PromptHistory,
} from './promptHistory';
import { copyText, MARKDOWN_CHANGED } from './markdown';
import { renderItem, statusPill, type RenderContext } from './render';
import { cardsToCollapse } from './cardVisibility';
import { BOTTOM_SLOP, distanceFromBottom, followingHides, ScrollPin } from './scrollPin';
import {
  foldedIds,
  groupKeyAction,
  groupState,
  groupSummary,
  hiddenWithToolCalls,
  toolGroups,
  type ToolRow,
} from './toolVisibility';
import { customIcon, isCustomIcon } from './customIcons';
import { installTooltips, tooltipOf } from './tooltip';

interface VsCodeApi {
  postMessage(message: WebviewMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: WebviewMessage) => {
  vscode.postMessage(message);
};

/** Image data by key (#59), sent by the host before the items that show it. */
const imageData = new Map<string, { mimeType: string; data: string }>();
const ctx: RenderContext = {
  post,
  open: new Map(),
  selectedFindings: new Map(),
  fixPending: new Set(),
  findingControls: new Map(),
  reveal: (itemId) => {
    scrollToItem(itemId);
  },
  image: (key) => imageData.get(key),
};

// ---------------- layout ----------------

const header = h('header', { class: 'header' });
const banner = h('div', { class: 'banner', hidden: true });
const list = h('main', { class: 'items', role: 'log', 'aria-live': 'polite' });
const empty = h('div', { class: 'empty muted' }, 'No messages yet.');
const composer = h('footer', { class: 'composer' });
document.body.append(header, banner, list, composer);
// Native `title` tooltips never show in a webview (#125): buttons get drawn ones.
const tooltips = installTooltips(document.body, () => {
  reportRendered();
});
list.append(empty);

let view: ChatView | undefined;
const elements = new Map<string, HTMLElement>();
let order: string[] = [];
/** What grouping and hiding tool calls needs of each item (#81, #231), by id. */
const rows = new Map<string, ToolRow>();
/** Shown tool calls (#81, #233): one line per run of tool calls, keyed by the run's first tool call. */
const groupLines = new Map<string, HTMLElement>();
/**
 * Tool calls shown while tool calls are hidden (#231): a walkthrough's command reveals its card (#73). Forgotten
 * when the setting changes.
 */
const revealedTools = new Set<string>();
/**
 * Walkthroughs shown while walkthroughs are hidden (#114): the Session Info "Last turn" row scrolls to one. Forgotten
 * when the setting changes.
 */
const revealedWalkthroughs = new Set<string>();

// Follow new content while the view is at the bottom (#30). The observer catches every growth, including
// growth after an update: `content-visibility: auto` items getting their real height, details being opened,
// the list getting shorter when the composer grows.
const pin = new ScrollPin();
const metrics = () => ({
  scrollTop: list.scrollTop,
  scrollHeight: list.scrollHeight,
  clientHeight: list.clientHeight,
});
let reportPending = false;
function followBottom(): void {
  if (pin.pinned && distanceFromBottom(metrics()) > 0) list.scrollTop = list.scrollHeight;
}
list.addEventListener(
  'scroll',
  () => {
    pin.onScroll(metrics());
  },
  { passive: true },
);
const resizes = new ResizeObserver(() => {
  followBottom();
  // Test mode: report the settled position too, not only the one right after an update.
  if (view?.testMode && !reportPending) {
    reportPending = true;
    requestAnimationFrame(() => {
      reportPending = false;
      reportRendered();
    });
  }
});
resizes.observe(list);

// Test mode (#69): CSP violations, and diagrams that render after the update that brought them.
const cspViolations: string[] = [];
document.addEventListener('securitypolicyviolation', (e) => {
  // Recorded only for tests: nothing else reads them, and each Mermaid render reports ~30.
  if (!view?.testMode) return;
  cspViolations.push(
    `${e.effectiveDirective} ${e.blockedURI} at ${e.sourceFile.split('/').pop() ?? ''}:${e.lineNumber}:${e.columnNumber}`,
  );
  reportRendered();
});
document.addEventListener(MARKDOWN_CHANGED, () => {
  if (view?.testMode) reportRendered();
});

function iconButton(id: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = h(
    'button',
    { class: 'icon-button', title, 'aria-label': title },
    isPromptIcon(id) ? promptIcon(id) : icon(id),
  );
  b.dataset['codicon'] = id;
  b.addEventListener('click', onClick);
  return b;
}

/**
 * Updates a button in place (#120): a native tooltip shows only after the pointer rests on the same element, so a
 * button replaced by an update (every 30 ms while a turn streams) never shows one.
 */
function setIconButton(b: HTMLButtonElement, id: string, title: string, label = title): void {
  if (b.dataset['codicon'] !== id) {
    b.dataset['codicon'] = id;
    b.replaceChildren(
      isCustomIcon(id) ? customIcon(id) : isPromptIcon(id) ? promptIcon(id) : icon(id),
    );
  }
  if (tooltipOf(b) !== title) b.title = title;
  if (b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label);
}

/** The content key each `renderKeyed` element was last built from. */
const builtFrom = new WeakMap<Element, string>();

/** Rebuilds an element's content only when what it shows changed (#120), so its buttons and spinners stay. */
function renderKeyed(el: Element, key: string, build: () => (Node | string)[]): void {
  if (builtFrom.get(el) === key) return;
  builtFrom.set(el, key);
  el.replaceChildren(...build());
}

/**
 * A header setting (#37) on the harness row (#40): a compact button with the short label and the current
 * value; read-only ones are plain text.
 */
function settingChip(s: HeaderSetting): HTMLElement {
  const text = [
    h('span', { class: 'muted' }, `${s.short}: `),
    h('span', { class: 'value' }, s.value),
  ];
  const data = { 'data-setting': s.label, 'data-value': s.value };
  if (!s.editable) return h('span', { class: 'setting', title: s.label, ...data }, ...text);
  const b = h(
    'button',
    {
      class: 'setting editable',
      ...data,
      title: `Change ${s.label}`,
      'aria-label': `${s.label}: ${s.value}. Change`,
    },
    ...text,
    icon('chevron-down'),
  );
  b.addEventListener('click', () => {
    post({ type: 'changeSetting', optionId: s.optionId });
  });
  return b;
}

/** A header toggle for a chat setting (#81, #120): its icon, tooltip, highlight and `aria-pressed` follow it. */
function headerToggle(action: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = iconButton('blank', label, onClick);
  b.dataset['action'] = action;
  return b;
}

function setToggle(
  b: HTMLButtonElement,
  on: boolean,
  icons: [on: string, off: string],
  titles: [on: string, off: string],
): void {
  setIconButton(
    b,
    on ? icons[0] : icons[1],
    on ? titles[0] : titles[1],
    b.getAttribute('aria-label') ?? '',
  );
  b.setAttribute('aria-pressed', String(on));
  b.classList.toggle('pressed', on);
}

// The header is built once and updated in place (#120): see `setIconButton`.
const cancelButton = iconButton('debug-stop', 'Cancel the running turn (Esc)', () => {
  post({ type: 'cancel' });
});
const toolToggle = headerToggle('toggle-tool-calls', 'Show tool calls', () => {
  post({ type: 'toggleToolCalls' });
});
const walkthroughToggle = headerToggle('toggle-walkthroughs', 'Show walkthroughs', () => {
  post({ type: 'toggleWalkthroughs' });
});
const planToggle = headerToggle('toggle-plans', 'Show plans', () => {
  post({ type: 'togglePlans' });
});
const headerTitle = h('span', { class: 'title' });
const headerPill = h('span', { class: 'pill-slot' });
const titleRow = h(
  'div',
  { class: 'title-row' },
  headerTitle,
  headerPill,
  h(
    'div',
    { class: 'actions' },
    // Shown only while a turn runs, when Escape anywhere in the chat cancels it too (#62), subagent tabs included.
    cancelButton,
    toolToggle,
    walkthroughToggle,
    planToggle,
    iconButton('info', 'Show in Session Info', () => {
      post({ type: 'openInfo' });
    }),
    iconButton('output', 'Open Protocol Log', () => {
      post({ type: 'openLog' });
    }),
  ),
);
const headerSubtitle = h('span', {});
const headerSettings = h('span', {
  class: 'settings',
  role: 'group',
  'aria-label': 'Session settings',
});
const headerUsage = h('span', { class: 'usage' });
const subtitleRow = h(
  'div',
  { class: 'subtitle muted' },
  headerSubtitle,
  headerSettings,
  headerUsage,
);

function renderHeader(v: ChatView): void {
  const hd = v.header;
  // `gone` replaces the header's content; put the rows back.
  if (titleRow.parentElement !== header) header.replaceChildren(titleRow, subtitleRow);
  if (headerTitle.textContent !== hd.title) headerTitle.textContent = hd.title;
  renderKeyed(headerPill, JSON.stringify([hd.statusIcon, hd.statusColor, hd.statusLabel]), () => {
    const pill = statusPill(hd.statusIcon, hd.statusColor, hd.statusLabel);
    pill.setAttribute('data-state', hd.statusLabel);
    return [pill];
  });
  cancelButton.hidden = !hd.canCancel;
  setToggle(
    toolToggle,
    v.showToolCalls,
    ['eye', 'eye-closed'],
    ['Hide tool calls', 'Show tool calls'],
  );
  // Custom icons (#122): a walking man / a checklist, crossed out when hidden (codicons have neither).
  setToggle(
    walkthroughToggle,
    v.showWalkthroughs,
    ['sunbeam-walk', 'sunbeam-walk-off'],
    ['Hide walkthroughs', 'Show walkthroughs'],
  );
  setToggle(
    planToggle,
    v.showPlans,
    ['sunbeam-checklist', 'sunbeam-checklist-off'],
    ['Hide plans', 'Show plans'],
  );
  if (headerSubtitle.textContent !== hd.subtitle) headerSubtitle.textContent = hd.subtitle;
  headerSettings.hidden = hd.settings.length === 0;
  renderKeyed(headerSettings, JSON.stringify(hd.settings), () => hd.settings.map(settingChip));
  headerUsage.hidden = !hd.usage;
  renderKeyed(headerUsage, JSON.stringify(hd.usage ?? null), () => {
    if (!hd.usage) return [];
    const bar = h('span', { class: 'usage-bar', title: hd.usage.text });
    const fill = h('span', { class: 'usage-fill' });
    fill.style.width = `${Math.min(100, hd.usage.size > 0 ? (hd.usage.used / hd.usage.size) * 100 : 0)}%`;
    bar.append(fill);
    return [bar, h('span', { class: 'muted' }, hd.usage.text)];
  });
  renderBanner(hd);
}

function renderBanner(hd: ChatView['header']): void {
  const key = [
    hd.subagentOf ?? null,
    hd.temporaryOf ?? null,
    hd.delegateOf ?? null,
    hd.connection ?? null,
  ];
  renderKeyed(banner, JSON.stringify(key), () => {
    if (hd.temporaryOf) {
      const t = hd.temporaryOf;
      const origin = h('a', { href: '#', class: 'link' }, 'Open original chat');
      origin.addEventListener('click', (e) => {
        e.preventDefault();
        post({ type: 'openChat', sessionId: t.originId });
      });
      banner.className = 'banner';
      banner.hidden = false;
      return [
        icon('history'),
        ` Temporary session for ${t.originTitle} — ${t.state}, read-only · `,
        origin,
      ];
    }
    if (hd.delegateOf) {
      const d = hd.delegateOf;
      const caller = h('a', { href: '#', class: 'link' }, 'Open caller chat');
      caller.addEventListener('click', (e) => {
        e.preventDefault();
        post({ type: 'openChat', sessionId: d.callerId });
      });
      banner.className = 'banner';
      banner.hidden = false;
      return [
        icon('git-pull-request-go-to-changes'),
        ` Delegate of ${d.callerTitle} — ${d.state}, read-only · `,
        caller,
      ];
    }
    if (hd.subagentOf) {
      const parent = h('a', { href: '#', class: 'link' }, 'Open parent chat');
      parent.addEventListener('click', (e) => {
        e.preventDefault();
        post({ type: 'openParent' });
      });
      banner.className = 'banner';
      banner.hidden = false;
      return [icon('lock'), ` Subagent of ${hd.subagentOf.parentTitle} — read-only · `, parent];
    }
    if (hd.connection) {
      const c = hd.connection;
      const children: (Node | string)[] = [
        icon(c.busy ? 'sync~spin' : 'debug-disconnect'),
        ` ${c.message}`,
      ];
      if (c.canReconnect) {
        const reconnect = h(
          'a',
          { href: '#', class: 'link', 'data-action': 'reconnect' },
          'Reconnect',
        );
        reconnect.addEventListener('click', (e) => {
          e.preventDefault();
          post({ type: 'reconnect' });
        });
        children.push(' ', reconnect);
      }
      // #152: after a failed reconnect.
      const action = (label: string, dataAction: string, msg: WebviewMessage) => {
        const link = h('a', { href: '#', class: 'link', 'data-action': dataAction }, label);
        link.addEventListener('click', (e) => {
          e.preventDefault();
          post(msg);
        });
        children.push(' · ', link);
      };
      if (c.canStartNew)
        action('Start new session here', 'newSessionHere', { type: 'newSessionHere' });
      if (c.canArchive) action('Archive', 'archive', { type: 'archive' });
      if (!c.busy) {
        const log = h('a', { href: '#', class: 'link' }, 'Protocol log');
        log.addEventListener('click', (e) => {
          e.preventDefault();
          post({ type: 'openLog' });
        });
        children.push(' · ', log);
      }
      banner.className = 'banner banner-warning';
      banner.hidden = false;
      return children;
    }
    banner.hidden = true;
    return [];
  });
}

// ---------------- items ----------------

/** Renders the items; returns the ids rendered for the first time (#124). */
function upsertItems(items: ChatItem[]): Set<string> {
  const fresh = new Set<string>();
  for (const item of items) {
    rows.set(
      item.id,
      item.kind === 'tool'
        ? { id: item.id, kind: item.kind, status: item.status, title: item.title }
        : item.kind === 'permission'
          ? {
              id: item.id,
              kind: item.kind,
              status: item.outcome !== undefined ? 'answered' : 'pending',
              title: item.title,
            }
          : { id: item.id, kind: item.kind },
    );
    const el = renderItem(ctx, item);
    const old = elements.get(item.id);
    if (old) {
      resizes.unobserve(old);
      old.replaceWith(el);
    } else fresh.add(item.id);
    elements.set(item.id, el);
    resizes.observe(el);
  }
  return fresh;
}

/**
 * Drops what the webview keeps by item id for items no longer in the chat (`/clear`, a trimmed transcript, a
 * snapshot without them): the review state of #164, whose fix controls hold the item's detached cards.
 */
function forgetRemovedItems(keep: ReadonlySet<string>): void {
  for (const map of [ctx.findingControls, ctx.selectedFindings, findingAnswers])
    for (const id of map.keys()) if (!keep.has(id)) map.delete(id);
  for (const id of ctx.fixPending) if (!keep.has(id)) ctx.fixPending.delete(id);
}

function applyOrder(ids: string[]): void {
  const keep = new Set(ids);
  for (const [id, el] of elements) {
    if (!keep.has(id)) {
      resizes.unobserve(el);
      el.remove();
      elements.delete(id);
      rows.delete(id);
    }
  }
  // Also after a snapshot, which replaced the elements before calling this.
  forgetRemovedItems(keep);
  // Append in order; elements already in place are moved only when out of order.
  let previous: Element | null = null;
  for (const id of ids) {
    const el = elements.get(id);
    if (!el) continue;
    // Group lines (#81) sit between items; `applyToolVisibility` places them.
    const expected = nextItem(previous ? previous.nextElementSibling : list.firstElementChild);
    if (expected !== el) {
      if (previous) previous.after(el);
      else list.prepend(el);
    }
    previous = el;
  }
  order = ids;
  empty.hidden = ids.length > 0;
  if (!empty.isConnected) list.append(empty);
}

function nextItem(el: Element | null): Element | null {
  let e = el;
  while (e?.classList.contains('tool-group')) e = e.nextElementSibling;
  return e;
}

/**
 * Open state of a tool call group (#118), kept with the cards' (`ctx.open`), by tool call: the toggle sets it
 * for the run's first one, which wins; each render copies it to the others (`groupState`).
 */
const groupKey = (firstId: string) => `toolGroup/${firstId}`;

function toggleGroup(line: HTMLElement): void {
  if (line.dataset['foldable'] !== 'true') return;
  const key = groupKey(line.dataset['group'] ?? '');
  const open = !(ctx.open.get(key) ?? false);
  ctx.open.set(key, open);
  const before = line.getBoundingClientRect().top;
  // Its offset in the content: the cards are added below it, so it does not change.
  const top = before - list.getBoundingClientRect().top + list.scrollTop;
  applyToolVisibility();
  // Opening adds the run's cards below the line. Following the bottom would then jump past a long run and scroll
  // the line the user just clicked out of view: stop following and keep the line where it was. A run that fits
  // keeps following.
  if (open && pin.pinned && followingHides(top, metrics())) {
    pin.unpin();
    list.scrollTop += line.getBoundingClientRect().top - before;
  }
  reportRendered();
}

/** Whether tool calls were shown at the last render; undefined before the first one. */
let toolsShown: boolean | undefined;

/**
 * Shown or hidden tool calls (#81, #231, #233), over the whole history. Shown: each run of consecutive tool calls
 * and permission requests (#162) is one line before the run, the tool running now (cut to fit) or, when none runs,
 * "N tool calls, P permissions, M failures"; the line expands (#118) to the run's cards, each collapsed or expanded
 * as left. Hidden: tool calls leave no trace, like walkthroughs and plans; a card a walkthrough revealed (#73)
 * stays until the setting changes. Either way, a permission request waiting for an answer keeps its card.
 */
function applyToolVisibility(): void {
  const shown = view?.showToolCalls !== false;
  if (toolsShown !== shown) revealedTools.clear();
  toolsShown = shown;
  // Hidden walkthroughs and plan cards (#120, #122) leave no trace, so they do not split a run either.
  const groups = shown
    ? toolGroups(
        order
          .flatMap((id) => rows.get(id) ?? [])
          .filter((r) => !cardHidden(r.kind) || revealedWalkthroughs.has(r.id)),
      )
    : [];
  const keep = new Set<string>();
  for (const g of groups) {
    const first = elements.get(g.ids[0] ?? '');
    if (!first) continue;
    const firstId = first.dataset['id'] ?? '';
    keep.add(firstId);
    let line = groupLines.get(firstId);
    if (!line) {
      line = h('div', {
        class: 'item tool-group',
        'data-kind': 'toolGroup',
        'data-group': firstId,
      });
      const target = line;
      line.addEventListener('click', () => {
        toggleGroup(target);
      });
      const onKey = (e: KeyboardEvent) => {
        if (target.dataset['foldable'] !== 'true') return;
        const action = groupKeyAction(e.type, e.key, e.repeat);
        if (action === 'ignore') return;
        e.preventDefault(); // Space would scroll the list
        if (action === 'toggle') toggleGroup(target);
      };
      line.addEventListener('keydown', onKey);
      line.addEventListener('keyup', onKey);
      groupLines.set(firstId, line);
      resizes.observe(line);
    }
    const stored = groupState(g.ids, (id) => ctx.open.get(groupKey(id)));
    const expanded = stored ?? false;
    // Kept under each of the run's tool calls, so it survives the run starting at another one (trimmed history).
    if (stored !== undefined) for (const id of g.ids) ctx.open.set(groupKey(id), stored);
    const text = g.running ?? groupSummary(g);
    // Waiting for the user's answer to a permission request (#162) is not work in progress: no spinner.
    const state = g.waiting ? 'waiting' : g.running ? 'running' : 'done';
    const foldable = g.foldable;
    // Rebuilt only when its text, state or toggle changes, so the spinner keeps turning; a toggle swaps only the chevron.
    if (
      line.dataset['text'] !== text ||
      line.dataset['state'] !== state ||
      line.dataset['foldable'] !== String(foldable)
    ) {
      line.dataset['text'] = text;
      line.dataset['state'] = state;
      line.dataset['foldable'] = String(foldable);
      line.dataset['builds'] = String(Number(line.dataset['builds'] ?? 0) + 1);
      line.replaceChildren(
        ...(foldable ? [icon('chevron-right', 'chevron')] : []),
        icon(state === 'waiting' ? 'shield' : state === 'running' ? 'loading~spin' : 'tools'),
        h('span', { class: 'tool-group-text' }, text),
      );
      line.removeAttribute('aria-expanded'); // set below, with the chevron of the new content
    }
    if (foldable) {
      if (line.getAttribute('role') !== 'button') line.setAttribute('role', 'button');
      if (line.getAttribute('tabindex') !== '0') line.setAttribute('tabindex', '0');
      if (line.getAttribute('aria-expanded') !== String(expanded)) {
        line.setAttribute('aria-expanded', String(expanded));
        const chevron = line.querySelector('.chevron');
        chevron?.classList.toggle('codicon-chevron-down', expanded);
        chevron?.classList.toggle('codicon-chevron-right', !expanded);
      }
      const tip = `${text} (${expanded ? 'hide' : 'show'} the tool calls)`;
      if (tooltipOf(line) !== tip) line.title = tip;
    } else {
      line.removeAttribute('role');
      line.removeAttribute('tabindex');
      line.removeAttribute('aria-expanded');
      delete line.dataset['tooltip'];
      if (line.title !== text) line.title = text;
    }
    if (first.previousElementSibling !== line) first.before(line);
  }
  for (const [id, line] of groupLines) {
    if (keep.has(id)) continue;
    resizes.unobserve(line);
    line.remove();
    groupLines.delete(id);
  }
  const folded = shown
    ? foldedIds(groups, rows, (firstId) => ctx.open.get(groupKey(firstId)) ?? false)
    : new Set(
        [...elements.keys()].filter(
          (id) => !revealedTools.has(id) && hiddenWithToolCalls(rows.get(id)),
        ),
      );
  for (const [id, el] of elements) el.classList.toggle('tool-hidden', folded.has(id));
}

/** Whether items of `kind` are hidden by their setting: walkthroughs (#120) and plan cards (#122). */
function cardHidden(kind: string): boolean {
  if (kind === 'walkthrough') return view?.showWalkthroughs === false;
  if (kind === 'plan') return view?.showPlans === false;
  return false;
}

/** Whether walkthroughs / plan cards were shown at the last render; undefined before the first one. */
const cardsShown = new Map<'walkthrough' | 'plan', boolean>();

/**
 * Shown or hidden walkthroughs (#120) and plan cards (#122), over the whole history; hidden ones leave no
 * placeholder. Turned back on, the cards already there show collapsed (#122); later ones follow their own rule, also
 * those first rendered in the same update, `fresh` (#124).
 */
function applyCardVisibility(fresh: ReadonlySet<string> = new Set()): void {
  const shownAgain = new Set<string>();
  for (const kind of ['walkthrough', 'plan'] as const) {
    const shown = !cardHidden(kind);
    if (shown && cardsShown.get(kind) === false) shownAgain.add(kind);
    if (kind === 'walkthrough' && cardsShown.get(kind) !== shown) revealedWalkthroughs.clear();
    cardsShown.set(kind, shown);
    for (const el of elements.values()) {
      if (el.dataset['kind'] !== kind) continue;
      el.hidden = !shown && !revealedWalkthroughs.has(el.dataset['id'] ?? '');
    }
  }
  // Almost every update (streaming every 30 ms) turns nothing back on: skip the scan.
  if (shownAgain.size === 0) return;
  for (const id of cardsToCollapse(rows.values(), shownAgain, fresh)) {
    const el = elements.get(id);
    if (!el) continue;
    ctx.open.set(`${id}/${el.dataset['kind'] ?? ''}`, false);
    const details = el.querySelector<HTMLDetailsElement>(':scope > .card > details');
    if (details) details.open = false;
  }
}

// ---------------- composer ----------------

const IDLE_PLACEHOLDER =
  'Message the agent — Enter to send, Shift+Enter for a new line, / for commands, @ to attach a file';
const RUNNING_PLACEHOLDER = 'The agent is working. Enter queues a prompt, sent when it is done.';
const STEER_PLACEHOLDER =
  'The agent is working. Enter queues a prompt for when it is done; Steer sends it into the running turn now.';
/** The steer shortcut as shown in titles (#84). */
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const STEER_KEY = MAC ? '⌘Enter' : 'Ctrl+Enter';
const input = h('textarea', {
  class: 'input',
  rows: '1',
  placeholder: IDLE_PLACEHOLDER,
  'aria-label': 'Message',
  'aria-autocomplete': 'list',
  'aria-controls': 'suggest-list',
  'aria-expanded': 'false',
});
/** The agent's argument hint, greyed out after `/<name> ` (#80); the typed text is invisible, for alignment. */
const ghost = h('div', { class: 'input-ghost', 'aria-hidden': 'true', hidden: true });
/**
 * #291: measures the grey suggestion (the placeholder, which takes no height) as if typed: laid out like the input's
 * text, never shown. Writing it into the input instead would reset the input's undo history.
 */
const measure = h('div', { class: 'input-measure', 'aria-hidden': 'true' });
const inputWrap = h('div', { class: 'input-wrap' }, input, ghost, measure);
// The button row under the input (#91): tools on the left, Send (or Stop) at the right end.
const sendButton = h('button', { class: 'button primary send', 'data-action': 'send' });
/** Sends the prompt into the running turn (#84), left of Send / Stop; shown while a turn runs and the agent can steer. */
const steerButton = h(
  'button',
  {
    class: 'icon-button steer',
    'data-action': 'steer',
    title: `Steer (${STEER_KEY}): send into the running turn now, without stopping it`,
    'aria-label': 'Steer',
    hidden: true,
  },
  // Icon only (#101): a steering wheel, which codicons lack.
  steeringWheelIcon(),
);
const attachButton = iconButton('attach', 'Attach a file (@)', () => {
  post({ type: 'mentionFile' });
});
attachButton.dataset['action'] = 'attach';
/** Opens the slash-command list (#91); codicons have no slash glyph, so it is drawn as text. */
const slashButton = h(
  'button',
  {
    class: 'icon-button slash',
    title: 'Slash commands (/)',
    'aria-label': 'Slash commands',
    'data-action': 'slash-commands',
  },
  h('span', { class: 'slash-glyph', 'aria-hidden': 'true' }, '/'),
);
/** Opens the Prompt Library list (#131), like typing `//`. */
const promptButton = iconButton('book', 'Prompt library (//)', () => {
  openList('//');
});
promptButton.dataset['action'] = 'prompt-library';
/** Lists the session's previous prompts to pick one (#62). */
const historyButton = iconButton('history', 'Previous prompts', () => {
  toggleHistoryList();
});
historyButton.dataset['action'] = 'history';
/** Opens the prompt in a Markdown editor beside the chat (#94); the composer keeps its text. */
const editButton = iconButton('edit', 'Edit the prompt in an editor', () => {
  hideSuggestions();
  post({ type: 'editPrompt', text: input.value });
});
editButton.dataset['action'] = 'edit-prompt';
/**
 * Dictation (#89, #128): the operating system's dictation types into the focused field, so the input gets the focus
 * (the cursor where it was) and the host starts the dictation.
 */
const dictateButton = iconButton('mic', DICTATE_TITLE, () => {
  hideSuggestions();
  input.focus();
  post({ type: 'dictate' });
  reportRendered();
});
dictateButton.dataset['action'] = 'dictate';
/** Reset (#180): a new session takes this one's place (as `/clear` for agents that refuse it); the draft moves along. */
const resetButton = iconButton(
  'refresh',
  "Reset session: a new session takes this one's place",
  () => {
    hideSuggestions();
    // The draft is taken now: until the host disables the composer, nothing typed or edited could follow it.
    lockComposer();
    post({ type: 'resetSession', draft: input.value });
  },
);
resetButton.dataset['action'] = 'reset-session';
/** Code review (#82): runs the Review branch prompt (#248; other reviews are in Session Info and the palette). */
// Badged (#140): it runs a Prompt Library prompt.
const reviewButton = iconButton('sunbeam-prompt-code-review', 'Review branch', () => {
  hideSuggestions();
  post({ type: 'review' });
});
reviewButton.dataset['action'] = 'review';
/** #248: the session delegates the branch review to every review preset and merges their findings. */
const committeeButton = iconButton(
  'sunbeam-prompt-organization',
  'Review branch with committee',
  () => {
    // Off by `aria-disabled` (#248 review): a disabled button may get no right-click, and its menu (Manage
    // Presets) is what helps then.
    if (committeeButton.getAttribute('aria-disabled') === 'true') return;
    hideSuggestions();
    post({ type: 'reviewCommittee' });
  },
);
committeeButton.dataset['action'] = 'review-committee';

/**
 * Right-click on Review (#134): VS Code shows the `webview/context` menu (Run With…) for this section. The context
 * names the session, since the menu command does not know which chat tab it came from.
 */
function setReviewContext(sessionId: string): void {
  reviewButton.dataset['vscodeContext'] = JSON.stringify({
    webviewSection: 'review',
    sessionId,
    preventDefaultContextMenuItems: true,
  });
  // #248: right-click on the committee button offers Manage Presets.
  committeeButton.dataset['vscodeContext'] = JSON.stringify({
    webviewSection: 'reviewCommittee',
    sessionId,
    preventDefaultContextMenuItems: true,
  });
}
const chips = h('div', { class: 'attachments' });
const queue = h('ul', { class: 'queue', 'aria-label': 'Queued prompts', hidden: true });
const reason = h('div', { class: 'reason muted' });
/** Short notices (#59), e.g. why a pasted image was not attached; hidden again after a while. */
const noticeText = h('span');
/** #316: dismisses a notice that stays (`sticky`). */
const noticeDismiss = h(
  'button',
  { class: 'composer-notice-dismiss', type: 'button', title: 'Dismiss this notice', hidden: true },
  'Dismiss',
);
const notice = h(
  'div',
  { class: 'composer-notice', role: 'status', hidden: true },
  noticeText,
  noticeDismiss,
);
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
let stickyNotice = false;
// Slash-command completion (#80): names on the left, the selected one's details on the right (below in a
// narrow tab), like VS Code's suggest widget with "Read More" open.
const suggestList = h('ul', { class: 'suggest-list', id: 'suggest-list', role: 'listbox' });
const suggestDetails = h('div', { class: 'suggest-details', id: 'suggest-details' });
const suggestions = h('div', { class: 'suggest', hidden: true }, suggestList, suggestDetails);
let attachments: AttachmentView[] = [];
/** ArrowUp / ArrowDown recall (#62). */
const history = new PromptHistory();

composer.append(
  queue,
  suggestions,
  chips,
  inputWrap,
  h(
    'div',
    { class: 'button-row' },
    h(
      'div',
      { class: 'tools', role: 'toolbar', 'aria-label': 'Composer' },
      attachButton,
      slashButton,
      promptButton,
      historyButton,
      editButton,
      dictateButton,
      resetButton,
      reviewButton,
      committeeButton,
    ),
    h('div', { class: 'end' }, steerButton, sendButton),
  ),
  notice,
  reason,
);

/** Reset (#180): input, toolbar and queue are frozen at once; the next composer update sets them again. */
function lockComposer(): void {
  input.disabled = true;
  for (const button of [
    attachButton,
    slashButton,
    promptButton,
    historyButton,
    editButton,
    dictateButton,
    resetButton,
    reviewButton,
    committeeButton,
    steerButton,
  ])
    button.disabled = true;
  if (!stopMode()) sendButton.disabled = true;
  renderQueue(view?.composer.queued ?? [], false);
  renderPromptSuggestions();
}

/**
 * Prompts waiting for the turn to end: oldest first, each can be edited (back into the input) or removed. Not
 * while the composer is disabled (a new session taking this one's place moves the queue to it, #180).
 */
function renderQueue(items: QueuedPromptView[], enabled: boolean): void {
  queue.hidden = items.length === 0;
  // Rebuilt only when the queue or `enabled` changes (#120): its buttons keep their tooltips across updates.
  renderKeyed(queue, JSON.stringify({ items, enabled }), () =>
    items.map((q) => {
      const edit = iconButton('edit', 'Edit (moves it back into the input)', () => {
        post({ type: 'editQueued', id: q.id });
      });
      const remove = iconButton('close', 'Remove from the queue', () => {
        post({ type: 'removeQueued', id: q.id });
      });
      edit.disabled = !enabled;
      remove.disabled = !enabled;
      const firstLine = q.text.trim().split('\n')[0] ?? '';
      const n = q.attachments.length;
      return h(
        'li',
        { class: 'queued', title: [q.text, ...q.attachments].join('\n') },
        icon('clock'),
        h('span', { class: 'queued-text' }, firstLine || '(attachments only)'),
        n ? h('span', { class: 'muted' }, `+${n} file${n > 1 ? 's' : ''}`) : null,
        edit,
        remove,
      );
    }),
  );
}

/** Text handed back from the queue goes above what is already typed. */
function restoreInput(text: string, restoreId?: string): void {
  history.reset();
  input.value = [text, input.value].filter((t) => t.trim() !== '').join('\n\n');
  renderSendButton();
  autosize();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  // #316: the host keeps its saved copy until the composer draft (#281) holds the text.
  flushDraft(true, restoreId);
}

/** The prompt editor (#94) sent the prompt (empty text) or kept it (its text), or closed unchanged. */
function setInput(text: string, onlyIfEmpty: boolean): void {
  if (onlyIfEmpty && input.value.trim() !== '') return;
  history.reset();
  input.value = text;
  hideSuggestions();
  renderGhost('');
  renderSendButton();
  autosize();
  reportRendered();
}

/**
 * #88: the suggestion update (`promptSuggestionsSeq`) a sent prompt answered. Its suggestion stays hidden until the
 * agent sends another update: views that arrive meanwhile (the attachments reset, a slash-command fallback) still
 * carry it.
 */
let sentSuggestions: number | undefined;
/** #291: which of the agent's suggestions the grey text shows (Alt+] / Alt+[ cycle), and for which update. */
let suggestionShown = 0;
let suggestionShownSeq = 0;
/** #291: the suggestion the empty input shows as grey text; '' when none. */
let promptSuggestionText = '';

/** The input's usual placeholder: what Enter does now. */
function composerPlaceholder(): string {
  const c = view?.composer;
  return c?.canSteer ? STEER_PLACEHOLDER : c?.running ? RUNNING_PLACEHOLDER : IDLE_PLACEHOLDER;
}

/**
 * #291: the agent's suggestion as grey text in the empty input (its placeholder), the caret at the start. Typing
 * replaces it, Tab takes it (`acceptPromptSuggestion`); it shows again whenever the input is emptied, until a prompt
 * is sent or the agent sends a new list.
 */
function renderPromptSuggestions(): void {
  const list = view?.composer.promptSuggestions ?? [];
  const seq = view?.composer.promptSuggestionsSeq ?? 0;
  if (sentSuggestions !== undefined && sentSuggestions !== seq) sentSuggestions = undefined;
  if (seq !== suggestionShownSeq) {
    suggestionShownSeq = seq;
    suggestionShown = 0;
  }
  const show = list.length > 0 && seq !== sentSuggestions && !input.disabled && input.value === '';
  const text = show ? (list[suggestionShown % list.length] ?? '') : '';
  input.placeholder = text || composerPlaceholder();
  if (text === promptSuggestionText) return;
  promptSuggestionText = text;
  // A long suggestion wraps: the input grows to show all of it, as if typed.
  autosize();
}

/** #291: Tab in the empty input: the suggestion becomes its text, the caret at the end (not sent). */
function acceptPromptSuggestion(): void {
  const text = promptSuggestionText;
  setInput(text, true);
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

/** #291: Alt+] / Alt+[ show the agent's next / previous suggestion. */
function cyclePromptSuggestion(step: 1 | -1): void {
  const n = view?.composer.promptSuggestions.length ?? 0;
  if (n < 2) return;
  suggestionShown = (suggestionShown + step + n) % n;
  renderPromptSuggestions();
  reportRendered();
}

function renderChips(): void {
  renderSendButton();
  chips.replaceChildren(
    ...attachments.map((a) => {
      const remove = iconButton('close', `Remove ${a.label}`, () => {
        post({ type: 'removeAttachment', id: a.id });
      });
      return a.thumbnail
        ? h(
            'span',
            { class: 'chip image-chip', title: a.label },
            h('img', { class: 'chip-thumb', src: a.thumbnail, alt: '' }),
            ` ${a.label} `,
            remove,
          )
        : h('span', { class: 'chip' }, icon('file'), ` ${a.label} `, remove);
    }),
  );
}

function autosize(): void {
  input.style.height = 'auto';
  let height = input.scrollHeight;
  // The grey suggestion (#291) is the placeholder, which takes no height of its own: measured as if typed.
  if (promptSuggestionText && input.value === '') {
    // A final line break still counts as a line, as in the input.
    measure.textContent = promptSuggestionText.endsWith('\n')
      ? `${promptSuggestionText}\u200b`
      : promptSuggestionText;
    height = Math.max(height, measure.scrollHeight);
    measure.textContent = '';
  }
  input.style.height = `${Math.min(height, 240)}px`;
  saveDraft();
}

/**
 * The webview state (`vscode.setState`): kept by VS Code while the tab is hidden, which destroys the page. The
 * draft and cursor make the typed text survive that (#89: the dictation scratch editor covers the chat).
 */
interface ChatWebviewState {
  sessionId: string;
  draft?: string | undefined;
  selection?: [number, number] | undefined;
}

function savedState(): ChatWebviewState | undefined {
  const s = vscode.getState() as Partial<ChatWebviewState> | undefined;
  return typeof s?.sessionId === 'string' ? (s as ChatWebviewState) : undefined;
}

let lastPostedDraft = '';
let draftTimer: ReturnType<typeof setTimeout> | undefined;

function flushDraft(immediate = false, restoreId?: string): void {
  if (!view) return;
  const text = input.value;
  if (restoreId) {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    lastPostedDraft = text;
    post({ type: 'draft', text, restoreId });
    return;
  }
  if (text === lastPostedDraft) {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    return;
  }
  if (immediate || text === '') {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    lastPostedDraft = text;
    post({ type: 'draft', text });
    return;
  }
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    draftTimer = undefined;
    flushDraft(true);
  }, 150);
}

window.addEventListener('pagehide', () => {
  flushDraft(true);
});
input.addEventListener('blur', () => {
  flushDraft(true);
});

function saveDraft(): void {
  if (!view) return;
  vscode.setState({
    sessionId: view.sessionId,
    draft: input.value,
    selection: [input.selectionStart, input.selectionEnd],
  } satisfies ChatWebviewState);
  flushDraft(false);
}

/** After the page was destroyed (hidden tab) or reloaded: the draft typed before, if this is a new page. */
function restoreDraft(sessionId: string): void {
  const saved = savedState();
  if (saved?.sessionId !== sessionId || !saved.draft || input.value !== '') return;
  input.value = saved.draft;
  const [start, end] = saved.selection ?? [saved.draft.length, saved.draft.length];
  input.setSelectionRange(start, end);
  renderSendButton();
  autosize();
}

/** Send (Enter: sends, or queues during a turn) or, with `steer`, into the running turn (#84). */
function send(steer = false): void {
  if (!view?.composer.enabled) return;
  const text = input.value;
  if (!text.trim() && attachments.length === 0) return;
  post({
    type: 'send',
    text,
    attachmentIds: attachments.map((a) => a.id),
    ...(steer ? { steer: true } : {}),
  });
  // #88: the sent prompt answers them; hidden until the agent's next list (or none). Before clearing the input,
  // which renders them.
  sentSuggestions = view.composer.promptSuggestionsSeq;
  if (stickyNotice) hideNotice();
  clearInput();
}

function clearInput(): void {
  history.reset();
  input.value = '';
  renderSendButton();
  autosize();
  hideSuggestions();
  renderGhost('');
}

// ---------------- slash-command completion (#80) ----------------

interface Suggestion {
  /** The row: a command name or an argument value, with the matched characters highlighted. */
  label: string;
  prefix: string;
  ranges: MatchRange[];
  current: boolean;
  details: () => (Node | string | null)[];
  /** Tab inserts; Enter and a click also send settings values, which the host applies at once. */
  accept: (send: boolean) => void;
  /** #248 review: shown dimmed; accepting it only says why. */
  unavailable?: boolean | undefined;
}

let suggestionKind: RenderedSuggestions['kind'] = 'command';
/** The history list (#62) is open: the input filters it, and slash-command completion waits. */
let historyOpen = false;
let suggestionItems: Suggestion[] = [];
let suggestionIndex = 0;
/** The row a pointer move last selected: moving within it again does not take the keyboard's selection back (#355). */
let lastHoverRow: number | undefined;
/** Escape closed the popup: view updates leave it closed until the text changes. */
let suggestionsDismissed = false;

function hideSuggestions(): void {
  historyOpen = false;
  suggestions.hidden = true;
  suggestionItems = [];
  suggestList.replaceChildren();
  suggestDetails.replaceChildren();
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
}

function detailLine(label: string, value: string, mono = false): HTMLElement {
  return h(
    'div',
    { class: 'detail-line' },
    h('span', { class: 'muted' }, `${label}: `),
    h('span', { class: mono ? 'mono' : '' }, value),
  );
}

function commandSuggestion({ item: c, ranges }: Ranked<ComposerCommand>): Suggestion {
  return {
    label: c.name,
    prefix: '/',
    ranges,
    current: false,
    details: () => [
      h('div', { class: 'detail-title mono' }, `/${c.name}`),
      c.description
        ? h('div', { class: 'detail-text' }, c.description)
        : h('div', { class: 'muted' }, 'No description.'),
      c.hint ? detailLine('Argument', c.hint, true) : null,
      c.setting ? detailLine(`Current ${c.setting.optionName}`, c.setting.currentLabel) : null,
    ],
    accept: () => {
      input.value = `/${c.name} `;
      input.setSelectionRange(input.value.length, input.value.length);
      suggestionIndex = 0;
      updateSuggestions();
      input.focus();
    },
  };
}

type SettingChoice = NonNullable<ComposerCommand['setting']>['choices'][number];

function choiceSuggestion(
  c: ComposerCommand,
  { item: v, ranges }: Ranked<SettingChoice>,
): Suggestion {
  const text = `/${c.name} ${v.value}`;
  return {
    label: v.name,
    prefix: '',
    ranges,
    current: v.current,
    details: () => [
      h('div', { class: 'detail-title' }, v.name),
      v.description ? h('div', { class: 'detail-text' }, v.description) : null,
      detailLine('Command', text, true),
      v.current
        ? h('div', { class: 'muted' }, `The current ${c.setting?.optionName ?? 'value'}.`)
        : h('div', { class: 'muted' }, 'Enter applies it at once.'),
    ],
    accept: (andSend) => {
      if (andSend) {
        // A config change, not a prompt (#56); attachments stay for the next prompt.
        if (!view?.composer.enabled) return;
        post({ type: 'applySetting', text });
        clearInput();
      } else {
        input.value = text;
        input.setSelectionRange(text.length, text.length);
        hideSuggestions();
        renderGhost('');
      }
      input.focus();
    },
  };
}

function promptSuggestion({ item: p, ranges }: Ranked<ComposerPrompt>): Suggestion {
  return {
    label: p.name,
    prefix: '',
    ranges,
    current: false,
    details: () => [
      h('div', { class: 'detail-title' }, p.name),
      p.description
        ? h('div', { class: 'detail-text' }, p.description)
        : h('div', { class: 'muted' }, 'No description.'),
      detailLine('From', p.source),
      // #248: listed, but the host refuses it here and says why.
      p.unavailable
        ? h('div', { class: 'muted' }, `Not available here: ${p.unavailable}`)
        : h('div', { class: 'muted' }, 'Enter sends it; Tab puts it into the input.'),
    ],
    unavailable: p.unavailable !== undefined,
    // The host fills the prompt's variables (it may ask for a commit or a file), then sends it and empties the
    // input, or puts the text into it. Until then the typed text stays, and a cancel leaves it.
    accept: (andSend) => {
      if (!view?.composer.enabled) return;
      // #248 review: not available here; the list stays open with the typed text.
      if (p.unavailable) {
        showNotice(`${p.name}: ${p.unavailable}`);
        return;
      }
      post({
        type: 'usePrompt',
        id: p.id,
        send: andSend,
        attachmentIds: andSend ? attachments.map((a) => a.id) : [],
      });
      suggestionsDismissed = true;
      hideSuggestions();
      reportRendered();
      input.focus();
    },
  };
}

function historySuggestion({ text, ranges }: HistoryMatch): Suggestion {
  return {
    label: text,
    prefix: '',
    ranges,
    current: false,
    details: () => [],
    // Replaces what is typed; never sends (#62).
    accept: () => {
      hideSuggestions();
      history.reset();
      input.value = text;
      input.setSelectionRange(text.length, text.length);
      autosize();
      renderSendButton();
      renderGhost('');
      reportRendered();
      input.focus();
    },
  };
}

/** The history button (#62): opens the list of previous prompts, filtered by the input; a second click closes it. */
function toggleHistoryList(): void {
  if (historyOpen) {
    hideSuggestions();
    reportRendered();
  } else {
    historyOpen = true;
    suggestionIndex = 0;
    suggestionsDismissed = false;
    updateSuggestions();
  }
  input.focus();
}

function renderGhost(hint: string): void {
  ghost.replaceChildren(
    ...(hint ? [h('span', { class: 'ghost-typed' }, input.value), h('span', {}, hint)] : []),
  );
  ghost.hidden = !hint;
}

function updateSuggestions(): void {
  if (historyOpen) {
    renderGhost('');
    showSuggestions(
      'history',
      filterHistory(view?.composer.history ?? [], input.value).map(historySuggestion),
    );
    return;
  }
  const commands = view?.composer.commands ?? [];
  const context = completionContext(input.value);
  let items: Suggestion[] = [];
  let hint = '';
  if (context.kind === 'prompt') {
    // The list stays open with "No matching prompts", so `//` is seen to mean the library (#131).
    renderGhost('');
    showSuggestions(
      'prompt',
      rankMatches(view?.composer.prompts ?? [], context.query, (p) => ({
        label: p.name,
        description: p.description,
      })).map(promptSuggestion),
    );
    return;
  }
  if (context.kind === 'command') {
    items = rankMatches(commands, context.query, (c) => ({
      label: c.name,
      description: c.description,
    })).map(commandSuggestion);
  } else if (context.kind === 'argument') {
    const lower = context.command.toLowerCase();
    const command = commands.find((c) => c.name.toLowerCase() === lower);
    if (command?.setting)
      items = rankMatches(command.setting.choices, context.query.trim(), (v) => ({
        label: v.name,
        alt: v.value,
        description: v.description,
      })).map((r) => choiceSuggestion(command, r));
    else if (command?.hint && context.query === '') hint = command.hint;
  }
  renderGhost(hint);
  if (items.length === 0) {
    hideSuggestions();
    reportRendered();
    return;
  }
  showSuggestions(context.kind === 'argument' ? 'argument' : 'command', items);
}

const LIST_LABELS: Record<RenderedSuggestions['kind'], string> = {
  command: 'Commands',
  argument: 'Values',
  history: 'Previous prompts',
  prompt: 'Prompt Library',
};

/** Shows the popup with `items`; the history list (#62) has no details pane and says so when nothing matches. */
function showSuggestions(kind: RenderedSuggestions['kind'], items: Suggestion[]): void {
  suggestionKind = kind;
  suggestionItems = items;
  suggestionIndex = Math.max(0, Math.min(suggestionIndex, items.length - 1));
  lastHoverRow = undefined;
  suggestions.classList.toggle('history', kind === 'history');
  suggestList.setAttribute('aria-label', LIST_LABELS[kind]);
  suggestDetails.replaceChildren();
  suggestList.replaceChildren(
    ...(items.length === 0
      ? [h('li', { class: 'suggest-empty muted', 'aria-disabled': 'true' }, 'No matching prompts')]
      : []),
    ...items.map((item, i) => {
      const li = h(
        'li',
        {
          role: 'option',
          id: `suggest-${i}`,
          'aria-selected': 'false',
          ...(item.unavailable ? { class: 'unavailable', 'aria-disabled': 'true' } : {}),
          // The full prompt, beyond the three lines shown (#62).
          ...(kind === 'history' ? { title: item.label } : {}),
        },
        h(
          'span',
          { class: kind === 'command' ? 'suggest-label mono' : 'suggest-label' },
          item.prefix,
          ...highlightParts(item.label, item.ranges).map((p) =>
            p.match ? h('span', { class: 'match' }, p.text) : p.text,
          ),
        ),
        item.current
          ? h('span', { class: 'suggest-current', title: 'Current' }, icon('check'))
          : null,
      );
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        item.accept(true);
      });
      // The details follow the mouse too; the list does not scroll under it. Only a real move into a row selects it
      // (#355): a list that opens under a resting pointer gets events without movement and keeps its first row for
      // Enter, and a nudge within the row the pointer is on does not undo the arrow keys.
      li.addEventListener('mousemove', (e) => {
        if (!(e.movementX || e.movementY) || i === lastHoverRow) return;
        lastHoverRow = i;
        if (i !== suggestionIndex) selectSuggestion(i, false);
      });
      return li;
    }),
  );
  suggestions.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  if (items.length) selectSuggestion(suggestionIndex, true);
  else {
    input.removeAttribute('aria-activedescendant');
    reportRendered();
  }
}

/** Marks row `i` as selected, shows its details and (for keyboard moves) scrolls it into view. */
function selectSuggestion(i: number, scroll: boolean): void {
  const item = suggestionItems[i];
  if (!item) return;
  suggestionIndex = i;
  suggestList.querySelectorAll('li').forEach((li, n) => {
    const selected = n === i;
    li.classList.toggle('selected', selected);
    li.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (selected) li.setAttribute('aria-describedby', 'suggest-details');
    else li.removeAttribute('aria-describedby');
    if (selected && scroll) li.scrollIntoView({ block: 'nearest' });
  });
  input.setAttribute('aria-activedescendant', `suggest-${i}`);
  suggestDetails.replaceChildren(...item.details().filter((n) => n !== null));
  reportRendered();
}

function onKey(e: KeyboardEvent): void {
  if (!suggestions.hidden) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = suggestionItems.length;
      if (n) selectSuggestion((suggestionIndex + (e.key === 'ArrowDown' ? 1 : n - 1)) % n, true);
      return;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) {
      e.preventDefault();
      const item = suggestionItems[suggestionIndex];
      if (item) item.accept(e.key === 'Enter');
      else {
        // The history list with nothing matching (#62): Enter only closes it.
        hideSuggestions();
        reportRendered();
      }
      return;
    }
    if (e.key === 'Escape') {
      // Closing the popup is all Escape does: the turn is not cancelled (#62).
      e.preventDefault();
      suggestionsDismissed = true;
      hideSuggestions();
      reportRendered();
      return;
    }
  }
  // #291: Tab takes the grey suggestion; Alt+] / Alt+[ (by key position: on macOS Option changes the character)
  // show the next / previous one. Any other input replaces it.
  if (promptSuggestionText && !e.ctrlKey && !e.metaKey && !e.isComposing) {
    if (e.key === 'Tab' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      acceptPromptSuggestion();
      return;
    }
    if (e.altKey && (e.code === 'BracketRight' || e.code === 'BracketLeft')) {
      e.preventDefault();
      cyclePromptSuggestion(e.code === 'BracketRight' ? 1 : -1);
      return;
    }
  }
  // Cmd/Ctrl+Enter steers while the agent can take it (#84); otherwise it sends like Enter.
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send(view?.composer.canSteer === true);
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
    return;
  }
  // Shift+Tab switches the mode (#62); without a mode to switch to it moves the focus back as usual.
  if (e.key === 'Tab' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
    if (view?.composer.canCycleMode) {
      e.preventDefault();
      post({ type: 'cycleMode' });
    }
    return;
  }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') recallPrompt(e);
}
input.addEventListener('keydown', onKey);

// ---------------- images (#59) ----------------

/** `sticky` (#316): stays until dismissed, the text is edited or sent; else hidden after a while. */
function showNotice(text: string, sticky = false): void {
  noticeText.textContent = text;
  notice.hidden = false;
  noticeDismiss.hidden = !sticky;
  stickyNotice = sticky;
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = sticky
    ? undefined
    : setTimeout(() => {
        hideNotice();
      }, 8000);
  reportRendered();
}

function hideNotice(): void {
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = undefined;
  stickyNotice = false;
  notice.hidden = true;
  reportRendered();
}

noticeDismiss.addEventListener('click', () => {
  hideNotice();
  input.focus();
});

/** Resizes and attaches pasted or dropped images, up to `MAX_IMAGES` per prompt; the host checks again. */
async function attachImages(images: { blob: Blob; name: string; uri?: string }[]): Promise<void> {
  if (!view?.composer.enabled) return;
  if (!view.composer.acceptsImages) {
    showNotice(NO_IMAGES_NOTICE);
    return;
  }
  const room = MAX_IMAGES - attachments.filter((a) => a.thumbnail).length;
  if (images.length > room) showNotice(TOO_MANY_IMAGES_NOTICE);
  for (const image of images.slice(0, Math.max(0, room))) {
    const prepared = await prepareImage(image.blob, image.name);
    if (typeof prepared === 'string') showNotice(prepared);
    else post({ type: 'attachImage', ...prepared, ...(image.uri ? { uri: image.uri } : {}) });
  }
}

/** Set by Shift+Cmd/Ctrl+V for the `paste` event its `execCommand('paste')` fires (#145). */
let pasteAsImages = false;

/** Whether the paste under way is Shift+Cmd/Ctrl+V's; clears the flag, so it holds for one paste only. */
function takePasteAsImages(): boolean {
  const asImages = pasteAsImages;
  pasteAsImages = false;
  return asImages;
}

// A pasted screenshot or copied image file becomes an attachment. A clipboard that also holds text (a table from
// Excel, a file copied in Finder) pastes the text only (#145); Shift+Cmd/Ctrl+V attaches its images instead.
input.addEventListener('paste', (e) => {
  const data = e.clipboardData;
  const asImages = takePasteAsImages();
  if (asImages) e.preventDefault();
  if (!data) return;
  if (!asImages && clipboardHasText(data)) return;
  const files = imageFiles(data.files);
  if (files.length === 0) {
    // Shift+Cmd/Ctrl+V: no image file on the clipboard; a bitmap may still be readable.
    if (asImages) void pasteClipboardBitmaps();
    return;
  }
  e.preventDefault();
  void attachImages(files.map((f) => ({ blob: f, name: f.name || 'image.png' })));
});

input.addEventListener('keydown', (e) => {
  if (!isImagePasteKey(e, MAC)) return;
  e.preventDefault();
  // Not one of VS Code's own shortcuts too; a held key pastes once (#145 review).
  e.stopPropagation();
  if (e.repeat || !view?.composer.enabled) return;
  if (!view.composer.acceptsImages) {
    showNotice(NO_IMAGES_NOTICE);
    return;
  }
  // VS Code's webview keeps this shortcut from firing a `paste` event: fire one. Its `clipboardData` carries
  // copied files (Finder), which the async Clipboard API does not; that API is the fallback.
  pasteAsImages = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to fire a real `paste`; VS Code's webview host pastes the same way
    document.execCommand('paste');
  } catch {
    // Refused: the fallback below.
  }
  // The flag is still set when no `paste` event came (the browser refused the command).
  if (takePasteAsImages()) void pasteClipboardBitmaps();
});

/** Shift+Cmd/Ctrl+V without image files (#145): attaches the clipboard's bitmap images. */
async function pasteClipboardBitmaps(): Promise<void> {
  let images: { blob: Blob; name: string }[];
  try {
    images = await clipboardImages();
  } catch (err) {
    showNotice(`Could not read the clipboard: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (images.length === 0) showNotice(NO_CLIPBOARD_IMAGE_NOTICE);
  else await attachImages(images);
}

/** A drag the composer takes: files from the OS, or URIs from the Explorer and editor tabs. */
function isAttachDrag(e: DragEvent): boolean {
  const types = e.dataTransfer?.types ?? [];
  return (
    types.includes('Files') ||
    types.includes('text/uri-list') ||
    types.includes('application/vnd.code.uri-list')
  );
}

composer.addEventListener('dragover', (e) => {
  if (!isAttachDrag(e) || !view?.composer.enabled) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  composer.classList.add('drop-target');
});
composer.addEventListener('dragleave', (e) => {
  if (!composer.contains(e.relatedTarget as Node | null)) composer.classList.remove('drop-target');
});
composer.addEventListener('drop', (e) => {
  composer.classList.remove('drop-target');
  const data = e.dataTransfer;
  if (!data || !isAttachDrag(e) || !view?.composer.enabled) return;
  e.preventDefault();
  // VS Code drags carry URIs: the host reads the files (images come back as `prepareImage`).
  const uris = droppedUris(data);
  if (uris.length) {
    post({ type: 'dropUris', uris });
    return;
  }
  const files = [...data.files];
  const images = imageFiles(files);
  if (images.length < files.length)
    showNotice('Only images can be dropped from outside VS Code; use @ to attach other files.');
  void attachImages(images.map((f) => ({ blob: f, name: f.name || 'image.png' })));
});

/** ArrowUp on the first line / ArrowDown on the last line browse the prompts sent before (#62). */
function recallPrompt(e: KeyboardEvent): void {
  if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
  const caret = input.selectionStart;
  if (caret !== input.selectionEnd) return;
  const text =
    e.key === 'ArrowUp'
      ? onFirstLine(input.value, caret)
        ? history.previous(input.value)
        : undefined
      : onLastLine(input.value, caret)
        ? history.next()
        : undefined;
  if (text === undefined) return;
  e.preventDefault();
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  autosize();
  renderSendButton();
  // A recalled `/command` must not open the completion list, which would take over the arrow keys.
  suggestionsDismissed = true;
  hideSuggestions();
  renderGhost('');
  reportRendered();
}

// Escape anywhere in the chat stops the running turn (#62), unless it closed something first.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if (view?.composer.running && view.header.canCancel) {
    e.preventDefault();
    post({ type: 'cancel' });
  }
});

// The cursor is part of the saved draft (#89): dictated text goes where it was.
for (const event of ['select', 'keyup', 'mouseup'] as const)
  input.addEventListener(event, saveDraft);
input.addEventListener('input', (e) => {
  autosize();
  if (stickyNotice) hideNotice();
  // `@` typed at the start of a word opens the file picker.
  const ev = e;
  if (ev.data === '@') {
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos - 1);
    if (before === '' || /\s$/.test(before)) {
      input.value = before + input.value.slice(pos);
      input.setSelectionRange(before.length, before.length);
      post({ type: 'mentionFile' });
    }
  }
  // Before the suggestions: they report what is rendered.
  renderSendButton();
  suggestionIndex = 0;
  suggestionsDismissed = false;
  updateSuggestions();
});
sendButton.addEventListener('click', () => {
  if (stopMode()) post({ type: 'cancel' });
  else send();
});
steerButton.addEventListener('click', () => {
  send(true);
  input.focus();
});
/** Replaces what is typed with `prefix` and opens the full list (#91, user decision; #131). */
function openList(prefix: string): void {
  historyOpen = false;
  input.value = prefix;
  input.setSelectionRange(prefix.length, prefix.length);
  autosize();
  renderSendButton();
  suggestionIndex = 0;
  suggestionsDismissed = false;
  updateSuggestions();
  input.focus();
}
slashButton.addEventListener('click', () => {
  openList('/');
});

/** While a turn runs and nothing is typed, the Send slot stops the turn (#91). */
function stopMode(): boolean {
  return (
    view?.composer.running === true &&
    view.header.canCancel &&
    input.value.trim() === '' &&
    attachments.length === 0
  );
}

/** Follows the input's text (empty or not) and the turn: also renders the prompt suggestion (#88, #291). */
function renderSendButton(): void {
  renderPromptSuggestions();
  const c = view?.composer;
  const stop = stopMode();
  const title = stop
    ? 'Stop the turn (Esc)'
    : c?.running
      ? 'Queue (Enter): sent when the agent is done'
      : 'Send (Enter)';
  setIconButton(
    sendButton,
    stop ? 'debug-stop' : 'send',
    title,
    stop ? 'Stop' : c?.running ? 'Queue' : 'Send',
  );
  sendButton.dataset['mode'] = stop ? 'stop' : 'send';
  sendButton.classList.toggle('stop', stop);
  sendButton.disabled = !stop && !c?.enabled;
  steerButton.hidden = c?.canSteer !== true;
  steerButton.disabled = !c?.enabled || (input.value.trim() === '' && attachments.length === 0);
}

function renderComposer(v: ChatView): void {
  const c = v.composer;
  composer.hidden = !c.visible;
  input.disabled = !c.enabled;
  attachButton.disabled = !c.enabled;
  slashButton.disabled = !c.enabled || c.commands.length === 0;
  promptButton.disabled = !c.enabled || c.prompts.length === 0;
  historyButton.disabled = !c.enabled || c.history.length === 0;
  editButton.disabled = !c.enabled;
  // The OS dictation types into the focused input (#128): with the input disabled it would have nowhere to go.
  dictateButton.disabled = !c.enabled;
  resetButton.disabled = !c.enabled;
  reviewButton.disabled = !c.enabled;
  committeeButton.disabled = !c.enabled;
  committeeButton.setAttribute('aria-disabled', String(!c.committee.enabled));
  // The drawn tooltip holds the title once the observer moved it (#125): comparing the native `title` would set it
  // again on every update (#276).
  if (tooltipOf(committeeButton) !== c.committee.title) {
    committeeButton.title = c.committee.title;
    committeeButton.setAttribute('aria-label', c.committee.title);
  }
  // While a turn runs, Enter queues the prompt; it is sent when the turn ends.
  // Also sets the placeholder: the agent's suggestion (#291) or what Enter does.
  renderSendButton();
  renderQueue(c.queued, c.enabled);
  history.setEntries(c.history);
  // Commands and current values can change while completing, and may arrive after `/` was typed.
  // The history list follows new prompts too (#62).
  if (historyOpen || (!suggestionsDismissed && completionContext(input.value).kind !== 'none'))
    updateSuggestions();
  reason.textContent = c.disabledReason ?? '';
  reason.hidden = !c.disabledReason;
}

// ---------------- messages ----------------

function scrollToItem(itemId: string): void {
  const el =
    elements.get(itemId) ??
    document.querySelector(`[data-key="${CSS.escape(itemId)}"]`)?.closest('.item');
  if (!(el instanceof HTMLElement)) return;
  if (el.classList.contains('tool-hidden') && el.dataset['id']) {
    if (toolsShown) {
      // Folded into its run's line (#118): open the group so the card itself shows.
      let line = el.previousElementSibling;
      while (line && !line.classList.contains('tool-group')) line = line.previousElementSibling;
      if (line instanceof HTMLElement) ctx.open.set(groupKey(line.dataset['group'] ?? ''), true);
    } else {
      // Hidden tool calls (#231): show this card only, until the setting changes.
      revealedTools.add(el.dataset['id']);
    }
    applyToolVisibility();
  }
  // A walkthrough (#114: the Session Info "Last turn" row) shows even while walkthroughs are hidden, until the
  // setting changes, and opens.
  if (el.dataset['kind'] === 'walkthrough' && el.dataset['id']) {
    if (el.hidden) {
      revealedWalkthroughs.add(el.dataset['id']);
      applyCardVisibility();
      applyToolVisibility();
    }
    const details = el.querySelector<HTMLDetailsElement>(':scope > .card.walkthrough > details');
    if (details && !details.open) {
      ctx.open.set(`${el.dataset['id']}/walkthrough`, true);
      details.open = true;
    }
  }
  // A collapsed generated prompt (#231) opens, so the text searched for shows.
  const fold = el.querySelector<HTMLDetailsElement>(':scope > .message.user > .prompt-fold');
  if (fold && !fold.open && el.dataset['id']) {
    ctx.open.set(`${el.dataset['id']}/prompt`, true);
    fold.open = true;
  }
  // So does a collapsed message between a session and its subagent (#260).
  const message = el.querySelector<HTMLDetailsElement>(':scope > .card.session-message > details');
  if (message && !message.open && el.dataset['id']) {
    ctx.open.set(`${el.dataset['id']}/message`, true);
    message.open = true;
  }
  scrollToElement(el);
}

function scrollToElement(el: HTMLElement): void {
  pin.unpin(); // the scroll event re-pins if the item is at the bottom
  el.scrollIntoView({ block: 'center' });
  // One highlight at a time: a scroll within 1.5 s of the last one moves it.
  for (const other of list.querySelectorAll('.item.highlight'))
    if (other !== el) other.classList.remove('highlight');
  el.classList.add('highlight');
  reportRendered();
  setTimeout(() => {
    el.classList.remove('highlight');
  }, 1500);
}

/** Test mode: whether a tool card's summary row is a single line (less than two font sizes tall). */
function summaryOneLine(el: HTMLElement): boolean | undefined {
  const summary = el.querySelector<HTMLElement>(
    ':scope > .card > details > summary, :scope > .card > .permission-row',
  );
  if (!summary) return undefined;
  const fontSize = parseFloat(getComputedStyle(summary).fontSize) || 13;
  return summary.getBoundingClientRect().height < fontSize * 2;
}

/** Test mode: how an answered permission's one-line summary fits (#162); undefined for other items. */
function permissionFit(el: HTMLElement): RenderedItem['permissionFit'] {
  const card = el.querySelector<HTMLElement>(':scope > .card.permission.answered');
  const title = card?.querySelector<HTMLElement>('.request-title');
  const outcome = card?.querySelector<HTMLElement>('.outcome');
  if (!card || !title || !outcome) return undefined;
  const right = card.getBoundingClientRect().right + 0.5;
  return {
    titleWidth: title.getBoundingClientRect().width,
    titleInside: title.getBoundingClientRect().right <= right,
    outcomeInside: outcome.getBoundingClientRect().right <= right,
    outcomeTruncated: outcome.scrollWidth > outcome.clientWidth,
    outcomeTooltip: outcome.title,
  };
}

/** Test mode: the host's `findingsSent` answers by item id (#164). */
const findingAnswers = new Map<string, number>();

/** Test mode: an item's finding controls (#164); undefined without finding cards. */
function renderedFindings(el: HTMLElement): RenderedItem['findings'] {
  const cards = [...el.querySelectorAll<HTMLElement>('.card.finding')];
  if (!cards.length) return undefined;
  const batch = el.querySelector('.fix-findings-label')?.textContent;
  const answers = findingAnswers.get(el.dataset['id'] ?? '');
  return {
    fixButtons: el.querySelectorAll('.finding-fix').length,
    checkboxes: el.querySelectorAll('.finding-select').length,
    selected: cards
      .filter((c) => c.querySelector<HTMLInputElement>('.finding-select')?.checked)
      .map((c) => Number(c.dataset['finding'])),
    ...(batch ? { batch } : {}),
    ...(el.querySelector<HTMLButtonElement>('.fix-findings')?.disabled ? { pending: true } : {}),
    ...(answers ? { answers } : {}),
  };
}

/** Test mode: the computed background and border color of an item's card (#57). */
function cardStyle(el: HTMLElement): RenderedItem['cardStyle'] {
  const card = el.querySelector<HTMLElement>(':scope > .card');
  if (!card) return undefined;
  const style = getComputedStyle(card);
  return { background: style.backgroundColor, borderColor: style.borderTopColor };
}

/** Test mode: the chat's background and the theme's panel border, as computed colors (#57). */
function renderedTheme(): RenderedTheme {
  const probe = document.createElement('div');
  probe.hidden = true;
  probe.style.setProperty('color', 'var(--vscode-panel-border)');
  document.body.append(probe);
  const panelBorder = getComputedStyle(probe).color;
  probe.remove();
  return { background: getComputedStyle(document.body).backgroundColor, panelBorder };
}

/** Test mode: the tool calls' lines (#81, #233), in order. */
function renderedToolGroups(): RenderedToolGroup[] {
  return [...list.querySelectorAll<HTMLElement>(':scope > .tool-group')].map((line) => {
    const text = line.querySelector<HTMLElement>('.tool-group-text');
    const chevron = line.querySelector('.chevron');
    return {
      text: line.dataset['text'] ?? '',
      running: line.dataset['state'] === 'running',
      interactive: line.getAttribute('role') === 'button',
      expanded: line.getAttribute('aria-expanded') === 'true',
      chevron: !chevron
        ? 'none'
        : chevron.classList.contains('codicon-chevron-down')
          ? 'down'
          : 'right',
      tooltip: tooltipOf(line),
      builds: Number(line.dataset['builds'] ?? 0),
      // One line, cut with an ellipsis rather than wrapped.
      oneLine:
        line.getBoundingClientRect().height <
        (parseFloat(getComputedStyle(line).fontSize) || 13) * 2,
      truncated: text ? text.scrollWidth > text.clientWidth : false,
      // The run's tool call ids, for checking it sits right before them.
      before:
        line.nextElementSibling instanceof HTMLElement
          ? (line.nextElementSibling.dataset['id'] ?? '')
          : '',
    };
  });
}

/** Test mode: the composer's button row (#91). */
function renderedComposer(): RenderedComposer {
  const button = (b: HTMLButtonElement): RenderedComposerButton => {
    const codicon = [...(b.querySelector('.codicon')?.classList ?? [])].find(
      (c) => c.startsWith('codicon-') && !c.startsWith('codicon-modifier-'),
    );
    // Hand-drawn SVGs (#101) and badged prompt icons (#140) name themselves.
    const svgIcon = b.querySelector('[data-icon]')?.getAttribute('data-icon');
    return {
      action: b.dataset['mode'] ?? b.dataset['action'] ?? '',
      icon: codicon ? codicon.slice('codicon-'.length) : (svgIcon ?? b.textContent.trim()),
      title: tooltipOf(b),
      disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
    };
  };
  const row = composer.querySelector<HTMLElement>('.button-row');
  const tools = [...composer.querySelectorAll<HTMLButtonElement>('.button-row .tools button')];
  const box = input.getBoundingClientRect();
  const rowBox = row?.getBoundingClientRect();
  const sendBox = sendButton.getBoundingClientRect();
  const steerBox = steerButton.getBoundingClientRect();
  const lastTool = tools.at(-1)?.getBoundingClientRect();
  const end = row?.lastElementChild;
  return {
    tools: tools.map(button),
    end: end?.lastElementChild === sendButton ? button(sendButton) : undefined,
    steer: steerButton.hidden ? undefined : button(steerButton),
    steerLeftOfEnd:
      !steerButton.hidden &&
      steerButton.nextElementSibling === sendButton &&
      steerBox.right <= sendBox.left &&
      Math.abs(steerBox.top - sendBox.top) < 4,
    rowBelowInput: rowBox ? rowBox.top >= box.bottom - 1 : false,
    endAtRight: lastTool ? sendBox.left > lastTool.right && sendBox.right >= box.right - 1 : false,
    // Buttons beside the input, outside the row, the queue, the attachment chips and a notice's Dismiss (#316).
    others: [...composer.querySelectorAll('button')].filter(
      (b) => !b.closest('.button-row, .queue, .attachments, .suggest, .composer-notice'),
    ).length,
  };
}

/** Test mode: the header's context usage bar as drawn. */
function renderedUsage(): RenderedUsage | undefined {
  const bar = headerUsage.querySelector<HTMLElement>('.usage-bar');
  const fill = bar?.querySelector<HTMLElement>('.usage-fill');
  if (headerUsage.hidden || !bar || !fill) return undefined;
  const trackWidth = bar.getBoundingClientRect().width;
  return {
    text: headerUsage.textContent,
    fillPercent: trackWidth > 0 ? (fill.getBoundingClientRect().width / trackWidth) * 100 : 0,
    trackColor: getComputedStyle(bar).backgroundColor,
    fillColor: getComputedStyle(fill).backgroundColor,
  };
}

/** Test mode: a header toggle (#81, #120). */
function renderedToggle(action: string): RenderedHeaderToggle | undefined {
  const b = header.querySelector<HTMLElement>(`[data-action="${action}"]`);
  if (!b) return undefined;
  const codicon = [...(b.querySelector('.codicon')?.classList ?? [])].find(
    (c) => c.startsWith('codicon-') && c !== 'codicon-modifier-spin',
  );
  return {
    pressed: b.getAttribute('aria-pressed') === 'true',
    title: tooltipOf(b),
    // A custom icon (#122) names itself.
    icon: codicon?.slice('codicon-'.length) ?? b.querySelector('svg')?.dataset['icon'] ?? '',
  };
}

/** Test mode: the drawn tooltip on screen (#125). */
function renderedTooltip(): RenderedTooltip | undefined {
  const t = tooltips.shown();
  if (!t) return undefined;
  const a = t.anchor.getBoundingClientRect();
  return {
    text: t.text,
    anchor: t.anchor.dataset['action'] ?? t.anchor.getAttribute('aria-label') ?? '',
    inView:
      t.box.left >= 0 &&
      t.box.top >= 0 &&
      t.box.right <= window.innerWidth &&
      t.box.bottom <= window.innerHeight,
    below: t.box.top >= a.bottom,
  };
}

/** Test mode: a serial per button element, given the first time it is reported (#120). */
const buttonSerials = new WeakMap<Element, number>();
let lastButtonSerial = 0;

/** Test mode: the header's and composer's buttons with their element's serial (#120). */
function renderedButtons(): RenderedButton[] {
  return [...document.querySelectorAll<HTMLButtonElement>('.header button, .composer button')].map(
    (b) => {
      let serial = buttonSerials.get(b);
      if (serial === undefined) {
        serial = ++lastButtonSerial;
        buttonSerials.set(b, serial);
      }
      return {
        name: b.dataset['action'] ?? b.getAttribute('aria-label') ?? '',
        serial,
        title: tooltipOf(b),
        nativeTitle: b.hasAttribute('title'),
      };
    },
  );
}

/** Test mode: the completion popup (#80). */
function renderedSuggestions(): RenderedSuggestions | undefined {
  if (suggestions.hidden) return undefined;
  const rows = [...suggestList.querySelectorAll<HTMLElement>('li[role="option"]')];
  const lines = (li: HTMLElement) => {
    const label = li.querySelector<HTMLElement>('.suggest-label');
    if (!label) return 0;
    const style = getComputedStyle(label);
    const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 13) * 1.4;
    return Math.round(label.getBoundingClientRect().height / lineHeight);
  };
  return {
    kind: suggestionKind,
    empty: suggestList.querySelector('.suggest-empty')?.textContent ?? '',
    lines: rows.map(lines),
    detailsShown: getComputedStyle(suggestDetails).display !== 'none',
    items: rows.map((li) => li.querySelector('.suggest-label')?.textContent ?? ''),
    highlighted: rows.map((li) =>
      [...li.querySelectorAll('.match')].map((m) => m.textContent).join(''),
    ),
    selected: rows.findIndex((li) => li.getAttribute('aria-selected') === 'true'),
    details: suggestDetails.textContent,
    stacked: getComputedStyle(suggestions).flexDirection === 'column',
  };
}

/** A file card's `send_file` preview (#241), for tests. */
function renderedPreview(
  card: HTMLElement,
): Pick<
  RenderedFileCard,
  'preview' | 'previewText' | 'previewMore' | 'previewHtml' | 'previewColor' | 'previewContained'
> {
  if (card.querySelector('img.file-preview-image')) return { preview: 'image' };
  const el = card.querySelector<HTMLElement>('.file-preview');
  if (!el) return {};
  const more = card.querySelector('[data-action="file-preview-more"]') !== null;
  // An HTML preview (#243) renders in a shadow root.
  const shadow = el.querySelector('.html-preview')?.shadowRoot;
  const root = shadow?.querySelector('.html-body');
  if (shadow && root) {
    return {
      preview: el.dataset['preview'] ?? '',
      previewText: root.textContent,
      previewMore: more,
      previewHtml: root.outerHTML,
      previewColor: getComputedStyle(root).color,
      previewContained: previewContained(el.querySelector('.html-preview')),
    };
  }
  return { preview: el.dataset['preview'] ?? '', previewText: el.textContent, previewMore: more };
}

/**
 * Whether an HTML preview stays inside its host (#243): the host keeps the chat's clipping (in flow, painting
 * contained, overflow hidden), whatever the page's CSS says, so nothing the page draws can cover the chat.
 */
function previewContained(host: Element | null): boolean {
  if (!host) return false;
  const style = getComputedStyle(host);
  return (
    style.position === 'relative' && style.contain.includes('paint') && style.overflow === 'hidden'
  );
}

/** Test mode (#293): a thought's collapsed line and bulb. */
function renderedThought(el: HTMLElement): RenderedItem['thought'] {
  const bulb = el.querySelector<HTMLElement>('.thought-bulb');
  return {
    label: el.querySelector('.thought-label')?.textContent ?? '',
    // The class, not the computed animation: reduced motion turns that off (#293 review).
    spinning: bulb?.classList.contains('thinking') ?? false,
    bulbColor: bulb ? getComputedStyle(bulb).color : '',
    labelColor: getComputedStyle(el.querySelector('.thought-label') ?? el).color,
  };
}

/** Test mode: tell the host what is on screen. */
function reportRendered(): void {
  if (!view?.testMode) return;
  // A title set in this task is still native until the observer's microtask (#276): move it first.
  tooltips.flush();
  post({
    type: 'rendered',
    items: order.flatMap((id) => {
      const el = elements.get(id);
      return el
        ? [
            {
              id,
              kind: el.dataset['kind'] ?? '',
              status: el.dataset['status'],
              text: el.textContent.slice(0, 2000),
              expanded:
                el.dataset['kind'] === 'tool' ||
                el.dataset['kind'] === 'walkthrough' ||
                el.dataset['kind'] === 'plan'
                  ? (el.querySelector<HTMLDetailsElement>(':scope > .card > details')?.open ??
                    false)
                  : el.dataset['kind'] === 'elicitation'
                    ? el.querySelector<HTMLDetailsElement>('.elicitation-qa')?.open
                    : el.dataset['kind'] === 'permission'
                      ? el.querySelector<HTMLDetailsElement>(':scope > .card > details')?.open
                      : el.dataset['kind'] === 'sessionMessage'
                        ? el.querySelector<HTMLDetailsElement>(':scope > .card > details')?.open
                        : el.dataset['kind'] === 'user'
                          ? el.querySelector<HTMLDetailsElement>('.prompt-fold')?.open
                          : undefined,
              oneLine:
                el.dataset['kind'] === 'tool' || el.dataset['kind'] === 'permission'
                  ? summaryOneLine(el)
                  : undefined,
              cardStyle: cardStyle(el),
              permissionFit: el.dataset['kind'] === 'permission' ? permissionFit(el) : undefined,
              findings: renderedFindings(el),
              thought: el.dataset['kind'] === 'thought' ? renderedThought(el) : undefined,
              hidden:
                el.dataset['kind'] === 'tool' || el.dataset['kind'] === 'permission'
                  ? el.classList.contains('tool-hidden')
                  : el.dataset['kind'] === 'walkthrough' || el.dataset['kind'] === 'plan'
                    ? el.hidden === true
                    : undefined,
            },
          ]
        : [];
    }),
    title: header.querySelector('.title')?.textContent ?? '',
    composerVisible: !composer.hidden,
    composerEnabled: !input.disabled,
    queued: view.composer.queued.map((q) => q.text),
    promptSuggestion: promptSuggestionText,
    banner: banner.hidden ? '' : banner.textContent,
    // Full label and value, as the Sessions panel shows them (the row shows the short label).
    settings: [...header.querySelectorAll<HTMLElement>('.setting')].map(
      (el) => `${el.dataset['setting'] ?? ''}: ${el.dataset['value'] ?? ''}`,
    ),
    usage: renderedUsage(),
    theme: renderedTheme(),
    toolGroups: renderedToolGroups(),
    toolToggle: renderedToggle('toggle-tool-calls'),
    walkthroughToggle: renderedToggle('toggle-walkthroughs'),
    planToggle: renderedToggle('toggle-plans'),
    tooltip: renderedTooltip(),
    buttons: renderedButtons(),
    composer: renderedComposer(),
    suggestions: renderedSuggestions(),
    input: input.value,
    inputFocused: document.activeElement === input,
    inputCaret: input.selectionStart,
    inputHint: ghost.hidden ? '' : (ghost.lastElementChild?.textContent ?? ''),
    attachments: attachments.map((a) => a.label),
    composerNotice: notice.hidden ? '' : noticeText.textContent,
    images: {
      inline: list.querySelectorAll('img.inline-image').length,
      placeholders: list.querySelectorAll('.image-placeholder').length,
      thumbnails: chips.querySelectorAll('img.chip-thumb').length,
      stored: imageData.size,
    },
    fileCards: [...list.querySelectorAll<HTMLElement>('.file-card')].map((card) => ({
      name: card.querySelector('.file-card-name')?.textContent ?? '',
      source: card.dataset['fileSource'] ?? '',
      itemId: card.dataset['itemId'] ?? '',
      index: Number(card.dataset['fileIndex']),
      ref: card.dataset['fileRef'] ?? '',
      flags: [...card.querySelectorAll('.file-card-flag')].map((f) => f.textContent.trim()),
      actions: [...card.querySelectorAll<HTMLElement>('.file-card-actions button')].map(
        (b) => b.dataset['action'] ?? '',
      ),
      thumbnail: card.querySelector('img.inline-image') !== null,
      audio: card.querySelector('audio.file-card-audio[src^="data:audio/"]') !== null,
      ...renderedPreview(card),
    })),
    untitledButtons: untitledButtons(document),
    findingState: [
      ...new Set([
        ...ctx.findingControls.keys(),
        ...ctx.selectedFindings.keys(),
        ...ctx.fixPending,
        ...findingAnswers.keys(),
      ]),
    ],
    markdown: renderedMarkdown(),
    scroll: {
      pinned: pin.pinned,
      atBottom: distanceFromBottom(metrics()) <= BOTTOM_SLOP,
      overflows: list.scrollHeight > list.clientHeight,
      scrollTop: list.scrollTop,
      highlighted: highlighted(),
    },
  });
}

/** Test mode: highlighting, math and Mermaid as laid out (#69). */
function renderedMarkdown(): RenderedMarkdown {
  const keyword = list.querySelector<HTMLElement>('.hljs .hljs-keyword');
  const code = keyword?.closest('code');
  const formulas = [...list.querySelectorAll('.markdown math')];
  const diagrams = [...list.querySelectorAll<HTMLElement>('.mermaid-diagram')].map(
    (d) => d.querySelector('.mermaid-svg')?.shadowRoot?.querySelector('svg') ?? null,
  );
  return {
    highlightedBlocks: list.querySelectorAll('.markdown pre code.hljs').length,
    keywordColored:
      !!keyword && !!code && getComputedStyle(keyword).color !== getComputedStyle(code).color,
    formulas: formulas.length,
    formulasLaidOut: formulas.filter((m) => m.getBoundingClientRect().width > 0).length,
    diagrams: diagrams.filter((svg) => svg && svg.getBoundingClientRect().width > 0).length,
    // Mermaid's CSS sets node shapes' fill; without it SVG paints them black.
    diagramsStyled: diagrams.filter((svg) => {
      const node = svg?.querySelector('.node rect, .node polygon, .node path');
      return !!node && getComputedStyle(node).fill !== 'rgb(0, 0, 0)';
    }).length,
    mermaidSources: list.querySelectorAll('.markdown pre.mermaid-source').length,
    selectionCopy: selectionCopy(),
    cspViolations: [...cspViolations],
  };
}

/** Test mode: the copy text for a selection of the whole first message with math (#69). */
function selectionCopy(): string {
  const message = list.querySelector('.math')?.closest('.markdown');
  if (!message) return '';
  const range = document.createRange();
  range.selectNodeContents(message);
  return copyText([range]) ?? '';
}

/** Test mode: the item `scrollTo` highlighted, if any, and whether it is within the view. */
function highlighted(): RenderedScroll['highlighted'] {
  const el = list.querySelector<HTMLElement>('.item.highlight');
  if (!el) return undefined;
  const box = el.getBoundingClientRect();
  const view = list.getBoundingClientRect();
  return { id: el.dataset['id'] ?? '', inView: box.bottom > view.top && box.top < view.bottom };
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'testClick': {
      if (!view?.testMode) return;
      const target = document.querySelector(msg.selector);
      if (!(target instanceof HTMLElement)) return; // not rendered yet: the host re-sends it
      if (msg.detail === undefined) target.click();
      else
        target.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, detail: msg.detail }),
        );
      post({ type: 'testAck', seq: msg.seq });
      // A click may change only state (a ticked checkbox, #164) that no update or resize reports.
      requestAnimationFrame(reportRendered);
      return;
    }
    case 'testInput':
      if (!view?.testMode) return;
      input.value = msg.text;
      input.dispatchEvent(new Event('input'));
      post({ type: 'testAck', seq: msg.seq });
      return;
    case 'testScroll':
      if (!view?.testMode) return;
      // Set directly, so the scroll event comes from a position change like a user's.
      list.scrollTop = msg.to === 'top' ? 0 : list.scrollHeight;
      post({ type: 'testAck', seq: msg.seq });
      // Scroll events are dispatched before animation frame callbacks: report the pin state after it.
      requestAnimationFrame(reportRendered);
      return;
    case 'testKey':
      if (!view?.testMode) return;
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: msg.key,
          ...(msg.code ? { code: msg.code } : {}),
          shiftKey: msg.shift === true,
          altKey: msg.alt === true,
          // The platform's modifier only, as a real keyboard sends it (#145: Shift+Cmd/Ctrl+V tells them apart).
          metaKey: msg.mod === true && MAC,
          ctrlKey: msg.mod === true && !MAC,
          bubbles: true,
          cancelable: true,
        }),
      );
      post({ type: 'testAck', seq: msg.seq });
      return;
    case 'testHover': {
      if (!view?.testMode) return;
      const target = document.querySelector(msg.selector);
      if (!(target instanceof HTMLElement)) return;
      target.dispatchEvent(new MouseEvent('mouseenter'));
      // Drawn tooltips (#125) listen for the bubbling event.
      target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      // A moving pointer, or one resting where the element appeared (#355: no movement).
      const movement = msg.still === true ? 0 : 1;
      target.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, movementX: movement, movementY: movement }),
      );
      post({ type: 'testAck', seq: msg.seq });
      return;
    }
    case 'testPaste':
    case 'testDrop': {
      if (!view?.testMode) return;
      // Real events through the real handlers; only the DataTransfer is made up.
      const data = new DataTransfer();
      for (const f of msg.files ?? [])
        data.items.add(new File([fromBase64(f.data, f.mimeType)], f.name, { type: f.mimeType }));
      if (msg.type === 'testPaste') {
        for (const [type, value] of Object.entries(msg.data ?? {})) data.setData(type, value);
        input.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        );
      } else {
        if (msg.uris) data.setData('text/uri-list', msg.uris.join('\r\n'));
        const init = { dataTransfer: data, bubbles: true, cancelable: true };
        composer.dispatchEvent(new DragEvent('dragover', init));
        composer.dispatchEvent(new DragEvent('drop', init));
      }
      post({ type: 'testAck', seq: msg.seq });
      return;
    }
    case 'testWidth':
      if (!view?.testMode) return;
      composer.style.width = msg.width === undefined ? '' : `${msg.width}px`;
      post({ type: 'testAck', seq: msg.seq });
      requestAnimationFrame(reportRendered);
      return;
    case 'snapshot':
      view = msg.view;
      setReviewContext(msg.view.sessionId);
      restoreDraft(msg.view.sessionId);
      saveDraft();
      for (const el of elements.values()) {
        resizes.unobserve(el);
        el.remove();
      }
      elements.clear();
      rows.clear();
      upsertItems(msg.items);
      applyOrder(msg.items.map((i) => i.id));
      applyToolVisibility();
      applyCardVisibility();
      renderHeader(msg.view);
      renderComposer(msg.view);
      pin.pin();
      list.scrollTop = list.scrollHeight;
      reportRendered();
      return;
    case 'update': {
      view = msg.view;
      const fresh = upsertItems(msg.items);
      applyOrder(msg.order ?? order);
      applyToolVisibility();
      applyCardVisibility(fresh);
      renderHeader(msg.view);
      renderComposer(msg.view);
      followBottom();
      reportRendered();
      return;
    }
    case 'attachments':
      attachments = msg.attachments;
      renderChips();
      renderSendButton();
      input.focus();
      reportRendered();
      return;
    case 'images':
      if (msg.reset) imageData.clear();
      for (const key of msg.drop ?? []) imageData.delete(key);
      for (const i of msg.images) imageData.set(i.key, { mimeType: i.mimeType, data: i.data });
      return;
    case 'prepareImage':
      void attachImages([
        { blob: fromBase64(msg.data, msg.mimeType), name: msg.name, uri: msg.uri },
      ]);
      return;
    case 'composerNotice':
      showNotice(msg.text, msg.sticky === true);
      return;
    case 'restoreInput':
      restoreInput(msg.text, msg.restoreId);
      return;
    case 'setInput':
      setInput(msg.text, msg.onlyIfEmpty);
      return;
    case 'findingsSent':
      if (view?.testMode) findingAnswers.set(msg.itemId, (findingAnswers.get(msg.itemId) ?? 0) + 1);
      ctx.fixPending.delete(msg.itemId);
      {
        const controls = ctx.findingControls.get(msg.itemId);
        if (controls) controls.sent(msg.sent);
        else if (msg.sent) ctx.selectedFindings.delete(msg.itemId);
      }
      reportRendered();
      return;
    case 'promptNotUsed':
      // Only while the input still asks for a prompt: anything typed meanwhile is left alone.
      if (completionContext(input.value).kind === 'prompt') {
        suggestionsDismissed = false;
        updateSuggestions();
      }
      return;
    case 'scrollTo':
      scrollToItem(msg.itemId);
      return;
    case 'gone':
      header.replaceChildren(h('div', { class: 'title' }, msg.reason));
      composer.hidden = true;
      return;
  }
});

// Links inside rendered Markdown: only the host may open them (http/https only).
document.addEventListener('click', (e) => {
  const a = (e.target as Element | null)?.closest('a');
  if (!a || a.classList.contains('link')) return;
  e.preventDefault();
  const href = a.getAttribute('href');
  if (href) post({ type: 'openLink', href });
});

post({ type: 'ready' });
