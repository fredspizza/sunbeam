/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Prompt editor panel (#97): a CodeMirror 6 editor for a session's prompt, in Plain text or Markdown, with a
 * Markdown toolbar, a preview and Send / Cancel at the bottom. Runs in the browser sandbox; the host sends the
 * text and the session's status, and does the sending.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import './promptEditor.css';
// Badged codicons for prompt-powered buttons (#140).
import './promptIcons.css';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  undo,
} from '@codemirror/commands';
import {
  deleteMarkupBackward,
  insertNewlineContinueMarkup,
  markdownLanguage,
} from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, Prec } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  keymap,
  placeholder as placeholderText,
  type KeyBinding,
} from '@codemirror/view';
import { tagHighlighter, tags } from '@lezer/highlight';
import { DICTATE_TITLE, h, icon, promptIcon, steeringWheelIcon, untitledButtons } from './dom';
import { type MarkdownAction, markdownEdit } from './markdownEdits';
import { renderMarkdown } from './markdown';
import {
  isPromptFormat,
  PROMPT_FORMATS,
  type PromptEditorState,
  type PromptEditorStatus,
  type PromptFormatId,
  type PromptHostMessage,
  type PromptWebviewMessage,
  type RenderedPromptEditor,
} from './promptEditorProtocol';

interface VsCodeApi {
  postMessage(message: PromptWebviewMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: PromptWebviewMessage) => {
  vscode.postMessage(message);
};

const IS_MAC = navigator.userAgent.includes('Mac');
const MOD = IS_MAC ? 'Cmd' : 'Ctrl';

let sessionId = '';
let format: PromptFormatId = 'markdown';
let status: PromptEditorStatus = { title: '', canSend: false };
let testMode = false;
let previewOn = false;

// ---------------- editor ----------------

/** Markdown tokens get `md-*` classes; `promptEditor.css` colors them with the theme's own variables. */
const markdownClasses = tagHighlighter([
  { tag: tags.heading, class: 'md-heading' },
  { tag: tags.strong, class: 'md-strong' },
  { tag: tags.emphasis, class: 'md-emphasis' },
  { tag: tags.strikethrough, class: 'md-strike' },
  { tag: tags.link, class: 'md-link' },
  { tag: tags.url, class: 'md-url' },
  { tag: tags.monospace, class: 'md-code' },
  { tag: tags.quote, class: 'md-quote' },
  { tag: [tags.processingInstruction, tags.contentSeparator, tags.list], class: 'md-mark' },
]);

const theme = EditorView.theme({
  '&': {
    height: '100%',
    color: 'var(--vscode-editor-foreground)',
    backgroundColor: 'var(--vscode-editor-background)',
    fontFamily: 'var(--vscode-editor-font-family)',
    fontSize: 'var(--vscode-editor-font-size)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.5' },
  '.cm-content': { padding: '8px 12px', caretColor: 'var(--vscode-editorCursor-foreground)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--vscode-editorCursor-foreground)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--vscode-editor-selectionBackground) !important',
  },
  '.cm-placeholder': {
    color: 'var(--vscode-editor-placeholder-foreground, var(--vscode-descriptionForeground))',
  },
});

const language = new Compartment();
/** Locked while Improve runs (#134). */
const lock = new Compartment();
let improving = '';

function lockFor(locked: boolean) {
  return [EditorState.readOnly.of(locked), EditorView.editable.of(!locked)];
}

function languageFor(f: PromptFormatId) {
  return f === 'markdown'
    ? [
        // The language alone, not `markdown()`: that adds HTML, CSS and JavaScript parsers for embedded code.
        markdownLanguage,
        syntaxHighlighting(markdownClasses),
        // Enter continues lists and quotes; Backspace removes their markup.
        Prec.high(
          keymap.of([
            { key: 'Enter', run: insertNewlineContinueMarkup },
            { key: 'Backspace', run: deleteMarkupBackward },
          ]),
        ),
      ]
    : [];
}

/** Applies a toolbar action to the main selection (Markdown only, not in the preview). */
function runAction(action: MarkdownAction): boolean {
  // Improve's lock (#139): a dispatched change bypasses read-only, and the result would replace it. Swallow the key.
  if (improving) return true;
  if (format !== 'markdown' || previewOn) return false;
  const { state } = view;
  const range = state.selection.main;
  const edit = markdownEdit(action, state.doc.toString(), range.from, range.to);
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: edit.insert },
    selection: EditorSelection.single(edit.anchor, edit.head),
    userEvent: 'input.format',
  });
  view.focus();
  return true;
}

/**
 * Shortcuts handled here. VS Code also gets every key pressed in a webview; the extension's keybindings for this
 * panel (`activeWebviewPanelId == 'sunbeam.promptEditor'`) swallow these there, so Cmd+B does not also toggle the
 * side bar and Cmd+Z does not also run the workbench's undo.
 */
const shortcuts: KeyBinding[] = [
  {
    key: 'Mod-Enter',
    run: () => {
      send();
      return true;
    },
  },
  { key: 'Mod-b', run: () => runAction('bold') },
  { key: 'Mod-i', run: () => runAction('italic') },
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
  { key: 'Mod-y', run: redo, preventDefault: true },
];

const view = new EditorView({
  state: EditorState.create({
    doc: '',
    extensions: [
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      keymap.of([...shortcuts, indentWithTab, ...defaultKeymap, ...historyKeymap]),
      language.of(languageFor(format)),
      lock.of(lockFor(false)),
      placeholderText('Write the prompt…'),
      EditorView.cspNonce.of(document.currentScript?.nonce ?? ''),
      theme,
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          saveState();
          scheduleReport();
        } else if (u.selectionSet) scheduleReport();
      }),
    ],
  }),
});
view.contentDOM.setAttribute('aria-label', 'Prompt');

// ---------------- layout ----------------

function iconButton(id: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = h('button', { class: 'icon-button', title, 'aria-label': title }, icon(id));
  b.addEventListener('click', onClick);
  return b;
}

const formatSelect = h(
  'select',
  { class: 'format', title: 'Format', 'aria-label': 'Format', 'data-action': 'format' },
  ...PROMPT_FORMATS.map((f) => h('option', { value: f.id }, f.label)),
);
formatSelect.addEventListener('change', () => {
  const value = formatSelect.value;
  if (isPromptFormat(value)) setFormat(value, true);
});

interface ToolbarButton {
  action: MarkdownAction | 'preview' | 'dictate';
  button: HTMLButtonElement;
}

const MARKDOWN_BUTTONS: { action: MarkdownAction; icon: string; title: string }[] = [
  { action: 'bold', icon: 'bold', title: `Bold (${MOD}+B)` },
  { action: 'italic', icon: 'italic', title: `Italic (${MOD}+I)` },
  { action: 'heading', icon: 'symbol-text', title: 'Heading' },
  { action: 'bulletList', icon: 'list-unordered', title: 'Bulleted list' },
  { action: 'numberedList', icon: 'list-ordered', title: 'Numbered list' },
  { action: 'code', icon: 'code', title: 'Code' },
  { action: 'link', icon: 'link', title: 'Link' },
  { action: 'quote', icon: 'quote', title: 'Quote' },
];

const toolbarButtons: ToolbarButton[] = MARKDOWN_BUTTONS.map((b) => {
  const button = iconButton(b.icon, b.title, () => {
    runAction(b.action);
  });
  button.dataset['action'] = b.action;
  return { action: b.action, button };
});
const previewButton = iconButton('open-preview', 'Preview', () => {
  setPreview(!previewOn);
});
previewButton.dataset['action'] = 'preview';
toolbarButtons.push({ action: 'preview', button: previewButton });
/** Dictation (#89, #128): the operating system's dictation types into the focused editor, at its cursor. */
const dictateButton = iconButton('mic', DICTATE_TITLE, () => {
  view.focus();
  post({ type: 'dictate' });
  scheduleReport();
});
dictateButton.dataset['action'] = 'dictate';
toolbarButtons.push({ action: 'dictate', button: dictateButton });

const markdownTools = h(
  'div',
  { class: 'markdown-tools', role: 'group', 'aria-label': 'Markdown' },
  ...toolbarButtons
    .filter((b) => b.action !== 'preview' && b.action !== 'dictate')
    .map((b) => b.button),
);
const toolbar = h(
  'div',
  { class: 'toolbar', role: 'toolbar', 'aria-label': 'Prompt editor' },
  formatSelect,
  markdownTools,
  h('span', { class: 'spacer' }),
  dictateButton,
  previewButton,
);

const editorHost = h('div', { class: 'editor' });
editorHost.append(view.dom);
const preview = h('div', {
  class: 'preview',
  hidden: true,
  tabindex: '0',
  'aria-label': 'Preview',
});

const reason = h('span', { class: 'reason muted' });
const cancelButton = h('button', { class: 'button secondary', 'data-action': 'cancel' }, 'Cancel');
cancelButton.title = 'Close without sending (the composer keeps its text)';
cancelButton.addEventListener('click', () => {
  post({ type: 'cancel' });
});
const sendButton = h(
  'button',
  { class: 'button primary send', 'data-action': 'send' },
  icon('send'),
  ' Send',
);
sendButton.addEventListener('click', () => {
  send();
});
/**
 * Improve (#134): rewrites the text with a transform prompt on a temporary session. Right-click shows Run With…
 * (`webview/context`), which asks for the harness and preset.
 */
const improveButton = h(
  'button',
  { class: 'button secondary improve', 'data-action': 'improve', hidden: true },
  // Badged wand (#140): Improve runs a Prompt Library prompt.
  promptIcon('sunbeam-prompt-wand'),
  ' Improve',
);
improveButton.addEventListener('click', () => {
  improve(false);
});
const progress = h('span', { class: 'improving', hidden: true });
const cancelImproveButton = h(
  'button',
  { class: 'button secondary', 'data-action': 'cancel-improve', hidden: true },
  'Cancel',
);
cancelImproveButton.title = 'Stop improving; the text stays as it is';
cancelImproveButton.addEventListener('click', () => {
  post({ type: 'cancelImprove' });
});
/** Sends the prompt into the running turn (#84); shown while a turn runs and the agent can steer. */
const steerButton = h(
  'button',
  { class: 'icon-button steer', 'data-action': 'steer', 'aria-label': 'Steer', hidden: true },
  // Icon only (#101), like the chat's Steer button.
  steeringWheelIcon(),
);
steerButton.addEventListener('click', () => {
  send(true);
});
const bottomBar = h(
  'footer',
  { class: 'bottom-bar' },
  reason,
  progress,
  h('span', { class: 'spacer' }),
  cancelImproveButton,
  improveButton,
  cancelButton,
  steerButton,
  sendButton,
);

document.body.append(toolbar, editorHost, preview, bottomBar);

// ---------------- behavior ----------------

/** Improve (#134): the host picks the prompt (and with `runWith` the harness) and runs it. */
function improve(runWith: boolean): void {
  const text = view.state.doc.toString();
  if (improving || !status.canImprove || !text.trim()) return;
  // Lock now (#139): keys typed before the host's improveState arrives aren't in `text` and would be replaced.
  setImproving(true, 'Improve…');
  post({ type: 'improve', text, ...(runWith ? { runWith: true } : {}) });
}

function setImproving(running: boolean, label: string | undefined): void {
  improving = running ? (label ?? 'Improving…') : '';
  view.dispatch({ effects: lock.reconfigure(lockFor(running)) });
  updateToolbar();
  progress.replaceChildren(...(running ? [icon('loading~spin'), ` ${improving}`] : []));
  progress.hidden = !running;
  cancelImproveButton.hidden = !running;
  renderStatus();
}

/** Send (queued while a turn runs) or, with `steer`, into the running turn (#84). */
function send(steer = false): void {
  const text = view.state.doc.toString();
  if (improving || !status.canSend || !text.trim()) return;
  if (steer && !status.canSteer) return;
  post({ type: 'send', text, ...(steer ? { steer: true } : {}) });
}

function setFormat(next: PromptFormatId, byUser: boolean): void {
  format = next;
  formatSelect.value = next;
  view.dispatch({ effects: language.reconfigure(languageFor(next)) });
  const md = next === 'markdown';
  markdownTools.hidden = !md;
  previewButton.hidden = !md;
  if (!md) setPreview(false);
  if (byUser) post({ type: 'setFormat', format: next });
  saveState();
  scheduleReport();
}

/**
 * The formatting and dictation buttons work only on the editor, not the preview; formatting also not while Improve
 * has the editor locked (#139). Preview itself stays enabled, so the preview can always be left.
 */
function updateToolbar(): void {
  for (const b of toolbarButtons) {
    if (b.action === 'preview') continue;
    b.button.disabled = previewOn || (b.action !== 'dictate' && improving !== '');
  }
}

function setPreview(on: boolean): void {
  previewOn = on && format === 'markdown';
  previewButton.setAttribute('aria-pressed', String(previewOn));
  previewButton.classList.toggle('pressed', previewOn);
  previewButton.title = previewOn ? 'Back to editing' : 'Preview';
  updateToolbar();
  editorHost.hidden = previewOn;
  preview.hidden = !previewOn;
  if (previewOn) {
    preview.replaceChildren(
      renderMarkdown(view.state.doc.toString(), (code) => {
        void navigator.clipboard.writeText(code).catch(() => undefined);
      }),
    );
    preview.focus();
  } else view.focus();
  scheduleReport();
}

function renderStatus(): void {
  sendButton.disabled = !status.canSend || improving !== '';
  improveButton.hidden = status.canImprove !== true || improving !== '';
  improveButton.title =
    'Improve the prompt with a temporary session (right-click: Run With… another harness)';
  improveButton.dataset['vscodeContext'] = JSON.stringify({
    webviewSection: 'improve',
    sessionId,
    preventDefaultContextMenuItems: true,
  });
  sendButton.title = status.canSend
    ? `Send to ${status.title} (${MOD}+Enter)`
    : (status.disabledReason ?? 'Cannot send');
  steerButton.hidden = status.canSteer !== true;
  steerButton.disabled = !status.canSend;
  steerButton.title = `Steer ${status.title}: send into the running turn now, without stopping it`;
  reason.textContent = status.disabledReason ?? '';
  reason.hidden = !status.disabledReason;
  scheduleReport();
}

let lastPostedText = '';
let lastPostedFormat: PromptFormatId | undefined;
let draftTimer: ReturnType<typeof setTimeout> | undefined;

function flushDraft(immediate = false): void {
  if (!sessionId) return;
  const text = view.state.doc.toString();
  if (text === lastPostedText && format === lastPostedFormat) {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    return;
  }
  if (immediate || format !== lastPostedFormat) {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    lastPostedText = text;
    lastPostedFormat = format;
    post({ type: 'draft', text, format });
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
window.addEventListener('blur', () => {
  flushDraft(true);
});

function saveState(): void {
  if (!sessionId) return;
  const state: PromptEditorState = { sessionId, text: view.state.doc.toString(), format };
  vscode.setState(state);
  flushDraft(false);
}

// Links in the preview are not followed (the CSP blocks navigation anyway).
preview.addEventListener('click', (e) => {
  if ((e.target as Element | null)?.closest('a')) e.preventDefault();
});

// ---------------- test mode ----------------

let reportTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleReport(): void {
  if (!testMode || reportTimer) return;
  reportTimer = setTimeout(() => {
    reportTimer = undefined;
    report();
  }, 20);
}

function report(): void {
  const main = view.state.selection.main;
  const editorBox = editorHost.getBoundingClientRect();
  const barBox = bottomBar.getBoundingClientRect();
  const rendered: RenderedPromptEditor = {
    text: view.state.doc.toString(),
    selection: { from: main.from, to: main.to },
    focused: document.activeElement === view.contentDOM,
    format,
    toolbar: toolbarButtons.map((b) => ({
      action: b.action,
      title: b.button.title,
      hidden:
        b.button.hidden === true ||
        (markdownTools.contains(b.button) && markdownTools.hidden === true),
      pressed: b.button.getAttribute('aria-pressed') === 'true',
      disabled: b.button.disabled,
    })),
    preview: previewOn,
    previewText: previewOn ? preview.textContent : '',
    editorStyled: getComputedStyle(view.dom).display === 'flex',
    highlighted: view.contentDOM.querySelector('[class*="md-"]') !== null,
    send: { disabled: sendButton.disabled, title: sendButton.title },
    improve: {
      hidden: improveButton.hidden === true,
      disabled: improveButton.disabled,
      title: improveButton.title,
      context: improveButton.dataset['vscodeContext'] ?? '',
      icon: improveButton.querySelector('[data-icon]')?.getAttribute('data-icon') ?? '',
    },
    improving,
    readOnly: view.state.readOnly,
    steer: steerButton.hidden
      ? undefined
      : {
          disabled: steerButton.disabled,
          title: steerButton.title,
          icon: steerButton.querySelector('svg[data-icon]')?.getAttribute('data-icon') ?? '',
          leftOfSend: steerButton.nextElementSibling === sendButton,
        },
    reason: reason.textContent,
    bottomBarAtBottom:
      Math.abs(barBox.bottom - window.innerHeight) <= 1 &&
      (previewOn || editorBox.bottom <= barBox.top + 1),
    untitledButtons: untitledButtons(document),
  };
  post({ type: 'rendered', ...rendered });
}

// ---------------- messages ----------------

function loadText(text: string): void {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: EditorSelection.cursor(text.length),
  });
}

window.addEventListener('message', (event: MessageEvent<PromptHostMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'init': {
      testMode = msg.testMode;
      sessionId = msg.sessionId;
      // After a reload the webview's own state is newer than what the host had.
      const saved = vscode.getState() as Partial<PromptEditorState> | undefined;
      const restored = saved?.sessionId === msg.sessionId ? saved : undefined;
      loadText(typeof restored?.text === 'string' ? restored.text : msg.text);
      setFormat(isPromptFormat(restored?.format) ? restored.format : msg.format, false);
      status = msg.status;
      renderStatus();
      view.focus();
      return;
    }
    case 'status':
      status = msg.status;
      renderStatus();
      return;
    case 'improveRequest':
      improve(msg.runWith);
      return;
    case 'improveState':
      setImproving(msg.running, msg.label);
      return;
    case 'replaceText':
      // One transaction: a single Undo brings the old text back.
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: msg.text },
        selection: EditorSelection.cursor(msg.text.length),
        userEvent: 'input.improve',
      });
      view.focus();
      return;
    case 'testClick':
      if (!testMode) return;
      document.querySelector<HTMLElement>(msg.selector)?.click();
      post({ type: 'testAck', seq: msg.seq });
      scheduleReport();
      return;
    case 'testSetText':
      if (!testMode) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: msg.text },
        selection: EditorSelection.single(msg.from, msg.to),
      });
      post({ type: 'testAck', seq: msg.seq });
      scheduleReport();
      return;
    case 'testFormat':
      if (!testMode) return;
      formatSelect.value = msg.format;
      formatSelect.dispatchEvent(new Event('change'));
      post({ type: 'testAck', seq: msg.seq });
      return;
    case 'testKey': {
      if (!testMode) return;
      view.focus();
      const init: KeyboardEventInit = {
        key: msg.key,
        bubbles: true,
        cancelable: true,
        ...(IS_MAC ? { metaKey: msg.mod } : { ctrlKey: msg.mod }),
      };
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', init));
      post({ type: 'testAck', seq: msg.seq });
      scheduleReport();
      return;
    }
  }
});

post({ type: 'ready' });
