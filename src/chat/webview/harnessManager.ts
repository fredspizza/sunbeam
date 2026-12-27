/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage Harnesses panel (#160): the configured harnesses (edit form, enable/disable, reset or remove, add a custom
 * one) and the ACP Registry browser (Popular, all agents, legacy or unavailable ones at the bottom). Runs in the
 * browser sandbox; the host validates every change and writes user settings.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import './harnessManager.css';
import { h, icon, untitledButtons } from './dom';
import {
  type ManagerAgent,
  type ManagerForm,
  type ManagerHarness,
  type ManagerHostMessage,
  type ManagerState,
  type ManagerWebviewMessage,
  type RenderedManager,
} from './harnessManagerProtocol';

interface VsCodeApi {
  postMessage(message: ManagerWebviewMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: ManagerWebviewMessage) => {
  vscode.postMessage(message);
};

/** `RenderedManager.editing` while a new custom harness is being created (no harness id contains "+"). */
const CREATING = '+new';
const EMPTY_FORM: ManagerForm = {
  displayName: '',
  command: '',
  args: null,
  env: [],
  cwdPolicy: '',
  instructionsMode: 'global',
  agentInstructions: '',
  presets: '',
  mcpServers: '',
};

let state: ManagerState | undefined;
let testMode = false;
let error = '';
let search = '';

// ---------------- the edit form ----------------

/** The open form: kept across state updates, so typing is never lost to a re-render. */
interface OpenForm {
  /** A new custom harness (#160 review: tracked apart from the id, since `new` is a valid harness id). */
  creating: boolean;
  /** The harness id; empty while creating. */
  id: string;
  root: HTMLElement;
  read(): { form: ManagerForm; newId?: string | undefined };
  errorLine: HTMLElement;
}
let openForm: OpenForm | undefined;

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
): HTMLButtonElement {
  const b = h(
    'button',
    { class: 'icon-button', title, 'aria-label': title, 'data-action': action },
    icon(codicon),
  );
  b.addEventListener('click', onClick);
  return b;
}

function row(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h(
    'label',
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

function textarea(
  name: string,
  value: string,
  rows: number,
  placeholder = '',
): HTMLTextAreaElement {
  const el = h('textarea', {
    class: 'field-input mono',
    name,
    rows: String(rows),
    placeholder,
    'aria-label': name,
    spellcheck: 'false',
  });
  el.value = value;
  return el;
}

function select(name: string, value: string, options: [string, string][]): HTMLSelectElement {
  const el = h('select', { class: 'field-input', name, 'aria-label': name });
  for (const [v, label] of options) el.append(h('option', { value: v }, label));
  el.value = value;
  return el;
}

/** One env row: the value masked until revealed (user decision on #160). */
function envRow(name: string, value: string, list: HTMLElement): HTMLElement {
  const nameInput = input('env-name', name, 'NAME');
  nameInput.classList.add('env-name');
  const valueInput = h('input', {
    class: 'field-input env-value',
    type: 'password',
    name: 'env-value',
    placeholder: 'value or ${env:NAME}',
    'aria-label': 'Value',
    autocomplete: 'off',
  });
  valueInput.value = value;
  const reveal = iconButton('eye', 'Show the value', 'reveal-env', () => {
    const masked = valueInput.type === 'password';
    valueInput.type = masked ? 'text' : 'password';
    reveal.replaceChildren(icon(masked ? 'eye-closed' : 'eye'));
    reveal.title = masked ? 'Hide the value' : 'Show the value';
    reveal.setAttribute('aria-label', reveal.title);
    scheduleReport();
  });
  const el = h('div', { class: 'env-row' }, nameInput, valueInput, reveal);
  el.append(
    iconButton('close', 'Remove this variable', 'remove-env', () => {
      el.remove();
      if (!list.children.length)
        list.append(h('div', { class: 'muted env-empty' }, 'No variables.'));
      scheduleReport();
    }),
  );
  return el;
}

/** One argument, exactly as typed (#160 review: empty and space-padded arguments survive a Save). */
function argRow(value: string, list: HTMLElement): HTMLElement {
  const el = h('div', { class: 'env-row arg-row' });
  const field = input('arg', value, 'argument');
  field.classList.add('arg-value');
  el.append(
    field,
    iconButton('close', 'Remove this argument', 'remove-arg', () => {
      el.remove();
      scheduleReport();
    }),
  );
  list.append(el);
  return el;
}

/**
 * The arguments: one field per argument. A built-in or registry harness keeps its default arguments until
 * "Replace the default arguments" is ticked; they then replace only the agent's arguments (the package runner's
 * stay).
 */
function argsEditor(
  initial: string[] | null,
  overridable: boolean,
): { root: HTMLElement; read(): string[] | null } {
  const list = h('div', { class: 'env-list arg-list' });
  for (const a of initial ?? []) argRow(a, list);
  const add = button('Add Argument', 'Add an argument', 'add-arg', () => {
    argRow('', list).querySelector('input')?.focus();
    scheduleReport();
  });
  const replace = h('input', {
    type: 'checkbox',
    name: 'replace-args',
    'aria-label': 'Replace the default arguments',
  });
  replace.checked = initial !== null;
  const body = h('span', { class: 'stack' }, list, h('span', {}, add));
  const sync = () => {
    body.hidden = overridable && !replace.checked;
  };
  replace.addEventListener('change', () => {
    sync();
    scheduleReport();
  });
  sync();
  const values = () =>
    [...list.querySelectorAll<HTMLInputElement>('.arg-value')].map((i) => i.value);
  return {
    root: h(
      'span',
      { class: 'stack' },
      overridable
        ? h('label', { class: 'check' }, replace, ' Replace the default arguments')
        : null,
      body,
    ),
    read: () => {
      if (overridable) return replace.checked ? values() : null;
      const v = values();
      return v.length ? v : null;
    },
  };
}

function buildForm(harness: ManagerHarness | undefined): OpenForm {
  const creating = harness === undefined;
  const id = harness?.id ?? '';
  const form = harness?.form ?? EMPTY_FORM;
  const idInput = input('id', '', 'my-agent');
  const displayName = input('displayName', form.displayName, harness?.name ?? 'My Agent');
  const command = input(
    'command',
    form.command,
    harness && !harness.needsCommand ? 'Default: the ACP Registry launch' : 'Executable (required)',
  );
  const args = argsEditor(form.args, harness !== undefined && !harness.needsCommand);
  const envList = h('div', { class: 'env-list' });
  for (const e of form.env) envList.append(envRow(e.name, e.value, envList));
  if (!form.env.length) envList.append(h('div', { class: 'muted env-empty' }, 'No variables.'));
  const addEnv = button('Add Variable', 'Add an environment variable', 'add-env', () => {
    envList.querySelector('.env-empty')?.remove();
    envList.append(envRow('', '', envList));
    scheduleReport();
  });
  const cwd = select('cwdPolicy', form.cwdPolicy, [
    ['', 'Default (the session folder)'],
    ['session', 'The session folder'],
    ['workspace', 'The first workspace folder'],
    ['home', 'Your home folder'],
  ]);
  const mode = select('instructionsMode', form.instructionsMode, [
    ['global', 'Use the global setting'],
    ['custom', 'Use this text'],
    ['off', 'None'],
  ]);
  const instructions = textarea('agentInstructions', form.agentInstructions, 4);
  const syncInstructions = () => {
    instructions.hidden = mode.value !== 'custom';
  };
  mode.addEventListener('change', syncInstructions);
  syncInstructions();
  const presets = textarea(
    'presets',
    form.presets,
    4,
    '[ { "id": "…", "label": "…", "configOptions": {} } ]',
  );
  const mcpServers = textarea('mcpServers', form.mcpServers, 4, '{ "name": { "command": "…" } }');
  const errorLine = h('div', { class: 'error-line', role: 'alert' });
  errorLine.hidden = true;
  const read = (): { form: ManagerForm; newId?: string | undefined } => ({
    form: {
      displayName: displayName.value,
      command: command.value,
      args: args.read(),
      env: [...envList.querySelectorAll('.env-row')].map((r) => ({
        name: r.querySelector<HTMLInputElement>('.env-name')?.value ?? '',
        value: r.querySelector<HTMLInputElement>('.env-value')?.value ?? '',
      })),
      cwdPolicy: cwd.value as ManagerForm['cwdPolicy'],
      instructionsMode: mode.value as ManagerForm['instructionsMode'],
      agentInstructions: instructions.value,
      presets: presets.value,
      mcpServers: mcpServers.value,
    },
    ...(creating ? { newId: idInput.value } : {}),
  });
  const root = h(
    'div',
    {
      class: 'edit-form',
      'data-form': creating ? undefined : id,
      'data-form-mode': creating ? 'create' : 'edit',
    },
    creating ? row('Id', idInput, 'Letters, digits, ".", "_" or "-"') : null,
    row('Name', displayName),
    row(
      'Command',
      command,
      harness && !harness.needsCommand ? 'Replaces the usual launch when set.' : undefined,
    ),
    h(
      'div',
      { class: 'form-row' },
      h('span', { class: 'form-label' }, 'Arguments'),
      h('span', { class: 'form-control' }, args.root),
    ),
    h(
      'div',
      { class: 'form-row' },
      h('span', { class: 'form-label' }, 'Environment'),
      h('span', { class: 'form-control' }, envList, h('span', {}, addEnv)),
    ),
    row('Working folder', cwd),
    row('Agent instructions', h('span', { class: 'stack' }, mode, instructions)),
    row('Presets (JSON)', presets, 'Named start options offered in New Session.'),
    row('MCP servers (JSON)', mcpServers, 'Servers by name, sent when a session starts.'),
    errorLine,
    h(
      'div',
      { class: 'form-buttons' },
      button('Cancel', 'Close the form without saving', 'cancel-edit', closeForm),
      button(
        'Save',
        'Save to your user settings',
        'save',
        () => {
          const { form: values, newId } = read();
          post({ type: 'save', id, form: values, ...(newId !== undefined ? { newId } : {}) });
        },
        'primary',
      ),
    ),
  );
  return { creating, id, root, read, errorLine };
}

function openEditor(harness: ManagerHarness | undefined): void {
  closeForm();
  openForm = buildForm(harness);
  render();
  openForm.root.querySelector<HTMLElement>('input, textarea, select')?.focus();
}

function closeForm(): void {
  openForm?.root.remove();
  openForm = undefined;
  render();
}

function showFormError(message: string): void {
  if (!openForm) return;
  openForm.errorLine.textContent = message;
  openForm.errorLine.hidden = !message;
  scheduleReport();
}

// ---------------- layout ----------------

const shadowBanner = h(
  'div',
  { class: 'banner' },
  icon('info'),
  ' This workspace sets its own harness list, which replaces your user list here. Changes saved in this panel ' +
    'apply in your other workspaces.',
);
const errorBanner = h('div', { class: 'error-line', role: 'alert' });
const harnessList = h('div', { class: 'harness-list' });
const searchInput = h('input', {
  class: 'field-input',
  type: 'search',
  placeholder: 'Search agents',
  'aria-label': 'Search agents',
});
searchInput.addEventListener('input', () => {
  search = searchInput.value.trim().toLowerCase();
  renderAgents();
});
const registryStatus = h('span', { class: 'muted' });
const agentList = h('div', { class: 'agent-list' });

document.body.append(
  h(
    'div',
    { class: 'page' },
    h(
      'div',
      { class: 'section-head' },
      h('h2', {}, 'Configured Harnesses'),
      h('span', { class: 'spacer' }),
      button(
        'Add Custom Harness…',
        'Add a harness that launches your own command',
        'add-custom',
        () => {
          openEditor(undefined);
        },
      ),
      iconButton('json', 'Open your settings.json', 'open-settings', () => {
        post({ type: 'openSettingsJson' });
      }),
    ),
    shadowBanner,
    errorBanner,
    harnessList,
    h(
      'div',
      { class: 'section-head' },
      h('h2', {}, 'ACP Registry'),
      registryStatus,
      h('span', { class: 'spacer' }),
      iconButton('refresh', 'Fetch the ACP Registry again', 'refresh', () => {
        post({ type: 'refresh' });
      }),
    ),
    searchInput,
    agentList,
  ),
);

function harnessRow(harness: ManagerHarness): HTMLElement {
  const actions: HTMLElement[] = [
    button('Edit', `Edit ${harness.name} in your user settings`, 'edit', () => {
      openEditor(harness);
    }),
    button(
      harness.disabled ? 'Enable' : 'Disable',
      harness.disabled
        ? 'Offer it in New Session again'
        : 'Leave it out of New Session (its sessions still reconnect)',
      harness.disabled ? 'enable' : 'disable',
      () => {
        post({ type: 'setEnabled', id: harness.id, enabled: harness.disabled });
      },
    ),
  ];
  if (harness.hasUserEntry)
    actions.push(
      harness.builtin
        ? button('Reset', 'Remove your settings for this built-in harness', 'reset', () => {
            post({ type: 'remove', id: harness.id });
          })
        : button('Remove', 'Remove this harness from your user settings', 'remove', () => {
            post({ type: 'remove', id: harness.id });
          }),
    );
  return h(
    'div',
    { class: `harness${harness.disabled ? ' disabled' : ''}`, 'data-harness': harness.id },
    h(
      'div',
      { class: 'harness-head' },
      h('span', { class: 'harness-name' }, harness.name),
      h('span', { class: 'muted mono' }, harness.id),
      h('span', { class: 'badge' }, harness.source),
      harness.version ? h('span', { class: 'muted' }, `v${harness.version}`) : null,
      harness.agent
        ? h(
            'span',
            { class: 'muted', title: 'Reported by the agent when Sunbeam last checked it' },
            `· ${harness.agent}`,
          )
        : null,
      harness.disabled ? h('span', { class: 'badge warn' }, 'Disabled') : null,
      h('span', { class: 'spacer' }),
      ...actions,
    ),
    h(
      'div',
      { class: `harness-launch mono${harness.launchError ? ' error-text' : ' muted'}` },
      harness.launch,
    ),
  );
}

const GROUP_TITLES: Record<ManagerAgent['group'], string> = {
  popular: 'Popular',
  available: 'All Agents',
  other: 'Legacy or not available here',
};

function agentRow(agent: ManagerAgent): HTMLElement {
  const action = agent.addedAs
    ? h(
        'span',
        { class: 'badge', 'data-state': 'added' },
        agent.addedAs.builtin
          ? `Built-in: ${agent.addedAs.name}`
          : `Added as ${agent.addedAs.name}`,
      )
    : button(
        'Add',
        agent.addable
          ? `Add ${agent.name} to your harnesses`
          : (agent.note ?? 'Not available here'),
        'add',
        () => {
          post({ type: 'add', agentId: agent.agentId });
        },
        'primary',
      );
  if (action instanceof HTMLButtonElement) action.disabled = !agent.addable;
  return h(
    'div',
    { class: `agent${agent.group === 'other' ? ' dimmed' : ''}`, 'data-agent': agent.agentId },
    h(
      'div',
      { class: 'harness-head' },
      h('span', { class: 'harness-name' }, agent.name),
      h('span', { class: 'muted mono' }, agent.agentId),
      agent.version ? h('span', { class: 'muted' }, `v${agent.version}`) : null,
      ...agent.kinds.map((k) => h('span', { class: 'badge' }, k)),
      h('span', { class: 'spacer' }),
      action,
    ),
    agent.description ? h('div', { class: 'muted description' }, agent.description) : null,
    agent.note && agent.note !== `Legacy: ${agent.description ?? ''}`
      ? h('div', { class: 'note' }, agent.note)
      : null,
  );
}

function renderAgents(): void {
  const agents = (state?.agents ?? []).filter(
    (a) =>
      !search || `${a.name} ${a.agentId} ${a.description ?? ''}`.toLowerCase().includes(search),
  );
  const groups: HTMLElement[] = [];
  for (const group of ['popular', 'available', 'other'] as const) {
    const rows = agents.filter((a) => a.group === group);
    if (!rows.length) continue;
    groups.push(
      h(
        'div',
        { class: 'agent-group', 'data-group': group },
        h('h3', {}, GROUP_TITLES[group]),
        ...rows.map(agentRow),
      ),
    );
  }
  agentList.replaceChildren(
    ...(groups.length
      ? groups
      : [
          h(
            'div',
            { class: 'muted' },
            state?.agents.length ? 'No agent matches.' : 'No agents to show.',
          ),
        ]),
  );
  scheduleReport();
}

function render(): void {
  if (!state) return;
  shadowBanner.hidden = !state.shadowed;
  errorBanner.textContent = error;
  errorBanner.hidden = !error;
  registryStatus.textContent = state.registryStatus;
  const rows = state.harnesses.map(harnessRow);
  harnessList.replaceChildren(...rows);
  if (openForm) {
    const formId = openForm.id;
    const at = openForm.creating ? undefined : rows.find((r) => r.dataset['harness'] === formId);
    if (at) at.append(openForm.root);
    else if (openForm.creating) harnessList.prepend(openForm.root);
    // The harness is gone (removed elsewhere): its form goes too.
    else openForm = undefined;
  }
  renderAgents();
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
  const rendered: RenderedManager = {
    harnesses: [...harnessList.querySelectorAll<HTMLElement>('.harness')].map((el) => ({
      id: el.dataset['harness'] ?? '',
      name: el.querySelector('.harness-name')?.textContent ?? '',
      source: el.querySelector('.badge')?.textContent ?? '',
      disabled: el.classList.contains('disabled'),
      actions: [...el.querySelectorAll<HTMLElement>(':scope > .harness-head button')].map(
        (b) => b.dataset['action'] ?? '',
      ),
    })),
    agents: [...agentList.querySelectorAll<HTMLElement>('.agent')].map((el) => {
      const add = el.querySelector<HTMLButtonElement>('button[data-action="add"]');
      return {
        group: el.closest<HTMLElement>('.agent-group')?.dataset['group'] ?? '',
        agentId: el.dataset['agent'] ?? '',
        state: add ? (add.disabled ? 'unavailable' : 'add') : 'added',
        note: el.querySelector('.note')?.textContent ?? '',
      };
    }),
    editing: openForm ? (openForm.creating ? CREATING : openForm.id) : '',
    envMasked: openForm
      ? [...openForm.root.querySelectorAll<HTMLInputElement>('.env-value')].map(
          (i) => i.type === 'password',
        )
      : [],
    error: openForm && !openForm.errorLine.hidden ? openForm.errorLine.textContent : error,
    shadowed: !shadowBanner.hidden,
    untitledButtons: untitledButtons(document.body),
  };
  post({ type: 'rendered', ...rendered });
}

function handleTest(msg: Extract<ManagerHostMessage, { seq: number }>): void {
  switch (msg.type) {
    case 'testClick':
      document.querySelector<HTMLElement>(msg.selector)?.click();
      break;
    case 'testInput': {
      const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
        msg.selector,
      );
      if (el) {
        el.value = msg.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      break;
    }
  }
  post({ type: 'testAck', seq: msg.seq });
  scheduleReport();
}

window.addEventListener('message', (e: MessageEvent<ManagerHostMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'state':
      testMode = msg.testMode;
      state = msg.state;
      error = '';
      render();
      return;
    case 'error':
      if (msg.id !== undefined && openForm?.id === msg.id) showFormError(msg.message);
      else {
        error = msg.message;
        render();
      }
      return;
    case 'saved':
      if (openForm?.id === msg.id) closeForm();
      return;
    case 'testClick':
    case 'testInput':
      handleTest(msg);
      return;
  }
});

post({ type: 'ready' });
