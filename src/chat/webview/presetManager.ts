/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage Presets panel (#237), master-detail layout (#240): the presets of every harness in a list on the left, the
 * selected preset's editor on the right, and the default and review presets at the top. Runs in the browser sandbox;
 * the host validates every change and writes user settings.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import './presetManager.css';
import { type SettingField } from '../../views/newSession/webview/protocol';
import { h, icon, untitledButtons } from './dom';
import { defaultNames, mcpPicker, type McpPicker } from './mcpServerPicker';
import {
  type PresetChoice,
  type PresetDraft,
  type PresetForm,
  type PresetHarness,
  type PresetRefMessage,
  type PresetRow,
  type PresetsHostMessage,
  type PresetsState,
  type PresetsWebviewMessage,
  type RenderedPresets,
  type StaleNote,
} from './presetManagerProtocol';
import { moveTarget } from './presetOrder';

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
/** Below this width the panel shows the list or the editor, not both (#240). */
const NARROW_PX = 700;

let state: PresetsState | undefined;
let testMode = false;
let error = '';
let filter = '';
/** The selected preset; `preset` undefined: a new preset of `harness`. */
let selection: { harness: string; preset: string | undefined } | undefined;
let narrow = false;
/** A new preset just saved under this key: kept selected until a state lists it (another state may come first). */
let awaitingSaved: string | undefined;
/** Narrow layout only: which pane shows. */
let pane: 'list' | 'editor' = 'list';

const keyOf = (harness: string, preset: string | undefined) => `${harness}/${preset ?? NEW}`;
const refKey = (ref: PresetRefMessage) => JSON.stringify([ref.harness, ref.preset ?? null]);
const sameRef = (a: PresetRefMessage | undefined, b: PresetRefMessage) =>
  !!a && a.harness === b.harness && a.preset === b.preset;

function parseRefKey(value: string): PresetRefMessage | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return undefined;
    return typeof parsed[1] === 'string'
      ? { harness: parsed[0], preset: parsed[1] }
      : { harness: parsed[0] };
  } catch {
    return undefined;
  }
}

function button(
  label: string,
  title: string,
  action: string,
  onClick: () => void,
  kind: 'primary' | 'secondary' = 'secondary',
  codicon?: string,
): HTMLButtonElement {
  const b = h(
    'button',
    { class: `button ${kind}`, title, 'data-action': action },
    codicon ? icon(codicon) : null,
    label,
  );
  b.addEventListener('click', onClick);
  return b;
}

function iconButton(
  codicon: string,
  title: string,
  action: string,
  onClick: () => void,
): HTMLButtonElement {
  const b = h(
    'button',
    { class: 'icon-button', title, 'aria-label': title, 'data-action': action },
    icon(codicon),
  );
  b.addEventListener('click', onClick);
  return b;
}

function checkbox(name: string, label: string, checked: boolean): HTMLLabelElement {
  const box = h('input', { type: 'checkbox', name });
  box.checked = checked;
  return h('label', { class: 'check' }, box, h('span', {}, label));
}

/** A checkbox with a title and a description line below it. */
function option(
  name: string,
  title: string,
  description: string,
  checked: boolean,
  onChange: (on: boolean) => void,
  disabled = false,
): HTMLElement {
  const box = h('input', { type: 'checkbox', name, 'aria-label': title });
  box.checked = checked;
  // Clearing stays possible, so a designation made before the harness was turned off can be removed.
  box.disabled = disabled && !checked;
  box.addEventListener('change', () => {
    onChange(box.checked);
  });
  return h(
    'label',
    { class: 'option' },
    box,
    h(
      'span',
      {},
      h('span', { class: 'option-title' }, title),
      h('span', { class: 'hint' }, description),
    ),
  );
}

function select(
  name: string,
  label: string,
  options: { value: string; label: string; group?: string | undefined }[],
  value: string,
  onChange: (value: string) => void,
): HTMLSelectElement {
  const el = h('select', { class: 'field-input', name, 'aria-label': label, title: label });
  const groups = new Map<string, HTMLOptGroupElement>();
  for (const o of options) {
    const opt = h('option', { value: o.value }, o.label);
    if (o.group === undefined) {
      el.append(opt);
      continue;
    }
    let group = groups.get(o.group);
    if (!group) {
      group = h('optgroup', { label: o.group });
      groups.set(o.group, group);
      el.append(group);
    }
    group.append(opt);
  }
  el.value = value;
  el.addEventListener('change', () => {
    onChange(el.value);
  });
  return el;
}

/** The nodes among `xs` (leaves out the conditional ones that are null). */
const present = (...xs: (HTMLElement | null)[]): HTMLElement[] =>
  xs.filter((x): x is HTMLElement => x !== null);

const harnessOf = (id: string | undefined) => state?.harnesses.find((x) => x.id === id);
const presetOf = (harness: PresetHarness | undefined, id: string | undefined) =>
  id === undefined ? undefined : harness?.presets.find((p) => p.id === id);

// ---------------- the editor ----------------

/** The open editor: kept across state updates, so typing is never lost to a re-render. */
interface OpenForm {
  key: string;
  harness: string;
  /** Undefined: a new preset. */
  preset: string | undefined;
  /** The row's `version` when the form was built (a newer one rebuilds a form without changes). */
  version: string;
  root: HTMLElement;
  /** The parts that follow the state (badges, designations, probe note): rebuilt on every render. */
  head: HTMLElement;
  use: HTMLElement;
  probe: HTMLElement;
  settings: HTMLElement;
  footer: HTMLElement;
  errorLine: HTMLElement;
  save: HTMLButtonElement;
  revert: HTMLButtonElement;
  /** Everything editable: disabled while a save is in flight, so no edit is made that the save would drop. */
  body: HTMLFieldSetElement;
  /** Shown above the sections: the preset or harness was removed elsewhere while it had unsaved changes. */
  notice: HTMLElement;
  /** The harness as last seen, so the editor stays usable (to discard) when the harness is removed elsewhere. */
  lastHarness: PresetHarness;
  /** The label of a preset deleted elsewhere whose unsaved changes this (new) preset keeps. */
  orphanOf?: string | undefined;
  /** Settings the user picked (config id → value). */
  edited: Record<string, string>;
  /** #159: the MCP Servers section. */
  mcp: McpPicker;
  /** The fields shown, by config id → value; null while the harness has no probe result. */
  fields: Record<string, string> | null;
  /** Config ids the preset sets itself. */
  setByPreset: Set<string>;
  request: number;
  /** The form's values (without settings) when built or saved: anything else is an unsaved change. */
  initial: string;
  saving: boolean;
  read(): PresetForm;
  /** Puts `values` in the fields (a restored draft); the settings come back through `edited`. */
  apply(values: PresetForm): void;
}
let form: OpenForm | undefined;
let requests = 0;

function snapshot(f: OpenForm): string {
  const { settings: _settings, mcpServers, ...rest } = f.read();
  // The picker reports names in its own order: the same servers in another order are no change (#159 review).
  return JSON.stringify({ ...rest, mcpServers: mcpServers && [...mcpServers].sort() });
}

function isDirty(f: OpenForm | undefined = form): boolean {
  return !!f && (Object.keys(f.edited).length > 0 || snapshot(f) !== f.initial);
}

/**
 * One startup command. A textarea, so multi-line prompts keep their line breaks. A Remote Control command is shown
 * in its place but locked: the Remote Control checkbox decides about it.
 */
function commandRow(
  text: string,
  rerun: boolean,
  list: HTMLElement,
  remoteControl: boolean,
  readOnly: boolean,
): HTMLElement {
  const el = h('div', {
    class: `command-row${remoteControl ? ' remote-control' : ''}`,
    ...(remoteControl ? { 'data-remote-control': '' } : {}),
  });
  const field = h('textarea', {
    class: 'field-input mono command-text',
    name: 'command',
    rows: String(Math.min(6, Math.max(1, text.split('\n').length))),
    placeholder: '/command or prompt',
    'aria-label': 'Startup command',
    spellcheck: 'false',
  });
  field.value = text;
  const again = checkbox('rerun', 'Again on reconnect', rerun);
  const box = again.querySelector('input');
  if (remoteControl || readOnly) {
    field.readOnly = true;
    if (box) box.disabled = true;
  }
  const controls = h('div', { class: 'command-controls' }, again);
  if (remoteControl) {
    field.title = 'Remote Control: use the Start Remote Control checkbox';
    controls.append(h('span', { class: 'hint' }, icon('lock'), ' Remote Control checkbox'));
  } else if (!readOnly)
    controls.append(
      iconButton('trash', 'Remove this command', 'remove-command', () => {
        el.remove();
        changed();
      }),
    );
  el.append(field, controls);
  list.append(el);
  return el;
}

function renderFields(f: OpenForm, fields: SettingField[], setByPreset: string[]): void {
  f.fields = {};
  f.setByPreset = new Set(setByPreset);
  const harness = harnessOf(f.harness);
  const readOnly = !harness?.writable;
  const rows = fields.map((field) => {
    const el = h('select', {
      class: 'field-input',
      name: `setting-${field.configId}`,
      'aria-label': field.label,
    });
    for (const c of field.choices)
      el.append(
        h(
          'option',
          { value: c.value, ...(c.description ? { title: c.description } : {}) },
          c.label,
        ),
      );
    el.value = field.value;
    el.disabled = readOnly;
    if (f.fields) f.fields[field.configId] = field.value;
    const set = f.setByPreset.has(field.configId) || field.configId in f.edited;
    el.addEventListener('change', () => {
      f.edited[field.configId] = el.value;
      requestFields(f);
      changed();
    });
    return h(
      'div',
      { class: `setting${set ? ' modified' : ''}`, 'data-setting': field.configId },
      h('label', { class: 'field-label' }, field.label),
      el,
      h('span', { class: 'hint' }, set ? 'Set by this preset' : (field.hint ?? '')),
    );
  });
  f.settings.replaceChildren(
    ...(rows.length ? rows : [h('div', { class: 'hint' }, 'This agent offers no settings.')]),
  );
  scheduleReport();
}

/** No settings to edit now: the form keeps the preset's config options (`fields` null) and says why. */
function showSettingsNote(f: OpenForm, note: string): void {
  f.fields = null;
  f.edited = {};
  f.settings.replaceChildren(h('div', { class: 'hint', 'data-settings-note': '' }, note));
  scheduleReport();
}

function requestFields(f: OpenForm): void {
  f.request = ++requests;
  post({
    type: 'fields',
    form: f.key,
    request: f.request,
    harness: f.harness,
    ...(f.preset !== undefined ? { preset: f.preset } : {}),
    edited: { ...f.edited },
  });
}

function field(label: string, control: HTMLElement): HTMLElement {
  return h('div', { class: 'field' }, h('label', { class: 'field-label' }, label), control);
}

function section(title: string, ...children: (HTMLElement | null)[]): HTMLElement {
  return h('section', { class: 'editor-section' }, h('h3', {}, title), ...children);
}

function buildForm(harness: PresetHarness, preset: PresetRow | undefined): OpenForm {
  const key = keyOf(harness.id, preset?.id);
  const readOnly = !harness.writable;
  const text = (name: string, value: string, placeholder: string, label: string) => {
    const el = h('input', {
      class: 'field-input',
      type: 'text',
      name,
      placeholder,
      'aria-label': label,
    });
    el.value = value;
    el.readOnly = readOnly;
    return el;
  };
  const label = text('label', preset?.label ?? '', 'e.g. Opus, high effort', 'Name');
  const description = text('description', preset?.description ?? '', 'Optional', 'Description');
  const settings = h('div', { class: 'preset-settings' });
  if (!harness.probed) {
    const stored = preset?.configOptions ?? [];
    settings.append(
      h(
        'div',
        { class: 'hint', 'data-readonly-settings': '' },
        stored.length
          ? `Kept as they are: ${stored.map((o) => `${o.configId} = ${o.value}`).join(' · ')}`
          : 'None. They can be set once the settings load.',
      ),
    );
  } else settings.append(h('div', { class: 'hint' }, 'Loading…'));
  const commands = h('div', { class: 'command-list' });
  for (const c of preset?.commands ?? [])
    commandRow(c.text, c.rerunOnReconnect, commands, c.remoteControl === true, readOnly);
  const addCommand = button(
    'Add Command',
    'Add a startup command',
    'add-command',
    () => {
      commandRow('', false, commands, false, false).querySelector('textarea')?.focus();
      changed();
    },
    'secondary',
    'add',
  );
  addCommand.hidden = readOnly;
  const remoteTexts = new Set(
    (preset?.commands ?? []).filter((c) => c.remoteControl).map((c) => c.text),
  );
  const remote = h('input', {
    type: 'checkbox',
    name: 'remoteControl',
    'aria-label': 'Start Remote Control',
  });
  remote.checked = preset?.remoteControl ?? false;
  remote.disabled = readOnly;
  // #159: Reset goes back to the default set as it is now.
  const mcp = mcpPicker({
    name: 'preset',
    choices: state?.mcpServers ?? [],
    value: preset?.mcpServers ?? null,
    resetTo: () => defaultNames(state?.mcpServers ?? []),
    resetTitle: 'Check the servers of the default set as it is now',
    resetOnlyCustom: true,
    manage: () => {
      post({ type: 'manageMcpServers' });
    },
    onChange: () => {
      changed();
    },
    disabled: readOnly,
  });
  const errorLine = h('div', { class: 'error-line', role: 'alert' });
  errorLine.hidden = true;
  const read = (): PresetForm => ({
    label: label.value,
    description: description.value,
    // A choice whose fields reply has not come back yet still counts.
    settings: f.fields ? { ...f.fields, ...f.edited } : null,
    commands: [...commands.querySelectorAll('.command-row')].map((r) => ({
      text: r.querySelector<HTMLTextAreaElement>('.command-text')?.value ?? '',
      rerunOnReconnect: r.querySelector<HTMLInputElement>('input[name="rerun"]')?.checked === true,
    })),
    remoteControl: remote.checked,
    mcpServers: mcp.read(),
  });
  const save = button(
    'Save',
    'Save to your User settings',
    'save',
    () => {
      saveForm();
    },
    'primary',
  );
  const revert = button('Revert', 'Discard your unsaved changes', 'revert', () => {
    if (form) rebuild();
  });
  const head = h('div', { class: 'editor-head' });
  const use = h('div', { class: 'use' });
  const probe = h('div', { class: 'probe-note' });
  const footer = h(
    'div',
    { class: 'footer' },
    h('span', { class: 'dirty-state' }, h('span', { class: 'dirty-dot' }), 'Unsaved changes'),
    errorLine,
    h('span', { class: 'spacer' }),
    revert,
    save,
  );
  footer.hidden = readOnly;
  const notice = h('div', { class: 'banner warn notice', role: 'status' });
  notice.hidden = true;
  const body = h(
    'fieldset',
    { class: 'editor-body' },
    notice,
    readOnly && harness.readOnlyReason
      ? h('div', { class: 'banner' }, icon('lock'), ` ${harness.readOnlyReason}`)
      : null,
    preset?.builtin && !readOnly
      ? h(
          'div',
          { class: 'hint builtin-note' },
          icon('info'),
          ' A built-in preset. Saving keeps your own copy in your User settings.',
        )
      : null,
    section('General', field('Name', label), field('Description', description)),
    section('Settings', probe, settings),
    section(
      'MCP servers',
      h(
        'div',
        { class: 'hint' },
        'Default follows the default set as it is when each session starts; Custom keeps this list.',
      ),
      mcp.root,
    ),
    section(
      'When a session starts',
      harness.remoteControl
        ? h(
            'label',
            { class: 'option' },
            remote,
            h(
              'span',
              {},
              h('span', { class: 'option-title' }, 'Start Remote Control'),
              h(
                'span',
                { class: 'hint' },
                'Sends the Remote Control command, again after every reconnect, so you can continue the session ' +
                  'from another device.',
              ),
            ),
          )
        : null,
      h(
        'div',
        { class: 'subhead' },
        'Startup commands, sent in this order before the first prompt',
      ),
      commands,
      h('div', {}, addCommand),
    ),
    preset?.meta
      ? h(
          'details',
          { class: 'editor-section meta' },
          h('summary', {}, 'Advanced: _meta'),
          h('pre', { class: 'mono' }, preset.meta),
          h('div', { class: 'hint' }, 'Kept as it is. Edit it in settings.json.'),
        )
      : null,
    section('Use this preset', use),
  );
  const root = h('div', { class: 'editor', 'data-form': key }, head, body, footer);
  root.addEventListener('input', changed);
  root.addEventListener('change', changed);
  const f: OpenForm = {
    key,
    harness: harness.id,
    preset: preset?.id,
    version: preset?.version ?? '',
    root,
    head,
    use,
    probe,
    settings,
    footer,
    errorLine,
    save,
    revert,
    body,
    notice,
    lastHarness: harness,
    edited: {},
    mcp,
    fields: null,
    setByPreset: new Set(),
    request: 0,
    initial: '',
    saving: false,
    read,
    apply: (values) => {
      label.value = values.label;
      description.value = values.description;
      remote.checked = values.remoteControl;
      mcp.set(values.mcpServers);
      commands.replaceChildren();
      for (const c of values.commands)
        commandRow(c.text, c.rerunOnReconnect, commands, remoteTexts.has(c.text), readOnly);
    },
  };
  f.initial = snapshot(f);
  return f;
}

/** Start Session: New Session with the preset as saved; off for a disabled harness, which New Session does not offer. */
function startButton(harness: PresetHarness, preset: PresetRow): HTMLButtonElement {
  const b = button(
    'Start Session',
    harness.disabled
      ? `${harness.name} is disabled. Turn it on in Manage Harnesses first.`
      : 'Open New Session filled in with this preset (as saved)',
    'start-session',
    () => {
      post({ type: 'startSession', harness: harness.id, preset: preset.id });
    },
    'secondary',
    'play',
  );
  b.disabled = harness.disabled;
  return b;
}

/** Fills in the parts of the editor that follow the state: header, probe note, designations. */
function renderEditorState(
  f: OpenForm,
  harness: PresetHarness,
  preset: PresetRow | undefined,
): void {
  const s = state;
  if (!s) return;
  const ref: PresetRefMessage = preset
    ? { harness: harness.id, preset: preset.id }
    : { harness: harness.id };
  const isDefault = !!preset && sameRef(s.defaultRef, ref);
  f.head.replaceChildren(
    ...present(
      narrow
        ? iconButton('arrow-left', 'Back to the list', 'back', () => {
            pane = 'list';
            render();
          })
        : null,
      h(
        'div',
        { class: 'editor-title' },
        h('h2', {}, preset?.label ?? 'New preset'),
        h(
          'div',
          { class: 'editor-sub' },
          h('span', {}, harness.name),
          preset?.builtin ? h('span', { class: 'badge' }, 'Built-in') : null,
          isDefault
            ? h('span', { class: 'badge star' }, icon('star-full'), 'Default preset')
            : null,
          preset?.isHarnessDefault
            ? h('span', { class: 'badge' }, `Picked with ${harness.name}`)
            : null,
          preset?.isReview ? h('span', { class: 'badge' }, 'Code reviews') : null,
        ),
      ),
      h('span', { class: 'spacer' }),
      preset ? startButton(harness, preset) : null,
      preset?.inUserSettings
        ? iconButton('trash', 'Delete this preset from your User settings', 'delete', () => {
            post({ type: 'remove', harness: harness.id, preset: preset.id });
          })
        : null,
    ),
  );
  const note = harness.probeNote;
  f.probe.replaceChildren(
    ...(note
      ? [
          h('span', { class: 'hint' }, note.text),
          note.retry
            ? button('Check Again', 'Load the agent’s settings again', 'retry-probe', () => {
                post({ type: 'retryProbe', harness: harness.id });
              })
            : null,
        ].filter((x): x is HTMLElement => x !== null)
      : []),
  );
  f.probe.hidden = !note;
  if (!preset) {
    f.use.replaceChildren(
      h(
        'div',
        { class: 'hint' },
        'Save the preset first to make it the default or a review preset.',
      ),
    );
    return;
  }
  const others = (list: string[]) => (list.length ? ` Now: ${list.join(', ')}.` : '');
  const off = harness.disabled;
  f.use.replaceChildren(
    ...present(
      off
        ? h(
            'div',
            { class: 'hint', 'data-disabled-note': '' },
            `${harness.name} is disabled. Turn it on in Manage Harnesses to use its presets.`,
          )
        : null,
      option(
        'use-default',
        'As the default preset',
        'New Session opens with it filled in, and Sunbeam uses it when it starts a session for you.' +
          (isDefault || !s.defaultRef ? '' : ` Replaces the current default (${s.defaultLabel}).`),
        isDefault,
        (on) => {
          post({ type: 'setDefault', ...(on ? { ref } : {}) });
        },
        off,
      ),
      option(
        'use-harness-default',
        `When ${harness.name} is picked in New Session`,
        `Selected when you pick ${harness.name}.` +
          (preset.isHarnessDefault ? '' : ` Now: ${harness.harnessDefaultLabel}.`),
        preset.isHarnessDefault,
        (on) => {
          post({
            type: 'setHarnessDefault',
            harness: harness.id,
            ...(on ? { preset: preset.id } : {}),
          });
        },
        off,
      ),
      option(
        'use-review',
        'For code reviews',
        'Run With… lists it first; with only one, it runs without asking.' +
          others(s.reviews.filter((r) => !sameRef(r.ref, ref)).map((r) => r.label)),
        preset.isReview,
        (on) => {
          post({ type: 'setReview', ref, on });
        },
        off,
      ),
    ),
  );
}

/** Says why the editor holds changes to something that no longer exists, and offers to discard them. */
function renderNotice(f: OpenForm): void {
  const harnessGone = !harnessOf(f.harness);
  const text = harnessGone
    ? `${f.lastHarness.name} was removed elsewhere, so these changes cannot be saved unless it comes back.`
    : f.orphanOf !== undefined
      ? `"${f.orphanOf}" was deleted elsewhere. Save keeps your changes as a new preset; Discard drops them.`
      : '';
  f.notice.hidden = !text;
  f.notice.replaceChildren(
    ...(text
      ? [
          icon('warning'),
          h('span', { class: 'banner-text' }, text),
          h('span', { class: 'spacer' }),
          button('Discard', 'Drop these unsaved changes', 'discard', () => {
            form = undefined;
            selection = undefined;
            pane = 'list';
            render();
          }),
        ]
      : []),
  );
}

function updateFooter(): void {
  if (!form) return;
  const dirty = isDirty();
  form.footer.classList.toggle('dirty', dirty);
  form.save.disabled = form.saving || !dirty;
  form.revert.disabled = form.saving;
  form.body.disabled = form.saving;
  list.querySelector(`.item.selected .dirty-dot`)?.toggleAttribute('hidden', !dirty);
}

/** Something in the form changed: update the unsaved-changes markers. */
function changed(): void {
  updateFooter();
  sendDraft();
  scheduleReport();
}

// ---------------- drafts (#240 review) ----------------

/** The last draft sent to the host (JSON; `null`: none), so an unchanged one is not sent again. */
let lastDraft = 'null';

/**
 * Tells the host the open editor's unsaved changes (or that there are none), so closing the panel keeps them. Sent at
 * once, not debounced: a panel closed right after a keystroke, Save or Revert must leave the host up to date.
 */
function sendDraft(): void {
  const f = form;
  const draft: PresetDraft | undefined =
    f && isDirty(f)
      ? {
          harness: f.harness,
          ...(f.preset !== undefined ? { preset: f.preset } : {}),
          version: f.version,
          values: f.read(),
          edited: { ...f.edited },
        }
      : undefined;
  const json = JSON.stringify(draft ?? null);
  if (json === lastDraft) return;
  lastDraft = json;
  post({ type: 'draft', ...(draft ? { draft } : {}) });
}

/** Opens the editor with the changes it had when the panel was closed (when its preset still exists). */
function restoreDraft(draft: PresetDraft): void {
  const harness = harnessOf(draft.harness);
  if (!harness || isDirty()) {
    // Nothing to restore it into: the host forgets it, and the user is told.
    if (!harness)
      error = `Your unsaved changes to "${draft.values.label}" were dropped: its harness no longer exists.`;
    lastDraft = '';
    sendDraft();
    render();
    return;
  }
  // The host holds this one: clearing it (Revert, Save) must be sent even before it was sent again from here.
  lastDraft = JSON.stringify(draft);
  // A preset deleted meanwhile: the changes come back as a new preset.
  const gone = draft.preset !== undefined && !presetOf(harness, draft.preset);
  selection = { harness: draft.harness, preset: gone ? undefined : draft.preset };
  pane = 'editor';
  rebuild();
  const f = form;
  if (!f) return;
  // The version it was edited from: Save still refuses when the preset changed since.
  f.version = gone ? '' : draft.version;
  f.apply(draft.values);
  f.edited = { ...draft.edited };
  if (gone) {
    // The settings it showed came from the deleted preset; a new preset starts from the harness defaults.
    f.edited = { ...(draft.values.settings ?? {}), ...draft.edited };
    f.orphanOf = draft.values.label;
    f.initial = '';
  }
  f.footer
    .querySelector('.dirty-state')
    ?.append(h('span', { class: 'hint' }, ' (restored from when the panel was closed)'));
  if (harness.probed) requestFields(f);
  changed();
}

function saveForm(): void {
  const f = form;
  if (!f || f.saving) return;
  f.saving = true;
  updateFooter();
  showFormError('');
  post({
    type: 'save',
    form: f.key,
    harness: f.harness,
    // The version the editor was built from: a preset changed elsewhere since then is not overwritten.
    ...(f.preset !== undefined ? { preset: f.preset, version: f.version } : {}),
    values: f.read(),
  });
}

function showFormError(message: string): void {
  if (!form) return;
  form.errorLine.textContent = message;
  form.errorLine.hidden = !message;
  scheduleReport();
}

/** Builds the editor for the selection (discarding the open one) and asks for its settings. */
function rebuild(): void {
  form = undefined;
  const harness = harnessOf(selection?.harness);
  if (!selection || !harness) {
    render();
    return;
  }
  const preset = presetOf(harness, selection.preset);
  form = buildForm(harness, preset);
  if (harness.probed) requestFields(form);
  render();
}

// ---------------- selection ----------------

/** A switch that waits for the answer to "Save the changes?". */
let pendingLeave: { request: number; then: () => void } | undefined;

/** Runs `then` (which changes the selection) once the open form's changes are saved or discarded. */
function leaveForm(then: () => void): void {
  const f = form;
  if (!f || !isDirty(f)) {
    then();
    return;
  }
  const request = ++requests;
  pendingLeave = { request, then };
  const label = f.read().label.trim() || 'New preset';
  post({ type: 'leave', request, label });
}

function choosePreset(harness: string, preset: string | undefined): void {
  if (selection && keyOf(selection.harness, selection.preset) === keyOf(harness, preset)) {
    pane = 'editor';
    render();
    return;
  }
  leaveForm(() => {
    awaitingSaved = undefined;
    deletedHere = undefined;
    selection = { harness, preset };
    pane = 'editor';
    rebuild();
    form?.root.querySelector<HTMLInputElement>('input[name="label"]')?.focus();
  });
}

// ---------------- layout ----------------

const filterInput = h('input', {
  class: 'field-input',
  type: 'search',
  name: 'filter',
  placeholder: 'Filter presets',
  'aria-label': 'Filter presets',
});
filterInput.addEventListener('input', () => {
  filter = filterInput.value.trim().toLowerCase();
  render();
});

function newPreset(): void {
  const s = state;
  if (!s) return;
  const current = harnessOf(selection?.harness);
  const target =
    current?.writable && !current.disabled
      ? current
      : (s.harnesses.find((x) => x.writable && !x.disabled) ?? s.harnesses.find((x) => x.writable));
  if (target) choosePreset(target.id, undefined);
}

const newButton = button('New Preset', 'Add a start preset', 'new', newPreset, 'primary', 'add');
const shadowBanner = h(
  'div',
  { class: 'banner' },
  icon('info'),
  ' This workspace sets its own harness list, which replaces your user list here. Presets saved in this panel ' +
    'apply in your other workspaces.',
);
const errorBanner = h('div', { class: 'banner error', role: 'alert' });
const notes = h('div', { class: 'notes' });
const roles = h('div', { class: 'roles' });
const list = h('div', { class: 'list' });
const detail = h('div', { class: 'detail' });

document.body.append(
  h(
    'header',
    { class: 'top' },
    h('h1', {}, 'Start Presets'),
    h(
      'span',
      { class: 'hint top-hint' },
      'Model, effort, mode and startup commands for new sessions',
    ),
    h('span', { class: 'spacer' }),
    h('span', { class: 'search' }, icon('search'), filterInput),
    newButton,
    iconButton('json', 'Open your settings.json', 'open-settings', () => {
      post({ type: 'openSettingsJson' });
    }),
  ),
  // Banners and designations scroll on their own, so many of them never squeeze out the list and editor.
  h('div', { class: 'upper' }, shadowBanner, errorBanner, notes, roles),
  h('main', { class: 'master-detail' }, list, detail),
);

function staleNote(n: StaleNote): HTMLElement {
  const clear = n.clear;
  return h(
    'div',
    { class: 'banner warn' },
    icon('warning'),
    h('span', { class: 'banner-text' }, n.text),
    clear ? h('span', { class: 'spacer' }) : null,
    clear
      ? button(
          clear.what === 'review' ? 'Remove from Reviews' : 'Clear',
          'Remove this designation from your settings',
          'clear-stale',
          () => {
            if (clear.what === 'default') post({ type: 'setDefault' });
            else if (clear.what === 'harnessDefault')
              post({ type: 'setHarnessDefault', harness: clear.harness });
            else post({ type: 'setReview', ref: clear.ref, on: false });
          },
        )
      : null,
  );
}

function choiceOptions(choices: readonly PresetChoice[]) {
  return choices.map((c) => ({
    value: refKey(c.ref),
    label:
      c.ref.preset === undefined ? 'Harness defaults' : c.label.slice(c.label.indexOf(' · ') + 3),
    group: harnessOf(c.ref.harness)?.name ?? c.ref.harness,
  }));
}

function renderRoles(s: PresetsState): void {
  const defaultSelect = select(
    'default-preset',
    'Default preset',
    [{ value: '', label: 'None' }, ...choiceOptions(s.choices)],
    s.defaultRef ? refKey(s.defaultRef) : '',
    (value) => {
      const ref = parseRefKey(value);
      post({ type: 'setDefault', ...(ref ? { ref } : {}) });
    },
  );
  const addable = s.choices.filter((c) => !s.reviews.some((r) => sameRef(r.ref, c.ref)));
  const addReview = select(
    'add-review',
    'Add a review preset',
    [{ value: '', label: 'Add…' }, ...choiceOptions(addable)],
    '',
    (value) => {
      const ref = parseRefKey(value);
      if (ref) post({ type: 'setReview', ref, on: true });
    },
  );
  addReview.classList.add('add-chip');
  roles.replaceChildren(
    h('span', { class: 'role-label' }, icon('star-full', 'star'), 'Default preset'),
    h(
      'span',
      { class: 'role-value' },
      defaultSelect,
      h(
        'span',
        { class: 'hint' },
        'New Session opens with it filled in; Sunbeam will also use it when it starts a session for you.',
      ),
    ),
    h('span', { class: 'role-label' }, icon('checklist'), 'Code reviews run on'),
    h(
      'span',
      { class: 'role-value chips', 'data-summary': 'review' },
      ...s.reviews.map((r) =>
        h(
          'span',
          { class: 'chip', 'data-ref': refKey(r.ref) },
          r.label,
          iconButton('close', `Stop using ${r.label} for code reviews`, 'remove-review', () => {
            post({ type: 'setReview', ref: r.ref, on: false });
          }),
        ),
      ),
      addable.length ? addReview : null,
      h(
        'span',
        { class: 'hint' },
        s.reviews.length
          ? 'Listed first in Run With…; with only one, it runs without asking.'
          : 'None: Run With… asks for a harness and preset.',
      ),
    ),
  );
}

function matches(harness: PresetHarness, p: PresetRow): boolean {
  if (!filter) return true;
  return [p.label, p.subtitle, p.description ?? '', harness.name].some((t) =>
    t.toLowerCase().includes(filter),
  );
}

// ---------------- drag and drop (#240) ----------------

let dragging: { harness: string; preset: string } | undefined;

function clearDropMarks(): void {
  for (const el of list.querySelectorAll('.drop-before, .drop-after'))
    el.classList.remove('drop-before', 'drop-after');
}

/** Whether a drop at `clientY` lands on the lower half of `item` (after it). */
function dropsAfter(item: HTMLElement, clientY: number): boolean {
  const rect = item.getBoundingClientRect();
  return clientY > rect.top + rect.height / 2;
}

function makeDraggable(item: HTMLElement, harness: PresetHarness, p: PresetRow): void {
  item.draggable = true;
  item.addEventListener('dragstart', (e) => {
    dragging = { harness: harness.id, preset: p.id };
    e.dataTransfer?.setData('text/plain', p.label);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    item.classList.add('dragging');
  });
  item.addEventListener('dragend', () => {
    dragging = undefined;
    item.classList.remove('dragging');
    clearDropMarks();
  });
  item.addEventListener('dragover', (e) => {
    if (dragging?.harness !== harness.id || dragging.preset === p.id) return;
    e.preventDefault();
    clearDropMarks();
    item.classList.add(dropsAfter(item, e.clientY) ? 'drop-after' : 'drop-before');
  });
  item.addEventListener('dragleave', () => {
    item.classList.remove('drop-before', 'drop-after');
  });
  item.addEventListener('drop', (e) => {
    const from = dragging;
    if (from?.harness !== harness.id || from.preset === p.id) return;
    e.preventDefault();
    clearDropMarks();
    dragging = undefined;
    // The harness's full order (not the rows shown), so a drop never skips presets hidden by a filter.
    const ids = harness.presets.filter((x) => x.movable).map((x) => x.id);
    const before = moveTarget(ids, from.preset, p.id, dropsAfter(item, e.clientY));
    if (before !== null)
      post({
        type: 'move',
        harness: harness.id,
        preset: from.preset,
        ...(before ? { before } : {}),
      });
  });
}

/** A list row picks on click, Enter and Space. */
function activate(item: HTMLElement, pick: () => void): void {
  item.addEventListener('click', pick);
  item.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick();
    }
  });
}

function listItem(harness: PresetHarness, p: PresetRow): HTMLElement {
  const key = keyOf(harness.id, p.id);
  const selected = !!selection && keyOf(selection.harness, selection.preset) === key;
  const isDefault = sameRef(state?.defaultRef, { harness: harness.id, preset: p.id });
  // Not while filtering: the drop marks could not show where hidden presets are.
  const draggable = p.movable && harness.writable && !filter;
  const item = h(
    'div',
    {
      class: `item${selected ? ' selected' : ''}`,
      role: 'option',
      tabindex: '0',
      'aria-selected': String(selected),
      'data-row': key,
      'data-preset': p.id,
      ...(p.movable ? { 'data-movable': '' } : {}),
      ...(isDefault ? { 'data-default': '' } : {}),
      ...(p.isHarnessDefault ? { 'data-harness-default': '' } : {}),
      ...(p.isReview ? { 'data-review': '' } : {}),
      title: draggable ? 'Drag to change the order' : undefined,
    },
    h(
      'span',
      { class: 'item-text' },
      h('span', { class: 'item-name' }, p.label),
      h('span', { class: 'item-sub' }, p.subtitle),
    ),
    h('span', { class: 'dirty-dot', hidden: !(selected && isDirty()) }),
    h(
      'span',
      { class: 'role-icons' },
      isDefault ? h('span', { title: 'Default preset' }, icon('star-full', 'star')) : null,
      p.isHarnessDefault
        ? h('span', { title: `Picked with ${harness.name}` }, icon('pass-filled'))
        : null,
      p.isReview ? h('span', { title: 'Used for code reviews' }, icon('checklist')) : null,
      p.remoteControl ? h('span', { title: 'Starts Remote Control' }, icon('radio-tower')) : null,
    ),
  );
  activate(item, () => {
    choosePreset(harness.id, p.id);
  });
  if (draggable) makeDraggable(item, harness, p);
  return item;
}

function harnessGroup(harness: PresetHarness): HTMLElement | null {
  const shown = harness.presets.filter((p) => matches(harness, p));
  if (filter && !shown.length && !harness.name.toLowerCase().includes(filter)) return null;
  const add = iconButton(
    'add',
    harness.writable
      ? `Add a start preset for ${harness.name}`
      : (harness.readOnlyReason ?? 'Presets cannot be saved for this harness'),
    'add',
    () => {
      choosePreset(harness.id, undefined);
    },
  );
  add.dataset['harness'] = harness.id;
  add.disabled = !harness.writable;
  const harnessDefault = select(
    'harness-default',
    `Preset New Session selects when you pick ${harness.name}`,
    [
      { value: '', label: 'Harness defaults' },
      ...harness.presets.map((p) => ({ value: p.id, label: p.label })),
    ],
    harness.presets.find((p) => p.isHarnessDefault)?.id ?? '',
    (value) => {
      post({ type: 'setHarnessDefault', harness: harness.id, ...(value ? { preset: value } : {}) });
    },
  );
  harnessDefault.dataset['harness'] = harness.id;
  harnessDefault.disabled = harness.disabled;
  const newSelected = selection?.harness === harness.id && selection.preset === undefined;
  // A group per harness; only the presets are options of its listbox (the controls stay outside it).
  const options = [
    ...shown.map((p) => listItem(harness, p)),
    newSelected
      ? h(
          'div',
          {
            class: 'item selected',
            role: 'option',
            tabindex: '0',
            'aria-selected': 'true',
            'data-row': keyOf(harness.id, undefined),
          },
          h(
            'span',
            { class: 'item-text' },
            h('span', { class: 'item-name' }, form?.read().label.trim() || 'New preset'),
            h('span', { class: 'item-sub' }, 'Not saved yet'),
          ),
          h('span', { class: 'dirty-dot', hidden: !isDirty() }),
        )
      : null,
  ].filter((x): x is HTMLElement => x !== null);
  // The new preset's row opens its editor again (narrow layout: after Back), like the other rows.
  const newRow = newSelected ? options.at(-1) : undefined;
  if (newRow)
    activate(newRow, () => {
      choosePreset(harness.id, undefined);
    });
  return h(
    'div',
    {
      class: `group${harness.disabled ? ' disabled' : ''}`,
      role: 'group',
      'aria-label': harness.name,
      'data-harness': harness.id,
    },
    h(
      'div',
      { class: 'group-head' },
      h('span', { class: 'group-name' }, harness.name),
      h('span', { class: 'count' }, String(harness.presets.length)),
      harness.disabled ? h('span', { class: 'tag' }, 'Disabled') : null,
      h('span', { class: 'spacer' }),
      add,
    ),
    harness.disabled
      ? h('div', { class: 'group-sub' }, 'Turn it on in Manage Harnesses to load its settings.')
      : h('label', { class: 'group-sub' }, 'When picked in New Session: ', harnessDefault),
    options.length
      ? h(
          'div',
          { class: 'options', role: 'listbox', 'aria-label': `${harness.name} presets` },
          ...options,
        )
      : null,
    !harness.presets.length && !newSelected
      ? h('div', { class: 'empty' }, harness.disabled ? 'No presets.' : 'No presets yet.')
      : null,
  );
}

function render(): void {
  const s = state;
  if (!s) return;
  shadowBanner.hidden = !s.shadowed;
  errorBanner.textContent = error;
  errorBanner.hidden = !error;
  notes.replaceChildren(...s.staleNotes.map(staleNote));
  renderRoles(s);
  newButton.disabled = !s.harnesses.some((x) => x.writable);
  const groups = s.harnesses.map(harnessGroup).filter((g): g is HTMLElement => g !== null);
  list.replaceChildren(
    ...(groups.length ? groups : [h('div', { class: 'empty' }, 'No presets match the filter.')]),
  );
  const harness = harnessOf(form?.harness) ?? form?.lastHarness;
  if (form && harness) {
    if (harnessOf(form.harness)) form.lastHarness = harness;
    renderNotice(form);
    renderEditorState(form, harness, presetOf(harness, form.preset));
    if (detail.firstChild !== form.root) detail.replaceChildren(form.root);
    updateFooter();
  } else
    detail.replaceChildren(
      h(
        'div',
        { class: 'placeholder' },
        icon('settings'),
        h('div', {}, 'Select a preset to edit it, or add a new one.'),
      ),
    );
  sendDraft();
  document.body.classList.toggle('narrow', narrow);
  document.body.dataset['pane'] = narrow ? pane : 'both';
  scheduleReport();
}

/** The preset the user confirmed deleting: its removal drops the editor even with unsaved changes. */
let deletedHere: string | undefined;

/** The open editor's preset was deleted elsewhere: it becomes a new preset with the same values and edits. */
function keepAsNew(f: OpenForm, harness: PresetHarness): void {
  // The settings shown came from the deleted preset; a new preset starts from the harness defaults.
  if (f.fields) f.edited = { ...f.fields, ...f.edited };
  f.orphanOf = presetOf(f.lastHarness, f.preset)?.label ?? f.read().label;
  f.preset = undefined;
  f.version = '';
  f.key = keyOf(harness.id, undefined);
  f.root.dataset['form'] = f.key;
  f.initial = '';
  selection = { harness: harness.id, preset: undefined };
  if (harness.probed) requestFields(f);
}

/** A new state: keep the selection and its form unless the preset is gone or changed with no edits here. */
function applyState(next: PresetsState): void {
  state = next;
  error = '';
  if (selection) {
    const harness = harnessOf(selection.harness);
    const preset = presetOf(harness, selection.preset);
    const key = keyOf(selection.harness, selection.preset);
    if (preset && awaitingSaved === key) awaitingSaved = undefined;
    if (harness && !preset && awaitingSaved === key) {
      // Just saved as a new preset; this state was sent before the save: keep it selected.
    } else if (
      form &&
      isDirty(form) &&
      deletedHere !== key &&
      (!harness || (selection.preset !== undefined && !preset))
    ) {
      // Deleted elsewhere with unsaved changes here: they are kept (#240 review).
      if (harness && selection.preset !== undefined) keepAsNew(form, harness);
    } else if (!harness || (selection.preset !== undefined && !preset)) {
      // Deleted (here, or elsewhere without changes): its editor goes too.
      if (deletedHere === key) deletedHere = undefined;
      selection = undefined;
      form = undefined;
      pane = 'list';
    } else if (
      form?.key !== keyOf(selection.harness, selection.preset) ||
      (preset !== undefined && preset.version !== form.version && !isDirty())
    ) {
      rebuild();
      return;
    }
  }
  // #159: servers added or removed elsewhere: the open form's list follows (its choice stays).
  form?.mcp.set(form.mcp.read(), next.mcpServers);
  render();
  // A probe finished meanwhile: the open form can now offer the settings.
  if (form?.fields === null && harnessOf(form.harness)?.probed) requestFields(form);
}

new ResizeObserver(() => {
  const next = document.body.clientWidth < NARROW_PX;
  if (next !== narrow) {
    narrow = next;
    render();
  }
}).observe(document.body);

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
    rows: [...list.querySelectorAll<HTMLElement>('.item[data-preset]')].map((el) => ({
      key: el.dataset['row'] ?? '',
      label: el.querySelector('.item-name')?.textContent ?? '',
      subtitle: el.querySelector('.item-sub')?.textContent ?? '',
      isDefault: el.dataset['default'] !== undefined,
      isHarnessDefault: el.dataset['harnessDefault'] !== undefined,
      isReview: el.dataset['review'] !== undefined,
      movable: el.draggable,
    })),
    editing: form?.key ?? '',
    dirty: isDirty(),
    ...(form ? { values: (({ settings: _s, ...rest }) => rest)(form.read()) } : {}),
    pane: narrow ? pane : 'both',
    fields: form?.fields ?? {},
    defaultLabel: state?.defaultLabel ?? '',
    reviewLabels: state?.reviews.map((r) => r.label) ?? [],
    error: form && !form.errorLine.hidden ? form.errorLine.textContent : error,
    shadowed: !shadowBanner.hidden,
    untitledButtons: untitledButtons(document.body),
  };
  post({ type: 'rendered', ...rendered });
}

function testDrag(from: string, to: string, after: boolean): void {
  const source = document.querySelector<HTMLElement>(from);
  const target = document.querySelector<HTMLElement>(to);
  if (!source || !target) return;
  const rect = target.getBoundingClientRect();
  const clientY = after ? rect.bottom - 1 : rect.top + 1;
  const dataTransfer = new DataTransfer();
  source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
  target.dispatchEvent(
    new DragEvent('dragover', { bubbles: true, cancelable: true, clientY, dataTransfer }),
  );
  target.dispatchEvent(
    new DragEvent('drop', { bubbles: true, cancelable: true, clientY, dataTransfer }),
  );
  source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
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
    case 'testDrag':
      testDrag(msg.from, msg.to, msg.after);
      break;
    case 'testMcp':
      form?.mcp.choose(msg.value);
      break;
    case 'testMcpReset':
      form?.mcp.reset();
      break;
  }
  post({ type: 'testAck', seq: msg.seq });
  scheduleReport();
}

window.addEventListener('message', (e: MessageEvent<PresetsHostMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'state':
      testMode = msg.testMode;
      applyState(msg.state);
      return;
    case 'fields':
      if (form?.key === msg.form && form.request === msg.request) {
        if (msg.note !== undefined) showSettingsNote(form, msg.note);
        else renderFields(form, msg.fields, msg.setByPreset ?? []);
      }
      return;
    case 'error':
      // A refused delete (changed while confirming) leaves the preset: a later removal elsewhere keeps the edits.
      deletedHere = undefined;
      if (msg.form !== undefined && form?.key === msg.form) {
        form.saving = false;
        pendingLeave = undefined;
        showFormError(msg.message);
        updateFooter();
      } else {
        error = msg.message;
        render();
      }
      return;
    case 'saved': {
      if (form?.key !== msg.form) return;
      // Clean now; the state with the saved preset rebuilds the editor (it may have come first).
      form.saving = false;
      form.edited = {};
      form.initial = snapshot(form);
      form.orphanOf = undefined;
      updateFooter();
      const leave = pendingLeave;
      pendingLeave = undefined;
      if (leave) {
        leave.then();
        return;
      }
      selection = { harness: form.harness, preset: msg.preset };
      const row = presetOf(harnessOf(form.harness), msg.preset);
      if (!row) awaitingSaved = keyOf(form.harness, msg.preset);
      if (row && (form.preset === undefined || row.version !== form.version)) rebuild();
      else render();
      return;
    }
    case 'restoreDraft':
      restoreDraft(msg.draft);
      return;
    case 'deleting':
      deletedHere = keyOf(msg.harness, msg.preset);
      return;
    case 'leave': {
      const leave = pendingLeave;
      if (leave?.request !== msg.request) return;
      if (msg.choice === 'cancel') pendingLeave = undefined;
      else if (msg.choice === 'discard') {
        pendingLeave = undefined;
        leave.then();
      } else saveForm();
      return;
    }
    case 'testClick':
    case 'testInput':
    case 'testDrag':
    case 'testMcp':
    case 'testMcpReset':
      handleTest(msg);
      return;
  }
});

post({ type: 'ready' });
