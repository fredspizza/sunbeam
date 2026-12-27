/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage MCP Servers (#159 PR B): one editor tab with the user, workspace and managed MCP servers (add, edit, rename,
 * default-set toggle, remove) and, read-only, each workspace folder's `.mcp.json` and the harnesses' own servers.
 * Saves write after validation (user decision: like Manage Harnesses); only Remove asks. A rename also renames the
 * server in the presets that list it, when the renamed entry is the one sessions get. User decision (#159): a new
 * allowed webview.
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  type McpFormView,
  type McpJsonView,
  type McpManagerHostMessage,
  type McpManagerState,
  type McpManagerWebviewMessage,
  type McpMarketplaceView,
  type McpRegistryDetail,
  type McpResultGroup,
  type McpScopeView,
  type RenderedMcpManager,
} from '../chat/webview/mcpManagerProtocol';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import { serializedSettingsWrite } from '../harness/presetSettings';
import { type ManagedMcpServers } from '../mcp/ManagedMcpServers';
import { type McpJsonApprovals } from '../mcp/mcpJsonApprovals';
import {
  configuredServers,
  entryFromForm,
  formProblems,
  mcpJsonServers,
  readOnlyServers,
  renameInPresets,
  unsupportedBy,
  winningScope,
  type McpScope,
  type McpServerForm,
} from '../mcp/mcpServerCatalog';
import {
  GITHUB_REGISTRY,
  marketplaceUrlProblem,
  normalizeMarketplaceUrl,
  OFFICIAL_REGISTRY,
  RegistryClient,
  type RegistryServer,
  serverNameFor,
} from '../mcp/mcpRegistry';
import { mcpJsonHash } from '../mcp/resolveMcpServers';
import { type HarnessProbes } from '../model/harnessProbe';
import { errorMessage, type Logger } from '../util/logger';
import { type Prompter } from './Prompter';

const VIEW_TYPE = 'sunbeam.mcpManager';
const SCOPE_LABEL: Record<McpScopeView, string> = {
  user: 'user',
  workspace: 'workspace',
  managed: 'managed',
};

export interface McpManagerDeps {
  registry: HarnessRegistry;
  managed: ManagedMcpServers;
  approvals: McpJsonApprovals;
  probes?: Pick<HarnessProbes, 'get' | 'onDidChange'> | undefined;
  prompter(): Prompter;
  extensionUri: vscode.Uri;
  log: Logger;
  testMode?: boolean | undefined;
  /** MCP marketplaces (#159 PR C); a fake in tests. */
  registryClient?: RegistryClient | undefined;
}

const BUILTIN_MARKETPLACES = [
  { builtin: 'github', url: GITHUB_REGISTRY, label: 'GitHub MCP Registry' },
  { builtin: 'official', url: OFFICIAL_REGISTRY, label: 'Official MCP Registry' },
] as const;

const isString = (v: unknown): v is string => typeof v === 'string';
const isScope = (v: unknown): v is McpScopeView =>
  v === 'user' || v === 'workspace' || v === 'managed';
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

type WithoutSeq<M> = M extends { type: 'testClick' | 'testInput' } ? Omit<M, 'seq'> : never;
type TestMessage = WithoutSeq<McpManagerHostMessage>;

function parsePairs(v: unknown): { name: string; value: string }[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: { name: string; value: string }[] = [];
  for (const row of v as unknown[]) {
    if (!isRecord(row) || !isString(row['name']) || !isString(row['value'])) return undefined;
    out.push({ name: row['name'], value: row['value'] });
  }
  return out;
}

function parseForm(raw: unknown): McpFormView | undefined {
  if (!isRecord(raw)) return undefined;
  const t = raw['transport'];
  const args = raw['args'];
  const env = parsePairs(raw['env']);
  const headers = parsePairs(raw['headers']);
  if (
    !isString(raw['name']) ||
    (t !== 'stdio' && t !== 'http' && t !== 'sse') ||
    !isString(raw['command']) ||
    !Array.isArray(args) ||
    !args.every(isString) ||
    !env ||
    !isString(raw['url']) ||
    !headers ||
    typeof raw['inDefault'] !== 'boolean'
  )
    return undefined;
  return {
    name: raw['name'],
    transport: t,
    command: raw['command'],
    args,
    env,
    url: raw['url'],
    headers,
    inDefault: raw['inDefault'],
  };
}

/** Checks a message from the panel (untrusted input). */
function parseMessage(raw: unknown): McpManagerWebviewMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const m = raw;
  switch (m['type']) {
    case 'ready':
    case 'refresh':
      return { type: m['type'] };
    case 'save': {
      const form = parseForm(m['form']);
      if (!isString(m['key']) || !isScope(m['scope']) || !form) return undefined;
      return {
        type: 'save',
        key: m['key'],
        scope: m['scope'],
        form,
        ...(isString(m['original']) ? { original: m['original'] } : {}),
        ...(isString(m['revision']) ? { revision: m['revision'] } : {}),
      };
    }
    case 'setDefault':
      return isScope(m['scope']) && isString(m['name']) && typeof m['inDefault'] === 'boolean'
        ? { type: 'setDefault', scope: m['scope'], name: m['name'], inDefault: m['inDefault'] }
        : undefined;
    case 'remove':
      return isScope(m['scope']) && isString(m['name'])
        ? { type: 'remove', scope: m['scope'], name: m['name'] }
        : undefined;
    case 'openSettingsJson':
      return m['scope'] === 'user' || m['scope'] === 'workspace'
        ? { type: 'openSettingsJson', scope: m['scope'] }
        : undefined;
    case 'search':
      return typeof m['seq'] === 'number' && isString(m['query'])
        ? { type: 'search', seq: m['seq'], query: m['query'], force: m['force'] === true }
        : undefined;
    case 'loadMore':
      return typeof m['seq'] === 'number' &&
        isString(m['id']) &&
        isString(m['query']) &&
        isString(m['cursor'])
        ? { type: 'loadMore', seq: m['seq'], id: m['id'], query: m['query'], cursor: m['cursor'] }
        : undefined;
    case 'detail':
      return isString(m['id']) && isString(m['name'])
        ? { type: 'detail', id: m['id'], name: m['name'] }
        : undefined;
    case 'install':
      return Number.isInteger(m['snapshot']) && Number.isInteger(m['option'])
        ? { type: 'install', snapshot: m['snapshot'] as number, option: m['option'] as number }
        : undefined;
    case 'setMarketplace':
      return isString(m['id']) && typeof m['enabled'] === 'boolean'
        ? { type: 'setMarketplace', id: m['id'], enabled: m['enabled'] }
        : undefined;
    case 'addMarketplace':
      return isString(m['url']) ? { type: 'addMarketplace', url: m['url'] } : undefined;
    case 'removeMarketplace':
      return isString(m['id']) ? { type: 'removeMarketplace', id: m['id'] } : undefined;
    case 'openLink':
      return isString(m['url']) ? { type: 'openLink', url: m['url'] } : undefined;
    case 'testAck':
      return typeof m['seq'] === 'number' ? { type: 'testAck', seq: m['seq'] } : undefined;
    case 'rendered': {
      const list = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter(isString) : []);
      const text = (v: unknown) => (isString(v) ? v : '');
      return {
        type: 'rendered',
        servers: list(m['servers']).map((x) => ({
          scope: text(x['scope']),
          name: text(x['name']),
          inDefault: x['inDefault'] === true,
          replacedBy: text(x['replacedBy']),
          problems: strings(x['problems']),
          actions: strings(x['actions']),
        })),
        mcpJson: list(m['mcpJson']).map((x) => ({
          file: text(x['file']),
          approval: text(x['approval']),
          names: strings(x['names']),
        })),
        harnesses: list(m['harnesses']).map((x) => ({
          harnessId: text(x['harnessId']),
          names: strings(x['names']),
        })),
        editing: text(m['editing']),
        scopes: strings(m['scopes']),
        marketplaces: list(m['marketplaces']).map((x) => ({
          id: text(x['id']),
          enabled: x['enabled'] === true,
          fromWorkspace: x['fromWorkspace'] === true,
        })),
        discover: list(m['discover']).map((x) => ({
          id: text(x['id']),
          names: strings(x['names']),
          error: text(x['error']),
          more: x['more'] === true,
        })),
        detail: text(m['detail']),
        installNotes: strings(m['installNotes']),
        error: text(m['error']),
        untitledButtons: strings(m['untitledButtons']),
      };
    }
    default:
      return undefined;
  }
}

function managerHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'mcpManager.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'mcpManager.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style.toString()}">
<title>MCP Servers</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('sunbeam');
}

const target = (scope: 'user' | 'workspace') =>
  scope === 'user' ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;

function settingsValue(scope: 'user' | 'workspace'): unknown {
  const i = config().inspect<unknown>('mcpServers');
  return scope === 'user' ? i?.globalValue : i?.workspaceValue;
}

/** Stands for a stored entry (a form opened on another version of it cannot save). */
function revisionOf(entry: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(entry ?? null))
    .digest('hex')
    .slice(0, 16);
}

const entryIn = (servers: unknown, key: string): unknown =>
  isRecord(servers) ? servers[key] : undefined;

const summary = (s: RegistryServer) => ({
  name: s.name,
  title: s.title,
  description: s.description,
  version: s.version,
  publisher: s.publisher,
  status: s.status,
});

/** Which scope wins a name clash: managed over workspace over user. */
const PRIORITY: Record<McpScope, number> = { user: 1, workspace: 2, managed: 3 };

export class McpManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private lastRendered: RenderedMcpManager | undefined;
  private readonly testMessages = new Map<number, McpManagerHostMessage>();
  private testSeq = 0;
  private readonly disposables: { dispose(): unknown }[] = [];
  /** The newest state requested: an older one finishing later is not posted (#159 review). */
  private stateSeq = 0;
  private readonly registryClient: RegistryClient;
  /** Registry servers shown, by marketplace and name: details and installs read them, never the webview. */
  private readonly shown = new Map<string, RegistryServer>();
  /** Links of the detail shown: the only ones `openLink` opens. */
  private readonly links = new Set<string>();
  /** The detail shown: installs use this snapshot, never a server refreshed since (#159 review). */
  private shownDetail: { snapshot: number; server: RegistryServer } | undefined;
  private detailSeq = 0;
  /** A section to show once the panel is ready (`Manage MCP Marketplaces`). */
  private pendingFocus: 'marketplaces' | 'discover' | undefined;

  constructor(private readonly deps: McpManagerDeps) {
    this.registryClient = deps.registryClient ?? new RegistryClient();
    const refresh = () => {
      void this.postState();
    };
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('sunbeam.mcpServers') ||
          e.affectsConfiguration('sunbeam.harnesses') ||
          e.affectsConfiguration('sunbeam.mcp.marketplaces') ||
          e.affectsConfiguration('sunbeam.mcp.customMarketplaces')
        )
          refresh();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(refresh),
      vscode.workspace.onDidGrantWorkspaceTrust(refresh),
      deps.managed.onDidChange(refresh),
      deps.registry.onDidChange(refresh),
    );
    if (deps.probes) this.disposables.push(deps.probes.onDidChange(refresh));
  }

  /** Opens the panel, or reveals it; `section` scrolls to it (and opens it). */
  open(section?: 'marketplaces' | 'discover'): void {
    if (this.panel) {
      this.panel.reveal(undefined, false);
      if (section) {
        if (this.ready) this.post({ type: 'focus', section });
        else this.pendingFocus = section;
      }
      return;
    }
    this.pendingFocus = section;
    const dist = vscode.Uri.joinPath(this.deps.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      'MCP Servers',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] },
    );
    panel.webview.html = managerHtml(panel.webview, dist, randomBytes(16).toString('base64'));
    this.panel = panel;
    this.ready = false;
    const subscription = panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseMessage(raw);
      if (!msg) {
        this.deps.log.warn('Ignored an invalid Manage MCP Servers message');
        return;
      }
      void this.handle(msg).catch((err: unknown) => {
        this.post({ type: 'error', message: errorMessage(err) });
      });
    });
    // `.mcp.json` files are not watched: they are read again whenever the tab comes back into view.
    const visible = panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) void this.postState();
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      visible.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
        this.ready = false;
        this.lastRendered = undefined;
        this.shown.clear();
        this.links.clear();
        this.shownDetail = undefined;
      }
    });
  }

  private post(message: McpManagerHostMessage): void {
    if (this.panel && this.ready) void this.panel.webview.postMessage(message);
  }

  private async postState(): Promise<void> {
    if (!this.panel || !this.ready) return;
    const seq = ++this.stateSeq;
    const state = await this.state();
    if (seq !== this.stateSeq) return;
    this.post({ type: 'state', state, testMode: this.deps.testMode === true });
  }

  private canWriteWorkspace(): boolean {
    return vscode.workspace.isTrusted && (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  }

  private async state(): Promise<McpManagerState> {
    const user = settingsValue('user');
    const workspace = settingsValue('workspace');
    const managed = this.deps.managed.all();
    const stored: Record<McpScope, unknown> = { user, workspace, managed };
    const enabled = this.deps.registry.getEnabled();
    const support = enabled.map((d) => ({
      name: d.displayName,
      mcp: this.deps.probes?.get(d.id).result?.mcp,
    }));
    const settingProblems: string[] = [];
    if (user !== undefined && user !== null && !isRecord(user))
      settingProblems.push(
        'sunbeam.mcpServers in your user settings is not an object; it is ignored.',
      );
    if (workspace !== undefined && workspace !== null && !isRecord(workspace))
      settingProblems.push(
        'sunbeam.mcpServers in the workspace settings is not an object; it hides every user server here.',
      );
    return {
      servers: configuredServers(user, workspace, managed).map((r) => ({
        ...r,
        revision: revisionOf(entryIn(stored[r.scope], r.key)),
        unsupportedBy: unsupportedBy(r.transport, support),
      })),
      mcpJson: await this.mcpJsonFiles(),
      harnesses: enabled.flatMap((d) => {
        const servers = readOnlyServers(d.mcpServers);
        return servers.length ? [{ harnessId: d.id, harnessName: d.displayName, servers }] : [];
      }),
      marketplaces: this.marketplaces(),
      canWriteWorkspace: this.canWriteWorkspace(),
      settingProblems,
    };
  }

  /** Each workspace folder's `.mcp.json` with the stored approval of its content (never asks). */
  private async mcpJsonFiles(): Promise<McpJsonView[]> {
    const out: McpJsonView[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') continue;
      const file = path.join(folder.uri.fsPath, '.mcp.json');
      let text: string;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const parsed = mcpJsonServers(text);
      if ('error' in parsed) {
        out.push({ file, approval: 'undecided', error: parsed.error, servers: [] });
        continue;
      }
      // Approvals are stored per real folder (as session setup asks), and the file name as found.
      const real = await fs.realpath(folder.uri.fsPath).catch(() => folder.uri.fsPath);
      out.push({
        file,
        approval: this.deps.approvals.decision(
          path.join(real, '.mcp.json'),
          mcpJsonHash(parsed.servers),
        ),
        servers: readOnlyServers(parsed.servers),
      });
    }
    return out;
  }

  /**
   * A change, one at a time with every other writer of `sunbeam.mcpServers` and `sunbeam.harnesses` (Manage Presets,
   * New Session, the config tools; #159 review): it reads the settings when it runs.
   */
  private mutate(change: () => Promise<void>): Promise<void> {
    return serializedSettingsWrite(change);
  }

  private async handle(msg: McpManagerWebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        await this.postState();
        if (this.pendingFocus) this.post({ type: 'focus', section: this.pendingFocus });
        this.pendingFocus = undefined;
        for (const m of this.testMessages.values()) this.post(m);
        return;
      case 'refresh':
        await this.postState();
        return;
      case 'save':
        await this.mutate(() => this.save(msg));
        return;
      case 'setDefault':
        await this.mutate(() => this.setDefault(msg.scope, msg.name, msg.inDefault));
        return;
      case 'remove':
        await this.remove(msg.scope, msg.name);
        return;
      case 'openSettingsJson':
        await vscode.commands.executeCommand(
          msg.scope === 'user'
            ? 'workbench.action.openSettingsJson'
            : 'workbench.action.openWorkspaceSettingsFile',
        );
        return;
      case 'search':
        await this.search(msg.seq, msg.query, msg.force === true);
        return;
      case 'loadMore':
        await this.loadMore(msg.seq, msg.id, msg.query, msg.cursor);
        return;
      case 'detail':
        this.detail(msg.id, msg.name);
        return;
      case 'install':
        this.install(msg.snapshot, msg.option);
        return;
      case 'setMarketplace':
        await this.setMarketplace(msg.id, msg.enabled);
        return;
      case 'addMarketplace':
        await this.addMarketplace(msg.url);
        return;
      case 'removeMarketplace':
        await this.removeMarketplace(msg.id);
        return;
      case 'openLink':
        if (this.links.has(msg.url)) await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        return;
      case 'testAck':
        this.testMessages.delete(msg.seq);
        return;
      case 'rendered':
        if (this.deps.testMode) {
          const { type: _type, ...rendered } = msg;
          this.lastRendered = rendered;
        }
        return;
    }
  }

  /** The servers set in a settings scope; an error text when that value is not an object. */
  private settingsRecord(scope: 'user' | 'workspace'): Record<string, unknown> | string {
    const raw = settingsValue(scope);
    if (raw === undefined || raw === null) return {};
    return isRecord(raw)
      ? raw
      : `sunbeam.mcpServers in the ${scope} settings is not an object; fix it in settings.json first.`;
  }

  /** The stored servers of a scope: managed ones, or a settings object (an error text when it is not one). */
  private stored(scope: McpScopeView): Record<string, unknown> | string {
    return scope === 'managed' ? this.deps.managed.all() : this.settingsRecord(scope);
  }

  private async save(msg: Extract<McpManagerWebviewMessage, { type: 'save' }>): Promise<void> {
    const fail = (message: string) => {
      this.post({ type: 'error', key: msg.key, message });
    };
    const { scope } = msg;
    const form: McpServerForm = msg.form;
    const name = form.name.trim();
    // The stored key, exactly (it may have spaces around the name).
    const original = msg.original;
    if (scope === 'workspace' && !this.canWriteWorkspace()) {
      fail('Workspace servers need a trusted workspace with a folder open.');
      return;
    }
    const servers = this.stored(scope);
    if (typeof servers === 'string') {
      fail(servers);
      return;
    }
    if (original !== undefined && !Object.hasOwn(servers, original)) {
      fail(`The ${SCOPE_LABEL[scope]} server "${original.trim()}" no longer exists.`);
      return;
    }
    if (original !== undefined && msg.revision !== revisionOf(servers[original])) {
      fail(
        `"${original.trim()}" changed since this form opened (here or elsewhere). Cancel and edit it again.`,
      );
      return;
    }
    const taken = new Set(
      Object.keys(servers)
        .filter((k) => k !== original)
        .map((k) => k.trim()),
    );
    const problems = formProblems(form, {
      scope,
      taken,
      ...(original !== undefined ? { before: servers[original] } : {}),
    });
    if (problems.length) {
      fail(problems.join('\n'));
      return;
    }
    const entry = entryFromForm({ ...form, name });
    const oldName = original?.trim();
    const renamed = oldName !== undefined && oldName !== name;
    const winnerOf = (n: string) =>
      winningScope(n, settingsValue('user'), settingsValue('workspace'), this.deps.managed.all());
    if (renamed) {
      // Presets that list the new name would get another scope's server instead of this one (#159 review).
      const taker = winnerOf(name);
      if (taker && PRIORITY[taker] > PRIORITY[scope]) {
        fail(
          `A ${taker} server named "${name}" replaces ${scope} servers of that name, so this one would not be ` +
            'used. Choose another name.',
        );
        return;
      }
    }
    // Before the write: whether the renamed entry is the one sessions get, so presets follow it.
    const winner = renamed ? winnerOf(oldName) : undefined;
    const undo = await this.writeServer(scope, servers, original, name, entry);
    if (!undo) {
      fail(`The ${SCOPE_LABEL[scope]} server "${oldName ?? name}" changed meanwhile; try again.`);
      return;
    }
    if (renamed && winner === scope) {
      try {
        await this.renamePresets(scope, oldName, name);
      } catch (err) {
        // Undo the rename, so the presets and the server keep matching names (#159 review).
        await undo().catch((e: unknown) => {
          this.deps.log.error(`Manage MCP Servers: undoing the rename failed: ${errorMessage(e)}`);
        });
        fail(
          `The presets could not be updated, so "${oldName}" was not renamed: ${errorMessage(err)}`,
        );
        return;
      }
    }
    this.post({ type: 'saved', key: msg.key });
  }

  /**
   * Writes a new or edited server (an edit keeps its place); undefined when a managed server changed meanwhile,
   * else a function that puts the scope back as it was.
   */
  private async writeServer(
    scope: McpScopeView,
    servers: Record<string, unknown>,
    original: string | undefined,
    name: string,
    entry: Record<string, unknown>,
  ): Promise<(() => Promise<void>) | undefined> {
    if (scope === 'managed') {
      if (original === undefined) await this.deps.managed.set(name, entry);
      else {
        const before = servers[original];
        if (!(await this.deps.managed.replace(original, name, entry))) return undefined;
        return async () => {
          if (isRecord(before)) await this.deps.managed.replace(name, original, before);
        };
      }
      return async () => {
        await this.deps.managed.remove(name);
      };
    }
    const next =
      original === undefined
        ? { ...servers, [name]: entry }
        : Object.fromEntries(
            Object.entries(servers).map(([k, v]) => (k === original ? [name, entry] : [k, v])),
          );
    const previous = settingsValue(scope);
    await config().update('mcpServers', next, target(scope));
    return async () => {
      await config().update('mcpServers', previous, target(scope));
    };
  }

  /**
   * The presets that list `from` list `to` instead. A workspace server is renamed only in the workspace presets:
   * the user presets are used in other workspaces too, where it does not exist (#159 review). Preset lists already
   * written are put back when a later one fails.
   */
  private async renamePresets(scope: McpScopeView, from: string, to: string): Promise<void> {
    const i = config().inspect<unknown>('harnesses');
    const scopes =
      scope === 'workspace' ? (['workspace'] as const) : (['user', 'workspace'] as const);
    const done: { scope: 'user' | 'workspace'; previous: unknown }[] = [];
    try {
      for (const s of scopes) {
        const value = s === 'user' ? i?.globalValue : i?.workspaceValue;
        const next = renameInPresets(value, from, to);
        if (!next) continue;
        if (s === 'workspace' && !this.canWriteWorkspace()) continue;
        await config().update('harnesses', next, target(s));
        done.push({ scope: s, previous: value });
        this.deps.log.info(`Renamed MCP server "${from}" to "${to}" in the ${s} presets.`);
      }
    } catch (err) {
      for (const d of done.reverse())
        await config()
          .update('harnesses', d.previous, target(d.scope))
          .then(undefined, () => undefined);
      throw err;
    }
  }

  private async setDefault(scope: McpScopeView, key: string, inDefault: boolean): Promise<void> {
    if (scope === 'managed') {
      await this.deps.managed.setDefault(key, inDefault);
      return;
    }
    if (scope === 'workspace' && !this.canWriteWorkspace()) {
      this.post({
        type: 'error',
        message: 'Workspace servers can be changed only in a trusted workspace with a folder open.',
      });
      return;
    }
    const servers = this.settingsRecord(scope);
    if (typeof servers === 'string' || !Object.hasOwn(servers, key)) return;
    const entry = servers[key];
    if (!isRecord(entry)) return;
    const { default: _old, ...rest } = entry;
    await config().update(
      'mcpServers',
      { ...servers, [key]: inDefault ? rest : { ...rest, default: false } },
      target(scope),
    );
  }

  /** What removing the entry means for sessions: which server of that name they get afterwards, if any. */
  private removalEffect(scope: McpScopeView, key: string): string {
    const name = key.trim();
    const without = (s: McpScope, value: unknown) =>
      s === scope && isRecord(value)
        ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== key))
        : value;
    const user = settingsValue('user');
    const workspace = settingsValue('workspace');
    const managed = this.deps.managed.all();
    const now = winningScope(name, user, workspace, managed);
    const after = winningScope(
      name,
      without('user', user),
      without('workspace', workspace),
      without('managed', managed),
    );
    if (now !== scope)
      return now
        ? `Sessions are not affected: they get the ${now} server of this name.`
        : 'Sessions are not affected.';
    if (after)
      return `Sessions and presets that use "${name}" get the ${after} server of this name instead.`;
    return 'Presets that list it skip it and show it as missing.';
  }

  /** Remove, after a confirmation; the entry is removed only when it is still the one confirmed. */
  private async remove(scope: McpScopeView, key: string): Promise<void> {
    const refused = () => {
      this.post({
        type: 'error',
        message: 'Workspace servers can be changed only in a trusted workspace with a folder open.',
      });
    };
    if (scope === 'workspace' && !this.canWriteWorkspace()) {
      refused();
      return;
    }
    const before = this.stored(scope);
    if (typeof before === 'string' || !Object.hasOwn(before, key)) return;
    const name = key.trim();
    const confirmed = JSON.stringify(before[key]);
    const where =
      scope === 'managed'
        ? 'It is removed from this machine.'
        : `It is removed from your ${scope} settings.`;
    const ok = await this.deps
      .prompter()
      .confirm(
        `Remove the ${SCOPE_LABEL[scope]} MCP server "${name}"?`,
        `${where} ${this.removalEffect(scope, key)}`,
        'Remove',
      );
    if (!ok) return;
    await this.mutate(async () => {
      if (scope === 'workspace' && !this.canWriteWorkspace()) {
        refused();
        return;
      }
      const fresh = this.stored(scope);
      if (typeof fresh === 'string' || !Object.hasOwn(fresh, key)) return;
      if (JSON.stringify(fresh[key]) !== confirmed) {
        this.post({
          type: 'error',
          message: `"${name}" changed while you were confirming, so nothing was removed. Try again.`,
        });
        return;
      }
      if (scope === 'managed') await this.deps.managed.remove(key);
      else {
        const rest = Object.fromEntries(Object.entries(fresh).filter(([k]) => k !== key));
        await config().update(
          'mcpServers',
          Object.keys(rest).length ? rest : undefined,
          target(scope),
        );
      }
    });
  }

  // ---------------- marketplaces (#159 PR C) ----------------

  /**
   * The built-in and custom marketplaces. Workspace values count only in a trusted workspace (the settings are
   * restricted); a workspace custom entry overrides the user's for the same URL.
   */
  marketplaces(): McpMarketplaceView[] {
    const trusted = vscode.workspace.isTrusted;
    const out: McpMarketplaceView[] = BUILTIN_MARKETPLACES.map((b) => {
      const i = config().inspect<unknown>(`mcp.marketplaces.${b.builtin}`);
      const ws = trusted && typeof i?.workspaceValue === 'boolean' ? i.workspaceValue : undefined;
      const user = typeof i?.globalValue === 'boolean' ? i.globalValue : undefined;
      return {
        id: b.url,
        label: b.label,
        builtin: b.builtin,
        enabled: ws ?? user ?? b.builtin === 'github',
        fromWorkspace: ws !== undefined,
        canChange: ws === undefined || this.canWriteWorkspace(),
      };
    });
    const i = config().inspect<unknown>('mcp.customMarketplaces');
    const user = isRecord(i?.globalValue) ? i.globalValue : {};
    const ws = trusted && isRecord(i?.workspaceValue) ? i.workspaceValue : {};
    const urls = new Map<string, { enabled: boolean; fromWorkspace: boolean }>();
    for (const [raw, v] of Object.entries(user))
      if (typeof v === 'boolean')
        urls.set(normalizeMarketplaceUrl(raw), { enabled: v, fromWorkspace: false });
    for (const [raw, v] of Object.entries(ws))
      if (typeof v === 'boolean')
        urls.set(normalizeMarketplaceUrl(raw), { enabled: v, fromWorkspace: true });
    for (const [url, v] of urls) {
      if (out.some((m) => m.id === url) || marketplaceUrlProblem(url)) continue;
      out.push({
        id: url,
        label: new URL(url).host,
        enabled: v.enabled,
        fromWorkspace: v.fromWorkspace,
        canChange: !v.fromWorkspace || this.canWriteWorkspace(),
      });
    }
    return out;
  }

  private async search(seq: number, query: string, force: boolean): Promise<void> {
    const enabled = this.marketplaces().filter((m) => m.enabled);
    if (force) this.registryClient.clear();
    // A new search replaces the results; the detail shown keeps its own snapshot.
    this.shown.clear();
    const groups = await Promise.all(
      enabled.map(async (m): Promise<McpResultGroup> => {
        try {
          const page = await this.registryClient.page(m.id, query);
          for (const s of page.servers) this.shown.set(`${m.id}\n${s.name}`, s);
          return {
            id: m.id,
            label: m.label,
            servers: page.servers.map(summary),
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          };
        } catch (err) {
          this.deps.log.warn(`MCP marketplace ${m.id}: ${errorMessage(err)}`);
          return { id: m.id, label: m.label, servers: [], error: errorMessage(err) };
        }
      }),
    );
    this.post({ type: 'results', seq, groups });
  }

  private async loadMore(seq: number, id: string, query: string, cursor: string): Promise<void> {
    const m = this.marketplaces().find((x) => x.id === id && x.enabled);
    if (!m) return;
    let group: McpResultGroup;
    try {
      const page = await this.registryClient.page(m.id, query, cursor);
      for (const s of page.servers) this.shown.set(`${m.id}\n${s.name}`, s);
      group = {
        id: m.id,
        label: m.label,
        servers: page.servers.map(summary),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    } catch (err) {
      group = { id: m.id, label: m.label, servers: [], error: errorMessage(err) };
    }
    this.post({ type: 'results', seq, groups: [group], append: true });
  }

  private detail(id: string, name: string): void {
    const server = this.shown.get(`${id}\n${name}`);
    if (!server) return;
    this.links.clear();
    for (const url of [server.websiteUrl, server.repositoryUrl]) if (url) this.links.add(url);
    const snapshot = ++this.detailSeq;
    this.shownDetail = { snapshot, server };
    const detail: McpRegistryDetail = {
      ...summary(server),
      snapshot,
      marketplace: id,
      marketplaceLabel: this.marketplaces().find((m) => m.id === id)?.label ?? id,
      websiteUrl: server.websiteUrl,
      repositoryUrl: server.repositoryUrl,
      license: server.license,
      readme: server.readme,
      options: server.options.map((o) => ({
        kind: o.kind,
        label: o.label,
        installable: !!o.form,
        unsupported: o.unsupported,
        variables: o.variables,
      })),
    };
    this.post({ type: 'detail', detail });
  }

  /** Install: the Add form prefilled (named uniquely among the managed servers, the default scope). */
  private install(snapshot: number, index: number): void {
    if (this.shownDetail?.snapshot !== snapshot) return;
    const { server } = this.shownDetail;
    const option = server.options[index];
    if (!option?.form) return;
    const taken = new Set(Object.keys(this.deps.managed.all()).map((k) => k.trim()));
    this.post({
      type: 'prefill',
      form: { ...option.form, name: serverNameFor(server.name, taken) },
      source: `${server.name} ${server.version} (${option.label})`,
      notes: option.variables,
    });
  }

  /** Where a marketplace setting is changed: the workspace when it sets it (trusted), else the user settings. */
  private marketplaceTarget(key: string): 'user' | 'workspace' {
    const i = config().inspect<unknown>(key);
    return i?.workspaceValue !== undefined && vscode.workspace.isTrusted ? 'workspace' : 'user';
  }

  private async setMarketplace(id: string, enabled: boolean): Promise<void> {
    const m = this.marketplaces().find((x) => x.id === id);
    if (!m) return;
    if (!m.canChange) {
      this.post({
        type: 'error',
        message: 'This marketplace is set by the workspace; trust it to change it here.',
      });
      return;
    }
    await this.mutate(async () => {
      if (m.builtin) {
        const key = `mcp.marketplaces.${m.builtin}`;
        await config().update(key, enabled, target(this.marketplaceTarget(key)));
        return;
      }
      await this.updateCustom(m.fromWorkspace ? 'workspace' : 'user', (urls) => {
        const key = Object.keys(urls).find((k) => normalizeMarketplaceUrl(k) === id) ?? id;
        return { ...urls, [key]: enabled };
      });
    });
    this.registryClient.clear();
  }

  private async addMarketplace(raw: string): Promise<void> {
    const problem = marketplaceUrlProblem(raw);
    if (problem) {
      this.post({ type: 'error', key: 'marketplace', message: problem });
      return;
    }
    const url = normalizeMarketplaceUrl(raw);
    if (this.marketplaces().some((m) => m.id === url)) {
      this.post({
        type: 'error',
        key: 'marketplace',
        message: 'That marketplace is already in the list.',
      });
      return;
    }
    await this.mutate(() => this.updateCustom('user', (urls) => ({ ...urls, [url]: true })));
    this.post({ type: 'saved', key: 'marketplace' });
  }

  private async removeMarketplace(id: string): Promise<void> {
    const m = this.marketplaces().find((x) => x.id === id && !x.builtin);
    if (!m) return;
    if (!m.canChange) {
      this.post({
        type: 'error',
        message: 'This marketplace is set by the workspace; trust it to change it here.',
      });
      return;
    }
    const ok = await this.deps
      .prompter()
      .confirm(
        `Remove the MCP marketplace ${m.label}?`,
        `It is removed from your ${m.fromWorkspace ? 'workspace' : 'user'} settings. Servers you installed from it stay.`,
        'Remove',
      );
    if (!ok) return;
    await this.mutate(() =>
      this.updateCustom(m.fromWorkspace ? 'workspace' : 'user', (urls) =>
        Object.fromEntries(Object.entries(urls).filter(([k]) => normalizeMarketplaceUrl(k) !== id)),
      ),
    );
  }

  /** Rewrites `sunbeam.mcp.customMarketplaces` in one scope (read when the write runs). */
  private async updateCustom(
    scope: 'user' | 'workspace',
    change: (urls: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const i = config().inspect<unknown>('mcp.customMarketplaces');
    const value = scope === 'user' ? i?.globalValue : i?.workspaceValue;
    const next = change(isRecord(value) ? value : {});
    await config().update(
      'mcp.customMarketplaces',
      Object.keys(next).length ? next : undefined,
      target(scope),
    );
  }

  // ---------------- test seams ----------------

  isOpen(): boolean {
    return this.panel !== undefined;
  }

  rendered(): RenderedMcpManager | undefined {
    return this.lastRendered;
  }

  test(message: TestMessage): void {
    const full = { ...message, seq: ++this.testSeq } as McpManagerHostMessage & { seq: number };
    this.testMessages.set(full.seq, full);
    this.post(full);
  }

  dispose(): void {
    this.panel?.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
