/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage Harnesses (#160): one editor tab with the configured harnesses (edit, enable/disable, reset, remove, add a
 * custom one) and the ACP Registry (browse, add). Every change is written to `sunbeam.harnesses` in user settings,
 * after validation here; the panel only shows the state. User decision (#160): a new allowed webview.
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  type ManagerForm,
  type ManagerHarness,
  type ManagerHostMessage,
  type ManagerState,
  type ManagerWebviewMessage,
  type RenderedManager,
} from '../chat/webview/harnessManagerProtocol';
import {
  addRegistryEntry,
  entryFromForm,
  findEntry,
  formErrors,
  formFromEntry,
  putEntry,
  rawEntries,
  registryCatalog,
  removeEntry,
  setEnabledEntry,
  type RawEntry,
} from '../harness/harnessCatalog';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import { platformKey } from '../harness/resolve';
import { type HarnessDefinition } from '../harness/types';
import { type HarnessProbeResult, type HarnessProbes } from '../model/harnessProbe';
import { errorMessage, type Logger } from '../util/logger';
import { type Prompter } from './Prompter';

const VIEW_TYPE = 'sunbeam.harnessManager';

export interface HarnessManagerDeps {
  registry: HarnessRegistry;
  prompter(): Prompter;
  extensionUri: vscode.Uri;
  log: Logger;
  /** #212: the agent name and version the harness probes reported. */
  probes?: Pick<HarnessProbes, 'get' | 'onDidChange'> | undefined;
  testMode?: boolean | undefined;
}

const isString = (v: unknown): v is string => typeof v === 'string';

/** #212: the agent as its probe reported it (`initialize`'s `agentInfo`): title (or name) and version. */
function agentLabel(info: HarnessProbeResult['agentInfo']): string | undefined {
  if (!info) return undefined;
  const name = info.title ?? info.name;
  return info.version ? `${name} ${info.version}` : name;
}
const strings = (v: unknown) => (Array.isArray(v) ? v.filter(isString) : []);

/** A test message without its sequence number (distributes over the union). */
type WithoutSeq<M> = M extends { seq: number } ? Omit<M, 'seq'> : never;
type TestMessage = WithoutSeq<ManagerHostMessage>;

function parseForm(raw: unknown): ManagerForm | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const f = raw as Record<string, unknown>;
  const env = f['env'];
  const cwd = f['cwdPolicy'];
  const mode = f['instructionsMode'];
  if (
    !isString(f['displayName']) ||
    !isString(f['command']) ||
    (f['args'] !== null && !Array.isArray(f['args'])) ||
    !Array.isArray(env) ||
    !isString(f['agentInstructions']) ||
    !isString(f['presets']) ||
    !isString(f['mcpServers']) ||
    (cwd !== '' && cwd !== 'session' && cwd !== 'workspace' && cwd !== 'home') ||
    (mode !== 'global' && mode !== 'custom' && mode !== 'off')
  )
    return undefined;
  const envRows = env.flatMap((row: unknown) => {
    if (typeof row !== 'object' || row === null) return [];
    const r = row as Record<string, unknown>;
    return isString(r['name']) && isString(r['value'])
      ? [{ name: r['name'], value: r['value'] }]
      : [];
  });
  return {
    displayName: f['displayName'],
    command: f['command'],
    args: f['args'] === null ? null : strings(f['args']),
    env: envRows,
    cwdPolicy: cwd,
    instructionsMode: mode,
    agentInstructions: f['agentInstructions'],
    presets: f['presets'],
    mcpServers: f['mcpServers'],
  };
}

/** Checks a message from the panel (untrusted input). */
function parseManagerMessage(raw: unknown): ManagerWebviewMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  const id = m['id'];
  switch (m['type']) {
    case 'ready':
    case 'refresh':
    case 'openSettingsJson':
      return { type: m['type'] };
    case 'save': {
      const form = parseForm(m['form']);
      if (!isString(id) || !form) return undefined;
      return { type: 'save', id, form, ...(isString(m['newId']) ? { newId: m['newId'] } : {}) };
    }
    case 'setEnabled':
      return isString(id) && typeof m['enabled'] === 'boolean'
        ? { type: 'setEnabled', id, enabled: m['enabled'] }
        : undefined;
    case 'remove':
      return isString(id) ? { type: 'remove', id } : undefined;
    case 'add':
      return isString(m['agentId']) ? { type: 'add', agentId: m['agentId'] } : undefined;
    case 'testAck':
      return typeof m['seq'] === 'number' ? { type: 'testAck', seq: m['seq'] } : undefined;
    case 'rendered': {
      const list = (v: unknown) =>
        Array.isArray(v)
          ? v.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
          : [];
      return {
        type: 'rendered',
        harnesses: list(m['harnesses']).map((x) => ({
          id: isString(x['id']) ? x['id'] : '',
          name: isString(x['name']) ? x['name'] : '',
          source: isString(x['source']) ? x['source'] : '',
          disabled: x['disabled'] === true,
          actions: strings(x['actions']),
        })),
        agents: list(m['agents']).map((x) => ({
          group: isString(x['group']) ? x['group'] : '',
          agentId: isString(x['agentId']) ? x['agentId'] : '',
          state: isString(x['state']) ? x['state'] : '',
          note: isString(x['note']) ? x['note'] : '',
        })),
        editing: isString(m['editing']) ? m['editing'] : '',
        envMasked: Array.isArray(m['envMasked']) ? m['envMasked'].map((v) => v === true) : [],
        error: isString(m['error']) ? m['error'] : '',
        shadowed: m['shadowed'] === true,
        untitledButtons: strings(m['untitledButtons']),
      };
    }
    default:
      return undefined;
  }
}

function managerHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'harnessManager.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'harnessManager.css'));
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
<title>Harnesses</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

/** The source column: where the harness comes from, and whether settings change its launch. */
function sourceLabel(def: HarnessDefinition): string {
  const origin = def.builtin ? 'Built-in' : def.registry ? 'ACP Registry' : 'Custom';
  if (def.source === 'local') return `${origin} · local CLI`;
  if (def.source === 'settings') return `${origin} · overridden`;
  return origin;
}

export class HarnessManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private lastRendered: RenderedManager | undefined;
  private readonly testMessages = new Map<number, ManagerHostMessage>();
  private testSeq = 0;
  private readonly disposables: { dispose(): unknown }[] = [];
  /** The user-list changes, one at a time (`mutate`). */
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly deps: HarnessManagerDeps) {
    this.disposables.push(
      deps.registry.onDidChange(() => {
        this.postState();
      }),
    );
    if (deps.probes)
      this.disposables.push(
        deps.probes.onDidChange(() => {
          this.postState();
        }),
      );
  }

  /** Opens the panel, or reveals it. */
  open(): void {
    if (this.panel) {
      this.panel.reveal(undefined, false);
      return;
    }
    const dist = vscode.Uri.joinPath(this.deps.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      'Harnesses',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] },
    );
    panel.webview.html = managerHtml(panel.webview, dist, randomBytes(16).toString('base64'));
    this.panel = panel;
    this.ready = false;
    const subscription = panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseManagerMessage(raw);
      if (!msg) {
        this.deps.log.warn('Ignored an invalid Manage Harnesses message');
        return;
      }
      void this.handle(msg).catch((err: unknown) => {
        this.post({ type: 'error', message: errorMessage(err) });
      });
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
        this.ready = false;
        this.lastRendered = undefined;
      }
    });
    // The registry may be days old; a refresh (cached for a day) keeps the browser current.
    void this.deps.registry.refresh();
  }

  private post(message: ManagerHostMessage): void {
    if (this.panel && this.ready) void this.panel.webview.postMessage(message);
  }

  private postState(): void {
    if (!this.panel || !this.ready) return;
    this.post({ type: 'state', state: this.state(), testMode: this.deps.testMode === true });
  }

  /** `sunbeam.harnesses` as set in user settings (the only list the panel writes). */
  private userList(): RawEntry[] {
    return rawEntries(
      vscode.workspace.getConfiguration('sunbeam').inspect('harnesses')?.globalValue,
    );
  }

  private shadowed(): boolean {
    const inspected = vscode.workspace.getConfiguration('sunbeam').inspect('harnesses');
    return (
      Array.isArray(inspected?.workspaceValue) || Array.isArray(inspected?.workspaceFolderValue)
    );
  }

  private async writeUserList(list: RawEntry[]): Promise<void> {
    await vscode.workspace
      .getConfiguration('sunbeam')
      .update('harnesses', list.length ? list : undefined, vscode.ConfigurationTarget.Global);
  }

  private registryStatus(): string {
    const status = this.deps.registry.registryStatus;
    if (!status) return 'Loading the ACP Registry…';
    const when = status.fetchedAt ? new Date(status.fetchedAt).toLocaleString() : undefined;
    if (status.error)
      return status.doc
        ? `${status.error} Showing the copy from ${when ?? 'earlier'}.`
        : status.error;
    return `${status.doc?.agents.length ?? 0} agents · updated ${when ?? 'now'}`;
  }

  /**
   * The harnesses of the user list (#160 review): the rows and Add checks follow what the panel edits, also when a
   * workspace list replaces it here (the banner says so).
   */
  private userDefs(list: readonly RawEntry[] = this.userList()): HarnessDefinition[] {
    return this.deps.registry.definitionsFor(list);
  }

  private state(): ManagerState {
    const list = this.userList();
    const defs = this.userDefs(list);
    const harnesses = defs.map((def): ManagerHarness => {
      const entry = findEntry(list, def.id);
      return {
        id: def.id,
        name: def.displayName,
        source: sourceLabel(def),
        version: def.source === 'local' ? undefined : def.registry?.version,
        agent: agentLabel(this.deps.probes?.get(def.id).result?.agentInfo),
        launch: this.deps.registry.describe(def),
        launchError: def.launchError,
        disabled: def.disabled === true,
        builtin: def.builtin === true,
        hasUserEntry: entry !== undefined,
        needsCommand: !def.builtin && !def.registry,
        form: formFromEntry(entry),
      };
    });
    return {
      harnesses,
      agents: this.catalog(defs),
      registryStatus: this.registryStatus(),
      shadowed: this.shadowed(),
    };
  }

  private catalog(defs: readonly HarnessDefinition[]) {
    return registryCatalog(
      this.deps.registry.registryStatus?.doc,
      platformKey(process.platform, process.arch),
      defs,
    );
  }

  /** Every id a new harness must not take: the user list's harnesses and entries. */
  private takenIds(list: readonly RawEntry[]): Set<string> {
    return new Set([
      ...this.userDefs(list).map((d) => d.id),
      ...list.map((e) => (isString(e['id']) ? e['id'].trim() : '')),
    ]);
  }

  /**
   * Runs one change to the user list after the previous ones (#160 review): each reads the list when it runs, so
   * two quick actions never start from the same copy and the last write cannot drop the first.
   */
  private mutate(change: () => Promise<void>): Promise<void> {
    const run = this.writes.then(change);
    this.writes = run.catch(() => undefined);
    return run;
  }

  private async handle(msg: ManagerWebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        this.postState();
        for (const m of this.testMessages.values()) this.post(m);
        return;
      case 'save':
        await this.mutate(() => this.save(msg));
        return;
      case 'setEnabled':
        await this.mutate(() =>
          this.writeUserList(setEnabledEntry(this.userList(), msg.id, msg.enabled)),
        );
        return;
      case 'remove':
        await this.remove(msg.id);
        return;
      case 'add':
        await this.mutate(() => this.add(msg.agentId));
        return;
      case 'refresh':
        await this.deps.registry.refresh(true);
        return;
      case 'openSettingsJson':
        await vscode.commands.executeCommand('workbench.action.openSettingsJson');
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

  private async save(msg: Extract<ManagerWebviewMessage, { type: 'save' }>): Promise<void> {
    const list = this.userList();
    const isNew = msg.newId !== undefined;
    const id = isNew ? (msg.newId ?? '').trim() : msg.id;
    const def = isNew ? undefined : this.userDefs(list).find((d) => d.id === id);
    if (!isNew && !def) {
      this.post({ type: 'error', id: msg.id, message: 'That harness no longer exists.' });
      return;
    }
    const errors = formErrors(msg.form, {
      newId: isNew ? id : undefined,
      taken: this.takenIds(list),
      needsCommand: isNew || (!def?.builtin && !def?.registry),
    });
    if (errors.length) {
      this.post({ type: 'error', id: msg.id, message: errors.join('\n') });
      return;
    }
    const entry = entryFromForm(id, findEntry(list, id), msg.form);
    // A built-in without overrides needs no entry.
    const next = Object.keys(entry).every((k) => k === 'id')
      ? removeEntry(list, id)
      : putEntry(list, entry);
    await this.writeUserList(next);
    this.post({ type: 'saved', id: msg.id });
  }

  private async add(agentId: string): Promise<void> {
    const list = this.userList();
    const entry = this.catalog(this.userDefs(list)).find((e) => e.agentId === agentId);
    if (!entry) {
      this.post({ type: 'error', message: `"${agentId}" is not in the ACP Registry.` });
      return;
    }
    // Checked against the list as it is now: a second click on Add adds nothing.
    if (!entry.addable || entry.addedAs) return;
    const added = addRegistryEntry(list, agentId, this.takenIds(list));
    await this.writeUserList(added.list);
    this.deps.log.info(`Added the ACP Registry agent ${agentId} as harness "${added.id}"`);
  }

  /**
   * Reset (a built-in) or Remove, after a confirmation. The entry is read again afterwards and removed only when it
   * is still the one the user confirmed (#160 review: an edit made meanwhile is never lost).
   */
  private async remove(id: string): Promise<void> {
    await this.writes;
    const list = this.userList();
    const confirmed = findEntry(list, id);
    if (!confirmed) return;
    const def = this.userDefs(list).find((d) => d.id === id);
    const name = def?.displayName ?? id;
    const builtin = def?.builtin === true;
    const ok = await this.deps
      .prompter()
      .confirm(
        builtin ? `Reset "${name}" to its defaults?` : `Remove the harness "${name}"?`,
        builtin
          ? 'Its entry in your user settings is removed: command, args, env, presets, MCP servers and agent ' +
              'instructions set there.'
          : 'Its entry is removed from your user settings. Its sessions stay listed but cannot reconnect ' +
              'until you add it again.',
        builtin ? 'Reset' : 'Remove',
      );
    if (!ok) return;
    await this.mutate(async () => {
      const fresh = this.userList();
      const current = findEntry(fresh, id);
      if (!current) return;
      if (JSON.stringify(current) !== JSON.stringify(confirmed)) {
        this.post({
          type: 'error',
          message: `"${name}" changed while you were confirming, so nothing was removed. Try again.`,
        });
        return;
      }
      await this.writeUserList(removeEntry(fresh, id));
    });
  }

  // ---------------- test seams ----------------

  isOpen(): boolean {
    return this.panel !== undefined;
  }

  rendered(): RenderedManager | undefined {
    return this.lastRendered;
  }

  test(message: TestMessage): void {
    const full = { ...message, seq: ++this.testSeq } as ManagerHostMessage & { seq: number };
    this.testMessages.set(full.seq, full);
    this.post(full);
  }

  dispose(): void {
    this.panel?.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
