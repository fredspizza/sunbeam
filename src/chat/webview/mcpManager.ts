/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage MCP Servers panel (#159 PR B): the user, workspace and managed servers (add with a scope choice, edit and
 * rename, default-set toggle, remove) and, read-only, each workspace folder's `.mcp.json` and the harnesses' own
 * servers. Runs in the browser sandbox; the host validates every change and writes it.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import './harnessManager.css';
import './mcpManager.css';
import { h, icon, untitledButtons } from './dom';
import {
  type McpFormView,
  type McpManagerHostMessage,
  type McpManagerState,
  type McpManagerWebviewMessage,
  type McpMarketplaceView,
  type McpReadOnlyRow,
  type McpRegistryDetail,
  type McpRegistryVariableView,
  type McpResultGroup,
  type McpScopeView,
  type McpServerRow,
  type RenderedMcpManager,
} from './mcpManagerProtocol';

interface VsCodeApi {
  postMessage(message: McpManagerWebviewMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: McpManagerWebviewMessage) => {
  // A new action replaces the last error; a state update does not clear it (#159 review).
  if (
    message.type !== 'rendered' &&
    message.type !== 'testAck' &&
    message.type !== 'ready' &&
    error
  ) {
    error = '';
    render();
  }
  vscode.postMessage(message);
};

/** The key of the new-server form (no `<scope>:<name>` key starts with "+"). */
const CREATING = '+new';
const SCOPE_TITLE: Record<McpScopeView, string> = {
  managed: 'Managed',
  workspace: 'Workspace',
  user: 'User',
};
const EMPTY_FORM: McpFormView = {
  name: '',
  transport: 'stdio',
  command: '',
  args: [],
  env: [],
  url: '',
  headers: [],
  inDefault: true,
};

let state: McpManagerState | undefined;
let testMode = false;
let error = '';

const keyOf = (scope: McpScopeView, name: string) => `${scope}:${name}`;

// ---------------- controls ----------------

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

/**
 * Values with line breaks, by field: a single-line input drops them when filled in, so a value left as shown reads
 * back as the original (#159 review).
 */
const originals = new WeakMap<HTMLInputElement, string>();

function setValue(el: HTMLInputElement, value: string): void {
  el.value = value;
  if (/[\r\n]/.test(value)) originals.set(el, value);
}

/** A field's value; the original one, line breaks and all, when it was not changed. */
function valueOf(el: HTMLInputElement): string {
  const original = originals.get(el);
  return el.value === original?.replace(/[\r\n]/g, '') ? original : el.value;
}

function input(name: string, value: string, placeholder = ''): HTMLInputElement {
  const el = h('input', {
    class: 'field-input',
    type: 'text',
    name,
    placeholder,
    'aria-label': name,
  });
  setValue(el, value);
  return el;
}

function select(name: string, value: string, options: [string, string][]): HTMLSelectElement {
  const el = h('select', { class: 'field-input', name, 'aria-label': name });
  for (const [v, label] of options) el.append(h('option', { value: v }, label));
  el.value = value;
  return el;
}

/** A list of name/value rows (env or headers), values masked until revealed (as in Manage Harnesses). */
function pairEditor(
  kind: 'env' | 'header',
  initial: readonly { name: string; value: string }[],
): { root: HTMLElement; read(): { name: string; value: string }[] } {
  const list = h('div', { class: 'env-list', 'data-pairs': kind });
  const empty = () =>
    h('div', { class: 'muted env-empty' }, kind === 'env' ? 'No variables.' : 'No headers.');
  const addRow = (name: string, value: string) => {
    list.querySelector('.env-empty')?.remove();
    const nameInput = input(`${kind}-name`, name, kind === 'env' ? 'NAME' : 'Header');
    nameInput.classList.add('pair-name');
    const valueInput = h('input', {
      class: 'field-input pair-value',
      type: 'password',
      name: `${kind}-value`,
      placeholder: '${env:NAME}',
      'aria-label': 'Value',
      autocomplete: 'off',
    });
    setValue(valueInput, value);
    const reveal = iconButton('eye', 'Show the value', `reveal-${kind}`, () => {
      const masked = valueInput.type === 'password';
      valueInput.type = masked ? 'text' : 'password';
      reveal.replaceChildren(icon(masked ? 'eye-closed' : 'eye'));
      reveal.title = masked ? 'Hide the value' : 'Show the value';
      reveal.setAttribute('aria-label', reveal.title);
    });
    const el = h('div', { class: 'env-row' }, nameInput, valueInput, reveal);
    el.append(
      iconButton(
        'close',
        kind === 'env' ? 'Remove this variable' : 'Remove this header',
        `remove-${kind}`,
        () => {
          el.remove();
          if (!list.children.length) list.append(empty());
          scheduleReport();
        },
      ),
    );
    list.append(el);
    return nameInput;
  };
  for (const p of initial) addRow(p.name, p.value);
  if (!initial.length) list.append(empty());
  const add = button(
    kind === 'env' ? 'Add Variable' : 'Add Header',
    kind === 'env' ? 'Add an environment variable' : 'Add an HTTP header',
    `add-${kind}`,
    () => {
      addRow('', '').focus();
      scheduleReport();
    },
  );
  return {
    root: h('span', { class: 'stack' }, list, h('span', {}, add)),
    read: () =>
      [...list.querySelectorAll('.env-row')].map((r) => ({
        name: r.querySelector<HTMLInputElement>('.pair-name')?.value ?? '',
        value: ((el) => (el ? valueOf(el) : ''))(r.querySelector<HTMLInputElement>('.pair-value')),
      })),
  };
}

/** The arguments, one field each, exactly as typed. */
function argsEditor(initial: readonly string[]): { root: HTMLElement; read(): string[] } {
  const list = h('div', { class: 'env-list arg-list' });
  const addRow = (value: string) => {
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
    return field;
  };
  for (const a of initial) addRow(a);
  const add = button('Add Argument', 'Add an argument', 'add-arg', () => {
    addRow('').focus();
    scheduleReport();
  });
  return {
    root: h('span', { class: 'stack' }, list, h('span', {}, add)),
    read: () => [...list.querySelectorAll<HTMLInputElement>('.arg-value')].map(valueOf),
  };
}

// ---------------- the edit form ----------------

/** The open form: kept across state updates, so typing is never lost to a re-render. */
interface OpenForm {
  key: string;
  /** The server being edited; undefined for a new one. */
  server: McpServerRow | undefined;
  root: HTMLElement;
  errorLine: HTMLElement;
  scopes: McpScopeView[];
  /** Install (#159 PR C): the variables the registry entry needs. */
  notes: McpRegistryVariableView[];
}
let openForm: OpenForm | undefined;

/** A registry entry the Add form starts from (Install). */
interface Prefill {
  form: McpFormView;
  source: string;
  notes: McpRegistryVariableView[];
}

/** What an install needs from the user: the variables to set in the environment, and the ones left out. */
function installNotes(prefill: Prefill): HTMLElement {
  const toSet = prefill.notes.filter((v) => v.written?.includes('${env:'));
  const required = prefill.notes.filter((v) => v.written === undefined && v.required);
  const left = prefill.notes.filter((v) => v.written === undefined && !v.required);
  const item = (v: McpRegistryVariableView) =>
    h(
      'li',
      { 'data-variable': v.name },
      h('code', {}, v.name),
      [v.secret ? 'secret' : '', v.required ? 'required' : ''].filter(Boolean).length
        ? ` (${[v.secret ? 'secret' : '', v.required ? 'required' : ''].filter(Boolean).join(', ')})`
        : '',
      v.description ? ` — ${v.description}` : '',
    );
  return h(
    'div',
    { class: 'install-notes' },
    h('div', {}, `From ${prefill.source}. Check the fields, choose the scope and Save.`),
    toSet.length
      ? h(
          'div',
          {},
          'Set these environment variables before a session starts (Sunbeam reads them as ${env:NAME}):',
          h('ul', {}, ...toSet.map(item)),
        )
      : null,
    required.length
      ? h(
          'div',
          { 'data-required': '' },
          'Required, add these to the arguments or fields yourself:',
          h('ul', {}, ...required.map(item)),
        )
      : null,
    left.length
      ? h('div', { class: 'muted' }, 'Optional, not set:', h('ul', {}, ...left.map(item)))
      : null,
  );
}

function buildForm(server: McpServerRow | undefined, prefill?: Prefill): OpenForm {
  const creating = server === undefined;
  const key = creating ? CREATING : keyOf(server.scope, server.key);
  const form = server?.form ?? prefill?.form ?? EMPTY_FORM;
  const scopes: McpScopeView[] = creating
    ? ['managed', 'user', ...(state?.canWriteWorkspace ? (['workspace'] as const) : [])]
    : [server.scope];
  const scope = select(
    'scope',
    scopes[0] ?? 'managed',
    scopes.map((s) => [
      s,
      s === 'managed'
        ? 'Managed (this machine, outside settings)'
        : s === 'user'
          ? 'User settings'
          : 'Workspace settings',
    ]),
  );
  scope.disabled = !creating;
  const name = input('name', form.name, 'my-server');
  const transport = select('transport', form.transport, [
    ['stdio', 'stdio (runs a command)'],
    ['http', 'http'],
    ['sse', 'sse'],
  ]);
  const command = input('command', form.command, 'npx');
  const args = argsEditor(form.args);
  const env = pairEditor('env', form.env);
  const url = input('url', form.url, 'https://example.com/mcp');
  const headers = pairEditor('header', form.headers);
  const inDefault = h('input', {
    type: 'checkbox',
    name: 'inDefault',
    'aria-label': 'In the default set',
  });
  inDefault.checked = form.inDefault;
  const stdioRows = h(
    'div',
    { class: 'stack', 'data-for': 'stdio' },
    row('Command', command),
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
      h('span', { class: 'form-control' }, env.root),
    ),
  );
  const remoteRows = h(
    'div',
    { class: 'stack', 'data-for': 'remote' },
    row('URL', url),
    h(
      'div',
      { class: 'form-row' },
      h('span', { class: 'form-label' }, 'Headers'),
      h('span', { class: 'form-control' }, headers.root),
    ),
  );
  const sync = () => {
    stdioRows.hidden = transport.value !== 'stdio';
    remoteRows.hidden = transport.value === 'stdio';
  };
  transport.addEventListener('change', sync);
  sync();
  const errorLine = h('div', { class: 'error-line', role: 'alert' });
  errorLine.hidden = true;
  const read = (): McpFormView => ({
    name: name.value,
    transport: transport.value as McpFormView['transport'],
    command: valueOf(command),
    args: args.read(),
    env: env.read(),
    url: valueOf(url),
    headers: headers.read(),
    inDefault: inDefault.checked,
  });
  const root = h(
    'div',
    { class: 'edit-form', 'data-form': key },
    prefill ? installNotes(prefill) : null,
    row(
      'Scope',
      scope,
      creating ? 'Fixed once the server is created.' : 'A server keeps its scope.',
    ),
    row(
      'Name',
      name,
      creating ? undefined : 'Renaming also renames it in the presets that list it.',
    ),
    row('Transport', transport),
    stdioRows,
    remoteRows,
    h(
      'label',
      { class: 'form-row' },
      h('span', { class: 'form-label' }, 'Default set'),
      h(
        'span',
        { class: 'form-control' },
        h('span', { class: 'check' }, inDefault, ' Sessions using the default set get this server'),
      ),
    ),
    h(
      'div',
      { class: 'muted hint' },
      'Secret values must be ${env:NAME} templates; Sunbeam fills them in from the environment.',
    ),
    errorLine,
    h(
      'div',
      { class: 'form-buttons' },
      button('Cancel', 'Close the form without saving', 'cancel-edit', closeForm),
      button(
        'Save',
        'Save this server',
        'save',
        () => {
          post({
            type: 'save',
            key,
            scope: scope.value as McpScopeView,
            form: read(),
            ...(server ? { original: server.key, revision: server.revision } : {}),
          });
        },
        'primary',
      ),
    ),
  );
  return { key, server, root, errorLine, scopes, notes: prefill?.notes ?? [] };
}

function openEditor(server: McpServerRow | undefined, prefill?: Prefill): void {
  closeForm();
  openForm = buildForm(server, prefill);
  render();
  if (prefill) openForm.root.scrollIntoView({ block: 'nearest' });
  openForm.root
    .querySelector<HTMLElement>('input:not([disabled]), select:not([disabled])')
    ?.focus();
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

const errorBanner = h('div', { class: 'error-line', role: 'alert' });
const problemsBanner = h('div', { class: 'banner' });
const serverList = h('div', { class: 'harness-list' });
const mcpJsonList = h('div', { class: 'harness-list' });
const harnessList = h('div', { class: 'harness-list' });

// ---------------- Discover and Marketplaces (#159 PR C) ----------------

let searchSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let groups: McpResultGroup[] = [];
/** The query of the results shown: Load More asks for more of it, not of what is typed since. */
let searchQuery = '';
/** Marketplaces with a Load More in flight: their button is disabled until it answers. */
const loadingMore = new Set<string>();
let shownDetail: McpRegistryDetail | undefined;
const searchInput = h('input', {
  class: 'field-input',
  type: 'search',
  name: 'mcp-search',
  placeholder: 'Search the marketplaces',
  'aria-label': 'Search the marketplaces',
});
const resultList = h('div', { class: 'harness-list', 'data-results': '' });
const detailPane = h('div', { class: 'registry-detail' });
const marketplaceList = h('div', { class: 'harness-list' });
const marketplaceUrl = h('input', {
  class: 'field-input',
  type: 'text',
  name: 'marketplace-url',
  placeholder: 'https://mcp.example.com',
  'aria-label': 'Marketplace URL',
});
const marketplaceError = h('div', { class: 'error-line', role: 'alert' });
marketplaceError.hidden = true;

function search(force = false): void {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = undefined;
  searchQuery = searchInput.value;
  loadingMore.clear();
  post({ type: 'search', seq: ++searchSeq, query: searchQuery, ...(force ? { force } : {}) });
  resultList.replaceChildren(h('div', { class: 'muted' }, 'Searching…'));
}
searchInput.addEventListener('input', () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    search();
  }, 300);
});

const discover = h(
  'details',
  { class: 'section', 'data-section': 'discover' },
  h('summary', { class: 'section-head' }, h('h2', {}, 'Discover')),
  h(
    'div',
    { class: 'muted' },
    'Servers from the enabled marketplaces. Install opens the Add form filled in; nothing is saved until you Save.',
  ),
  h(
    'div',
    { class: 'search-row' },
    searchInput,
    iconButton('refresh', 'Search again, not from the cache', 'search-refresh', () => {
      search(true);
    }),
  ),
  resultList,
  detailPane,
);
let discovered = false;
discover.addEventListener('toggle', () => {
  // The first search runs when the section is opened: just opening the tab never calls a marketplace.
  if (discover.open && !discovered) {
    discovered = true;
    search();
  }
});

const marketplacesSection = h(
  'details',
  { class: 'section', 'data-section': 'marketplaces' },
  h('summary', { class: 'section-head' }, h('h2', {}, 'Marketplaces')),
  h(
    'div',
    { class: 'muted' },
    'MCP registries Discover searches (the sunbeam.mcp.marketplaces.* and sunbeam.mcp.customMarketplaces settings). ' +
      'Registries that need a token are not supported yet.',
  ),
  marketplaceList,
  h(
    'div',
    { class: 'search-row' },
    marketplaceUrl,
    button(
      'Add Marketplace',
      'Add an MCP Registry URL to your user settings',
      'add-marketplace',
      () => {
        post({ type: 'addMarketplace', url: marketplaceUrl.value });
      },
    ),
  ),
  marketplaceError,
);

function marketplaceRow(m: McpMarketplaceView): HTMLElement {
  const box = h('input', {
    type: 'checkbox',
    name: 'marketplace-enabled',
    'aria-label': `Search ${m.label}`,
  });
  box.checked = m.enabled;
  box.disabled = !m.canChange;
  box.addEventListener('change', () => {
    post({ type: 'setMarketplace', id: m.id, enabled: box.checked });
  });
  return h(
    'div',
    { class: 'harness', 'data-marketplace': m.id },
    h(
      'div',
      { class: 'harness-head' },
      h('label', { class: 'check' }, box, h('span', { class: 'harness-name' }, m.label)),
      m.builtin ? h('span', { class: 'badge' }, 'Built-in') : null,
      m.fromWorkspace ? h('span', { class: 'badge warn' }, 'From this workspace') : null,
      h('span', { class: 'muted mono' }, m.id),
      h('span', { class: 'spacer' }),
      m.builtin
        ? null
        : ((b) => {
            b.disabled = !m.canChange;
            return b;
          })(
            iconButton('trash', `Remove ${m.label}`, 'remove-marketplace', () => {
              post({ type: 'removeMarketplace', id: m.id });
            }),
          ),
    ),
  );
}

function renderResults(): void {
  if (!groups.length) {
    resultList.replaceChildren(
      h('div', { class: 'muted' }, 'No marketplace is enabled. Turn one on under Marketplaces.'),
    );
    return;
  }
  resultList.replaceChildren(
    ...groups.map((g) =>
      h(
        'div',
        { class: 'result-group', 'data-group': g.id },
        h('div', { class: 'harness-head' }, h('span', { class: 'harness-name' }, g.label)),
        g.error ? h('div', { class: 'error-text' }, g.error) : null,
        !g.error && !g.servers.length ? h('div', { class: 'muted' }, 'Nothing found.') : null,
        ...g.servers.map((sv) =>
          h(
            'div',
            { class: 'harness registry-server', 'data-registry': sv.name },
            h(
              'div',
              { class: 'harness-head' },
              h('span', { class: 'harness-name' }, sv.title),
              sv.status !== 'active' ? h('span', { class: 'badge warn' }, sv.status) : null,
              h('span', { class: 'spacer' }),
              button('Details', `Show ${sv.title}`, 'registry-detail', () => {
                post({ type: 'detail', id: g.id, name: sv.name });
              }),
            ),
            h(
              'div',
              { class: 'mono muted' },
              [sv.name, sv.version, sv.publisher].filter(Boolean).join(' · '),
            ),
            sv.description ? h('div', {}, sv.description) : null,
          ),
        ),
        g.nextCursor ? loadMoreButton(g) : null,
      ),
    ),
  );
}

function loadMoreButton(g: McpResultGroup): HTMLButtonElement {
  const b = button('Load More', `Show more servers from ${g.label}`, 'load-more', () => {
    if (loadingMore.has(g.id) || !g.nextCursor) return;
    loadingMore.add(g.id);
    b.disabled = true;
    post({ type: 'loadMore', seq: searchSeq, id: g.id, query: searchQuery, cursor: g.nextCursor });
  });
  b.disabled = loadingMore.has(g.id);
  return b;
}

function renderDetail(): void {
  const d = shownDetail;
  if (!d) {
    detailPane.replaceChildren();
    return;
  }
  const link = (label: string, url: string | undefined, action: string) =>
    url
      ? button(label, url, action, () => {
          post({ type: 'openLink', url });
        })
      : null;
  detailPane.replaceChildren(
    h(
      'div',
      { class: 'harness', 'data-detail': d.name },
      h(
        'div',
        { class: 'harness-head' },
        h('span', { class: 'harness-name' }, d.title),
        h('span', { class: 'badge' }, d.marketplaceLabel),
        d.status !== 'active' ? h('span', { class: 'badge warn' }, d.status) : null,
        h('span', { class: 'spacer' }),
        link('Website', d.websiteUrl, 'open-website'),
        link('Repository', d.repositoryUrl, 'open-repository'),
        iconButton('close', 'Close the details', 'close-detail', () => {
          shownDetail = undefined;
          renderDetail();
          scheduleReport();
        }),
      ),
      h(
        'div',
        { class: 'mono muted' },
        [d.name, d.version, d.publisher, d.license].filter(Boolean).join(' · '),
      ),
      d.description ? h('div', {}, d.description) : null,
      h('h3', {}, 'Install options'),
      ...d.options.map((o, i) =>
        h(
          'div',
          { class: 'install-option', 'data-option': String(i) },
          h(
            'div',
            { class: 'harness-head' },
            h('span', { class: 'mono' }, o.label),
            h('span', { class: 'spacer' }),
            o.installable
              ? button(
                  'Install…',
                  'Open the Add form filled in from this option',
                  'install',
                  () => {
                    post({ type: 'install', snapshot: d.snapshot, option: i });
                  },
                  i === d.options.findIndex((x) => x.installable) ? 'primary' : 'secondary',
                )
              : null,
          ),
          o.unsupported ? h('div', { class: 'muted' }, o.unsupported) : null,
          o.variables.length
            ? h(
                'div',
                { class: 'muted' },
                'Needs: ',
                o.variables.map((v) => `${v.name}${v.secret ? ' (secret)' : ''}`).join(', '),
              )
            : null,
        ),
      ),
      d.options.length ? null : h('div', { class: 'muted' }, 'The entry gives no way to run it.'),
      d.readme ? h('h3', {}, 'README') : null,
      d.readme ? h('pre', { class: 'readme' }, d.readme) : null,
    ),
  );
  detailPane.scrollIntoView({ block: 'nearest' });
}

document.body.append(
  h(
    'div',
    { class: 'page' },
    h(
      'div',
      { class: 'section-head' },
      h('h2', {}, 'Configured Servers'),
      h('span', { class: 'spacer' }),
      button(
        'Add Custom Server…',
        'Add an MCP server: managed on this machine, or in your user or workspace settings',
        'add-custom',
        () => {
          openEditor(undefined);
        },
      ),
      iconButton('json', 'Open your user settings.json', 'open-settings', () => {
        post({ type: 'openSettingsJson', scope: 'user' });
      }),
      iconButton('refresh', 'Read the .mcp.json files again', 'refresh', () => {
        post({ type: 'refresh' });
      }),
    ),
    h(
      'div',
      { class: 'muted' },
      'Sessions using Default get the servers in the default set; a preset or New Session can choose its own ' +
        'list instead. Managed servers replace workspace ones of the same name, workspace ones replace user ones.',
    ),
    problemsBanner,
    errorBanner,
    serverList,
    discover,
    marketplacesSection,
    h('div', { class: 'section-head' }, h('h2', {}, '.mcp.json')),
    h(
      'div',
      { class: 'muted' },
      "Read-only. A session folder's .mcp.json servers are added to every session there after you allow them " +
        '(Claude Agent reads the file itself).',
    ),
    mcpJsonList,
    h('div', { class: 'section-head' }, h('h2', {}, 'Harness Servers')),
    h(
      'div',
      { class: 'muted' },
      "Read-only. A harness's own mcpServers apply to all its sessions, on top of the list above (edit them in " +
        'Manage Harnesses).',
    ),
    harnessList,
  ),
);

function serverRow(server: McpServerRow): HTMLElement {
  const actions: HTMLElement[] = [];
  if (!server.removes)
    actions.push(
      button('Edit', `Edit ${server.name}`, 'edit', () => {
        openEditor(server);
      }),
    );
  if (server.transport && !server.removes)
    actions.push(
      button(
        server.inDefault ? 'Leave Out of Default' : 'Add to Default',
        server.inDefault
          ? 'Only sessions whose Custom list names it get this server'
          : 'Sessions using the default set get this server',
        server.inDefault ? 'leave-default' : 'add-default',
        () => {
          post({
            type: 'setDefault',
            scope: server.scope,
            name: server.key,
            inDefault: !server.inDefault,
          });
        },
      ),
    );
  actions.push(
    button('Remove', `Remove ${server.name}`, 'remove', () => {
      post({ type: 'remove', scope: server.scope, name: server.key });
    }),
  );
  if (server.scope !== 'managed')
    actions.push(
      iconButton('json', `Open the ${server.scope} settings.json`, 'open-scope-settings', () => {
        post({ type: 'openSettingsJson', scope: server.scope === 'user' ? 'user' : 'workspace' });
      }),
    );
  const notes: string[] = [];
  // Workspace servers change only in a trusted workspace with a folder open (#159 review).
  const readOnly = server.scope === 'workspace' && state?.canWriteWorkspace !== true;
  if (readOnly) {
    for (const b of actions)
      if (b instanceof HTMLButtonElement && b.dataset['action'] !== 'open-scope-settings') {
        b.disabled = true;
        b.title = `${b.title} (needs a trusted workspace with a folder open)`;
      }
    notes.push('Read-only here: workspace servers change only in a trusted workspace.');
  }
  if (server.removes) notes.push('Removes the user server of this name in this workspace.');
  if (server.replacedBy)
    notes.push(`Not used: the ${server.replacedBy} server of the same name replaces it.`);
  if (server.unsupportedBy.length)
    notes.push(
      `Not passed to ${server.unsupportedBy.join(', ')} (no ${server.transport ?? ''} support).`,
    );
  return h(
    'div',
    {
      class: `harness${server.replacedBy || server.problems.length ? ' disabled' : ''}`,
      'data-server': keyOf(server.scope, server.key),
    },
    h(
      'div',
      { class: 'harness-head' },
      h('span', { class: 'harness-name' }, server.name),
      h('span', { class: 'badge', 'data-scope': server.scope }, SCOPE_TITLE[server.scope]),
      server.transport ? h('span', { class: 'badge' }, server.transport) : null,
      server.transport && !server.removes
        ? h(
            'span',
            {
              class: `badge${server.inDefault ? '' : ' warn'}`,
              'data-default': String(server.inDefault),
            },
            server.inDefault ? 'Default set' : 'Opt-in',
          )
        : null,
      h('span', { class: 'spacer' }),
      ...actions,
    ),
    server.summary ? h('div', { class: 'harness-launch mono muted' }, server.summary) : null,
    ...server.problems.map((p) => h('div', { class: 'error-text problem' }, p)),
    ...notes.map((n) => h('div', { class: 'note' }, n)),
  );
}

function readOnlyRow(r: McpReadOnlyRow): HTMLElement {
  return h(
    'div',
    { class: 'readonly-server', 'data-name': r.name },
    h('span', { class: 'harness-name' }, r.name),
    r.transport ? h('span', { class: 'badge' }, r.transport) : null,
    h('span', { class: 'muted mono' }, r.removes ? 'removes the server of this name' : r.summary),
  );
}

const APPROVAL_TEXT: Record<string, string> = {
  approved: 'Allowed',
  declined: 'Not allowed',
  undecided: 'Not decided yet (asked when a session starts here)',
};

function render(): void {
  if (!state) return;
  errorBanner.textContent = error;
  errorBanner.hidden = !error;
  problemsBanner.textContent = state.settingProblems.join(' ');
  problemsBanner.hidden = !state.settingProblems.length;
  marketplaceList.replaceChildren(...state.marketplaces.map(marketplaceRow));
  const rows = state.servers.map(serverRow);
  serverList.replaceChildren(
    ...(rows.length
      ? rows
      : [h('div', { class: 'muted' }, 'No MCP servers yet. Add one with Add Custom Server….')]),
  );
  if (openForm) {
    const key = openForm.key;
    const at = rows.find((r) => r.dataset['server'] === key);
    if (at) at.append(openForm.root);
    else if (key === CREATING) serverList.prepend(openForm.root);
    // The server is gone (removed or renamed elsewhere): its form goes too.
    else openForm = undefined;
  }
  mcpJsonList.replaceChildren(
    ...(state.mcpJson.length
      ? state.mcpJson.map((f) =>
          h(
            'div',
            { class: 'harness', 'data-mcp-json': f.file, 'data-approval': f.approval },
            h(
              'div',
              { class: 'harness-head' },
              h('span', { class: 'mono' }, f.file),
              h('span', { class: 'spacer' }),
              h(
                'span',
                { class: `badge${f.approval === 'approved' ? '' : ' warn'}` },
                APPROVAL_TEXT[f.approval] ?? f.approval,
              ),
            ),
            f.error ? h('div', { class: 'error-text' }, f.error) : null,
            ...f.servers.map(readOnlyRow),
          ),
        )
      : [h('div', { class: 'muted' }, 'No .mcp.json in the workspace folders.')]),
  );
  harnessList.replaceChildren(
    ...(state.harnesses.length
      ? state.harnesses.map((hv) =>
          h(
            'div',
            { class: 'harness', 'data-harness': hv.harnessId },
            h(
              'div',
              { class: 'harness-head' },
              h('span', { class: 'harness-name' }, hv.harnessName),
            ),
            ...hv.servers.map(readOnlyRow),
          ),
        )
      : [h('div', { class: 'muted' }, 'No harness sets its own MCP servers.')]),
  );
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
  const names = (el: Element) =>
    [...el.querySelectorAll<HTMLElement>('.readonly-server')].map((r) => r.dataset['name'] ?? '');
  const rendered: RenderedMcpManager = {
    servers: [...serverList.querySelectorAll<HTMLElement>('[data-server]')].map((el) => {
      const [scope = '', ...rest] = (el.dataset['server'] ?? '').split(':');
      const row = state?.servers.find((s) => keyOf(s.scope, s.key) === el.dataset['server']);
      return {
        scope,
        name: row?.name ?? rest.join(':'),
        inDefault: el.querySelector<HTMLElement>('[data-default]')?.dataset['default'] === 'true',
        replacedBy: row?.replacedBy ?? '',
        problems: [...el.querySelectorAll('.problem')].map((p) => p.textContent),
        actions: [...el.querySelectorAll<HTMLElement>(':scope > .harness-head button')].map(
          (b) => b.dataset['action'] ?? '',
        ),
      };
    }),
    mcpJson: [...mcpJsonList.querySelectorAll<HTMLElement>('[data-mcp-json]')].map((el) => ({
      file: el.dataset['mcpJson'] ?? '',
      approval: el.dataset['approval'] ?? '',
      names: names(el),
    })),
    harnesses: [...harnessList.querySelectorAll<HTMLElement>('[data-harness]')].map((el) => ({
      harnessId: el.dataset['harness'] ?? '',
      names: names(el),
    })),
    editing: openForm?.key ?? '',
    scopes: openForm?.scopes ?? [],
    marketplaces: (state?.marketplaces ?? []).map((m) => ({
      id: m.id,
      enabled: m.enabled,
      fromWorkspace: m.fromWorkspace,
    })),
    discover: groups.map((g) => ({
      id: g.id,
      names: g.servers.map((x) => x.name),
      error: g.error ?? '',
      more: !!g.nextCursor,
    })),
    detail: shownDetail?.name ?? '',
    installNotes: (openForm?.notes ?? []).map((v) => v.name),
    error:
      openForm && !openForm.errorLine.hidden
        ? openForm.errorLine.textContent
        : !marketplaceError.hidden
          ? marketplaceError.textContent
          : error,
    untitledButtons: untitledButtons(document.body),
  };
  post({ type: 'rendered', ...rendered });
}

function handleTest(
  msg: Extract<McpManagerHostMessage, { type: 'testClick' | 'testInput' }>,
): void {
  switch (msg.type) {
    case 'testClick':
      document.querySelector<HTMLElement>(msg.selector)?.click();
      break;
    case 'testInput': {
      const el = document.querySelector<HTMLInputElement | HTMLSelectElement>(msg.selector);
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

window.addEventListener('message', (e: MessageEvent<McpManagerHostMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'state':
      testMode = msg.testMode;
      {
        const enabled = (x: McpManagerState | undefined) =>
          (x?.marketplaces ?? [])
            .filter((m) => m.enabled)
            .map((m) => m.id)
            .join('\n');
        const changed = enabled(state) !== enabled(msg.state);
        state = msg.state;
        render();
        // Turning a marketplace on or off searches again with the same words.
        if (changed && discovered) search();
      }
      return;
    case 'error':
      if (msg.key === 'marketplace') {
        marketplaceError.textContent = msg.message;
        marketplaceError.hidden = false;
        scheduleReport();
      } else if (msg.key !== undefined && openForm?.key === msg.key) showFormError(msg.message);
      else {
        error = msg.message;
        render();
      }
      return;
    case 'saved':
      if (msg.key === 'marketplace') {
        marketplaceUrl.value = '';
        marketplaceError.hidden = true;
        scheduleReport();
      } else if (openForm?.key === msg.key) closeForm();
      return;
    case 'results':
      if (msg.seq !== searchSeq) return;
      if (msg.append) {
        const more = msg.groups[0];
        if (more) loadingMore.delete(more.id);
        groups = groups.map((g) => {
          if (g.id !== more?.id) return g;
          // A failed page keeps the cursor, so Load More can try again.
          if (more.error) return { ...g, error: more.error };
          const seen = new Set(g.servers.map((sv) => sv.name));
          return {
            ...g,
            servers: [...g.servers, ...more.servers.filter((sv) => !seen.has(sv.name))],
            nextCursor: more.nextCursor,
            error: undefined,
          };
        });
      } else groups = msg.groups;
      renderResults();
      scheduleReport();
      return;
    case 'detail':
      shownDetail = msg.detail;
      renderDetail();
      scheduleReport();
      return;
    case 'prefill':
      openEditor(undefined, { form: msg.form, source: msg.source, notes: msg.notes });
      return;
    case 'focus': {
      const section = msg.section === 'marketplaces' ? marketplacesSection : discover;
      section.open = true;
      section.scrollIntoView({ block: 'start' });
      scheduleReport();
      return;
    }
    case 'testClick':
    case 'testInput':
      handleTest(msg);
      return;
  }
});

post({ type: 'ready' });
