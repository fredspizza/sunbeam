/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage Presets (#237): one editor tab with every harness's start presets, grouped by harness, in a list beside an
 * editor (master-detail, #240). Add, edit, reorder and delete presets (user `sunbeam.harnesses`, through
 * `serializedSettingsWrite`), choose the global default, each harness's default preset, and the review presets (`sunbeam.defaultPreset`, `sunbeam.harnessDefaultPresets`,
 * `sunbeam.reviewPresets`). User decision (#237): a new allowed webview, like Manage Harnesses (#160).
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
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
} from '../chat/webview/presetManagerProtocol';
import { type McpChoiceView, type McpValue } from './newSession/webview/protocol';
import { readDesignations, writeDesignations } from '../harness/designationStore';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import {
  afterPresetRemoved,
  type DesignationHarness,
  initialChoice,
  isDefault,
  isReview,
  type PresetDesignations,
  type PresetRef,
  withDefault,
  withHarnessDefault,
  withReview,
} from '../harness/presetDesignations';
import {
  idIndexes,
  isRecord,
  presetIdFromLabel,
  presetToRaw,
  serializedSettingsWrite,
  userPresets,
  withoutUserPreset,
  withUserPreset,
  withUserPresetMoved,
} from '../harness/presetSettings';
import {
  hasRemoteControl,
  type InitialConfigOption,
  resolveStartOptions,
  type StartPreset,
  withRemoteControl,
} from '../harness/startOptions';
import { type HarnessDefinition } from '../harness/types';
import { presetSecrets } from '../mcp/config/configSecrets';
import { type HarnessProbes, modelOption, optionsForModel } from '../model/harnessProbe';
import { errorMessage, type Logger } from '../util/logger';
import { chosenOptions, settingsFields } from './newSession/settingsFields';
import { describeStartOptions } from './newSessionPresentation';
import { presetSubtitle } from './presetsPresentation';
import { type Prompter } from './Prompter';

const VIEW_TYPE = 'sunbeam.presetManager';

export interface PresetManagerDeps {
  registry: HarnessRegistry;
  probes?: Pick<HarnessProbes, 'get' | 'probe' | 'onDidChange'> | undefined;
  prompter(): Prompter;
  /** #159: the MCP servers a preset's Custom list chooses from (`McpServerSettings`). */
  mcpServers?:
    | {
        choices(): McpChoiceView[];
        onDidChangeChoices(listener: () => void): vscode.Disposable;
      }
    | undefined;
  /** #240: opens New Session filled in with the preset (`preset` undefined: the harness defaults). */
  startSession?(harness: string, preset: string | undefined): Promise<void>;
  extensionUri: vscode.Uri;
  log: Logger;
  testMode?: boolean | undefined;
}

type Raw = Record<string, unknown>;
const KNOWN_PRESET_KEYS = new Set([
  'id',
  'label',
  'description',
  'configOptions',
  'meta',
  'startupCommands',
  'mcpServers',
]);

const isString = (v: unknown): v is string => typeof v === 'string';

/** A test message without its sequence number (distributes over the union). */
type WithoutSeq<M> = M extends { seq: number } ? Omit<M, 'seq'> : never;
type TestMessage = WithoutSeq<PresetsHostMessage>;

function parseRef(raw: unknown): PresetRefMessage | undefined {
  if (!isRecord(raw) || !isString(raw['harness'])) return undefined;
  return isString(raw['preset'])
    ? { harness: raw['harness'], preset: raw['preset'] }
    : { harness: raw['harness'] };
}

function parseStrings(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw).filter((e): e is [string, string] => isString(e[1])),
  );
}

function parseForm(raw: unknown): PresetForm | undefined {
  if (!isRecord(raw)) return undefined;
  const settings = raw['settings'] === null ? null : parseStrings(raw['settings']);
  if (
    !isString(raw['label']) ||
    !isString(raw['description']) ||
    settings === undefined ||
    !Array.isArray(raw['commands']) ||
    typeof raw['remoteControl'] !== 'boolean'
  )
    return undefined;
  return {
    label: raw['label'],
    description: raw['description'],
    settings,
    commands: (raw['commands'] as unknown[]).flatMap((c) =>
      isRecord(c) && isString(c['text'])
        ? [{ text: c['text'], rerunOnReconnect: c['rerunOnReconnect'] === true }]
        : [],
    ),
    remoteControl: raw['remoteControl'],
    mcpServers: parseMcpValue(raw['mcpServers']),
  };
}

/** #159: null (Default) or an array of names; anything else is Default. */
function parseMcpValue(raw: unknown): McpValue {
  return Array.isArray(raw) ? raw.filter(isString) : null;
}

function parseDraft(raw: unknown): PresetDraft | undefined {
  if (!isRecord(raw)) return undefined;
  const values = parseForm(raw['values']);
  const edited = parseStrings(raw['edited']);
  if (!isString(raw['harness']) || !isString(raw['version']) || !values || !edited)
    return undefined;
  return {
    harness: raw['harness'],
    ...(isString(raw['preset']) ? { preset: raw['preset'] } : {}),
    version: raw['version'],
    values,
    edited,
  };
}

/** Checks a message from the panel (untrusted input). */
function parseMessage(raw: unknown): PresetsWebviewMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const m = raw;
  const harness = m['harness'];
  const preset = isString(m['preset']) ? m['preset'] : undefined;
  switch (m['type']) {
    case 'ready':
    case 'openSettingsJson':
    case 'manageMcpServers':
      return { type: m['type'] };
    case 'fields': {
      const edited = parseStrings(m['edited']);
      return isString(m['form']) && typeof m['request'] === 'number' && isString(harness) && edited
        ? { type: 'fields', form: m['form'], request: m['request'], harness, preset, edited }
        : undefined;
    }
    case 'save': {
      const values = parseForm(m['values']);
      const version = isString(m['version']) ? m['version'] : undefined;
      return isString(m['form']) && isString(harness) && values
        ? { type: 'save', form: m['form'], harness, preset, version, values }
        : undefined;
    }
    case 'remove':
      return isString(harness) && preset !== undefined
        ? { type: 'remove', harness, preset }
        : undefined;
    case 'move':
      return isString(harness) && preset !== undefined
        ? {
            type: 'move',
            harness,
            preset,
            before: isString(m['before']) ? m['before'] : undefined,
          }
        : undefined;
    case 'startSession':
      return isString(harness) ? { type: 'startSession', harness, preset } : undefined;
    case 'draft': {
      if (m['draft'] === undefined || m['draft'] === null) return { type: 'draft' };
      const draft = parseDraft(m['draft']);
      return draft ? { type: 'draft', draft } : undefined;
    }
    case 'leave':
      return typeof m['request'] === 'number' && isString(m['label'])
        ? { type: 'leave', request: m['request'], label: m['label'] }
        : undefined;
    case 'setDefault': {
      const ref = m['ref'] === undefined || m['ref'] === null ? undefined : parseRef(m['ref']);
      return m['ref'] !== undefined && m['ref'] !== null && !ref
        ? undefined
        : { type: 'setDefault', ref };
    }
    case 'setHarnessDefault':
      return isString(harness) ? { type: 'setHarnessDefault', harness, preset } : undefined;
    case 'setReview': {
      const ref = parseRef(m['ref']);
      return ref && typeof m['on'] === 'boolean'
        ? { type: 'setReview', ref, on: m['on'] }
        : undefined;
    }
    case 'retryProbe':
      return isString(harness) ? { type: 'retryProbe', harness } : undefined;
    case 'testAck':
      return typeof m['seq'] === 'number' ? { type: 'testAck', seq: m['seq'] } : undefined;
    case 'rendered': {
      const list = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter(isString) : []);
      return {
        type: 'rendered',
        rows: list(m['rows']).map((r) => ({
          key: isString(r['key']) ? r['key'] : '',
          subtitle: isString(r['subtitle']) ? r['subtitle'] : '',
          label: isString(r['label']) ? r['label'] : '',
          isDefault: r['isDefault'] === true,
          isHarnessDefault: r['isHarnessDefault'] === true,
          isReview: r['isReview'] === true,
          movable: r['movable'] === true,
        })),
        editing: isString(m['editing']) ? m['editing'] : '',
        dirty: m['dirty'] === true,
        ...(isRecord(m['values'])
          ? {
              values: {
                label: isString(m['values']['label']) ? m['values']['label'] : '',
                description: isString(m['values']['description']) ? m['values']['description'] : '',
                commands: [],
                remoteControl: m['values']['remoteControl'] === true,
                mcpServers: parseMcpValue(m['values']['mcpServers']),
              },
            }
          : {}),
        pane: m['pane'] === 'list' || m['pane'] === 'editor' ? m['pane'] : 'both',
        fields: parseStrings(m['fields']) ?? {},
        defaultLabel: isString(m['defaultLabel']) ? m['defaultLabel'] : '',
        reviewLabels: strings(m['reviewLabels']),
        error: isString(m['error']) ? m['error'] : '',
        shadowed: m['shadowed'] === true,
        untitledButtons: strings(m['untitledButtons']),
      };
    }
    default:
      return undefined;
  }
}

function panelHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'presetManager.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'presetManager.css'));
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
<title>Presets</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

const sameValue = (a: InitialConfigOption, b: InitialConfigOption) =>
  a.configId === b.configId && String(a.value) === String(b.value);

/** A thrown refusal: its message is shown in the form (or the banner). */
class Refusal extends Error {}

export class PresetManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private lastRendered: RenderedPresets | undefined;
  private readonly testMessages = new Map<number, PresetsHostMessage>();
  /**
   * #240 review: the open editor's unsaved changes, as the panel last reported them. Kept when the panel closes (it
   * cannot ask first), so opening it again in this window restores them.
   */
  private draft: PresetDraft | undefined;
  private testSeq = 0;
  private readonly disposables: { dispose(): unknown }[] = [];

  constructor(private readonly deps: PresetManagerDeps) {
    this.disposables.push(
      deps.registry.onDidChange(() => {
        this.postState();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('sunbeam.defaultPreset') ||
          e.affectsConfiguration('sunbeam.harnessDefaultPresets') ||
          e.affectsConfiguration('sunbeam.reviewPresets')
        )
          this.postState();
      }),
    );
    if (deps.probes)
      this.disposables.push(
        deps.probes.onDidChange(() => {
          this.postState();
        }),
      );
    if (deps.mcpServers)
      this.disposables.push(
        deps.mcpServers.onDidChangeChoices(() => {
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
      'Presets',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] },
    );
    panel.webview.html = panelHtml(panel.webview, dist, randomBytes(16).toString('base64'));
    this.panel = panel;
    this.ready = false;
    const subscription = panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseMessage(raw);
      if (!msg) {
        this.deps.log.warn('Ignored an invalid Manage Presets message');
        return;
      }
      void this.handle(msg).catch((err: unknown) => {
        const form = msg.type === 'save' ? msg.form : undefined;
        this.post({ type: 'error', message: errorMessage(err), ...(form ? { form } : {}) });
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
  }

  private post(message: PresetsHostMessage): void {
    if (this.panel && this.ready) void this.panel.webview.postMessage(message);
  }

  private postState(): void {
    if (!this.panel || !this.ready) return;
    this.post({ type: 'state', state: this.state(), testMode: this.deps.testMode === true });
  }

  // ---------------- reading ----------------

  /** `sunbeam.harnesses` in user settings (the only list the panel writes); a string when it is not a list. */
  private userList(): unknown[] | string {
    const raw = vscode.workspace.getConfiguration('sunbeam').inspect('harnesses')?.globalValue;
    if (raw !== undefined && !Array.isArray(raw))
      return 'sunbeam.harnesses in User settings is not a list; fix it in the settings first.';
    return Array.isArray(raw) ? [...(raw as unknown[])] : [];
  }

  private shadowed(): boolean {
    const inspected = vscode.workspace.getConfiguration('sunbeam').inspect('harnesses');
    return (
      Array.isArray(inspected?.workspaceValue) || Array.isArray(inspected?.workspaceFolderValue)
    );
  }

  /** The harnesses the user list gives (what the panel edits; a workspace list may replace it here). */
  private defs(list: readonly unknown[]): HarnessDefinition[] {
    return this.deps.registry.definitionsFor(list);
  }

  /** Harnesses new sessions may use, for the designation fallbacks. */
  private offered(defs: readonly HarnessDefinition[]): DesignationHarness[] {
    return defs
      .filter((d) => !d.disabled)
      .map((d) => ({ id: d.id, presets: d.startPresets ?? [] }));
  }

  private probeResult(harnessId: string) {
    return this.deps.probes?.get(harnessId).result;
  }

  private probeNote(def: HarnessDefinition): PresetHarness['probeNote'] {
    if (this.probeResult(def.id)) return undefined;
    if (def.disabled)
      return {
        text: `${def.displayName} is disabled, so its settings cannot be loaded. Turn it on in Manage Harnesses to edit model, effort and mode.`,
        retry: false,
      };
    const state = this.deps.probes?.get(def.id);
    if (state?.running)
      return { text: `Loading the settings of ${def.displayName}…`, retry: false };
    return {
      text: state?.error
        ? `Settings unavailable: ${state.error}. Model, effort and mode can be edited once they load.`
        : 'Settings not loaded yet. Model, effort and mode can be edited once they load.',
      retry: this.deps.probes !== undefined,
    };
  }

  private writable(def: HarnessDefinition, list: readonly unknown[]): string | undefined {
    if (def.builtin || idIndexes(list, def.id).length) return undefined;
    return `${def.displayName} has no entry in your User settings, so presets cannot be saved for it here.`;
  }

  private row(
    def: HarnessDefinition,
    preset: StartPreset,
    own: ReadonlySet<string>,
    builtinIds: ReadonlySet<string>,
    d: PresetDesignations,
    version: string,
  ): PresetRow {
    const command = def.remoteControlCommand;
    const ref = { harness: def.id, preset: preset.id };
    const result = this.probeResult(def.id);
    const model = result ? modelOption(result.options) : undefined;
    const modelValue = model && preset.configOptions.find((o) => o.configId === model.id)?.value;
    const isRemote = (text: string) =>
      !!command &&
      hasRemoteControl(
        { configOptions: [], startupCommands: [{ text, rerunOnReconnect: false }] },
        command,
      );
    return {
      id: preset.id,
      label: preset.label,
      ...(preset.description ? { description: preset.description } : {}),
      summary: describeStartOptions(preset),
      subtitle: presetSubtitle(
        preset,
        result && optionsForModel(result, typeof modelValue === 'string' ? modelValue : undefined),
        isRemote,
      ),
      movable: own.has(preset.id) && !builtinIds.has(preset.id),
      builtin: !own.has(preset.id),
      inUserSettings: own.has(preset.id),
      isDefault: isDefault(d, ref),
      isHarnessDefault: d.harnessDefaults[def.id] === preset.id,
      isReview: isReview(d, ref),
      configOptions: preset.configOptions.map((o) => ({
        configId: o.configId,
        value: String(o.value),
      })),
      commands: preset.startupCommands.map((c) =>
        command && hasRemoteControl({ configOptions: [], startupCommands: [c] }, command)
          ? { ...c, remoteControl: true }
          : c,
      ),
      remoteControl: !!command && hasRemoteControl(preset, command),
      mcpServers: preset.mcpServers ? [...preset.mcpServers] : null,
      ...(preset.meta ? { meta: JSON.stringify(preset.meta, null, 2) } : {}),
      version,
    };
  }

  private refLabel(ref: PresetRef, defs: readonly HarnessDefinition[]): string {
    const def = defs.find((d) => d.id === ref.harness);
    const name = def?.displayName ?? ref.harness;
    if (ref.preset === undefined) return `${name} · harness defaults`;
    return `${name} · ${def?.startPresets?.find((p) => p.id === ref.preset)?.label ?? ref.preset}`;
  }

  private state(): PresetsState {
    const listOrError = this.userList();
    const list = typeof listOrError === 'string' ? [] : listOrError;
    const defs = this.defs(list);
    const d = readDesignations();
    const offered = this.offered(defs);
    const builtins = this.defs([]);
    const harnesses = defs.map((def): PresetHarness => {
      const own = new Set(
        userPresets(list, def.id).flatMap((p) => (isString(p['id']) ? [p['id'].trim()] : [])),
      );
      const builtinIds = new Set(
        (builtins.find((b) => b.id === def.id)?.startPresets ?? []).map((p) => p.id),
      );
      const result = this.probeResult(def.id);
      const harnessDefault = d.harnessDefaults[def.id];
      const readOnlyReason = this.writable(def, list);
      const probeNote = this.probeNote(def);
      return {
        id: def.id,
        name: def.displayName,
        disabled: def.disabled === true,
        writable: readOnlyReason === undefined,
        ...(readOnlyReason ? { readOnlyReason } : {}),
        defaultsSummary: describeStartOptions(def.startDefaults),
        harnessDefaultLabel:
          (harnessDefault !== undefined &&
            def.startPresets?.find((p) => p.id === harnessDefault)?.label) ||
          'Harness defaults',
        defaultsIsDefault: isDefault(d, { harness: def.id }),
        defaultsIsReview: isReview(d, { harness: def.id }),
        defaultsIsHarnessDefault: !Object.hasOwn(d.harnessDefaults, def.id),
        remoteControl: !!def.remoteControlCommand,
        probed: result !== undefined,
        ...(probeNote ? { probeNote } : {}),
        presets: (def.startPresets ?? []).map((p) =>
          this.row(def, p, own, builtinIds, d, this.userPresetJson(list, def.id, p.id)),
        ),
      };
    });
    const staleNotes: StaleNote[] = [];
    const usable = (ref: PresetRef) => {
      const h = offered.find((x) => x.id === ref.harness);
      return !!h && (ref.preset === undefined || h.presets.some((p) => p.id === ref.preset));
    };
    let defaultLabel = 'None: New Session starts with the most recently used harness.';
    let defaultRef: PresetRef | undefined;
    if (d.defaultPreset) {
      const initial = initialChoice(d, offered);
      if (!initial) {
        staleNotes.push({
          text: `The default preset ${this.refLabel(d.defaultPreset, defs)} cannot be used (its harness is removed or disabled).`,
          clear: { what: 'default' },
        });
      } else {
        defaultLabel = this.refLabel(initial, defs);
        defaultRef = initial;
        if (!usable(d.defaultPreset))
          staleNotes.push({
            text: `The default preset "${d.defaultPreset.preset ?? ''}" no longer exists; New Session uses ${defaultLabel}.`,
            clear: { what: 'default' },
          });
      }
    }
    for (const [harness, preset] of Object.entries(d.harnessDefaults))
      if (!usable({ harness, preset }))
        staleNotes.push({
          text: `The default preset of ${this.refLabel({ harness }, defs).replace(/ · harness defaults$/, '')} ("${preset}") is not available; its harness defaults are used.`,
          clear: { what: 'harnessDefault', harness },
        });
    for (const r of d.review)
      if (!usable(r))
        staleNotes.push({
          text: `The review preset ${this.refLabel(r, defs)} is not available; it is skipped.`,
          clear: { what: 'review', ref: r },
        });
    if (typeof listOrError === 'string') staleNotes.unshift({ text: listOrError });
    const choice = (ref: PresetRef): PresetChoice => ({ ref, label: this.refLabel(ref, defs) });
    const usableReviews = d.review.filter(usable);
    return {
      harnesses,
      defaultLabel,
      ...(defaultRef ? { defaultRef } : {}),
      reviewLabels: usableReviews.map((r) => this.refLabel(r, defs)),
      reviews: usableReviews.map(choice),
      choices: offered.flatMap((h) => [
        choice({ harness: h.id }),
        ...h.presets.map((p) => choice({ harness: h.id, preset: p.id })),
      ]),
      staleNotes,
      shadowed: this.shadowed(),
      mcpServers: this.deps.mcpServers?.choices() ?? [],
    };
  }

  // ---------------- actions ----------------

  private async handle(msg: PresetsWebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        this.postState();
        if (this.draft) this.post({ type: 'restoreDraft', draft: this.draft });
        for (const m of this.testMessages.values()) this.post(m);
        return;
      case 'fields':
        this.fields(msg);
        return;
      case 'save':
        await this.save(msg);
        return;
      case 'remove':
        await this.remove(msg.harness, msg.preset);
        return;
      case 'setDefault':
        await this.designate((d) => withDefault(d, msg.ref && this.checkedRef(msg.ref, true)));
        return;
      case 'setHarnessDefault':
        await this.designate((d) =>
          withHarnessDefault(
            d,
            msg.harness,
            msg.preset === undefined
              ? undefined
              : this.checkedRef({ harness: msg.harness, preset: msg.preset }, true).preset,
          ),
        );
        return;
      case 'setReview':
        await this.designate((d) =>
          withReview(d, msg.on ? this.checkedRef(msg.ref, true) : msg.ref, msg.on),
        );
        return;
      case 'draft':
        this.draft = msg.draft;
        return;
      case 'move':
        await this.move(msg.harness, msg.preset, msg.before);
        return;
      case 'startSession':
        await this.startSession(msg.harness, msg.preset);
        return;
      case 'leave': {
        const answer = await this.deps
          .prompter()
          .choose(
            `Save the changes to "${msg.label}"?`,
            'Your changes are lost if you don’t save them.',
            ['Save', 'Discard'],
          );
        this.post({
          type: 'leave',
          request: msg.request,
          choice: answer === 'Save' ? 'save' : answer === 'Discard' ? 'discard' : 'cancel',
        });
        return;
      }
      case 'retryProbe':
        // Not awaited: a probe may take minutes; `probes.onDidChange` updates the panel.
        void this.deps.probes?.probe(msg.harness);
        return;
      case 'manageMcpServers':
        await vscode.commands.executeCommand('sunbeam.manageMcpServers');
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

  /**
   * `ref` when its harness and preset exist (in the list the panel shows); else a refusal. `enabled`: the harness must
   * also be turned on (a designation of a disabled harness would only be skipped, #240 review).
   */
  private checkedRef(ref: PresetRefMessage, enabled = false): PresetRef {
    const list = this.userList();
    const def = this.defs(typeof list === 'string' ? [] : list).find((d) => d.id === ref.harness);
    if (!def) throw new Refusal(`The harness "${ref.harness}" no longer exists.`);
    if (enabled && def.disabled)
      throw new Refusal(
        `${def.displayName} is disabled, so its presets cannot be used. Turn it on in Manage Harnesses first.`,
      );
    if (ref.preset !== undefined && !def.startPresets?.some((p) => p.id === ref.preset))
      throw new Refusal(`The preset "${ref.preset}" of ${def.displayName} no longer exists.`);
    return ref.preset === undefined
      ? { harness: ref.harness }
      : { harness: ref.harness, preset: ref.preset };
  }

  private async designate(change: (d: PresetDesignations) => PresetDesignations): Promise<void> {
    await serializedSettingsWrite(async () => {
      const before = readDesignations();
      await writeDesignations(change(before), before);
    });
  }

  private fields(msg: Extract<PresetsWebviewMessage, { type: 'fields' }>): void {
    const list = this.userList();
    const def = this.defs(typeof list === 'string' ? [] : list).find((d) => d.id === msg.harness);
    const result = this.probeResult(msg.harness);
    if (!def || !result) {
      // Answered anyway, so the form does not wait for ever; its config options are kept as they are.
      this.post({
        type: 'fields',
        form: msg.form,
        request: msg.request,
        fields: [],
        note: def
          ? `The settings of ${def.displayName} are not loaded, so they are kept as they are.`
          : 'That harness no longer exists.',
      });
      return;
    }
    const fields = settingsFields({
      result,
      start: resolveStartOptions(def, msg.preset).configOptions,
      edited: new Map(Object.entries(msg.edited)),
    });
    const own = def.startPresets?.find((p) => p.id === msg.preset)?.configOptions ?? [];
    this.post({
      type: 'fields',
      form: msg.form,
      request: msg.request,
      fields,
      setByPreset: own.map((o) => o.configId),
    });
  }

  /**
   * Start Session (#240): New Session filled in with the preset. The panel shows the user list, but New Session uses
   * the effective one (a workspace list may replace it): checked against that first, before an open form is replaced.
   */
  private async startSession(harnessId: string, presetId: string | undefined): Promise<void> {
    this.checkedRef(
      presetId === undefined ? { harness: harnessId } : { harness: harnessId, preset: presetId },
      true,
    );
    const list = this.userList();
    const shown = this.defs(typeof list === 'string' ? [] : list).find((d) => d.id === harnessId);
    const effective = this.deps.registry.get(harnessId);
    const name = shown?.displayName ?? harnessId;
    if (!effective || effective.disabled)
      throw new Refusal(
        `${name} is not available in this workspace (its settings remove or disable it), so New Session cannot use it here.`,
      );
    if (presetId !== undefined) {
      const mine = shown?.startPresets?.find((p) => p.id === presetId);
      const theirs = effective.startPresets?.find((p) => p.id === presetId);
      if (!theirs)
        throw new Refusal(
          `This workspace's harness list has no preset "${mine?.label ?? presetId}" for ${name}, so New Session cannot ` +
            'use it here. Presets saved in this panel apply in your other workspaces.',
        );
      if (JSON.stringify(theirs) !== JSON.stringify(mine)) {
        const ok = await this.deps
          .prompter()
          .confirm(
            `Open New Session with this workspace's "${theirs.label}"?`,
            `This workspace's settings define the preset "${presetId}" of ${name} differently from your User ` +
              'settings; New Session uses the workspace version.',
            'Open New Session',
          );
        if (!ok) return;
      }
    }
    await this.deps.startSession?.(harnessId, presetId);
  }

  /** Drag and drop (#240): moves a user preset within its harness's user list. */
  private async move(
    harnessId: string,
    presetId: string,
    before: string | undefined,
  ): Promise<void> {
    if (before === presetId) return;
    await serializedSettingsWrite(async () => {
      const list = this.userList();
      if (typeof list === 'string') throw new Refusal(list);
      const next = withUserPresetMoved(list, harnessId, presetId, before);
      if (typeof next === 'string') throw new Refusal(next);
      if (JSON.stringify(next) === JSON.stringify(list)) return;
      await vscode.workspace
        .getConfiguration('sunbeam')
        .update('harnesses', next, vscode.ConfigurationTarget.Global);
    });
  }

  private async save(msg: Extract<PresetsWebviewMessage, { type: 'save' }>): Promise<void> {
    const label = msg.values.label.trim();
    const fail = (message: string) => {
      this.post({ type: 'error', form: msg.form, message });
    };
    if (!label) {
      fail('A preset needs a name.');
      return;
    }
    const description = msg.values.description.trim() || undefined;
    let savedId = '';
    try {
      await serializedSettingsWrite(async () => {
        // Read when the write runs: another window, an agent or New Session may have changed the list.
        const list = this.userList();
        if (typeof list === 'string') throw new Refusal(list);
        const def = this.defs(list).find((d) => d.id === msg.harness);
        if (!def) throw new Refusal('That harness no longer exists.');
        const readOnly = this.writable(def, list);
        if (readOnly) throw new Refusal(readOnly);
        const presets = def.startPresets ?? [];
        const existing =
          msg.preset === undefined ? undefined : presets.find((p) => p.id === msg.preset);
        if (msg.preset !== undefined && !existing)
          throw new Refusal('That preset no longer exists.');
        // The form keeps what it was opened with: a preset changed elsewhere since then is not overwritten.
        if (
          msg.preset !== undefined &&
          this.userPresetJson(list, def.id, msg.preset) !== (msg.version ?? '')
        )
          throw new Refusal(
            'This preset changed elsewhere since you opened it, so nothing was saved. Revert to load the new version.',
          );
        const own = userPresets(list, def.id);
        const taken = new Set([
          ...presets.map((p) => p.id),
          ...own.flatMap((p) => (isString(p['id']) ? [p['id'].trim()] : [])),
        ]);
        const id = existing?.id ?? presetIdFromLabel(label, taken);
        savedId = id;
        const before = own.findLast((p) => isString(p['id']) && p['id'].trim() === id);
        const raw = this.presetRaw(def, id, label, description, existing, msg.values, before);
        const secrets = presetSecrets(raw, before);
        if (secrets.length) throw new Refusal(secrets.join('\n'));
        const next = withUserPreset(list, def.id, raw);
        if (typeof next === 'string') throw new Refusal(next);
        if (JSON.stringify(next) === JSON.stringify(list)) return;
        await vscode.workspace
          .getConfiguration('sunbeam')
          .update('harnesses', next, vscode.ConfigurationTarget.Global);
      });
    } catch (err) {
      if (err instanceof Refusal) {
        fail(err.message);
        return;
      }
      throw err;
    }
    this.post({ type: 'saved', form: msg.form, preset: savedId });
  }

  /**
   * The raw preset to store. Config options: with a probe result, the settings that differ from the agent's own
   * values plus every one the preset set before (as New Session starts sessions, #212), leaving out values equal to
   * the harness defaults that the preset did not set itself; without one, the preset's as they are. `_meta` and keys
   * Sunbeam does not know are kept. The Remote Control command is added or removed as the checkbox says.
   */
  private presetRaw(
    def: HarnessDefinition,
    id: string,
    label: string,
    description: string | undefined,
    existing: StartPreset | undefined,
    values: PresetForm,
    before: Raw | undefined,
  ): Raw & { id: string } {
    const result = this.probeResult(def.id);
    const mine = existing?.configOptions ?? [];
    let configOptions = mine;
    if (values.settings && result) {
      const defaults = def.startDefaults?.configOptions ?? [];
      configOptions = chosenOptions({
        result,
        start: resolveStartOptions(def, existing?.id).configOptions,
        edited: new Map(Object.entries(values.settings)),
      }).filter(
        (o) =>
          mine.some((p) => p.configId === o.configId) || !defaults.some((x) => sameValue(x, o)),
      );
    }
    const command = def.remoteControlCommand;
    let startupCommands = values.commands
      .map((c) => ({ text: c.text.trim(), rerunOnReconnect: c.rerunOnReconnect }))
      .filter((c) => c.text);
    if (command) {
      // The form lists the Remote Control command in its place (locked); the checkbox decides about it. On: kept as
      // written and where it was (`/remote-control laptop`, its re-run choice); a bare one is added at the end only
      // when there is none. Off, or the defaults run it already (a second copy would send it twice, as in Save as
      // Start Option, #222): every form of it is removed.
      const fromDefaults = !!def.startDefaults && hasRemoteControl(def.startDefaults, command);
      startupCommands = withRemoteControl(
        { configOptions: [], startupCommands },
        command,
        values.remoteControl && !fromDefaults,
      ).startupCommands;
    }
    const raw = presetToRaw(id, label, description, {
      configOptions,
      ...(existing?.meta ? { meta: existing.meta } : {}),
      startupCommands,
      ...(values.mcpServers ? { mcpServers: values.mcpServers } : {}),
    });
    const extras = Object.entries(before ?? {}).filter(([k]) => !KNOWN_PRESET_KEYS.has(k));
    return { ...Object.fromEntries(extras), ...raw };
  }

  /**
   * Deletes a user preset after a confirmation, then clears every designation of it (unless a built-in preset with
   * the same id takes its place) and says so.
   */
  private async remove(harnessId: string, presetId: string): Promise<void> {
    const list = this.userList();
    if (typeof list === 'string') throw new Refusal(list);
    const def = this.defs(list).find((d) => d.id === harnessId);
    const preset = def?.startPresets?.find((p) => p.id === presetId);
    if (!def || !preset) return;
    const d = readDesignations();
    const ref = { harness: harnessId, preset: presetId };
    const roles = [
      isDefault(d, ref) ? 'the default preset' : undefined,
      d.harnessDefaults[harnessId] === presetId
        ? `the default preset of ${def.displayName}`
        : undefined,
      isReview(d, ref) ? 'a review preset' : undefined,
    ].filter(isString);
    const withoutIt = withoutUserPreset(list, harnessId, presetId);
    if (typeof withoutIt === 'string') throw new Refusal(withoutIt);
    const confirmed = this.userPresetJson(list, harnessId, presetId);
    const builtinReturns = !!this.defs(withoutIt)
      .find((x) => x.id === harnessId)
      ?.startPresets?.some((p) => p.id === presetId);
    const ok = await this.deps
      .prompter()
      .confirm(
        `Delete the preset "${preset.label}" of ${def.displayName}?`,
        [
          'It is removed from your User settings.',
          builtinReturns ? 'The built-in preset with the same id takes its place again.' : '',
          roles.length && !builtinReturns
            ? `It is ${roles.join(' and ')}; that is cleared too.`
            : '',
        ]
          .filter(Boolean)
          .join(' '),
        'Delete',
      );
    if (!ok) return;
    this.post({ type: 'deleting', harness: harnessId, preset: presetId });
    let cleared: string[] = [];
    await serializedSettingsWrite(async () => {
      const fresh = this.userList();
      if (typeof fresh === 'string') throw new Refusal(fresh);
      // Only the preset the user confirmed is deleted (as Manage Harnesses' Remove, #160 review).
      if (this.userPresetJson(fresh, harnessId, presetId) !== confirmed)
        throw new Refusal(
          `"${preset.label}" changed while you were confirming, so nothing was deleted. Try again.`,
        );
      const next = withoutUserPreset(fresh, harnessId, presetId);
      if (typeof next === 'string') throw new Refusal(next);
      await vscode.workspace
        .getConfiguration('sunbeam')
        .update('harnesses', next.length ? next : undefined, vscode.ConfigurationTarget.Global);
      if (builtinReturns) return;
      const now = readDesignations();
      const after = afterPresetRemoved(now, harnessId, presetId);
      cleared = after.cleared;
      await writeDesignations(after.designations, now);
    });
    if (cleared.length)
      void vscode.window.showInformationMessage(
        `Deleted the preset "${preset.label}". It was ${roles.join(' and ')}; that is cleared now.`,
      );
  }

  /** The user preset as stored (JSON; empty when there is none), to tell whether it changed meanwhile. */
  private userPresetJson(list: readonly unknown[], harnessId: string, presetId: string): string {
    const raw = userPresets(list, harnessId).findLast(
      (p) => isString(p['id']) && p['id'].trim() === presetId,
    );
    return raw === undefined ? '' : JSON.stringify(raw);
  }

  // ---------------- test seams ----------------

  isOpen(): boolean {
    return this.panel !== undefined;
  }

  rendered(): RenderedPresets | undefined {
    return this.lastRendered;
  }

  /** The unsaved changes the panel last reported. */
  pendingDraft(): PresetDraft | undefined {
    return this.draft;
  }

  /** Closes the panel as the user would (the draft is kept). */
  closePanel(): void {
    this.panel?.dispose();
  }

  test(message: TestMessage): void {
    const full = { ...message, seq: ++this.testSeq } as PresetsHostMessage & { seq: number };
    this.testMessages.set(full.seq, full);
    this.post(full);
  }

  dispose(): void {
    this.panel?.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
