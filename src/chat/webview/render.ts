/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { appendAnsi } from './ansi';
import { h, icon, themeColor } from './dom';
import { renderHtmlPreview } from './htmlPreview';
import { audioDataUri, formatBytes, imageDataUri } from './images';
import { renderCode, renderMarkdown } from './markdown';
import { blockBoundary } from './textSplit';
import {
  type ImageView,
  type ChatItem,
  type ElicitationFieldView,
  type FileCardAction,
  type FileCardView,
  type MessageFile,
  type DelegationState,
  type ReviewPart,
  type ToolBlock,
  type WebviewMessage,
} from './protocol';

export interface RenderContext {
  post(message: WebviewMessage): void;
  /** Open/closed state of collapsible sections, by `<itemId>/<section>`; survives re-rendering. */
  open: Map<string, boolean>;
  /** Selected findings of a review for Fix Selected (#164), as finding keys by item id; survives re-rendering. */
  selectedFindings: Map<string, Set<string>>;
  /** Reviews whose Fix All / Fix Selected waits for the host's `findingsSent` (#164), by item id. */
  fixPending: Set<string>;
  /** The rendered Fix All / Fix Selected controls of a review (#164), by item id: told the host's answer. */
  findingControls: Map<string, { sent(ok: boolean): void }>;
  /** Scrolls to a chat item and highlights it (a walkthrough's command reveals its tool card, #73). */
  reveal(itemId: string): void;
  /** Image data by `ImageView.key` (#59), as received from the host. */
  image(key: string): { mimeType: string; data: string } | undefined;
}

/**
 * An image in the chat (#59): a `data:` image (accepted types only, so the CSP's `img-src data:` cannot load
 * anything else) that opens in VS Code's image preview when clicked; a placeholder when there is no data.
 */
function imageElement(ctx: RenderContext, view: ImageView): HTMLElement {
  const image = view.key ? ctx.image(view.key) : undefined;
  const src = image && imageDataUri(image.mimeType, image.data);
  const kind = view.mimeType.replace(/^image\//, '').toUpperCase();
  const size = view.bytes === undefined ? '' : ` · ${formatBytes(view.bytes)}`;
  if (!image || !src)
    return h(
      'div',
      {
        class: 'image-placeholder muted',
        title: 'Image data is not kept after a reload',
      },
      icon('file-media'),
      ` ${kind} image${size}`,
    );
  const button = h(
    'button',
    { class: 'image-button', title: `Open image in VS Code (${kind}${size})` },
    h('img', { class: 'inline-image', src, alt: `${kind} image` }),
  );
  button.addEventListener('click', () => {
    ctx.post({ type: 'openImage', mimeType: image.mimeType, data: image.data });
  });
  return button;
}

/** A file card's actions (#187), by source: label and codicon, in toolbar order. */
const FILE_ACTIONS: Record<FileCardAction, { icon: string; label: string }> = {
  preview: { icon: 'open-preview', label: 'Preview' },
  open: { icon: 'go-to-file', label: 'Open in Editor' },
  openSide: { icon: 'split-horizontal', label: 'Open to the Side' },
  openDefault: { icon: 'play', label: 'Open in Default App' },
  saveAs: { icon: 'save-as', label: 'Save As…' },
  revealExplorer: { icon: 'list-tree', label: 'Reveal in Explorer' },
  revealOs: { icon: 'folder-opened', label: 'Reveal in File Manager' },
  copyPath: { icon: 'copy', label: 'Copy Path' },
};

/** The actions a card offers (#187): what its source allows. */
function fileActions(
  card: FileCardView,
): { action: FileCardAction; label: string; icon: string }[] {
  const pick = (...actions: FileCardAction[]) =>
    actions
      .filter((a) => a !== 'openDefault' || card.defaultApp)
      .map((a) => ({ action: a, ...FILE_ACTIONS[a] }));
  switch (card.source) {
    case 'file':
      return card.missing
        ? pick('copyPath')
        : pick(
            'preview',
            'open',
            'openSide',
            'openDefault',
            'saveAs',
            'revealExplorer',
            'revealOs',
            'copyPath',
          );
    case 'embedded':
      return card.unavailable ? [] : pick('preview', 'open', 'openSide', 'openDefault', 'saveAs');
    case 'remote':
      return [
        { action: 'open', icon: 'link-external', label: 'Open in Browser' },
        { action: 'copyPath', icon: 'copy', label: 'Copy Link' },
      ];
    case 'link':
      return [{ action: 'copyPath', icon: 'copy', label: 'Copy URI' }];
  }
}

/**
 * A file the agent returned (#187): icon, name, size and type, a thumbnail for images, inline text for small
 * embedded text, and its actions. The name runs the first action (Preview, or Open for links).
 */
function fileCardElement(ctx: RenderContext, itemId: string, card: FileCardView): HTMLElement {
  const post = (action: FileCardAction) => {
    ctx.post({ type: 'fileAction', itemId, index: card.index, ref: card.ref, action });
  };
  const actions = fileActions(card);
  const first = actions.find((a) => a.action === 'preview' || a.action === 'open');
  const facts = [
    card.bytes === undefined ? '' : formatBytes(card.bytes),
    card.mimeType ?? '',
  ].filter(Boolean);
  const flags: [string, string, string][] = [];
  if (card.missing) flags.push(['warning', 'Missing', 'The file was moved or deleted']);
  if (card.unavailable)
    flags.push(['info', 'Not kept', 'Embedded content is not kept after a reload']);
  if (card.outside)
    flags.push(['shield', 'Outside session folders', 'Opening it asks for confirmation first']);
  if (card.tooLarge)
    flags.push(['info', 'Too large to show', 'Larger than sunbeam.chat.inlineContentLimit']);
  const name = first
    ? h(
        'button',
        { class: 'file-card-name link-button', title: `${first.label}: ${card.name}` },
        card.name,
      )
    : h('span', { class: 'file-card-name' }, card.name);
  if (first)
    name.addEventListener('click', () => {
      post(first.action);
    });
  const toolbar = h(
    'div',
    { class: 'file-card-actions' },
    ...actions.map((a) => {
      const b = h(
        'button',
        {
          class: 'icon-button',
          title: a.label,
          'aria-label': a.label,
          'data-action': `file-${a.action}`,
        },
        icon(a.icon),
      );
      b.addEventListener('click', () => {
        post(a.action);
      });
      return b;
    }),
  );
  // The thumbnail runs the card's first action on the file itself (a `data:` image, accepted types only, #59).
  const image = card.image?.key ? ctx.image(card.image.key) : undefined;
  const src = image && imageDataUri(image.mimeType, image.data);
  let thumbnail: HTMLElement | null = null;
  if (src) {
    // A `send_file` image is a large preview (#241): as wide as the chat column allows, up to a fixed height.
    const large = card.preview === 'image' ? ' file-preview-image' : '';
    const img = h('img', { class: `inline-image${large}`, src, alt: card.name });
    if (first) {
      thumbnail = h(
        'button',
        { class: `image-button${large}`, title: `${first.label}: ${card.name}` },
        img,
      );
      thumbnail.addEventListener('click', () => {
        post(first.action);
      });
    } else thumbnail = img;
  }
  // Inline audio (#188): the browser's own player, never played automatically; a `data:` URI of an accepted type only.
  const audioData = card.audio?.key ? ctx.image(card.audio.key) : undefined;
  const audioSrc = audioData && audioDataUri(audioData.mimeType, audioData.data);
  const player = audioSrc
    ? h('audio', {
        class: 'file-card-audio',
        controls: true,
        preload: 'none',
        src: audioSrc,
        'aria-label': `Play ${card.name}`,
      })
    : null;
  return h(
    'div',
    {
      class: `file-card${card.missing || card.unavailable ? ' file-card-gone' : ''}`,
      'data-file-source': card.source,
      'data-file-name': card.name,
      'data-item-id': itemId,
      'data-file-index': String(card.index),
      'data-file-ref': card.ref,
    },
    h(
      'div',
      { class: 'file-card-head' },
      icon(card.icon),
      h(
        'div',
        { class: 'file-card-title' },
        name,
        facts.length ? h('span', { class: 'muted file-card-facts' }, facts.join(' · ')) : null,
        ...flags.map(([i, label, title]) =>
          h('span', { class: `file-card-flag file-card-flag-${i}`, title }, icon(i), ` ${label}`),
        ),
        card.detail
          ? h('div', { class: 'muted file-card-detail', title: card.detail }, card.detail)
          : null,
      ),
      toolbar,
    ),
    thumbnail,
    player,
    card.text !== undefined &&
      (card.preview === 'markdown' || card.preview === 'text' || card.preview === 'html')
      ? filePreview(ctx, itemId, card, card.preview, card.text)
      : card.previewOmitted
        ? h(
            'div',
            { class: 'muted file-preview-note', 'data-preview-omitted': '' },
            'Not previewed: this chat already shows a lot of file text. Open the file to see it.',
          )
        : card.text !== undefined
          ? collapsible(
              ctx,
              `${itemId}/file${String(card.index)}`,
              false,
              [icon('file-text'), ' Content'],
              [
                renderCode([{ lang: '', text: card.text }], (code) => {
                  ctx.post({ type: 'copy', text: code });
                }),
              ],
              'file-card-text',
            )
          : null,
  );
}

/** Lines a collapsed text preview shows (#241); Markdown is cut off by height (CSS) once it is this long. */
const PREVIEW_LINES = 20;
/** Markdown (or HTML, #243) at least this long is capped too, even in few (long) lines. */
const PREVIEW_MARKDOWN_CHARS = 2000;
/** A collapsed text preview shows at most this many characters, also in few (long) lines (#241 review). */
const PREVIEW_TEXT_CHARS = 4000;

/**
 * A `send_file` card's content (#241): rendered Markdown or a sanitized static render of an HTML file (#243) cut off
 * at a fixed height, or the first lines of a text file, highlighted by its extension; "Show more" shows all of it (up to what the host read). Expanded or not survives
 * re-renders, not a reload.
 */
function filePreview(
  ctx: RenderContext,
  itemId: string,
  card: FileCardView,
  kind: 'markdown' | 'text' | 'html',
  text: string,
): HTMLElement {
  const key = `${itemId}/preview${String(card.index)}`;
  const lines = text.split('\n');
  const long =
    lines.length > PREVIEW_LINES ||
    text.length > (kind === 'text' ? PREVIEW_TEXT_CHARS : PREVIEW_MARKDOWN_CHARS);
  const expanded = long && (ctx.open.get(key) ?? false);
  const capped = long && !expanded;
  const onCopy = (code: string) => {
    ctx.post({ type: 'copy', text: code });
  };
  let body: HTMLElement;
  if (kind === 'markdown') body = md(ctx, text);
  else if (kind === 'html') body = renderHtmlPreview(text, htmlImageUris(ctx, card));
  else {
    const dot = card.name.lastIndexOf('.');
    const lang = dot < 0 ? '' : card.name.slice(dot + 1).toLowerCase();
    const shown = capped
      ? lines.slice(0, PREVIEW_LINES).join('\n').slice(0, PREVIEW_TEXT_CHARS)
      : text;
    // Copies all the host read, which for a truncated file is only its start: the title says so.
    body = renderCode([{ lang, text: shown }], onCopy, {
      title: card.truncated ? 'Copy shown text (the start of the file)' : 'Copy text',
      text,
    });
  }
  const el = h(
    'div',
    {
      class: `file-preview file-preview-${kind}${capped ? ' file-preview-capped' : ''}`,
      'data-preview': kind,
    },
    body,
  );
  const more = long
    ? button(
        expanded ? 'Show less' : 'Show more',
        () => {
          ctx.open.set(key, !expanded);
          wrapper.replaceWith(filePreview(ctx, itemId, card, kind, text));
        },
        { class: 'link-button file-preview-more' },
      )
    : null;
  if (more) more.setAttribute('data-action', 'file-preview-more');
  const note =
    card.truncated && !capped
      ? h(
          'div',
          { class: 'muted file-preview-note' },
          'Only the start of the file is shown. Open it for the rest.',
        )
      : null;
  const wrapper = h('div', { class: 'file-preview-wrap' }, el, note, more);
  return wrapper;
}

/** An HTML preview's local images (#243) as `data:` URIs by `src`, those whose data the webview holds. */
function htmlImageUris(ctx: RenderContext, card: FileCardView): Record<string, string> {
  const uris: Record<string, string> = {};
  for (const [src, key] of Object.entries(card.htmlImages ?? {})) {
    const image = ctx.image(key);
    const uri = image && imageDataUri(image.mimeType, image.data);
    if (uri) uris[src] = uri;
  }
  return uris;
}

/** Markdown with file cards at their offsets (#187); without files, just the Markdown. */
function textWithFiles(
  ctx: RenderContext,
  itemId: string,
  text: string,
  files: readonly MessageFile[] | undefined,
): HTMLElement[] {
  if (!files?.length) return [md(ctx, text)];
  const out: HTMLElement[] = [];
  let from = 0;
  for (const f of [...files].sort((a, b) => a.at - b.at)) {
    // Never inside a code fence or a paragraph/list (#187): the card goes after the block its offset falls in.
    const cut = Math.max(blockBoundary(text, Math.max(f.at, from)), from);
    const chunk = text.slice(from, cut);
    if (chunk.trim()) out.push(md(ctx, chunk));
    out.push(fileCardElement(ctx, itemId, f.card));
    from = cut;
  }
  const rest = text.slice(from);
  if (rest.trim()) out.push(md(ctx, rest));
  return out;
}

function imageRow(
  ctx: RenderContext,
  images: readonly ImageView[] | undefined,
): HTMLElement | null {
  return images?.length
    ? h('div', { class: 'image-row' }, ...images.map((i) => imageElement(ctx, i)))
    : null;
}

const TOOL_ICONS: Record<string, string> = {
  read: 'file',
  edit: 'edit',
  delete: 'trash',
  move: 'arrow-swap',
  search: 'search',
  execute: 'terminal',
  think: 'lightbulb',
  fetch: 'globe',
  switch_mode: 'arrow-both',
  other: 'tools',
};

const STATUS: Record<string, { icon: string; label: string }> = {
  pending: { icon: 'circle-large-outline', label: 'Pending' },
  in_progress: { icon: 'loading~spin', label: 'In progress' },
  completed: { icon: 'pass-filled', label: 'Completed' },
  failed: { icon: 'error', label: 'Failed' },
  cancelled: { icon: 'circle-slash', label: 'Cancelled' },
  paused: { icon: 'debug-pause', label: 'Paused' },
};

const PLAN_ICONS: Record<string, string> = {
  pending: 'circle-large-outline',
  in_progress: 'loading~spin',
  completed: 'pass-filled',
};

/** A `<details>` whose open state is remembered across re-renders. */
function collapsible(
  ctx: RenderContext,
  key: string,
  defaultOpen: boolean,
  summary: (Node | string)[],
  body: (Node | string)[],
  extraClass = '',
): HTMLElement {
  const details = h('details', { class: `collapsible ${extraClass}`.trim() });
  details.open = ctx.open.get(key) ?? defaultOpen;
  details.addEventListener('toggle', () => {
    ctx.open.set(key, details.open);
  });
  details.append(h('summary', {}, ...summary), ...body);
  return details;
}

/** One turn of the thinking bulb (#293); the same in `chat.css`. */
const THOUGHT_SPIN_MS = 1600;

/**
 * #293: the yellow bulb, rotating while the agent thinks. Every chunk rebuilds the item, so the animation is
 * phased to the page's clock: a new bulb carries on where the one it replaces was, rather than starting over.
 */
function thoughtBulb(spinning: boolean): HTMLElement {
  const bulb = icon('lightbulb', spinning ? 'thought-bulb thinking' : 'thought-bulb');
  if (spinning) bulb.style.animationDelay = `-${Math.round(performance.now() % THOUGHT_SPIN_MS)}ms`;
  return bulb;
}

function md(ctx: RenderContext, text: string): HTMLElement {
  return renderMarkdown(text, (code) => {
    ctx.post({ type: 'copy', text: code });
  });
}

function link(label: string, onClick: () => void, title?: string): HTMLElement {
  const a = h('a', { href: '#', class: 'link', title }, label);
  a.addEventListener('click', (e) => {
    e.preventDefault();
    onClick();
  });
  return a;
}

function button(
  label: Node | string,
  onClick: (event: MouseEvent) => void,
  options: { class?: string; title?: string; disabled?: boolean } = {},
): HTMLButtonElement {
  const b = h('button', {
    class: options.class ?? 'button',
    title: options.title,
    disabled: options.disabled,
  });
  b.append(label);
  b.addEventListener('click', onClick);
  return b;
}

function diffBlock(
  ctx: RenderContext,
  itemId: string,
  toolCallId: string,
  block: Extract<ToolBlock, { type: 'diff' }>,
): HTMLElement {
  const pre = h('pre', { class: 'diff' });
  for (const line of block.lines) {
    const cls = line.startsWith('+')
      ? 'add'
      : line.startsWith('-')
        ? 'del'
        : line.startsWith('@')
          ? 'hunk'
          : '';
    pre.append(
      h('div', { class: `diff-line ${cls}` }, line.startsWith('@') ? line.slice(1) : line),
    );
  }
  const open = link('Open diff', () => {
    ctx.post({ type: 'openDiff', toolCallId, index: block.index });
  });
  open.setAttribute('data-action', 'open-diff');
  return collapsible(
    ctx,
    `${itemId}/diff/${block.index}/${block.path}`,
    true,
    [
      icon('diff'),
      ' ',
      h('span', { class: 'mono' }, block.label),
      ' ',
      h('span', { class: 'added' }, `+${block.added}`),
      ' ',
      h('span', { class: 'removed' }, `-${block.removed}`),
      ' ',
      open,
    ],
    block.lines.length ? [pre] : [h('div', { class: 'muted' }, 'No patch text.')],
    'diff-block',
  );
}

function terminalBlock(
  ctx: RenderContext,
  itemId: string,
  block: Extract<ToolBlock, { type: 'terminal' }>,
): HTMLElement {
  const out = h('pre', { class: 'terminal-output' });
  if (block.truncated)
    out.append(h('div', { class: 'muted truncated' }, '… earlier output truncated …'));
  appendAnsi(out, block.output);
  const status = block.running
    ? h('span', { class: 'muted' }, icon('loading~spin'), ' running')
    : block.detached
      ? h('span', { class: 'muted' }, 'no exit status (disconnected)')
      : h(
          'span',
          { class: block.exitCode === 0 ? 'ok' : 'bad' },
          block.signal ? `killed (${block.signal})` : `exit ${block.exitCode ?? '?'}`,
        );
  return collapsible(
    ctx,
    `${itemId}/terminal/${block.terminalId}`,
    true,
    [
      icon('terminal'),
      ' ',
      h('span', { class: 'mono' }, block.command ?? block.terminalId),
      ' ',
      status,
    ],
    [out],
    'terminal-block',
  );
}

const CHANGE_KINDS: Record<string, string> = { added: 'A', modified: 'M', deleted: 'D' };

/** Files a shell command changed (#112), each with a link to its exact diff (or the file outside git). */
function changesBlock(
  ctx: RenderContext,
  itemId: string,
  toolCallId: string,
  block: Extract<ToolBlock, { type: 'changes' }>,
): HTMLElement {
  const list = h('div', { class: 'shell-changes' });
  block.files.forEach((f, index) => {
    const label = h('span', { class: 'mono' }, f.label);
    const row = h(
      'div',
      { class: 'shell-change' },
      h(
        'span',
        { class: `change-kind change-${f.kind}`, title: f.kind },
        CHANGE_KINDS[f.kind] ?? '?',
      ),
      ' ',
      label,
    );
    if (f.diff || f.kind !== 'deleted') {
      const open = link(f.diff ? 'Open diff' : 'Open', () => {
        ctx.post({ type: 'openShellChange', toolCallId, index });
      });
      open.setAttribute('data-action', 'open-shell-change');
      row.append(' ', open);
    }
    list.append(row);
  });
  const n = block.files.length;
  const summary: (Node | string)[] = [icon('diff'), ' ', `Changed ${n} file${n === 1 ? '' : 's'}`];
  if (block.overlap)
    summary.push(
      ' ',
      h(
        'span',
        {
          class: 'muted overlap',
          title: 'Another command ran in the same place at the same time.',
        },
        icon('warning'),
        ' may include changes from another command',
      ),
    );
  return collapsible(ctx, `${itemId}/changes`, true, summary, [list], 'changes-block');
}

function toolBlock(ctx: RenderContext, itemId: string, toolCallId: string, block: ToolBlock): Node {
  switch (block.type) {
    case 'markdown':
      return md(ctx, block.text);
    case 'command':
      return renderCode(block.segments, (code) => {
        ctx.post({ type: 'copy', text: code });
      });
    case 'image':
      return imageElement(ctx, block);
    case 'file':
      return fileCardElement(ctx, itemId, block.card);
    case 'diff':
      return diffBlock(ctx, itemId, toolCallId, block);
    case 'changes':
      return changesBlock(ctx, itemId, toolCallId, block);
    case 'terminal':
      return terminalBlock(ctx, itemId, block);
    case 'session':
      return h(
        'div',
        {},
        icon('hubot'),
        ' ',
        link(block.title, () => {
          ctx.post({ type: 'openChat', sessionId: block.sessionId });
        }),
      );
    case 'other':
      return h('div', { class: 'muted' }, block.text);
  }
}

/** The title, with paths that resolve to files as links (the host sends only resolved ones). */
function toolTitle(ctx: RenderContext, item: Extract<ChatItem, { kind: 'tool' }>): HTMLElement {
  // The full title on hover: a collapsed card cuts it off after one line.
  const span = h('span', { class: 'tool-title', title: item.title });
  if (!item.titleParts) {
    span.textContent = item.title;
    return span;
  }
  for (const part of item.titleParts) {
    const target = part.link;
    if (!target) {
      span.append(part.text);
      continue;
    }
    const a = link(
      part.text,
      () => {
        ctx.post({ type: 'openTitlePath', toolCallId: item.toolCallId, index: target.index });
      },
      target.line ? `${target.path}:${target.line}` : target.path,
    );
    a.setAttribute('data-action', 'open-title-path');
    span.append(a);
  }
  return span;
}

function toolCard(ctx: RenderContext, item: Extract<ChatItem, { kind: 'tool' }>): HTMLElement {
  const status = STATUS[item.status] ?? { icon: 'loading~spin', label: item.status };
  const summary: (Node | string)[] = [
    icon(TOOL_ICONS[item.toolKind] ?? 'tools', 'kind'),
    ' ',
    toolTitle(ctx, item),
    ' ',
    h('span', { class: `status status-${item.status}`, title: status.label }, icon(status.icon)),
  ];
  const body: (Node | string)[] = [];
  if (item.locations.length) {
    const locs = h('div', { class: 'locations' });
    item.locations.forEach((l, index) => {
      const a = link(
        l.label,
        () => {
          ctx.post({ type: 'openLocation', toolCallId: item.toolCallId, index });
        },
        l.path,
      );
      a.setAttribute('data-action', 'open-location');
      locs.append(icon('go-to-file'), ' ', a, ' ');
    });
    body.push(locs);
  }
  for (const block of item.blocks) body.push(toolBlock(ctx, item.id, item.toolCallId, block));
  // Collapsed by default (#30): the summary shows kind, title and status; the user opens what they want to see.
  return h(
    'div',
    { class: `card tool tool-${item.status}` },
    collapsible(ctx, `${item.id}/body`, false, summary, body),
  );
}

function planCard(ctx: RenderContext, item: Extract<ChatItem, { kind: 'plan' }>): HTMLElement {
  if (item.removed) return h('div', { class: 'status-line' }, icon('checklist'), ' Plan removed');
  const body: (Node | string)[] = [];
  if (item.entries) {
    const list = h('ul', { class: 'plan-entries' });
    for (const e of item.entries) {
      list.append(
        h(
          'li',
          { class: `plan-${e.status}` },
          icon(PLAN_ICONS[e.status] ?? 'circle-large-outline'),
          ' ',
          e.content,
          e.priority ? h('span', { class: 'muted' }, ` · ${e.priority}`) : null,
        ),
      );
    }
    body.push(list);
  }
  if (item.markdown !== undefined) body.push(md(ctx, item.markdown));
  return h(
    'div',
    { class: 'card plan' },
    collapsible(ctx, `${item.id}/plan`, item.latest, [icon('checklist'), ' ', item.title], body),
  );
}

const CHANGE_LETTERS: Record<string, string> = { added: 'A', modified: 'M', deleted: 'D' };

function walkthroughSection(title: string, rows: HTMLElement[]): HTMLElement {
  return h(
    'div',
    { class: 'walkthrough-section' },
    h('div', { class: 'walkthrough-heading' }, title),
    h('ul', { class: 'walkthrough-list' }, ...rows),
  );
}

/** What the turn did (#73): changed files (diff vs merge-base), commands, completed steps, subagents, cost. */
function walkthroughCard(
  ctx: RenderContext,
  item: Extract<ChatItem, { kind: 'walkthrough' }>,
): HTMLElement {
  const body: HTMLElement[] = [];
  if (item.files.length)
    body.push(
      walkthroughSection(
        'Files changed',
        item.files.map((f, index) => {
          const a = link(
            f.label,
            () => {
              ctx.post({ type: 'openTurnFile', itemId: item.id, index });
            },
            `${f.path}: open changes vs merge-base`,
          );
          a.setAttribute('data-action', 'open-turn-file');
          const letter = f.change ? CHANGE_LETTERS[f.change] : undefined;
          return h(
            'li',
            {},
            icon('diff'),
            ' ',
            a,
            letter ? h('span', { class: 'muted', title: f.change }, ` ${letter}`) : null,
          );
        }),
      ),
    );
  if (item.commands.length)
    body.push(
      walkthroughSection(
        'Commands',
        item.commands.map((c) => {
          const text = h('span', { class: 'mono', title: c.full }, c.command);
          const shown = c.toolItemId
            ? link(
                c.command,
                () => {
                  ctx.reveal(c.toolItemId ?? '');
                },
                c.full,
              )
            : text;
          if (c.toolItemId) {
            shown.classList.add('mono');
            shown.setAttribute('data-action', 'reveal-tool');
          }
          return h(
            'li',
            {},
            icon('terminal'),
            ' ',
            shown,
            ' ',
            h('span', { class: c.ok ? 'ok' : 'bad' }, c.status),
          );
        }),
      ),
    );
  if (item.steps.length)
    body.push(
      walkthroughSection(
        'Steps completed',
        item.steps.map((step) =>
          h('li', { class: 'plan-completed' }, icon('pass-filled'), ' ', step),
        ),
      ),
    );
  if (item.subagents.length)
    body.push(
      walkthroughSection(
        'Subagents',
        item.subagents.map((sa) => {
          const a = link(sa.title, () => {
            ctx.post({ type: 'openChat', sessionId: sa.childId });
          });
          a.setAttribute('data-action', 'open-subagent');
          return h('li', {}, icon('hubot'), ' ', a);
        }),
      ),
    );
  body.push(
    h(
      'div',
      { class: 'walkthrough-usage muted' },
      `Cost ${item.cost}`,
      item.context ? ` · Context ${item.context}` : '',
    ),
  );
  const cost = item.cost === '—' ? '' : ` · ${item.cost}`;
  return h(
    'div',
    { class: 'card walkthrough' },
    collapsible(
      ctx,
      `${item.id}/walkthrough`,
      item.open,
      [
        icon('tasklist'),
        ' Walkthrough',
        h('span', { class: 'muted walkthrough-headline' }, ` · ${item.headline}${cost}`),
      ],
      body,
    ),
  );
}

/**
 * An answered permission request (#162), compact like a tool call: one line with the title (cut to fit, full title
 * on hover) and the outcome, collapsed by default and expanding to the request's details; a plain row when there
 * are none.
 */
function answeredPermission(
  ctx: RenderContext,
  item: Extract<ChatItem, { kind: 'permission' }>,
  outcome: string,
): HTMLElement {
  const label = outcome.trim() || 'Answered';
  const summary = [
    icon('shield', 'kind'),
    ' ',
    h('span', { class: 'request-title', title: item.title }, item.title),
    ' ',
    // The option label is the agent's and can be long: cut to fit on one line, in full on hover (#162).
    h('span', { class: 'outcome', title: label }, icon('check'), ` ${label}`),
  ];
  const body: HTMLElement[] = [];
  if (item.toolTitle && item.toolTitle !== item.title)
    body.push(h('div', { class: 'muted' }, item.toolTitle));
  if (item.description) body.push(md(ctx, item.description));
  if (item.inputSummary) body.push(h('pre', { class: 'input-summary' }, item.inputSummary));
  return h(
    'div',
    { class: 'card request permission answered', 'data-key': item.key },
    body.length
      ? collapsible(ctx, `${item.id}/details`, false, summary, body)
      : h('div', { class: 'permission-row' }, ...summary),
  );
}

function permissionCard(
  ctx: RenderContext,
  item: Extract<ChatItem, { kind: 'permission' }>,
): HTMLElement {
  if (item.outcome !== undefined) return answeredPermission(ctx, item, item.outcome);
  const card = h(
    'div',
    { class: 'card request permission pending', 'data-key': item.key },
    h('div', { class: 'request-title' }, icon('shield'), ' ', item.title),
  );
  if (item.toolTitle && item.toolTitle !== item.title)
    card.append(h('div', { class: 'muted' }, item.toolTitle));
  if (item.description) card.append(md(ctx, item.description));
  if (item.inputSummary) card.append(h('pre', { class: 'input-summary' }, item.inputSummary));
  const buttons = h('div', { class: 'buttons' });
  for (const o of item.options) {
    const b = button(
      o.name,
      () => {
        ctx.post({ type: 'answerPermission', key: item.key, optionId: o.optionId });
      },
      { class: `button option-${o.kind}`, title: permissionTitle(o.kind) },
    );
    b.setAttribute('data-option', o.optionId);
    buttons.append(b);
  }
  card.append(buttons);
  return card;
}

/** The tooltip of a permission option (#108), by ACP `kind`; unknown kinds get a neutral one. */
function permissionTitle(kind: string): string {
  switch (kind) {
    case 'allow_once':
      return 'Allow this request once; the agent asks again next time';
    case 'allow_always':
      return 'Allow this request and similar ones from now on';
    case 'reject_once':
      return 'Reject this request; the agent asks again next time';
    case 'reject_always':
      return 'Reject this request and similar ones from now on';
    default:
      return 'Answer the request with this option';
  }
}

function field(f: ElicitationFieldView, values: Map<string, () => unknown>): HTMLElement {
  const label = h('label', { class: 'field' }, h('span', {}, f.title, f.required ? ' *' : ''));
  if (f.description) label.append(h('span', { class: 'muted' }, f.description));
  switch (f.type) {
    case 'boolean': {
      const input = h('input', { type: 'checkbox', name: f.name });
      input.checked = f.default ?? false;
      values.set(f.name, () => input.checked);
      label.prepend(input);
      break;
    }
    case 'number':
    case 'integer': {
      const input = h('input', {
        type: 'number',
        name: f.name,
        step: f.type === 'integer' ? '1' : 'any',
      });
      if (f.default !== undefined) input.value = String(f.default);
      values.set(f.name, () => (input.value === '' ? undefined : Number(input.value)));
      label.append(input);
      break;
    }
    case 'enum': {
      const select = h('select', { name: f.name });
      if (!f.required) select.append(h('option', { value: '' }, '—'));
      for (const o of f.options) select.append(h('option', { value: o.value }, o.label));
      if (f.default !== undefined) select.value = f.default;
      values.set(f.name, () => (select.value === '' ? undefined : select.value));
      label.append(select);
      break;
    }
    case 'multi': {
      const box = h('div', { class: 'multi' });
      const checks: [string, HTMLInputElement][] = [];
      for (const o of f.options) {
        const c = h('input', { type: 'checkbox', value: o.value });
        c.checked = f.default?.includes(o.value) ?? false;
        checks.push([o.value, c]);
        box.append(h('label', {}, c, ` ${o.label}`));
      }
      values.set(f.name, () => checks.filter(([, c]) => c.checked).map(([v]) => v));
      label.append(box);
      break;
    }
    case 'string': {
      const input = h('input', {
        type: f.format === 'email' ? 'email' : f.format === 'uri' ? 'url' : 'text',
        name: f.name,
      });
      input.value = f.default ?? '';
      values.set(f.name, () => (input.value === '' ? undefined : input.value));
      label.append(input);
      break;
    }
  }
  return label;
}

/**
 * An answered elicitation (#95): collapsed to the question and outcome; expands to what was asked (each
 * field, or the URL) and what the user answered (`—` for no answer).
 */
function answeredElicitation(
  ctx: RenderContext,
  item: Extract<ChatItem, { kind: 'elicitation' }>,
  outcome: string,
): HTMLElement {
  const summary = [
    h('span', { class: 'request-title' }, icon('question'), ' ', item.message),
    h(
      'span',
      { class: 'outcome' },
      icon('check'),
      ` ${outcome}${item.completed ? ' · completed' : ''}`,
    ),
  ];
  const body: HTMLElement[] = [];
  if (item.mode === 'url') {
    if (item.url) body.push(h('div', { class: 'mono url' }, item.url));
  } else if (item.fields.length > 0) {
    const list = h('dl', { class: 'elicitation-answers' });
    for (const f of item.fields) {
      const answer = item.answers?.[f.name];
      list.append(
        h(
          'dt',
          {},
          f.title,
          f.description ? h('span', { class: 'muted' }, ` — ${f.description}`) : '',
        ),
        h('dd', answer === undefined ? { class: 'muted' } : {}, answer ?? '—'),
      );
    }
    body.push(list);
  }
  if (item.mode !== 'url' && item.answers === undefined)
    body.push(
      h(
        'div',
        { class: 'muted' },
        // "No answer recorded": a card restored from the cache without its outcome (`SessionStore.hydrate`, #317).
        outcome === 'Accepted' || outcome === 'No answer recorded'
          ? 'Answers not recorded.'
          : `No answers (${outcome}).`,
      ),
    );
  return collapsible(ctx, `${item.id}/answers`, false, summary, body, 'elicitation-qa');
}

function elicitationCard(
  ctx: RenderContext,
  item: Extract<ChatItem, { kind: 'elicitation' }>,
): HTMLElement {
  const attrs = {
    class: `card request elicitation ${item.outcome ? 'answered' : 'pending'}`,
    'data-key': item.key,
  };
  if (item.outcome) return h('div', attrs, answeredElicitation(ctx, item, item.outcome));
  const card = h(
    'div',
    attrs,
    h('div', { class: 'request-title' }, icon('question'), ' ', item.message),
  );
  const buttons = h('div', { class: 'buttons' });
  const answer = (
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, string | number | boolean | string[]>,
  ) => {
    ctx.post({ type: 'answerElicitation', key: item.key, action, content });
  };
  if (item.mode === 'url') {
    if (item.url) card.append(h('div', { class: 'mono url' }, item.url));
    buttons.append(
      button(
        h('span', {}, icon('link-external'), ' Open link'),
        () => {
          ctx.post({ type: 'openElicitationUrl', key: item.key });
        },
        { class: 'button primary', title: 'Open the link in your browser to answer there' },
      ),
    );
  } else {
    const values = new Map<string, () => unknown>();
    const form = h('form', { class: 'elicitation-form' });
    for (const f of item.fields) form.append(field(f, values));
    const error = h('div', { class: 'bad' });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
    });
    card.append(form, error);
    const accept = button(
      'Accept',
      () => {
        const content: Record<string, string | number | boolean | string[]> = {};
        for (const f of item.fields) {
          const v = values.get(f.name)?.();
          if (v === undefined) {
            if (f.required) {
              error.textContent = `${f.title} is required.`;
              return;
            }
            continue;
          }
          content[f.name] = v as string | number | boolean | string[];
        }
        answer('accept', content);
      },
      { class: 'button primary', title: 'Send these answers to the agent' },
    );
    accept.setAttribute('data-action', 'accept');
    buttons.append(accept);
  }
  buttons.append(
    button(
      'Decline',
      () => {
        answer('decline');
      },
      { title: 'Refuse the request; the agent continues without the answers' },
    ),
    button(
      'Cancel',
      () => {
        answer('cancel');
      },
      { class: 'button secondary', title: 'Dismiss the request without answering' },
    ),
  );
  card.append(buttons);
  return card;
}

const FIX_ONE = 'Ask agent to fix this finding';
const FIX_ALL = 'Ask agent to fix every finding of this review in one prompt';
const FIX_SELECTED = 'Ask agent to fix the selected findings in one prompt';

/**
 * Markdown, or a finding card (#82) with its severity, location link and fix button after the title (#164); with
 * `select`, a checkbox before the severity for Fix Selected.
 */
function reviewPart(
  ctx: RenderContext,
  itemId: string,
  part: ReviewPart,
  select?: (index: number, on: boolean) => void,
): HTMLElement {
  if (part.kind === 'text') return md(ctx, part.text);
  const location = part.link
    ? link(
        part.location,
        () => {
          ctx.post({ type: 'openFinding', itemId, index: part.index });
        },
        'Open the file at this line',
      )
    : h('span', { class: 'muted' }, part.location);
  const head = h(
    'div',
    { class: 'finding-head' },
    h('span', { class: `severity level-${part.level}` }, part.severity),
    h('div', { class: 'finding-title' }, md(ctx, part.title)),
  );
  const card = h(
    'div',
    { class: `card finding level-${part.level}`, 'data-finding': String(part.index) },
    head,
    h('div', { class: 'finding-location' }, icon('file'), ' ', location),
  );
  if (part.body) card.append(h('div', { class: 'finding-body' }, md(ctx, part.body)));
  if (!part.fixable) return card;
  const fix = h(
    'button',
    { class: 'icon-button finding-fix', title: FIX_ONE, 'aria-label': FIX_ONE },
    icon('lightbulb-sparkle'),
  );
  fix.addEventListener('click', (event) => {
    if (event.detail > 1) return; // a double click asks once
    ctx.post({ type: 'fixFinding', itemId, index: part.index, key: part.key });
  });
  head.append(fix);
  if (select) {
    const box = h('input', {
      type: 'checkbox',
      class: 'finding-select',
      'aria-label': 'Select this finding for Fix Selected',
    });
    box.addEventListener('change', () => {
      select(part.index, box.checked);
    });
    head.prepend(box);
  }
  return card;
}

/**
 * Selection keys of an item's fixable findings by index, in card order (#164): the finding's head plus its
 * occurrence among identical ones, so a selection follows the finding when a re-render (the answer still streaming)
 * moves it to another index or grows its body. Not the host's fingerprint (`ReviewPart.key`), which changes with
 * the body; that one goes with the request, so the host refuses findings that changed since they were rendered.
 */
function selectionKeys(parts: ReviewPart[]): Map<number, string> {
  const keys = new Map<number, string>();
  const seen = new Map<string, number>();
  for (const p of parts) {
    if (p.kind !== 'finding' || !p.fixable) continue;
    const base = [p.severity, p.title, p.location].join('\u0000');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    keys.set(p.index, `${base}\u0000${n}`);
  }
  return keys;
}

/**
 * A review answer's parts (#82). From two fixable findings (#164) each card gets a checkbox and a Fix All / Fix
 * Selected button follows the parts. The selection lives in `ctx.selectedFindings`, so re-renders keep it. After a
 * click the controls wait, disabled, for the host's answer (`findingsSent`): a second click cannot turn into Fix All,
 * and a refused request keeps the selection.
 */
function reviewParts(ctx: RenderContext, itemId: string, parts: ReviewPart[]): HTMLElement[] {
  const keys = selectionKeys(parts);
  const fingerprints = new Map(
    parts.flatMap((p) => (p.kind === 'finding' && keys.has(p.index) ? [[p.index, p.key]] : [])),
  );
  if (keys.size < 2) {
    ctx.findingControls.delete(itemId);
    return parts.map((p) => reviewPart(ctx, itemId, p));
  }
  const live = new Set(keys.values());
  const selected = new Set(
    [...(ctx.selectedFindings.get(itemId) ?? [])].filter((k) => live.has(k)),
  );
  const isSelected = (index: number) => {
    const key = keys.get(index);
    return key !== undefined && selected.has(key);
  };
  const label = h('span', { class: 'fix-findings-label' });
  const footer = button(
    h('span', { class: 'fix-findings-content' }, icon('lightbulb-sparkle'), label),
    (event) => {
      // Only the first click of a gesture: the host may answer the first before the second arrives, and by then
      // the cleared selection would turn a double click's second click into Fix All.
      if (event.detail > 1 || ctx.fixPending.has(itemId)) return;
      const indices = [...keys.keys()].filter(isSelected);
      const sent = indices.length ? indices : [...keys.keys()];
      ctx.fixPending.add(itemId);
      update();
      ctx.post({
        type: 'fixFindings',
        itemId,
        ...(indices.length ? { indices } : {}),
        keys: sent.map((i) => fingerprints.get(i) ?? ''),
      });
    },
    { class: 'button secondary fix-findings' },
  );
  footer.dataset['action'] = 'fix-findings';
  const cards = new Map<number, HTMLElement>();
  const update = () => {
    if (selected.size) ctx.selectedFindings.set(itemId, new Set(selected));
    else ctx.selectedFindings.delete(itemId);
    const pending = ctx.fixPending.has(itemId);
    label.textContent = selected.size ? `Fix Selected (${selected.size})` : 'Fix All';
    footer.title = selected.size ? FIX_SELECTED : FIX_ALL;
    footer.disabled = pending;
    for (const [index, card] of cards) {
      const on = isSelected(index);
      card.classList.toggle('selected', on);
      const box = card.querySelector<HTMLInputElement>('.finding-select');
      if (box) {
        box.checked = on;
        box.disabled = pending;
      }
    }
  };
  const select = (index: number, on: boolean) => {
    const key = keys.get(index);
    if (key === undefined) return;
    if (on) selected.add(key);
    else selected.delete(key);
    update();
  };
  const elements = parts.map((p) => {
    const el = reviewPart(ctx, itemId, p, select);
    if (p.kind === 'finding' && keys.has(p.index)) cards.set(p.index, el);
    return el;
  });
  ctx.findingControls.set(itemId, {
    sent: (ok) => {
      ctx.fixPending.delete(itemId);
      // Sent: the selection is done with. Refused: kept, to try again.
      if (ok) selected.clear();
      update();
    },
  });
  update();
  return [...elements, h('div', { class: 'buttons fix-findings-row' }, footer)];
}

const DELEGATION_ICONS: Record<DelegationState, string> = {
  running: 'loading~spin',
  waiting: 'question',
  done: 'pass-filled',
  failed: 'error',
  cancelled: 'circle-slash',
  interrupted: 'error',
};

/**
 * A prompt run on a temporary session (#134): its state, Open and Cancel, and for a finished review the answer
 * with its finding cards (their fix buttons go to this chat's agent).
 */
function delegationCard(
  ctx: RenderContext,
  item: Extract<ChatItem, { kind: 'delegation' }>,
): HTMLElement {
  const head = h(
    'div',
    { class: 'delegation-head' },
    icon(DELEGATION_ICONS[item.state]),
    ' ',
    h('strong', {}, item.title),
  );
  const actions: HTMLElement[] = [];
  if (item.canOpen) {
    const open = link(
      item.state === 'waiting' ? 'Answer' : 'Open',
      () => {
        ctx.post({ type: 'openTemporary', itemId: item.id });
      },
      'Open the temporary session',
    );
    open.setAttribute('data-action', 'open-temporary');
    actions.push(open);
  }
  if (item.canCancel) {
    const cancel = link(
      'Cancel',
      () => {
        ctx.post({ type: 'cancelTemporary', itemId: item.id });
      },
      'Cancel the temporary session',
    );
    cancel.setAttribute('data-action', 'cancel-temporary');
    actions.push(cancel);
  }
  if (actions.length)
    head.append(
      ' · ',
      ...actions.flatMap((a, i) => (i ? [document.createTextNode(' · '), a] : [a])),
    );
  const card = h('div', { class: `card delegation state-${item.state}` }, head);
  if (item.detail) card.append(h('div', { class: 'muted delegation-detail' }, item.detail));
  if (item.review) card.append(...reviewParts(ctx, item.id, item.review));
  else if (item.text) card.append(md(ctx, item.text));
  return card;
}

/** One transcript item as a DOM element (`data-id` = item id). */
export function renderItem(ctx: RenderContext, item: ChatItem): HTMLElement {
  let el: HTMLElement;
  switch (item.kind) {
    case 'user':
      // A generated prompt (#231) shows collapsed under its name; the summary toggles the text.
      el = h(
        'div',
        { class: 'message user' },
        item.title
          ? collapsible(
              ctx,
              `${item.id}/prompt`,
              false,
              [h('span', { class: 'prompt-title' }, item.title)],
              [md(ctx, item.text)],
              'prompt-fold',
            )
          : md(ctx, item.text),
      );
      if (item.steered) {
        el.classList.add('steered');
        el.prepend(
          h(
            'div',
            {
              class: 'steered-tag',
              title: 'Sent into the running turn without stopping it',
            },
            icon('compass'),
            ' Steered',
          ),
        );
      }
      if (item.attachments.length)
        el.append(
          h(
            'div',
            { class: 'attachments' },
            ...item.attachments.map((a) => h('span', { class: 'chip' }, icon('file'), ` ${a}`)),
          ),
        );
      {
        const row = imageRow(ctx, item.images);
        if (row) el.append(row);
      }
      break;
    case 'agent':
      el = h(
        'div',
        { class: 'message agent' },
        ...(item.review
          ? [
              ...reviewParts(ctx, item.id, item.review),
              ...(item.files ?? []).map((f) => fileCardElement(ctx, item.id, f.card)),
            ]
          : textWithFiles(ctx, item.id, item.text, item.files)),
        imageRow(ctx, item.images),
      );
      break;
    case 'thought':
      el = collapsible(
        ctx,
        `${item.id}/thought`,
        false,
        // #293: like Claude.ai: the latest sentence while thinking (the bulb rotates), then "Thought for 12s".
        [
          thoughtBulb(item.streaming),
          h('span', { class: 'thought-label', title: item.label }, item.label),
        ],
        [...textWithFiles(ctx, item.id, item.text, item.files), imageRow(ctx, item.images)].filter(
          (n): n is HTMLElement => n !== null,
        ),
        'thought',
      );
      break;
    case 'tool':
      el = toolCard(ctx, item);
      break;
    case 'plan':
      el = planCard(ctx, item);
      break;
    case 'sessionMessage': {
      const head = [
        item.direction === 'from' ? '↘ from ' : '↗ to ',
        item.otherId
          ? link(item.otherTitle, () => {
              ctx.post({ type: 'openChat', sessionId: item.otherId ?? '' });
            })
          : item.otherTitle,
      ];
      // A message between a session and its subagent (#260) folds like a tool call, collapsed by default.
      el = item.subagent
        ? h(
            'div',
            { class: 'card session-message' },
            collapsible(
              ctx,
              `${item.id}/message`,
              false,
              [h('span', { class: 'muted' }, ...head)],
              [md(ctx, item.text)],
            ),
          )
        : h(
            'div',
            { class: 'card session-message' },
            h('div', { class: 'muted' }, ...head),
            md(ctx, item.text),
          );
      break;
    }
    case 'subagent': {
      const a = link(item.title, () => {
        ctx.post({ type: 'openChat', sessionId: item.childId });
      });
      a.setAttribute('data-action', 'open-subagent');
      el = h('div', { class: 'status-line' }, icon('hubot'), ' Started subagent ', a);
      break;
    }
    case 'files':
      el = h(
        'div',
        { class: 'message agent sent-files' },
        item.caption ? md(ctx, item.caption) : null,
        ...item.files.map((f) => fileCardElement(ctx, item.id, f)),
      );
      break;
    case 'notice':
      el = h(
        'div',
        { class: `notice notice-${item.severity}` },
        icon(
          item.severity === 'error' ? 'error' : item.severity === 'warning' ? 'warning' : 'info',
        ),
        ' ',
        h('strong', {}, item.title),
        item.description ? h('div', {}, item.description) : null,
      );
      break;
    case 'compaction':
      el = item.summary
        ? collapsible(
            ctx,
            `${item.id}/compaction`,
            false,
            [icon('fold'), ` Context compacted (${item.status})`],
            [md(ctx, item.summary)],
            'status-line',
          )
        : h(
            'div',
            { class: 'status-line' },
            icon('fold'),
            ` Compacting context: ${item.status}${item.error ? ` — ${item.error}` : ''}`,
          );
      break;
    case 'walkthrough':
      el = walkthroughCard(ctx, item);
      break;
    case 'turnEnd':
      el = h(
        'div',
        { class: `status-line ${item.error ? 'bad' : ''}` },
        icon(item.error ? 'error' : 'circle-slash'),
        ` Turn ended: ${item.stopReason.replace(/_/g, ' ')}`,
      );
      break;
    case 'permission':
      el = permissionCard(ctx, item);
      break;
    case 'elicitation':
      el = elicitationCard(ctx, item);
      break;
    case 'divider':
      el = h('div', { class: 'divider', role: 'separator' }, `— ${item.label} —`);
      break;
    case 'delegation':
      el = delegationCard(ctx, item);
      break;
    case 'unknown':
      el = h('div', { class: 'muted' }, item.variant);
      break;
  }
  const wrapper = h('div', {
    class: 'item',
    'data-id': item.id,
    'data-kind': item.kind,
    'data-status': item.kind === 'tool' ? item.status : undefined,
  });
  wrapper.append(el);
  return wrapper;
}

export function statusPill(icon_: string, color: string, label: string): HTMLElement {
  const pill = h('span', { class: 'pill', title: label }, icon(icon_), ` ${label}`);
  pill.style.color = themeColor(color);
  return pill;
}
