/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Prompt Library editor panel (#131): a form for one prompt — name, description, and a Markdown editor
 * (CodeMirror) per body: Default and one tab per harness override. Runs in the browser sandbox; the host
 * validates and saves.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import './promptEditor.css';
import './promptLibraryEditor.css';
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
import { EditorState, Prec } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  keymap,
  placeholder as placeholderText,
} from '@codemirror/view';
import { tagHighlighter, tags } from '@lezer/highlight';
import { h, icon, untitledButtons } from './dom';
import {
  type LibraryEditorHostMessage,
  type LibraryEditorInit,
  type LibraryEditorWebviewMessage,
  type RenderedLibraryEditor,
} from './promptLibraryProtocol';

interface VsCodeApi {
  postMessage(message: LibraryEditorWebviewMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: LibraryEditorWebviewMessage) => {
  vscode.postMessage(message);
};

const DEFAULT_TAB = 'default';
let init: LibraryEditorInit | undefined;
let testMode = false;
/** Tab id (`default` or a harness id) → its editor state (text, selection, undo history). */
const states = new Map<string, EditorState>();
const tabOrder: string[] = [];
let activeTab = DEFAULT_TAB;
let error = '';

// ---------------- editor ----------------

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

function newState(text: string, tab: string): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            save();
            return true;
          },
          preventDefault: true,
        },
        { key: 'Mod-z', run: undo, preventDefault: true },
        { key: 'Mod-Shift-z', run: redo, preventDefault: true },
        { key: 'Mod-y', run: redo, preventDefault: true },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      markdownLanguage,
      syntaxHighlighting(markdownClasses),
      Prec.high(
        keymap.of([
          { key: 'Enter', run: insertNewlineContinueMarkup },
          { key: 'Backspace', run: deleteMarkupBackward },
        ]),
      ),
      placeholderText(
        tab === DEFAULT_TAB
          ? 'The prompt (Markdown). {{findings}} asks for review findings.'
          : 'The prompt for these sessions; leave it empty to use the default.',
      ),
      EditorView.cspNonce.of(document.currentScript?.nonce ?? ''),
      theme,
      EditorView.updateListener.of((u) => {
        if (u.docChanged || u.selectionSet) scheduleReport();
      }),
    ],
  });
}

const view = new EditorView({ state: newState('', DEFAULT_TAB) });

// ---------------- layout ----------------

function field(label: string, id: string, placeholder: string): HTMLInputElement {
  return h('input', {
    class: 'field-input',
    id,
    type: 'text',
    placeholder,
    'aria-label': label,
  });
}

const heading = h('div', { class: 'form-heading' });
const sourceLine = h('div', { class: 'muted source' });
const nameInput = field('Name', 'prompt-name', 'Name (required)');
const descriptionInput = field(
  'Description',
  'prompt-description',
  'Description (optional; the list shows the start of the prompt without one)',
);
const targetSelect = h('select', {
  class: 'format',
  title: 'Where to save the prompt',
  'aria-label': 'Save to',
  'data-action': 'target',
});
const targetRow = h(
  'label',
  { class: 'form-row' },
  h('span', { class: 'form-label' }, 'Save to'),
  targetSelect,
);
const tabsRow = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Prompt bodies' });
const addOverride = h('select', {
  class: 'format',
  title: 'Add a prompt for one kind of session',
  'aria-label': 'Add override',
  'data-action': 'add-override',
});
const variablesList = h('div', { class: 'variables' });
const variables = h(
  'details',
  { class: 'variables-help' },
  h('summary', {}, 'Variables'),
  variablesList,
);
const editorHost = h('div', { class: 'editor' });
editorHost.append(view.dom);
const errorLine = h('div', { class: 'error-line', role: 'alert' });
const resetButton = h(
  'button',
  {
    class: 'button secondary',
    title: "Discard your changes and use Sunbeam's default text",
    'data-action': 'reset',
  },
  'Reset to Default',
);
const cancelButton = h(
  'button',
  { class: 'button secondary', title: 'Close without saving', 'data-action': 'cancel' },
  'Cancel',
);
const saveButton = h(
  'button',
  { class: 'button primary', title: 'Save the prompt (Cmd/Ctrl+S)', 'data-action': 'save' },
  'Save',
);

document.body.append(
  h(
    'div',
    { class: 'form' },
    h('div', { class: 'form-head' }, heading, sourceLine),
    h('label', { class: 'form-row' }, h('span', { class: 'form-label' }, 'Name'), nameInput),
    h(
      'label',
      { class: 'form-row' },
      h('span', { class: 'form-label' }, 'Description'),
      descriptionInput,
    ),
    targetRow,
    h('div', { class: 'toolbar tab-bar' }, tabsRow, h('span', { class: 'spacer' }), addOverride),
  ),
  editorHost,
  h('div', { class: 'below-editor' }, variables, errorLine),
  h(
    'div',
    { class: 'bottom-bar' },
    resetButton,
    h('span', { class: 'spacer' }),
    cancelButton,
    saveButton,
  ),
);

function harnessName(id: string): string {
  return init?.harnesses.find((x) => x.id === id)?.name ?? id;
}

function textOf(tab: string): string {
  return (tab === activeTab ? view.state : states.get(tab))?.doc.toString() ?? '';
}

function selectTab(tab: string): void {
  if (!tabOrder.includes(tab)) return;
  states.set(activeTab, view.state);
  activeTab = tab;
  view.setState(states.get(tab) ?? newState('', tab));
  renderTabs();
  view.focus();
}

function removeOverride(tab: string): void {
  if (tab === DEFAULT_TAB) return;
  states.delete(tab);
  tabOrder.splice(tabOrder.indexOf(tab), 1);
  if (activeTab === tab) {
    activeTab = DEFAULT_TAB;
    view.setState(states.get(DEFAULT_TAB) ?? newState('', DEFAULT_TAB));
  }
  renderTabs();
}

function addOverrideTab(harnessId: string): void {
  if (!harnessId || tabOrder.includes(harnessId)) return;
  states.set(activeTab, view.state);
  tabOrder.push(harnessId);
  states.set(harnessId, newState('', harnessId));
  selectTab(harnessId);
}

function renderTabs(): void {
  tabsRow.replaceChildren(
    ...tabOrder.map((tab) => {
      const label = tab === DEFAULT_TAB ? 'Default' : harnessName(tab);
      const selected = tab === activeTab;
      const button = h(
        'button',
        {
          class: `tab${selected ? ' selected' : ''}`,
          role: 'tab',
          'aria-selected': selected ? 'true' : 'false',
          title:
            tab === DEFAULT_TAB
              ? 'Used for every session without its own prompt'
              : `Used for ${label} sessions`,
          'data-tab': tab,
        },
        label,
      );
      button.addEventListener('click', () => {
        selectTab(tab);
      });
      if (tab === DEFAULT_TAB) return button;
      const remove = h(
        'button',
        {
          class: 'icon-button tab-remove',
          title: `Remove the ${label} prompt`,
          'aria-label': `Remove the ${label} prompt`,
          'data-remove': tab,
        },
        icon('close'),
      );
      remove.addEventListener('click', () => {
        removeOverride(tab);
      });
      return h('span', { class: 'tab-wrap' }, button, remove);
    }),
  );
  const free = (init?.harnesses ?? []).filter((x) => !tabOrder.includes(x.id));
  addOverride.replaceChildren(
    h('option', { value: '' }, 'Add override for…'),
    ...free.map((x) => h('option', { value: x.id }, x.name)),
  );
  addOverride.value = '';
  addOverride.disabled = free.length === 0;
  scheduleReport();
}
addOverride.addEventListener('change', () => {
  addOverrideTab(addOverride.value);
});

function renderVariables(): void {
  variablesList.replaceChildren(
    ...(init?.variables ?? []).map((v) => {
      const b = h(
        'button',
        { class: 'variable mono', title: `Insert: ${v.description}`, 'data-variable': v.name },
        `{{${v.name}}}`,
      );
      b.addEventListener('click', () => {
        const range = view.state.selection.main;
        const text = `{{${v.name}}}`;
        view.dispatch({
          changes: { from: range.from, to: range.to, insert: text },
          selection: { anchor: range.from + text.length },
        });
        view.focus();
      });
      return h('div', { class: 'variable-row' }, b, h('span', { class: 'muted' }, v.description));
    }),
  );
}

function setError(message: string): void {
  error = message;
  errorLine.textContent = message;
  errorLine.hidden = !message;
  scheduleReport();
}

function show(next: LibraryEditorInit): void {
  init = next;
  heading.textContent = next.id ? `Edit Prompt: ${next.fields.name}` : 'New Prompt';
  sourceLine.textContent = [
    next.source,
    next.required ? 'required: Sunbeam uses it, so it can be edited but not deleted' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  nameInput.value = next.fields.name;
  descriptionInput.value = next.fields.description;
  targetSelect.replaceChildren(
    ...next.targets.map((t) => h('option', { value: t.value }, t.label)),
  );
  targetRow.hidden = next.targets.length < 2;
  states.clear();
  tabOrder.length = 0;
  tabOrder.push(DEFAULT_TAB);
  states.set(DEFAULT_TAB, newState(next.fields.body, DEFAULT_TAB));
  for (const [harness, text] of Object.entries(next.fields.overrides)) {
    tabOrder.push(harness);
    states.set(harness, newState(text, harness));
  }
  activeTab = DEFAULT_TAB;
  view.setState(states.get(DEFAULT_TAB) ?? newState('', DEFAULT_TAB));
  resetButton.hidden = !next.builtin;
  resetButton.disabled = !next.edited;
  renderTabs();
  renderVariables();
  setError('');
  (next.id ? view : nameInput).focus();
}

function save(): void {
  if (!init) return;
  // #133 review: a Save the host declines (a refused confirmation) must not leave an earlier error showing.
  setError('');
  const overrides: Record<string, string> = {};
  for (const tab of tabOrder) if (tab !== DEFAULT_TAB) overrides[tab] = textOf(tab);
  const target = targetSelect.value;
  post({
    type: 'save',
    fields: {
      name: nameInput.value,
      description: descriptionInput.value,
      body: textOf(DEFAULT_TAB),
      overrides,
    },
    ...(target === 'user' || target === 'workspace' ? { target } : {}),
  });
}

saveButton.addEventListener('click', save);
cancelButton.addEventListener('click', () => {
  post({ type: 'cancel' });
});
resetButton.addEventListener('click', () => {
  post({ type: 'reset' });
});
for (const input of [nameInput, descriptionInput]) {
  input.addEventListener('input', scheduleReport);
  input.addEventListener('keydown', (e) => {
    // #133: the Enter that confirms an input method's composition is not a Save.
    if (e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      save();
    }
  });
}

// ---------------- test reports ----------------

let reportTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleReport(): void {
  if (!testMode) return;
  if (reportTimer) clearTimeout(reportTimer);
  reportTimer = setTimeout(report, 30);
}

function report(): void {
  if (!testMode) return;
  const rendered: RenderedLibraryEditor = {
    name: nameInput.value,
    description: descriptionInput.value,
    tabs: tabOrder.map((t) => (t === DEFAULT_TAB ? 'Default' : harnessName(t))),
    activeTab: activeTab === DEFAULT_TAB ? 'Default' : harnessName(activeTab),
    body: view.state.doc.toString(),
    error,
    reset: resetButton.hidden ? undefined : { disabled: resetButton.disabled },
    targetShown: !targetRow.hidden,
    untitledButtons: untitledButtons(document.body),
  };
  post({ type: 'rendered', ...rendered });
}

function handleTest(msg: Extract<LibraryEditorHostMessage, { seq: number }>): void {
  switch (msg.type) {
    case 'testClick':
      document.querySelector<HTMLElement>(msg.selector)?.click();
      break;
    case 'testField': {
      const input = msg.field === 'name' ? nameInput : descriptionInput;
      input.value = msg.value;
      break;
    }
    case 'testKey': {
      const input = msg.field === 'name' ? nameInput : descriptionInput;
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: msg.key,
          isComposing: msg.isComposing,
          cancelable: true,
        }),
      );
      break;
    }
    case 'testBody':
      selectTab(msg.tab);
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: msg.text } });
      break;
    case 'testAddOverride':
      addOverrideTab(msg.harnessId);
      break;
  }
  post({ type: 'testAck', seq: msg.seq });
  scheduleReport();
}

window.addEventListener('message', (e: MessageEvent<LibraryEditorHostMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'init':
      testMode = msg.testMode;
      show(msg.init);
      return;
    case 'error':
      setError(msg.message);
      return;
    case 'testClick':
    case 'testField':
    case 'testKey':
    case 'testBody':
    case 'testAddOverride':
      handleTest(msg);
      return;
  }
});

post({ type: 'ready' });
