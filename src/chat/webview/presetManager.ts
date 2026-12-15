/**
 * Manage Presets panel (#237): every harness's start presets, grouped by model, with an edit form, Delete, and the
 * default / harness default / review designations. Runs in the browser sandbox; the host validates every change and
 * writes user settings.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import './harnessManager.css';
import './presetManager.css';
import { type SettingField } from '../../views/newSession/webview/protocol';
import { h, icon, untitledButtons } from './dom';
import {
  type PresetForm,
  type PresetHarness,
  type PresetRefMessage,
  type PresetRow,
  type PresetsHostMessage,
  type PresetsState,
  type PresetsWebviewMessage,
  type RenderedPresets,
} from './presetManagerProtocol';

interface VsCodeApi {
  postMessage(message: PresetsWebviewMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: PresetsWebviewMessage) => {
  vscode.postMessage(message);
};

/** The form key of a new preset (no preset id contains "+"). */
const NEW = '+new';

let state: PresetsState | undefined;
let testMode = false;
let error = '';

function button(
  label: string,
  title: string,
  action: string,
  onClick: () => void,
  kind: 'primary' | 'secondary' = 'secondary',
): HTMLButtonElement {
  const b = h('button', { class: `button ${kind}`, title, 'data-action': action }, label);
  b.addEventListener('click', onClick);
  return b;
}

function iconButton(
  codicon: string,
  title: string,
  action: string,
  onClick: () => void,
  pressed?: boolean,
): HTMLButtonElement {
  const b = h(
    'button',
    {
      class: `icon-button${pressed ? ' pressed' : ''}`,
      title,
      'aria-label': title,
      'data-action': action,
      ...(pressed !== undefined ? { 'aria-pressed': String(pressed) } : {}),
    },
    icon(codicon),
  );
  b.addEventListener('click', onClick);
  return b;
}

function formRow(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h(
    'div',
    { class: 'form-row' },
    h('span', { class: 'form-label' }, label),
    h(
      'span',
      { class: 'form-control' },
      control,
      hint ? h('span', { class: 'muted hint' }, hint) : null,
    ),
  );
}

function input(name: string, value: string, placeholder = ''): HTMLInputElement {
  const el = h('input', {
    class: 'field-input',
    type: 'text',
    name,
    placeholder,
    'aria-label': name,
  });
  el.value = value;
  return el;
}

function checkbox(name: string, label: string, checked: boolean): HTMLLabelElement {
  const box = h('input', { type: 'checkbox', name, 'aria-label': label });
  box.checked = checked;
  return h('label', { class: 'check' }, box, ` ${label}`);
}

// ---------------- the edit form ----------------

/** The open form: kept across state updates, so typing is never lost to a re-render. */
interface OpenForm {
  key: string;
  harness: string;
  /** Undefined: a new preset. */
  preset: string | undefined;
  root: HTMLElement;
  settings: HTMLElement;
  errorLine: HTMLElement;
  save: HTMLButtonElement;
  /** Settings the user picked (config id → value). */
  edited: Record<string, string>;
  /** The fields shown, by config id → value; null while the harness has no probe result. */
  fields: Record<string, string> | null;
  request: number;
}
let openForm: OpenForm | undefined;
let requests = 0;

const formKey = (harness: string, preset: string | undefined) => `${harness}/${preset ?? NEW}`;

/**
 * One startup command. A textarea, so multi-line prompts keep their line breaks. A Remote Control command is shown
 * in its place but locked: the Remote Control checkbox decides about it.
 */
function commandRow(
  text: string,
  rerun: boolean,
  list: HTMLElement,
  remoteControl = false,
): HTMLElement {
  const el = h('div', {
    class: `env-row command-row${remoteControl ? ' remote-control' : ''}`,
    ...(remoteControl ? { 'data-remote-control': '' } : {}),
  });
  const field = h('textarea', {
    class: 'field-input mono command-text',
    name: 'command',
    rows: String(Math.min(6, Math.max(1, text.split('\n').length))),
    placeholder: '/command or prompt',
    'aria-label': 'command',
    spellcheck: 'false',
  });
  field.value = text;
  const again = checkbox('rerun', 'Again on reconnect', rerun);
  if (remoteControl) {
    field.readOnly = true;
    field.title = 'Remote Control: use the Remote Control checkbox';
    const box = again.querySelector('input');
    if (box) box.disabled = true;
    el.append(field, again);
  } else
    el.append(
      field,
      again,
      iconButton('close', 'Remove this command', 'remove-command', () => {
        el.remove();
        scheduleReport();
      }),
    );
  list.append(el);
  return el;
}

function renderFields(form: OpenForm, fields: SettingField[]): void {
  form.fields = {};
  const rows = fields.map((f) => {
    const select = h('select', {
      class: 'field-input',
      name: `setting-${f.configId}`,
      'aria-label': f.label,
    });
    for (const c of f.choices)
      select.append(
        h(
          'option',
          { value: c.value, ...(c.description ? { title: c.description } : {}) },
          c.label,
        ),
      );
    select.value = f.value;
    if (form.fields) form.fields[f.configId] = f.value;
    select.addEventListener('change', () => {
      form.edited[f.configId] = select.value;
      requestFields(form);
    });
    return formRow(f.label, select, f.hint);
  });
  form.settings.replaceChildren(
    ...(rows.length ? rows : [h('div', { class: 'muted' }, 'This agent offers no settings.')]),
  );
  scheduleReport();
}

/** No settings to edit now: the form keeps the preset's config options (`fields` null) and says why. */
function showSettingsNote(form: OpenForm, note: string): void {
  form.fields = null;
  form.edited = {};
  form.settings.replaceChildren(h('div', { class: 'muted', 'data-settings-note': '' }, note));
  scheduleReport();
}

function requestFields(form: OpenForm): void {
  form.request = ++requests;
  post({
    type: 'fields',
    form: form.key,
    request: form.request,
    harness: form.harness,
    ...(form.preset !== undefined ? { preset: form.preset } : {}),
    edited: { ...form.edited },
  });
}

function buildForm(harness: PresetHarness, preset: PresetRow | undefined): OpenForm {
  const key = formKey(harness.id, preset?.id);
  const label = input('label', preset?.label ?? '', 'Name (e.g. Opus, high effort)');
  const description = input('description', preset?.description ?? '', 'Optional');
  const settings = h('div', { class: 'settings-fields' });
  if (!harness.probed) {
    const stored = preset?.configOptions ?? [];
    settings.append(
      h(
        'div',
        { class: 'muted', 'data-readonly-settings': '' },
        stored.length
          ? `Kept as they are: ${stored.map((o) => `${o.configId} = ${o.value}`).join(' · ')}`
          : 'None. They can be set once the settings load.',
      ),
    );
  } else settings.append(h('div', { class: 'muted' }, 'Loading…'));
  const commands = h('div', { class: 'env-list' });
  for (const c of preset?.commands ?? [])
    commandRow(c.text, c.rerunOnReconnect, commands, c.remoteControl === true);
  const addCommand = button('Add Command', 'Add a startup command', 'add-command', () => {
    commandRow('', false, commands).querySelector('textarea')?.focus();
    scheduleReport();
  });
  const remote = checkbox('remoteControl', 'Start Remote Control', preset?.remoteControl ?? false);
  const errorLine = h('div', { class: 'error-line', role: 'alert' });
  errorLine.hidden = true;
  const read = (): PresetForm => ({
    label: label.value,
    description: description.value,
    // A choice whose fields reply has not come back yet still counts.
    settings: form.fields ? { ...form.fields, ...form.edited } : null,
    commands: [...commands.querySelectorAll('.command-row')].map((r) => ({
      text: r.querySelector<HTMLTextAreaElement>('.command-text')?.value ?? '',
      rerunOnReconnect: r.querySelector<HTMLInputElement>('input[name="rerun"]')?.checked === true,
    })),
    remoteControl: remote.querySelector('input')?.checked === true,
  });
  // Disabled from the click until the host answers (saved or an error), so a double click saves once.
  const save = button(
    'Save',
    'Save to your user settings',
    'save',
    () => {
      if (save.disabled) return;
      save.disabled = true;
      post({
        type: 'save',
        form: key,
        harness: harness.id,
        ...(preset ? { preset: preset.id, version: preset.version } : {}),
        values: read(),
      });
    },
    'primary',
  );
  const root = h(
    'div',
    { class: 'edit-form', 'data-form': key },
    formRow('Name', label),
    formRow('Description', description),
    h(
      'div',
      { class: 'form-row' },
      h('span', { class: 'form-label' }, 'Settings'),
      h(
        'span',
        { class: 'form-control' },
        settings,
        harness.probeNote ? h('span', { class: 'muted hint' }, harness.probeNote.text) : null,
      ),
    ),
    formRow(
      'Startup commands',
      h('span', { class: 'stack' }, commands, h('span', {}, addCommand)),
      'Sent before the first prompt.',
    ),
    harness.remoteControl ? formRow('Remote Control', remote) : null,
    preset?.meta
      ? formRow(
          '_meta',
          h('pre', { class: 'mono meta' }, preset.meta),
          'Kept as it is. Edit it in settings.json.',
        )
      : null,
    errorLine,
    h(
      'div',
      { class: 'form-buttons' },
      button('Cancel', 'Close the form without saving', 'cancel-edit', closeForm),
      save,
    ),
  );
  const form: OpenForm = {
    key,
    harness: harness.id,
    preset: preset?.id,
    root,
    settings,
    errorLine,
    save,
    edited: {},
    fields: null,
    request: 0,
  };
  return form;
}

function openEditor(harness: PresetHarness, preset: PresetRow | undefined): void {
  closeForm();
  const form = buildForm(harness, preset);
  openForm = form;
  if (harness.probed) requestFields(form);
  render();
  form.root.querySelector<HTMLElement>('input')?.focus();
}

function closeForm(): void {
  openForm?.root.remove();
  openForm = undefined;
  render();
}

function showFormError(message: string): void {
  if (!openForm) return;
  openForm.save.disabled = false;
  openForm.errorLine.textContent = message;
  openForm.errorLine.hidden = !message;
  scheduleReport();
}

// ---------------- layout ----------------

const shadowBanner = h(
  'div',
  { class: 'banner' },
  icon('info'),
  ' This workspace sets its own harness list, which replaces your user list here. Presets saved in this panel ' +
    'apply in your other workspaces.',
);
const errorBanner = h('div', { class: 'error-line', role: 'alert' });
const notes = h('div', { class: 'notes' });
const summary = h('div', { class: 'summary' });
const harnessList = h('div', { class: 'harness-list' });

document.body.append(
  h(
    'div',
    { class: 'page' },
    h(
      'div',
      { class: 'section-head' },
      h('h2', {}, 'Start Presets'),
      h('span', { class: 'spacer' }),
      iconButton('json', 'Open your settings.json', 'open-settings', () => {
        post({ type: 'openSettingsJson' });
      }),
    ),
    shadowBanner,
    errorBanner,
    notes,
    summary,
    harnessList,
  ),
);

function designationButtons(
  harness: PresetHarness,
  ref: PresetRefMessage,
  marks: { isDefault: boolean; isHarnessDefault: boolean; isReview: boolean },
): HTMLElement[] {
  const what = ref.preset === undefined ? `${harness.name} with its defaults` : 'this preset';
  return [
    iconButton(
      marks.isDefault ? 'star-full' : 'star-empty',
      marks.isDefault
        ? 'The default: New Session opens with it. Click to clear.'
        : `Make ${what} the default for New Session`,
      'default',
      () => {
        post({ type: 'setDefault', ...(marks.isDefault ? {} : { ref }) });
      },
      marks.isDefault,
    ),
    iconButton(
      marks.isHarnessDefault ? 'pass-filled' : 'circle-large-outline',
      marks.isHarnessDefault
        ? `Selected when you choose ${harness.name} in New Session`
        : `Select ${ref.preset === undefined ? 'only the harness defaults' : 'this preset'} when you choose ${harness.name} in New Session`,
      'harness-default',
      () => {
        if (!marks.isHarnessDefault)
          post({
            type: 'setHarnessDefault',
            harness: harness.id,
            ...(ref.preset !== undefined ? { preset: ref.preset } : {}),
          });
      },
      marks.isHarnessDefault,
    ),
    iconButton(
      'checklist',
      marks.isReview
        ? 'Used for code reviews (Run With…). Click to stop.'
        : `Use ${what} for code reviews (Run With…)`,
      'review',
      () => {
        post({ type: 'setReview', ref, on: !marks.isReview });
      },
      marks.isReview,
    ),
  ];
}

function badges(marks: { isDefault: boolean; isReview: boolean }): HTMLElement[] {
  return [
    marks.isDefault ? h('span', { class: 'badge', 'data-badge': 'default' }, 'Default') : null,
    marks.isReview ? h('span', { class: 'badge', 'data-badge': 'review' }, 'Review') : null,
  ].filter((b): b is HTMLSpanElement => b !== null);
}

function presetRow(harness: PresetHarness, group: string, p: PresetRow): HTMLElement {
  const actions: HTMLElement[] = [];
  if (harness.writable)
    actions.push(
      button(
        p.builtin ? 'Customize' : 'Edit',
        p.builtin ? 'Save your own copy of this built-in preset' : 'Edit this preset',
        'edit',
        () => {
          openEditor(harness, p);
        },
      ),
    );
  if (p.inUserSettings)
    actions.push(
      button('Delete', 'Delete this preset from your user settings', 'delete', () => {
        post({ type: 'remove', harness: harness.id, preset: p.id });
      }),
    );
  return h(
    'div',
    { class: 'preset', 'data-row': `${harness.id}/${p.id}`, 'data-group': group },
    h(
      'div',
      { class: 'harness-head' },
      h('span', { class: 'preset-name' }, p.label),
      p.builtin ? h('span', { class: 'badge' }, 'Built-in') : null,
      ...badges(p),
      h('span', { class: 'spacer' }),
      ...actions,
      ...designationButtons(harness, { harness: harness.id, preset: p.id }, p),
    ),
    p.description ? h('div', { class: 'muted description' }, p.description) : null,
    h('div', { class: 'muted mono' }, p.summary || 'Starts with the harness defaults.'),
  );
}

function harnessSection(harness: PresetHarness): HTMLElement {
  const add = button(
    'Add Preset',
    harness.writable
      ? `Add a start preset for ${harness.name}`
      : (harness.readOnlyReason ?? 'Presets cannot be saved for this harness'),
    'add',
    () => {
      openEditor(harness, undefined);
    },
  );
  add.disabled = !harness.writable;
  const defaultsRow = h(
    'div',
    { class: 'preset defaults', 'data-row': `${harness.id}/`, 'data-group': '' },
    h(
      'div',
      { class: 'harness-head' },
      h('span', { class: 'preset-name' }, 'Harness defaults only'),
      ...badges({ isDefault: harness.defaultsIsDefault, isReview: harness.defaultsIsReview }),
      h('span', { class: 'spacer' }),
      ...designationButtons(
        harness,
        { harness: harness.id },
        {
          isDefault: harness.defaultsIsDefault,
          isHarnessDefault: harness.defaultsIsHarnessDefault,
          isReview: harness.defaultsIsReview,
        },
      ),
    ),
    h('div', { class: 'muted mono' }, harness.defaultsSummary || 'The agent’s own defaults.'),
  );
  const section = h(
    'section',
    { class: `harness${harness.disabled ? ' disabled' : ''}`, 'data-harness': harness.id },
    h(
      'div',
      { class: 'harness-head' },
      h('span', { class: 'harness-name' }, harness.name),
      h('span', { class: 'muted mono' }, harness.id),
      harness.disabled ? h('span', { class: 'badge warn' }, 'Disabled') : null,
      h('span', { class: 'spacer' }),
      add,
    ),
    harness.probeNote
      ? h(
          'div',
          { class: 'muted probe-note' },
          harness.probeNote.text,
          harness.probeNote.retry
            ? button('Check Again', 'Load the agent’s settings again', 'retry-probe', () => {
                post({ type: 'retryProbe', harness: harness.id });
              })
            : null,
        )
      : null,
    harness.readOnlyReason ? h('div', { class: 'muted' }, harness.readOnlyReason) : null,
    defaultsRow,
  );
  for (const g of harness.groups)
    section.append(
      h('h3', { 'data-model': g.model }, g.label),
      ...g.presets.map((p) => presetRow(harness, g.label, p)),
    );
  return section;
}

function render(): void {
  if (!state) return;
  shadowBanner.hidden = !state.shadowed;
  errorBanner.textContent = error;
  errorBanner.hidden = !error;
  notes.replaceChildren(
    ...state.staleNotes.map((n) => h('div', { class: 'banner' }, icon('warning'), ` ${n}`)),
  );
  summary.replaceChildren(
    h(
      'div',
      {},
      h('span', { class: 'form-label' }, 'Default: '),
      h('span', { 'data-summary': 'default' }, state.defaultLabel),
    ),
    h(
      'div',
      {},
      h('span', { class: 'form-label' }, 'Code reviews: '),
      h(
        'span',
        { 'data-summary': 'review' },
        state.reviewLabels.length
          ? state.reviewLabels.join(', ')
          : 'None: Run With… asks for a harness and preset.',
      ),
    ),
  );
  const sections = state.harnesses.map(harnessSection);
  harnessList.replaceChildren(...sections);
  if (openForm) {
    const form = openForm;
    const [harnessId] = form.key.split('/');
    const section = sections.find((s) => s.dataset['harness'] === harnessId);
    const row =
      form.preset === undefined
        ? undefined
        : section?.querySelector<HTMLElement>(`[data-row="${CSS.escape(form.key)}"]`);
    if (row) row.append(form.root);
    else if (form.preset === undefined && section)
      section.querySelector('.preset.defaults')?.before(form.root);
    // The preset or harness is gone (deleted elsewhere): its form goes too.
    else openForm = undefined;
  }
  scheduleReport();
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
  const rendered: RenderedPresets = {
    rows: [...harnessList.querySelectorAll<HTMLElement>('.preset')].map((el) => {
      const pressed = (action: string) =>
        el
          .querySelector(`:scope > .harness-head button[data-action="${action}"]`)
          ?.getAttribute('aria-pressed') === 'true';
      return {
        key: el.dataset['row'] ?? '',
        group: el.dataset['group'] ?? '',
        label: el.querySelector('.preset-name')?.textContent ?? '',
        isDefault: pressed('default'),
        isHarnessDefault: pressed('harness-default'),
        isReview: pressed('review'),
        actions: [...el.querySelectorAll<HTMLElement>(':scope > .harness-head button')].map(
          (b) => b.dataset['action'] ?? '',
        ),
      };
    }),
    editing: openForm?.key ?? '',
    fields: openForm?.fields ?? {},
    defaultLabel: summary.querySelector('[data-summary="default"]')?.textContent ?? '',
    reviewLabels: state?.reviewLabels ?? [],
    error: openForm && !openForm.errorLine.hidden ? openForm.errorLine.textContent : error,
    shadowed: !shadowBanner.hidden,
    untitledButtons: untitledButtons(document.body),
  };
  post({ type: 'rendered', ...rendered });
}

function handleTest(msg: Extract<PresetsHostMessage, { seq: number }>): void {
  switch (msg.type) {
    case 'testClick':
      document.querySelector<HTMLElement>(msg.selector)?.click();
      break;
    case 'testInput': {
      const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
        msg.selector,
      );
      if (el) {
        if (el instanceof HTMLInputElement && el.type === 'checkbox')
          el.checked = msg.value === 'true';
        else el.value = msg.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      break;
    }
  }
  post({ type: 'testAck', seq: msg.seq });
  scheduleReport();
}

window.addEventListener('message', (e: MessageEvent<PresetsHostMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'state':
      testMode = msg.testMode;
      state = msg.state;
      error = '';
      render();
      // A probe finished meanwhile: the open form can now offer the settings.
      if (openForm?.fields === null) {
        const form = openForm;
        if (state.harnesses.find((x) => x.id === form.harness)?.probed) requestFields(form);
      }
      return;
    case 'fields':
      if (openForm?.key === msg.form && openForm.request === msg.request) {
        if (msg.note !== undefined) showSettingsNote(openForm, msg.note);
        else renderFields(openForm, msg.fields);
      }
      return;
    case 'error':
      if (msg.form !== undefined && openForm?.key === msg.form) showFormError(msg.message);
      else {
        error = msg.message;
        render();
      }
      return;
    case 'saved':
      if (openForm?.key === msg.form) closeForm();
      return;
    case 'testClick':
    case 'testInput':
      handleTest(msg);
      return;
  }
});

post({ type: 'ready' });
