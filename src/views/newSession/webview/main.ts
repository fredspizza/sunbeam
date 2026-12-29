/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * New Session form (#32): all options on one page. Renders the host's `FormView` and reports every change;
 * the host owns the values, derives the dependent choices and validates. Runs in the browser sandbox.
 */
import '@vscode/codicons/dist/codicon.css';
import './form.css';
import { h, icon } from '../../../chat/webview/dom';
import { mcpPicker } from '../../../chat/webview/mcpServerPicker';
import {
  type Choice,
  type FieldName,
  type FieldView,
  type FormMessage,
  type FormView,
  type HostMessage,
  type RenderedField,
  type RenderedSetting,
  type SettingField,
} from './protocol';

interface VsCodeApi {
  postMessage(message: FormMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: FormMessage) => {
  vscode.postMessage(message);
};

type Control = HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement;

interface FieldUi {
  row: HTMLElement;
  /** Text and select fields; radio groups use `radios`. */
  control?: Control | undefined;
  radios?: HTMLElement | undefined;
  datalist?: HTMLDataListElement | undefined;
  hint: HTMLElement;
  error: HTMLElement;
  /** Choices last rendered, to rebuild options only when they change. */
  choices: string;
}

const LABELS: Record<FieldName, string> = {
  harness: 'Harness',
  preset: 'Start options',
  remoteControl: 'Remote Control',
  folder: 'Folder',
  isolation: 'Isolation',
  branch: 'New branch',
  source: 'From',
  location: 'Location',
  title: 'Title',
  prompt: 'Initial prompt',
};

/** Worktree fields are indented under Isolation. */
const NESTED = new Set<FieldName>(['branch', 'source', 'location']);

const title = h('h1', { class: 'title' });
const replaces = h('div', { class: 'notice', hidden: true });
const form = h('form', { class: 'form', novalidate: true });
const formError = h('div', { class: 'form-error', role: 'alert', hidden: true });
const cancel = h('button', { type: 'button', class: 'button secondary' }, 'Cancel');
const create = h('button', { type: 'submit', class: 'button primary' }, 'Create');
// #222: saves the harness settings (and Remote Control) as a start option.
const saveStartOption = h(
  'button',
  { type: 'button', class: 'button secondary save-start-option' },
  icon('save'),
  ' Save as Start Option…',
);
saveStartOption.addEventListener('click', () => {
  post({ type: 'saveStartOption' });
});
const browse = h(
  'button',
  { type: 'button', class: 'button secondary', title: 'Browse for a folder' },
  icon('folder-opened'),
  ' Browse…',
);

// #160: next to the Harness selector.
const manageHarnesses = h(
  'button',
  {
    type: 'button',
    class: 'icon-button',
    title: 'Manage Harnesses: add agents from the ACP Registry, edit or disable harnesses',
    'aria-label': 'Manage Harnesses',
  },
  icon('gear'),
);
manageHarnesses.addEventListener('click', () => {
  post({ type: 'manageHarnesses' });
});

let view: FormView | undefined;
const fields = new Map<FieldName, FieldUi>();

function emit(field: FieldName, value: string): void {
  post({ type: 'change', field, value });
}

/** Text inputs report on change (blur / Enter) and, debounced, while typing so errors show early. */
function watchText(field: FieldName, el: HTMLInputElement | HTMLTextAreaElement): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  el.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      emit(field, el.value);
    }, 400);
  });
  el.addEventListener('change', () => {
    clearTimeout(timer);
    emit(field, el.value);
  });
}

function fieldRow(field: FieldName): FieldUi {
  const id = `field-${field}`;
  const hint = h('div', { class: 'hint muted', id: `${id}-hint` });
  const error = h('div', { class: 'error', id: `${id}-error`, role: 'alert' });
  const label = h('label', { class: 'label', for: id }, LABELS[field]);
  const described = `${id}-hint ${id}-error`;
  let control: Control | undefined;
  let radios: HTMLElement | undefined;
  let datalist: HTMLDataListElement | undefined;
  const input = h('div', { class: 'input' });
  switch (field) {
    case 'harness':
    case 'preset':
    case 'source': {
      const select = h('select', { id, 'aria-describedby': described });
      select.addEventListener('change', () => {
        emit(field, select.value);
      });
      control = select;
      input.append(
        field === 'harness' ? h('div', { class: 'with-button' }, select, manageHarnesses) : select,
      );
      break;
    }
    case 'isolation':
      radios = h('div', { class: 'radios', role: 'radiogroup', 'aria-labelledby': `${id}-label` });
      label.id = `${id}-label`;
      label.removeAttribute('for');
      input.append(radios);
      break;
    case 'folder': {
      datalist = h('datalist', { id: `${id}-list` });
      const text = h('input', {
        id,
        type: 'text',
        list: `${id}-list`,
        spellcheck: 'false',
        'aria-describedby': described,
      });
      watchText(field, text);
      control = text;
      browse.addEventListener('click', () => {
        post({ type: 'browse' });
      });
      input.append(h('div', { class: 'with-button' }, text, browse), datalist);
      break;
    }
    case 'branch':
    case 'location':
    case 'title': {
      const text = h('input', {
        id,
        type: 'text',
        spellcheck: field === 'title' ? 'true' : 'false',
        'aria-describedby': described,
      });
      watchText(field, text);
      control = text;
      input.append(text);
      break;
    }
    case 'remoteControl': {
      // #222: a checkbox; the host gets `true` / `false`.
      const box = h('input', { id, type: 'checkbox', 'aria-describedby': described });
      box.addEventListener('change', () => {
        emit(field, box.checked ? 'true' : 'false');
      });
      control = box;
      label.removeAttribute('for');
      input.append(h('label', { class: 'checkbox' }, box, ' Start Remote Control'));
      break;
    }
    case 'prompt': {
      const area = h('textarea', {
        id,
        rows: '5',
        placeholder: 'What should the agent do?',
        'aria-describedby': described,
      });
      watchText(field, area);
      control = area;
      input.append(area);
      break;
    }
  }
  input.append(hint, error);
  const row = h('div', { class: `row${NESTED.has(field) ? ' nested' : ''}` }, label, input);
  return { row, control, radios, datalist, hint, error, choices: '' };
}

for (const field of Object.keys(LABELS) as FieldName[]) {
  const ui = fieldRow(field);
  fields.set(field, ui);
  form.append(ui.row);
}

// #212: the harness's settings (Model, Effort, Mode, …) under the preset.
const settingsBox = h('div', { class: 'settings' });
const settingsNoteText = h('span');
const retryProbe = h(
  'button',
  { type: 'button', class: 'button secondary small' },
  icon('refresh'),
  ' Retry',
);
retryProbe.addEventListener('click', () => {
  post({ type: 'retryProbe' });
});
const settingsNote = h(
  'div',
  { class: 'row' },
  h('span', { class: 'label' }),
  h('div', { class: 'input hint muted settings-note' }, settingsNoteText, ' ', retryProbe),
);
settingsNote.hidden = true;
const remoteControlRow = fields.get('remoteControl')?.row;
fields
  .get('preset')
  ?.row.after(settingsBox, settingsNote, ...(remoteControlRow ? [remoteControlRow] : []));
// #159: the MCP servers, after the preset's other values.
const mcpOverride = h('div', { class: 'hint muted mcp-override', hidden: true });
const mcp = mcpPicker({
  name: 'new-session',
  choices: [],
  value: null,
  resetTo: () => view?.mcp.presetValue ?? null,
  resetTitle: 'Go back to the MCP servers of the chosen start options',
  manage: () => {
    post({ type: 'manageMcpServers' });
  },
  onChange: (value) => {
    post({ type: 'mcp', value });
  },
});
const mcpRow = h(
  'div',
  { class: 'row' },
  h('span', { class: 'label' }, 'MCP servers'),
  h('div', { class: 'input' }, mcp.root, mcpOverride),
);
(remoteControlRow ?? settingsNote).after(mcpRow);

/** The settings last built (ids, labels, choices), to rebuild the rows only when they change. */
let settingsKey = '';
const settingSelects = new Map<string, HTMLSelectElement>();
const settingHints = new Map<string, HTMLElement>();

function settingRow(s: SettingField): HTMLElement {
  const id = `setting-${s.configId}`;
  const hint = h('div', { class: 'hint muted', id: `${id}-hint` });
  const select = h('select', { id, 'aria-describedby': `${id}-hint` });
  select.replaceChildren(
    ...s.choices.map((c) =>
      h('option', { value: c.value }, c.description ? `${c.label} — ${c.description}` : c.label),
    ),
  );
  select.addEventListener('change', () => {
    post({ type: 'setting', configId: s.configId, value: select.value });
  });
  settingSelects.set(s.configId, select);
  settingHints.set(s.configId, hint);
  return h(
    'div',
    { class: 'row' },
    h('label', { class: 'label', for: id }, s.label),
    h('div', { class: 'input' }, select, hint),
  );
}

function renderSettings(v: FormView): void {
  const key = JSON.stringify(v.settings.map((s) => [s.configId, s.label, s.choices]));
  if (key !== settingsKey) {
    settingsKey = key;
    settingSelects.clear();
    settingHints.clear();
    settingsBox.replaceChildren(...v.settings.map(settingRow));
  }
  for (const s of v.settings) {
    const select = settingSelects.get(s.configId);
    if (select) {
      if (select.value !== s.value) select.value = s.value;
      select.disabled = v.busy;
    }
    const hint = settingHints.get(s.configId);
    if (hint) {
      hint.textContent = s.hint ?? '';
      hint.hidden = !s.hint;
    }
  }
  settingsNote.hidden = !v.settingsNote;
  settingsNoteText.textContent = v.settingsNote?.text ?? '';
  retryProbe.hidden = !v.settingsNote?.retry;
  retryProbe.disabled = v.busy;
}

form.append(formError, h('div', { class: 'buttons' }, saveStartOption, cancel, create));
form.addEventListener('submit', (e) => {
  e.preventDefault();
  // Text fields report on change; send the latest values first so Create sees them.
  for (const [field, ui] of fields) {
    if (
      ui.control &&
      !(ui.control instanceof HTMLSelectElement) &&
      !isCheckbox(ui.control) &&
      !ui.row.hidden
    )
      emit(field, ui.control.value);
  }
  post({ type: 'create' });
});
cancel.addEventListener('click', () => {
  post({ type: 'cancel' });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') post({ type: 'cancel' });
  // Cmd/Ctrl+Enter creates from anywhere, including the prompt.
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) form.requestSubmit();
});

document.body.append(h('main', { class: 'page' }, title, replaces, form));

function isCheckbox(el: Control | undefined): el is HTMLInputElement {
  return el instanceof HTMLInputElement && el.type === 'checkbox';
}

function renderChoices(ui: FieldUi, field: FieldName, f: FieldView): void {
  const list: Choice[] = f.choices ?? [];
  const key = JSON.stringify(list);
  if (key === ui.choices) return;
  ui.choices = key;
  if (ui.control instanceof HTMLSelectElement) {
    ui.control.replaceChildren(
      ...list.map((c) =>
        h('option', { value: c.value }, c.description ? `${c.label} — ${c.description}` : c.label),
      ),
    );
  } else if (ui.datalist) {
    ui.datalist.replaceChildren(
      ...list.map((c) => h('option', { value: c.value, label: c.label })),
    );
  } else if (ui.radios) {
    ui.radios.replaceChildren(
      ...list.map((c) => {
        const radio = h('input', { type: 'radio', name: field, value: c.value });
        radio.addEventListener('change', () => {
          if (radio.checked) emit(field, c.value);
        });
        return h(
          'label',
          { class: 'radio' },
          radio,
          ` ${c.label}`,
          c.description ? h('span', { class: 'muted' }, ` — ${c.description}`) : null,
        );
      }),
    );
  }
}

function render(v: FormView): void {
  view = v;
  document.title = v.title;
  title.textContent = v.title;
  replaces.hidden = !v.replaces;
  replaces.replaceChildren(
    ...(v.replaces
      ? [
          icon('archive'),
          ` Creating it archives "${v.replaces}". The new session takes its place (group, name).`,
        ]
      : []),
  );
  for (const [field, ui] of fields) {
    const f = v.fields[field];
    ui.row.hidden = !f.visible;
    renderChoices(ui, field, f);
    // Never overwrite what the user is typing. A select always shows the host's value: rebuilding its options
    // may select another one without a change event, even while it has focus (#160 review).
    const typing =
      !(ui.control instanceof HTMLSelectElement) && document.activeElement === ui.control;
    if (isCheckbox(ui.control)) ui.control.checked = f.value === 'true';
    else if (ui.control && !typing && ui.control.value !== f.value) ui.control.value = f.value;
    if (ui.radios)
      for (const radio of ui.radios.querySelectorAll('input'))
        radio.checked = radio.value === f.value;
    ui.hint.textContent = f.hint ?? '';
    ui.hint.hidden = !f.hint;
    ui.error.textContent = f.error ?? '';
    ui.error.hidden = !f.error;
    ui.control?.toggleAttribute('aria-invalid', !!f.error);
    for (const el of ui.row.querySelectorAll('input, select, textarea, button'))
      (el as HTMLInputElement).disabled = v.busy;
  }
  renderSettings(v);
  mcp.set(v.mcp.value, v.mcp.choices);
  mcp.setDisabled(v.busy);
  mcpOverride.hidden = !v.mcp.overridden;
  mcpOverride.textContent = v.mcp.overridden
    ? 'Changed for this session only; the start options are not changed.'
    : '';
  formError.textContent = v.formError ?? '';
  formError.hidden = !v.formError;
  create.disabled = v.busy;
  create.textContent = v.busy ? 'Creating…' : 'Create';
  browse.disabled = v.busy;
  manageHarnesses.disabled = v.busy;
  saveStartOption.disabled = v.busy || !v.saveStartOption.enabled;
  saveStartOption.title = v.saveStartOption.enabled
    ? 'Save the settings above as a start option of this harness'
    : (v.saveStartOption.reason ?? '');
  reportRendered();
}

/** Test mode: tell the host what is on screen. */
function reportRendered(): void {
  if (!view?.testMode) return;
  const out = {} as Record<FieldName, RenderedField>;
  for (const [field, ui] of fields) {
    const checked = ui.radios?.querySelector<HTMLInputElement>('input:checked');
    out[field] = {
      visible: !ui.row.hidden,
      value: isCheckbox(ui.control)
        ? String(ui.control.checked)
        : (ui.control?.value ?? checked?.value ?? ''),
      error: ui.error.hidden ? '' : ui.error.textContent,
      choices: (JSON.parse(ui.choices || '[]') as Choice[]).map((c) => c.value),
    };
  }
  const settings: RenderedSetting[] = view.settings.map((s) => {
    const select = settingSelects.get(s.configId);
    return {
      configId: s.configId,
      label: s.label,
      value: select?.value ?? '',
      choices: select ? [...select.options].map((o) => o.value) : [],
    };
  });
  post({
    type: 'rendered',
    fields: out,
    settings,
    settingsNote: settingsNote.hidden ? '' : settingsNoteText.textContent,
    replaces: replaces.hidden ? '' : replaces.textContent,
    busy: create.disabled,
    canSaveStartOption: !saveStartOption.disabled,
    formError: formError.hidden ? '' : formError.textContent,
    mcp: mcp.read(),
    mcpOverridden: !mcpOverride.hidden,
  });
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'view':
      render(msg.view);
      return;
    case 'testSet': {
      if (!view?.testMode) return;
      const ui = fields.get(msg.field);
      const radio = ui?.radios?.querySelector<HTMLInputElement>(
        `input[value="${CSS.escape(msg.value)}"]`,
      );
      if (radio) {
        radio.checked = true;
        radio.dispatchEvent(new Event('change'));
      } else if (isCheckbox(ui?.control)) {
        ui.control.checked = msg.value === 'true';
        ui.control.dispatchEvent(new Event('change'));
      } else if (ui?.control) {
        ui.control.value = msg.value;
        ui.control.dispatchEvent(new Event('change'));
      }
      return;
    }
    case 'testSetting': {
      if (!view?.testMode) return;
      const select = settingSelects.get(msg.configId);
      if (!select) return;
      select.value = msg.value;
      select.dispatchEvent(new Event('change'));
      return;
    }
    case 'testClick':
      if (!view?.testMode) return;
      if (msg.action === 'create') form.requestSubmit();
      else ({ cancel, browse, manageHarnesses, retryProbe, saveStartOption })[msg.action].click();
      return;
    case 'testMcp':
      if (view?.testMode) mcp.choose(msg.value);
      return;
    case 'testMcpReset':
      if (view?.testMode) mcp.reset();
      return;
  }
});

post({ type: 'ready' });
