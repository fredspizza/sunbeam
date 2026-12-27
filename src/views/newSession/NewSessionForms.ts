/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The New Session form (#32): an editor-area webview tab with every option on one page. Owns the pure
 * `NewSessionFormModel`, sends it to the webview after every change and runs the plan on Create.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import * as vscode from 'vscode';
import { type WorktreeService } from '../../git/WorktreeService';
import { worktreePath } from '../../git/worktrees';
import { readDesignations } from '../../harness/designationStore';
import { type HarnessRegistry } from '../../harness/HarnessRegistry';
import {
  presetIdFromLabel,
  presetToRaw,
  serializedSettingsWrite,
  userPresets,
  withUserPreset,
} from '../../harness/presetSettings';
import { type HarnessProbes } from '../../model/harnessProbe';
import { type KeyValueStore } from '../../model/persistence';
import { type SessionStore } from '../../model/SessionStore';
import { errorMessage, type Logger } from '../../util/logger';
import { describeStartOptions, recentCwds } from '../newSessionPresentation';
import { type Prompter } from '../Prompter';
import {
  type FormLookups,
  type FormPrefill,
  NewSessionFormModel,
  type NewSessionPlan,
  RECENT_HARNESSES_KEY,
  type StartOptionDraft,
} from './formModel';
import {
  type FieldName,
  type FormMessage,
  type HostMessage,
  type McpChoiceView,
  type McpValue,
  type RenderedField,
  type RenderedSetting,
  type TestAction,
} from './webview/protocol';

const VIEW_TYPE = 'sunbeam.newSession';

const FIELDS: readonly FieldName[] = [
  'harness',
  'preset',
  'remoteControl',
  'folder',
  'isolation',
  'branch',
  'source',
  'location',
  'title',
  'prompt',
];

export interface NewSessionFormsDeps {
  extensionUri: vscode.Uri;
  registry: HarnessRegistry;
  store: SessionStore;
  worktrees: WorktreeService;
  /** Recently used harnesses (globalState). */
  memory: KeyValueStore;
  /** #212: harness probes (the settings fields; Retry). */
  probes: HarnessProbes;
  prompter: () => Prompter;
  log: Logger;
  testMode?: boolean | undefined;
  now?: (() => Date) | undefined;
  /** #159: the user, workspace and managed MCP servers a Custom list chooses from (`McpServerSettings`). */
  mcpServers?:
    | {
        choices(): McpChoiceView[];
        onDidChangeChoices(listener: () => void): vscode.Disposable;
      }
    | undefined;
}

/** Runs the plan; resolves to true when the session started (the form then closes). */
export type SubmitPlan = (plan: NewSessionPlan) => Promise<boolean>;

/** What the webview last reported (integration tests). */
export interface RenderedForm {
  fields: Record<FieldName, RenderedField>;
  settings: RenderedSetting[];
  settingsNote: string;
  replaces: string;
  busy: boolean;
  canSaveStartOption: boolean;
  formError: string;
  /** #159: null = Default, else the checked names. */
  mcp: McpValue;
  mcpOverridden: boolean;
}

/** #159: an MCP value from the webview (untrusted): null or an array of names. */
function parseMcpValue(raw: unknown): McpValue | undefined {
  if (raw === null) return null;
  return Array.isArray(raw) && raw.every((n) => typeof n === 'string') ? [...raw] : undefined;
}

function formHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'newSession.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'newSession.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" nonce="${nonce}" href="${style.toString()}">
<title>New Session</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** The trimmed `id` of a settings entry. */
/** #237: the Save as Start Option message's button. */
const MANAGE_PRESETS = 'Manage Presets';

function idOf(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const id = (entry as { id?: unknown }).id;
  return typeof id === 'string' ? id.trim() : undefined;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Checks a message from the webview (untrusted input). */
function parseFormMessage(raw: unknown): FormMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  switch (m['type']) {
    case 'ready':
    case 'browse':
    case 'create':
    case 'cancel':
    case 'manageHarnesses':
    case 'manageMcpServers':
    case 'retryProbe':
    case 'saveStartOption':
      return { type: m['type'] };
    case 'setting':
      return typeof m['configId'] === 'string' && typeof m['value'] === 'string'
        ? { type: 'setting', configId: m['configId'], value: m['value'] }
        : undefined;
    case 'mcp': {
      const value = parseMcpValue(m['value']);
      return value === undefined ? undefined : { type: 'mcp', value };
    }
    case 'change':
      return FIELDS.includes(m['field'] as FieldName) && typeof m['value'] === 'string'
        ? { type: 'change', field: m['field'] as FieldName, value: m['value'] }
        : undefined;
    case 'rendered':
      // Test mode only; recorded as is.
      return typeof m['fields'] === 'object' && m['fields'] !== null
        ? {
            type: 'rendered',
            fields: m['fields'] as Record<FieldName, RenderedField>,
            settings: Array.isArray(m['settings']) ? (m['settings'] as RenderedSetting[]) : [],
            settingsNote: String(m['settingsNote']),
            replaces: String(m['replaces']),
            busy: m['busy'] === true,
            canSaveStartOption: m['canSaveStartOption'] === true,
            formError: String(m['formError']),
            mcp: parseMcpValue(m['mcp']) ?? null,
            mcpOverridden: m['mcpOverridden'] === true,
          }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * #222: the user's `sunbeam.harnesses` list (a copy) for saving a start option, or why it cannot be written there. A
 * harness defined in workspace settings needs a workspace list, so it is refused here too.
 */
function userHarnessList(): unknown[] | string {
  const settings = vscode.workspace.getConfiguration('sunbeam').inspect<unknown>('harnesses');
  if (Array.isArray(settings?.workspaceValue) || Array.isArray(settings?.workspaceFolderValue))
    return (
      'this workspace sets its own sunbeam.harnesses list, which replaces the user list here, so a start ' +
      'option saved in User settings would not show. Add it to the workspace list in the settings instead.'
    );
  const raw = settings?.globalValue;
  if (raw !== undefined && !Array.isArray(raw))
    return 'sunbeam.harnesses in User settings is not a list; fix it in the settings first.';
  return Array.isArray(raw) ? [...(raw as unknown[])] : [];
}

/**
 * #222: `done` resolves true once the registry offers preset `id` with `label` (after a settings write), false after
 * 10 s or when cancelled (nothing was written).
 */
function presetOffered(
  registry: HarnessRegistry,
  harnessId: string,
  id: string,
  label: string,
): { done: Promise<boolean>; cancel(): void } {
  const has = () =>
    registry.get(harnessId)?.startPresets?.some((p) => p.id === id && p.label === label) === true;
  let finish: (ok: boolean) => void = () => undefined;
  const done = new Promise<boolean>((resolve) => {
    const listener = registry.onDidChange(() => {
      if (has()) finish(true);
    });
    const timer = setTimeout(() => {
      finish(has());
    }, 10_000);
    finish = (ok) => {
      clearTimeout(timer);
      listener.dispose();
      resolve(ok);
    };
  });
  return {
    done,
    cancel: () => {
      finish(false);
    },
  };
}

/** One open form. */
class NewSessionForm implements vscode.Disposable {
  rendered: RenderedForm | undefined;
  private readonly disposables: { dispose(): unknown }[] = [];
  /** Messages are handled one at a time, in order (each may await git or the file system). */
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly model: NewSessionFormModel,
    private readonly submit: SubmitPlan,
    private readonly deps: NewSessionFormsDeps,
    private readonly onDispose: () => void,
  ) {
    const nonce = randomBytes(16).toString('base64');
    panel.webview.html = formHtml(
      panel.webview,
      vscode.Uri.joinPath(deps.extensionUri, 'dist'),
      nonce,
    );
    this.disposables.push(
      // #160: a harness added or disabled in Manage Harnesses shows here at once.
      deps.registry.onDidChange(() => {
        this.queue = this.queue
          .then(async () => {
            await this.model.setHarnesses(deps.registry.getEnabled());
            this.sendView();
          })
          .catch((err: unknown) => {
            deps.log.error(`New Session form: ${errorMessage(err)}`);
          });
      }),
      // #159: MCP servers added, removed or moved in or out of the default set.
      ...(deps.mcpServers
        ? [
            deps.mcpServers.onDidChangeChoices(() => {
              this.queue = this.queue.then(() => {
                this.model.setMcpChoices(deps.mcpServers?.choices() ?? []);
                this.sendView();
              });
            }),
          ]
        : []),
      // #212: a probe finished (or started): the settings fields follow.
      deps.probes.onDidChange(() => {
        this.queue = this.queue.then(() => {
          this.sendView();
        });
      }),
      panel.webview.onDidReceiveMessage((raw: unknown) => {
        const msg = parseFormMessage(raw);
        if (!msg) return;
        if (msg.type === 'rendered') {
          const { type: _type, ...rendered } = msg;
          this.rendered = rendered;
          return;
        }
        this.queue = this.queue
          .then(() => this.handle(msg))
          .catch((err: unknown) => {
            deps.log.error(`New Session form: ${errorMessage(err)}`);
          });
      }),
      panel.onDidDispose(() => {
        this.dispose();
      }),
    );
  }

  private post(message: HostMessage): void {
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }

  private sendView(): void {
    this.post({
      type: 'view',
      view: { ...this.model.view(), testMode: this.deps.testMode === true },
    });
  }

  private async handle(msg: Exclude<FormMessage, { type: 'rendered' }>): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.sendView();
        return;
      case 'change':
        await this.model.change(msg.field, msg.value);
        this.sendView();
        return;
      case 'setting':
        this.model.changeSetting(msg.configId, msg.value);
        this.sendView();
        return;
      case 'mcp':
        this.model.setMcp(msg.value);
        this.sendView();
        return;
      case 'retryProbe':
        // Not awaited: a probe may take minutes, and the queue must keep serving the form. `probes.onDidChange`
        // re-renders it when the probe starts and ends.
        void this.deps.probes.probe(this.model.harnessId);
        this.sendView();
        return;
      case 'browse': {
        const folder = await this.deps.prompter().browseFolder('New Session — Working Directory');
        if (!folder) return;
        await this.model.change('folder', folder);
        this.sendView();
        return;
      }
      case 'cancel':
        this.panel.dispose();
        return;
      case 'manageHarnesses':
        await vscode.commands.executeCommand('sunbeam.manageHarnesses');
        return;
      case 'manageMcpServers':
        await vscode.commands.executeCommand('sunbeam.manageMcpServers');
        return;
      case 'saveStartOption': {
        const draft = this.model.startOptionDraft();
        if ('unavailable' in draft) return;
        const id = await this.saveStartOption(draft);
        if (!id) return;
        // The registry reads the setting again; the form then offers the start option and chooses it.
        await this.model.setHarnesses(this.deps.registry.getEnabled());
        this.model.presetSaved(id);
        this.sendView();
        return;
      }
      case 'create': {
        if (!(await this.model.validate())) {
          this.sendView();
          return;
        }
        this.model.setBusy(true);
        this.sendView();
        let started = false;
        try {
          started = await this.submit(this.model.toPlan());
        } catch (err) {
          this.deps.log.error(`New Session failed: ${errorMessage(err)}`);
        }
        if (started) {
          this.panel.dispose();
          return;
        }
        this.model.setBusy(false, 'The session did not start. See the notification for details.');
        this.sendView();
        return;
      }
    }
  }

  /**
   * #222: asks whether to update the base preset (only one of the user's own) or how to name a new one, then writes
   * it to the user's `sunbeam.harnesses` (presets live in user settings only, as with `set_start_preset`). Resolves
   * to the saved preset's id once the registry offers it; undefined when cancelled or not possible.
   */
  private async saveStartOption(draft: StartOptionDraft): Promise<string | undefined> {
    const { prompter, registry } = this.deps;
    const title = 'Save as Start Option';
    const fail = (message: string): void => {
      void vscode.window.showErrorMessage(`The start option was not saved: ${message}`);
    };
    // Checked before the questions (early feedback) and again before the write (the settings may change meanwhile).
    const before = userHarnessList();
    if (typeof before === 'string') {
      fail(before);
      return undefined;
    }
    const harness = registry.get(draft.harnessId);
    // Only a built-in harness may get a new settings entry (id and presets): a custom or registry harness without
    // its entry (removed meanwhile, or defined elsewhere) would come back with no launch configuration.
    const builtin = harness?.builtin === true;
    const entryMissing = (list: readonly unknown[]) =>
      !builtin && !list.some((e) => idOf(e) === draft.harnessId)
        ? `${draft.harnessName} has no entry in User settings (it was removed, or is defined elsewhere), so a ` +
          'start option cannot be saved for it.'
        : undefined;
    const missing = entryMissing(before);
    if (missing) {
      fail(missing);
      return undefined;
    }
    const own = userPresets(before, draft.harnessId);
    const summary = describeStartOptions(draft.spec);

    let id: string;
    let label: string;
    let description: string | undefined;
    const base = draft.base;
    const update =
      base && own.some((p) => idOf(p) === base.id)
        ? await prompter().pick(
            [
              {
                label: `Update "${base.label}"`,
                description: 'Replace its settings with the ones in the form',
                value: 'update',
              },
              { label: 'Save as New…', description: 'Keep it and name a new one', value: 'new' },
            ],
            { title, placeholder: summary },
          )
        : { label: '', value: 'new' };
    if (!update) return undefined;
    if (update.value === 'update' && base) {
      ({ id, label, description } = base);
    } else {
      const typed = (
        await prompter().input({
          title: `${title}: ${draft.harnessName}`,
          prompt: `Name of the start option. It saves: ${summary || 'the agent defaults'}`,
          ...(base ? { value: `${base.label} (copy)` } : {}),
        })
      )?.trim();
      if (!typed) return undefined;
      label = typed;
      // The same name replaces that start option (after asking); a new name gets an id no other one has.
      const existing = harness?.startPresets?.find(
        (p) => p.label.toLowerCase() === typed.toLowerCase(),
      );
      const taken = new Set([
        ...(harness?.startPresets ?? []).map((p) => p.id),
        ...own.flatMap((p) => idOf(p) ?? []),
      ]);
      id = existing?.id ?? presetIdFromLabel(typed, taken);
      if (
        existing &&
        !(await prompter().confirm(
          `${draft.harnessName} already has a start option "${existing.label}". Replace it?`,
          own.some((p) => idOf(p) === existing.id)
            ? `Its settings are replaced with: ${summary}`
            : `It is a built-in start option; yours takes its place. Settings: ${summary}`,
          'Replace',
        ))
      )
        return undefined;
      description = existing?.description;
    }
    const seen = JSON.stringify(own.find((p) => idOf(p) === id));
    const preset = presetToRaw(id, label, description, draft.spec);
    const offered = presetOffered(registry, draft.harnessId, id, label);
    const written = await serializedSettingsWrite(
      async (): Promise<{ error: string } | 'unchanged' | 'written'> => {
        // Read again: the questions may have taken minutes, and the list may have changed meanwhile (Manage
        // Harnesses, an agent's set_start_preset, another window). Only this preset is put into the current list.
        const list = userHarnessList();
        if (typeof list === 'string') return { error: list };
        const gone = entryMissing(list);
        if (gone) return { error: gone };
        if (JSON.stringify(userPresets(list, draft.harnessId).find((p) => idOf(p) === id)) !== seen)
          return {
            error: `the start option "${label}" changed in the settings meanwhile. Try again.`,
          };
        const next = withUserPreset(list, draft.harnessId, preset);
        if (typeof next === 'string') return { error: next };
        if (JSON.stringify(next) === JSON.stringify(list)) return 'unchanged';
        try {
          await vscode.workspace
            .getConfiguration('sunbeam')
            .update('harnesses', next, vscode.ConfigurationTarget.Global);
        } catch (err) {
          return { error: `writing the settings failed: ${errorMessage(err)}` };
        }
        return 'written';
      },
    );
    if (written !== 'written') offered.cancel();
    if (typeof written === 'object') {
      fail(written.error);
      return undefined;
    }
    if (written === 'written' && !(await offered.done)) {
      fail('the harness list did not pick it up. Check the settings.');
      return undefined;
    }
    // #237: presets are managed in Manage Presets; the message leads there.
    void vscode.window
      .showInformationMessage(
        written === 'unchanged'
          ? `The start option "${label}" already has these settings.${
              draft.warning ? ` ${draft.warning}` : ''
            }`
          : `Saved the start option "${label}" for ${draft.harnessName} in User settings.${
              draft.warning ? ` ${draft.warning}` : ''
            }`,
        MANAGE_PRESETS,
      )
      .then((choice) => {
        if (choice === MANAGE_PRESETS) void vscode.commands.executeCommand('sunbeam.managePresets');
      });
    return id;
  }

  /** Test mode: act in the webview like a user would. */
  sendTest(
    message: Extract<
      HostMessage,
      { type: 'testSet' | 'testSetting' | 'testClick' | 'testMcp' | 'testMcpReset' }
    >,
  ): void {
    this.post(message);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.disposables) d.dispose();
    this.onDispose();
  }
}

/**
 * Opens New Session forms; at most one at a time. Building a form awaits file system and git lookups, so the slot
 * is reserved before the first await (#158 review): `isOpen` is true from the moment an open starts, a newer open
 * supersedes one still being built (that one then shows nothing), and a failed build releases the slot.
 */
export class NewSessionForms implements vscode.Disposable {
  private current: NewSessionForm | undefined;
  /** The open being built, if any. */
  private pending: { generation: number; done: Promise<boolean> } | undefined;
  /** Bumped by every open and by dispose: a build whose generation is no longer current shows nothing. */
  private generation = 0;

  constructor(private readonly deps: NewSessionFormsDeps) {}

  /**
   * Opens the form (or reveals the open one, waiting for one being built). With `prefill` (#33) an open form is
   * replaced, since it describes a different session.
   */
  async open(submit: SubmitPlan, prefill?: FormPrefill): Promise<void> {
    if (!prefill) {
      if (this.pending) await this.pending.done.catch(() => false);
      if (this.current) {
        this.current.panel.reveal();
        return;
      }
    }
    await this.start(submit, prefill);
  }

  /**
   * #158: opens the form only when none is open or being built (an agent must never replace the user's form).
   * Resolves to whether this form was shown; false when another form holds the slot or superseded this one.
   */
  async openIfNone(submit: SubmitPlan, prefill: FormPrefill): Promise<boolean> {
    if (this.isOpen) return false;
    return this.start(submit, prefill);
  }

  /** Reserves the slot synchronously, then builds the form; the slot is released when the build ends. */
  private start(submit: SubmitPlan, prefill: FormPrefill | undefined): Promise<boolean> {
    const generation = ++this.generation;
    this.current?.panel.dispose();
    const done = this.build(generation, submit, prefill).finally(() => {
      if (this.pending?.generation === generation) this.pending = undefined;
    });
    this.pending = { generation, done };
    return done;
  }

  private async build(
    generation: number,
    submit: SubmitPlan,
    prefill: FormPrefill | undefined,
  ): Promise<boolean> {
    const model = new NewSessionFormModel(await this.context(), this.lookups(), prefill);
    await model.init();
    // A newer open (or dispose) came while this one was being built: it owns the slot.
    if (generation !== this.generation) return false;
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      prefill?.replaces ? `New Session from ${prefill.replaces.title}` : 'New Session',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.deps.extensionUri, 'dist')],
      },
    );
    const form = new NewSessionForm(panel, model, submit, this.deps, () => {
      if (this.current === form) this.current = undefined;
    });
    this.current = form;
    return true;
  }

  /** A form is open, or being built. */
  get isOpen(): boolean {
    return this.current !== undefined || this.pending !== undefined;
  }

  /** Test mode: what the open form's webview last reported. */
  rendered(): RenderedForm | undefined {
    return this.current?.rendered;
  }

  /** Test mode: set a field / press a button in the open form's webview. */
  testSet(field: FieldName, value: string): void {
    this.current?.sendTest({ type: 'testSet', field, value });
  }

  /** Test mode: choose a setting (#212). */
  testSetting(configId: string, value: string): void {
    this.current?.sendTest({ type: 'testSetting', configId, value });
  }

  testClick(action: TestAction): void {
    this.current?.sendTest({ type: 'testClick', action });
  }

  /** Test mode (#159): choose Default (null) or a Custom list in the MCP section. */
  testMcp(value: McpValue): void {
    this.current?.sendTest({ type: 'testMcp', value });
  }

  /** Test mode (#159): press the MCP section's Reset. */
  testMcpReset(): void {
    this.current?.sendTest({ type: 'testMcpReset' });
  }

  private async context() {
    const { registry, store, memory } = this.deps;
    const stored = memory.get(RECENT_HARNESSES_KEY);
    const recent: string[] = [];
    for (const cwd of recentCwds(
      store.topLevel().map((s) => s.record),
      10,
    )) {
      if (recent.length < 5 && (await isDirectory(cwd))) recent.push(cwd);
    }
    return {
      harnesses: registry.getEnabled(),
      recentHarnesses: Array.isArray(stored)
        ? stored.filter((s): s is string => typeof s === 'string')
        : [],
      workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map((f) => ({
        name: f.name,
        path: f.uri.fsPath,
      })),
      recentFolders: recent,
      designations: readDesignations((m) => {
        this.deps.log.warn(m);
      }),
      mcpServers: this.deps.mcpServers?.choices() ?? [],
    };
  }

  private lookups(): FormLookups {
    const { worktrees } = this.deps;
    return {
      repoInfo: (dir) => worktrees.repoInfo(dir),
      branchExists: (root, name) => worktrees.branchExists(root, name),
      isDirectory,
      exists,
      worktreeLocation: (root, branch) =>
        worktreePath(
          vscode.workspace.getConfiguration('sunbeam').get<string>('worktrees.location', ''),
          root,
          branch,
          os.homedir(),
        ),
      now: this.deps.now ?? (() => new Date()),
      probe: (id) => this.deps.probes.get(id),
    };
  }

  dispose(): void {
    this.generation++;
    this.current?.panel.dispose();
  }
}
