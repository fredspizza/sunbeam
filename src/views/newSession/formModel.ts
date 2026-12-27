/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The New Session form (#32) without UI: field values, the choices that depend on them, validation and the
 * resulting plan. Pure apart from the injected lookups (git, file system), so it is unit-tested in plain Node.
 */
import path from 'node:path';
import { type RepoInfo } from '../../git/WorktreeService';
import { branchNameProblem, defaultBranchName } from '../../git/worktrees';
import { shortRef } from '../../git/mergeBase';
import { type PullRequestCheckout, shellArg } from '../../links/githubItems';
import {
  type DesignationHarness,
  harnessDefaultPreset,
  initialChoice,
  type PresetDesignations,
} from '../../harness/presetDesignations';
import {
  hasRemoteControl,
  type InitialConfigOption,
  resolveStartOptions,
  type StartOptionsSpec,
  type StartPreset,
  withRemoteControl,
} from '../../harness/startOptions';
import { type McpSelection } from '../../mcp/mcpServers';
import { type HarnessProbeState } from '../../model/harnessProbe';
import {
  DEFAULTS_PRESET,
  folderItems,
  harnessItems,
  ISOLATION_WORKTREE,
  isolationItems,
  presetItems,
  sourceItems,
} from '../newSessionPresentation';
import { type PickItem } from '../sessionPresentation';
import { chosenOptions, pinnedOptions, settingsFields, type SettingsInput } from './settingsFields';
import {
  type Choice,
  type FieldName,
  type FieldView,
  type FormView,
  type McpChoiceView,
  type McpValue,
  type SettingsNote,
} from './webview/protocol';

/** Recently used harnesses (globalState key), most recent first. */
export const RECENT_HARNESSES_KEY = 'sunbeam.recentHarnesses';

/** What the New Session form collected; `SessionsPanel.startPlan` runs it. */
export interface NewSessionPlan {
  harnessId: string;
  harnessName: string;
  folder: string;
  /** Present when the user chose "New worktree". */
  worktree?:
    | {
        repoRoot: string;
        branch: string;
        /** A branch, a commit, or `FETCH_HEAD` after `fetches` (#154: a pull request). */
        source: string;
        path: string;
        /** #154: fetched before the worktree is created (a pull request's base and head). */
        fetches?: readonly { remote: string; refspec: string }[] | undefined;
        /** #154: the new branch's upstream (a pull request's head branch on its remote). */
        upstream?: string | undefined;
        /** #154: the session's base when it is not `source` (a pull request's base branch). */
        baseRef?: string | undefined;
      }
    | undefined;
  /** Empty = just create the session. */
  prompt: string;
  /** The session's title (#34): typed, or the default (the working directory's folder name). */
  title: string;
  /** Start preset (#28); undefined = the harness defaults only. */
  presetId?: string | undefined;
  /** #212: the settings chosen in the form (model first); they win over the preset's. */
  configOptions?: InitialConfigOption[] | undefined;
  /** #222: the Remote Control checkbox; undefined when the harness has no Remote Control command. */
  remoteControl?: boolean | undefined;
  /** #159: the MCP servers: `'default'` or a Custom list of names (always explicit: the form shows the preset's). */
  mcpServers: McpSelection;
  /** "New session from this one" (#33): the session the new one replaces. */
  replaces?: string | undefined;
}

export interface FormHarness {
  id: string;
  displayName: string;
  launchError?: string | undefined;
  startDefaults?: StartOptionsSpec | undefined;
  startPresets?: readonly StartPreset[] | undefined;
  /** #222: offered as the Remote Control checkbox. */
  remoteControlCommand?: string | undefined;
}

/**
 * #222: what Save as Start Option saves: every shown setting pinned (model first), the Remote Control checkbox, and
 * the base preset's `_meta` and other startup commands.
 */
export interface StartOptionDraft {
  harnessId: string;
  harnessName: string;
  /** The preset the form started from; undefined: the harness defaults. */
  base?: StartPreset | undefined;
  /** Something the saved start option cannot express (Remote Control off over the harness defaults). */
  warning?: string | undefined;
  spec: StartOptionsSpec;
}

/** Everything the form offers, read once when it opens. */
export interface FormContext {
  harnesses: readonly FormHarness[];
  recentHarnesses: readonly string[];
  workspaceFolders: readonly { name: string; path: string }[];
  /** Recent session working directories that still exist, most recent first. */
  recentFolders: readonly string[];
  /** #237: the default preset and each harness's default preset (Manage Presets). */
  designations?: PresetDesignations | undefined;
  /** #159: the user, workspace and managed MCP servers a Custom list chooses from. */
  mcpServers?: readonly McpChoiceView[] | undefined;
}

/** Starting values: "New session from this one" (#33). */
export interface FormPrefill {
  harnessId?: string | undefined;
  presetId?: string | undefined;
  /** Undefined: the usual first choice (#240: Start Session from Manage Presets). */
  folder?: string | undefined;
  /** #33: the closed session the new one replaces; absent for a plain folder prefill (#61). */
  replaces?: { sessionId: string; title: string } | undefined;
  /** #212: the replaced session's settings (config id → value), chosen in the form where still offered. */
  settings?: readonly InitialConfigOption[] | undefined;
  /** #222: the replaced session's Remote Control checkbox; undefined: as the preset has it. */
  remoteControl?: boolean | undefined;
  /** #159: the replaced session's MCP servers (null: Default); undefined: as the preset has it. */
  mcpServers?: McpValue | undefined;
  /** #158: a title and first prompt proposed by an agent through the Sunbeam MCP server. */
  title?: string | undefined;
  prompt?: string | undefined;
  /**
   * #154: start in a new worktree of `repoRoot` (the folder) on `branch`; with `pullRequest`, the worktree is that
   * pull request's checkout (the Source choice), fetched on Create.
   */
  worktree?:
    { repoRoot: string; branch: string; pullRequest?: PullRequestCheckout | undefined } | undefined;
}

export interface FormLookups {
  repoInfo(dir: string): Promise<RepoInfo | undefined>;
  branchExists(repoRoot: string, name: string): Promise<boolean>;
  isDirectory(p: string): Promise<boolean>;
  exists(p: string): Promise<boolean>;
  /** The default worktree folder for a branch (setting `sunbeam.worktrees.location`). */
  worktreeLocation(repoRoot: string, branch: string): string;
  now(): Date;
  /** #212: what the harness probe learned about a harness (the settings fields). */
  probe(harnessId: string): HarnessProbeState;
}

const ISOLATION_CURRENT = 'current';
/** #154: the Source choice of a pull request's checkout (`:` keeps it from ever being a branch name). */
const PULL_REQUEST_SOURCE = ':pull-request';

const choices = (items: readonly PickItem[]): Choice[] =>
  items.flatMap((i) =>
    i.separator || typeof i.value !== 'string'
      ? []
      : [
          {
            value: i.value,
            label: i.label.replace(/^\$\([^)]+\)\s*/, ''),
            ...(i.description ? { description: i.description } : {}),
          },
        ],
  );

const hidden = (value = ''): FieldView => ({ visible: false, value });

export class NewSessionFormModel {
  private harness = '';
  private preset = DEFAULTS_PRESET;
  private folder = '';
  private isolation = ISOLATION_CURRENT;
  private branch = '';
  private source = '';
  private location = '';
  private prompt = '';
  private title = '';
  /** The user typed a branch / location / title: stop deriving it. */
  private branchEdited = false;
  private locationEdited = false;
  private titleEdited = false;
  /** #212: settings the user chose (config id → value); cleared when the harness or the preset changes. */
  private settings = new Map<string, string>();
  /** #222: the Remote Control checkbox as the user set it; undefined: as the defaults and preset have it. */
  private remoteControl: boolean | undefined;
  /** #159: the MCP servers as the user set them (null: Default); undefined: as the preset has them. */
  private mcp: McpValue | undefined;
  private repo: RepoInfo | undefined;
  /** Which folder `repo` belongs to (a lookup for an older folder is dropped). */
  private repoFolder: string | undefined;
  private errors: Partial<Record<FieldName, string>> = {};
  private busy = false;
  private formError: string | undefined;

  constructor(
    private context: FormContext,
    private readonly lookups: FormLookups,
    private readonly prefill?: FormPrefill,
  ) {}

  /** Default values; call once before `view()`. */
  async init(): Promise<void> {
    const harnesses = harnessItems(this.context.harnesses, this.context.recentHarnesses);
    const fromPrefill =
      this.prefill && this.context.harnesses.some((h) => h.id === this.prefill?.harnessId)
        ? this.prefill.harnessId
        : undefined;
    // #237: without a prefill, the default preset's harness wins over the most recently used one.
    const initial = fromPrefill ? undefined : this.initialChoice();
    this.harness =
      fromPrefill ?? initial?.harness ?? (harnesses[0]?.value as string | undefined) ?? '';
    const preset = this.prefill?.presetId;
    this.preset = fromPrefill
      ? preset && this.harnessDef()?.startPresets?.some((p) => p.id === preset)
        ? preset
        : DEFAULTS_PRESET
      : initial
        ? (initial.preset ?? DEFAULTS_PRESET)
        : this.harnessDefault();
    this.folder =
      this.prefill?.folder ??
      choices(folderItems(this.context.workspaceFolders, this.context.recentFolders))[0]?.value ??
      '';
    this.branch = this.defaultBranch();
    // #34: a replacement starts with the replaced session's title.
    const title = this.prefill?.title?.trim() || this.prefill?.replaces?.title;
    if (title) {
      this.title = title;
      this.titleEdited = true;
    }
    if (this.prefill?.prompt) this.prompt = this.prefill.prompt;
    const wt = this.prefill?.worktree;
    if (wt) {
      this.branch = wt.branch;
      this.branchEdited = true;
    }
    if (fromPrefill) {
      for (const o of this.prefill?.settings ?? []) this.settings.set(o.configId, String(o.value));
      this.remoteControl = this.prefill?.remoteControl;
      if (this.prefill?.mcpServers !== undefined) this.setMcp(this.prefill.mcpServers);
    }
    await this.folderChanged();
    if (wt && this.repo) {
      this.isolation = ISOLATION_WORKTREE;
      if (this.pullRequest()) this.source = PULL_REQUEST_SOURCE;
      this.deriveLocation();
      await this.checkWorktree();
    }
    this.deriveTitle();
  }

  /** #154: the prefilled pull request, offered as Source while the folder is its repository. */
  private pullRequest(): PullRequestCheckout | undefined {
    const wt = this.prefill?.worktree;
    return wt && this.repo?.root === path.resolve(wt.repoRoot) ? wt.pullRequest : undefined;
  }

  /**
   * #154 review: the prefilled pull request prompt, still untouched, while the pull request is no longer what the
   * session starts on (another folder, isolation or Source). Its text is about that checkout (`git diff <base>...`).
   */
  private stalePullRequestPrompt(): boolean {
    const prefill = this.prefill;
    if (!prefill?.worktree?.pullRequest || !prefill.prompt || this.prompt !== prefill.prompt)
      return false;
    return !(this.worktree() && this.source === PULL_REQUEST_SOURCE && this.pullRequest());
  }

  /**
   * The configured harnesses changed while the form is open (#160: added or disabled in Manage Harnesses). The
   * chosen one stays when it is still offered, else the first one is chosen.
   */
  async setHarnesses(harnesses: readonly FormHarness[]): Promise<void> {
    this.context = { ...this.context, harnesses };
    if (this.harnessDef()) return;
    const first = harnessItems(harnesses, this.context.recentHarnesses)[0]?.value;
    await this.change('harness', typeof first === 'string' ? first : '');
  }

  /** #237: the harnesses as the preset designations see them. */
  private designationHarnesses(): DesignationHarness[] {
    return this.context.harnesses.map((h) => ({ id: h.id, presets: h.startPresets ?? [] }));
  }

  /** #237: the default preset's harness and preset, when its harness is offered. */
  private initialChoice() {
    const d = this.context.designations;
    return d ? initialChoice(d, this.designationHarnesses()) : undefined;
  }

  /** #237: the preset selected with the chosen harness: its default preset, else the harness defaults only. */
  private harnessDefault(): string {
    const d = this.context.designations;
    const harness = this.harnessDef();
    const preset =
      d && harness
        ? harnessDefaultPreset(d, { id: harness.id, presets: harness.startPresets ?? [] })
        : undefined;
    return preset ?? DEFAULTS_PRESET;
  }

  /** The chosen harness. */
  get harnessId(): string {
    return this.harness;
  }

  private harnessDef(): FormHarness | undefined {
    return this.context.harnesses.find((h) => h.id === this.harness);
  }

  private defaultBranch(): string {
    return defaultBranchName(this.harness || 'agent', this.lookups.now());
  }

  private worktree(): boolean {
    return !!this.repo && this.isolation === ISOLATION_WORKTREE;
  }

  private value(field: FieldName): string {
    switch (field) {
      case 'harness':
        return this.harness;
      case 'preset':
        return this.preset;
      case 'remoteControl':
        return this.remoteControlOn() ? 'true' : 'false';
      case 'folder':
        return this.folder;
      case 'isolation':
        return this.isolation;
      case 'branch':
        return this.branch;
      case 'source':
        return this.source;
      case 'location':
        return this.location;
      case 'title':
        return this.title;
      case 'prompt':
        return this.prompt;
    }
  }

  /** A field changed in the form. The same value again (the form re-sends text fields on Create) is no edit. */
  async change(field: FieldName, raw: string): Promise<void> {
    const value = field === 'prompt' ? raw : raw.trim();
    if (value === this.value(field)) return;
    this.formError = undefined;
    switch (field) {
      case 'harness':
        this.harness = value;
        // Presets and settings belong to a harness (#237: its default preset is selected).
        this.preset = this.harnessDefault();
        this.settings.clear();
        this.remoteControl = undefined;
        this.mcp = undefined;
        if (!this.branchEdited) {
          this.branch = this.defaultBranch();
          this.deriveLocation();
          this.deriveTitle();
        }
        delete this.errors.harness;
        return;
      case 'preset':
        this.preset = value;
        // The preset fills the settings (#212), the Remote Control checkbox (#222) and the MCP servers (#159) in again.
        this.settings.clear();
        this.remoteControl = undefined;
        this.mcp = undefined;
        return;
      case 'remoteControl':
        this.remoteControl = value === 'true';
        return;
      case 'folder':
        this.folder = value;
        await this.folderChanged();
        this.deriveTitle();
        return;
      case 'isolation':
        this.isolation = value === ISOLATION_WORKTREE ? ISOLATION_WORKTREE : ISOLATION_CURRENT;
        this.deriveTitle();
        if (this.worktree()) await this.checkWorktree();
        return;
      case 'branch':
        this.branch = value;
        this.branchEdited = true;
        this.deriveLocation();
        this.deriveTitle();
        await this.checkWorktree();
        return;
      case 'source':
        this.source = value;
        return;
      case 'location':
        this.location = value;
        this.locationEdited = value !== '';
        if (!this.locationEdited) this.deriveLocation();
        this.deriveTitle();
        await this.checkLocation();
        return;
      case 'title':
        // Cleared: back to the default.
        this.title = value;
        this.titleEdited = value !== '';
        this.deriveTitle();
        return;
      case 'prompt':
        this.prompt = value;
        return;
    }
  }

  /** #212: a setting changed in the form. */
  changeSetting(configId: string, value: string): void {
    this.formError = undefined;
    this.settings.set(configId, value);
  }

  /** The chosen preset's id; undefined: the harness defaults only. */
  private presetId(): string | undefined {
    return this.preset && this.preset !== DEFAULTS_PRESET ? this.preset : undefined;
  }

  /** #222: the Remote Control checkbox: as the user set it, else as the defaults and preset have it. */
  private remoteControlOn(): boolean {
    const harness = this.harnessDef();
    const command = harness?.remoteControlCommand;
    if (!harness || !command) return false;
    return (
      this.remoteControl ?? hasRemoteControl(resolveStartOptions(harness, this.presetId()), command)
    );
  }

  /**
   * #222: what Save as Start Option would save, or why it cannot (no settings from the harness probe yet: there is
   * nothing reliable to pin).
   */
  startOptionDraft(): StartOptionDraft | { unavailable: string } {
    const harness = this.harnessDef();
    if (!harness) return { unavailable: 'Choose a harness first.' };
    const input = this.settingsInput();
    if (!input)
      return {
        unavailable: `The settings of ${harness.displayName} are not loaded yet, so there is nothing to save.`,
      };
    const base = harness.startPresets?.find((p) => p.id === this.presetId());
    const command = harness.remoteControlCommand;
    let startupCommands = [...(base?.startupCommands ?? [])];
    let warning: string | undefined;
    if (command) {
      const on = this.remoteControlOn();
      // The defaults run it already: a second copy in the preset would send it twice, and a preset cannot take
      // the defaults' command away (its commands only add to them).
      const fromDefaults =
        !!harness.startDefaults && hasRemoteControl(harness.startDefaults, command);
      startupCommands = withRemoteControl(
        { configOptions: [], startupCommands },
        command,
        on && !fromDefaults,
      ).startupCommands;
      if (!on && fromDefaults)
        warning =
          `The harness defaults of ${harness.displayName} run ${command}, so sessions started with this start ` +
          'option still get Remote Control unless you clear the Remote Control box in New Session.';
    }
    return {
      harnessId: harness.id,
      harnessName: harness.displayName,
      ...(base ? { base } : {}),
      ...(warning ? { warning } : {}),
      spec: {
        configOptions: pinnedOptions(input),
        ...(base?.meta ? { meta: base.meta } : {}),
        startupCommands,
        ...(this.mcpValue() ? { mcpServers: this.mcpValue() ?? [] } : {}),
      },
    };
  }

  /** #222: a start option was saved: choose it, so its values fill the form in. */
  presetSaved(id: string): void {
    if (!this.harnessDef()?.startPresets?.some((p) => p.id === id)) return;
    // The user's Remote Control choice stays where the saved option cannot express it (the box cleared while the
    // harness defaults run the command): this session starts as the form showed it.
    const chosen = this.remoteControlOn();
    this.preset = id;
    this.settings.clear();
    this.remoteControl = undefined;
    this.mcp = undefined;
    if (this.harnessDef()?.remoteControlCommand && this.remoteControlOn() !== chosen)
      this.remoteControl = chosen;
  }

  /** #159: the MCP servers were added, removed or moved in or out of the default set. */
  setMcpChoices(choices: readonly McpChoiceView[]): void {
    this.context = { ...this.context, mcpServers: choices };
  }

  /** #159: the MCP section changed; the preset's own value again is no override. */
  setMcp(value: McpValue): void {
    this.mcp = sameMcp(value, this.presetMcp()) ? undefined : value === null ? null : [...value];
  }

  /** #159: the chosen preset's MCP servers (null: Default). */
  private presetMcp(): McpValue {
    const preset = this.harnessDef()?.startPresets?.find((p) => p.id === this.presetId());
    return preset?.mcpServers ? [...preset.mcpServers] : null;
  }

  /** #159: the MCP servers the session starts with. */
  private mcpValue(): McpValue {
    return this.mcp !== undefined ? this.mcp : this.presetMcp();
  }

  /** #212: the settings input for the chosen harness, when its probe has data. */
  private settingsInput(): SettingsInput | undefined {
    const harness = this.harnessDef();
    if (!harness) return undefined;
    const result = this.lookups.probe(harness.id).result;
    if (!result) return undefined;
    const start = resolveStartOptions(harness, this.presetId()).configOptions;
    return { result, start, edited: this.settings };
  }

  /** #212: why the settings are missing or may be out of date. */
  private settingsNote(): SettingsNote | undefined {
    const harness = this.harnessDef();
    if (!harness) return undefined;
    const state = this.lookups.probe(harness.id);
    if (state.running && !state.result)
      return { text: `Loading the settings of ${harness.displayName}…`, retry: false };
    if (!state.result)
      return {
        text: state.error
          ? `Settings unavailable: ${state.error}. The session starts with the agent's defaults.`
          : `Settings unavailable. The session starts with the agent's defaults.`,
        retry: true,
      };
    if (state.error && !state.running)
      return {
        text: `Settings from ${state.result.probedAt.slice(0, 10)}; checking again failed: ${state.error}`,
        retry: true,
      };
    return undefined;
  }

  /**
   * Looks up the folder's repository. A newly chosen folder (`reset`) starts from its current branch; the
   * re-check on Create keeps the choices that are still valid.
   */
  private async folderChanged(reset = true): Promise<void> {
    const folder = this.folder;
    delete this.errors.folder;
    this.repo = undefined;
    this.repoFolder = folder;
    if (!folder) return;
    if (!path.isAbsolute(folder)) {
      this.errors.folder = 'Enter an absolute path.';
      return;
    }
    if (!(await this.lookups.isDirectory(folder))) {
      if (this.folder === folder) this.errors.folder = 'This folder does not exist.';
      return;
    }
    const repo = await this.lookups.repoInfo(folder);
    if (this.repoFolder !== folder) return; // the folder changed again meanwhile
    this.repo = repo;
    if (!repo) {
      this.isolation = ISOLATION_CURRENT;
      return;
    }
    const keep =
      this.source === PULL_REQUEST_SOURCE
        ? !!this.pullRequest()
        : repo.branches.includes(this.source) || this.source === repo.head;
    if (reset || !keep) this.source = repo.branch ?? repo.head ?? '';
    this.deriveLocation();
    if (this.worktree()) await this.checkWorktree();
  }

  /** The folder the session will work in: the new worktree, else the chosen folder. */
  private sessionFolder(): string {
    return this.worktree() ? this.locationPath() : this.folder;
  }

  /** The default title (#34): the last part of the session's working directory. */
  private defaultTitle(): string {
    const folder = this.sessionFolder();
    return folder ? path.basename(folder) || folder : '';
  }

  private deriveTitle(): void {
    if (!this.titleEdited) this.title = this.defaultTitle();
  }

  private deriveLocation(): void {
    if (this.locationEdited || !this.repo) return;
    this.location = this.branch ? this.lookups.worktreeLocation(this.repo.root, this.branch) : '';
  }

  private async checkWorktree(): Promise<void> {
    await Promise.all([this.checkBranch(), this.checkLocation()]);
  }

  private async checkBranch(): Promise<void> {
    const name = this.branch;
    const problem = branchNameProblem(name);
    if (problem) {
      this.errors.branch = problem;
      return;
    }
    const exists = this.repo ? await this.lookups.branchExists(this.repo.root, name) : false;
    if (this.branch !== name) return;
    if (exists) this.errors.branch = `A branch named "${name}" already exists.`;
    else delete this.errors.branch;
  }

  private async checkLocation(): Promise<void> {
    const loc = this.locationPath();
    if (!loc) {
      this.errors.location = 'Enter a folder.';
      return;
    }
    const exists = await this.lookups.exists(loc);
    if (this.locationPath() !== loc) return;
    if (exists) this.errors.location = `${loc} already exists.`;
    else delete this.errors.location;
  }

  private locationPath(): string {
    return this.repo && this.location ? path.resolve(this.repo.root, this.location) : '';
  }

  /** All checks again (the host runs them on Create); true when the form can be submitted. */
  async validate(): Promise<boolean> {
    if (!this.harnessDef()) this.errors.harness = 'Choose a harness.';
    if (!this.folder) this.errors.folder = 'Choose a folder.';
    else await this.folderChanged(false);
    if (this.worktree()) {
      await this.checkWorktree();
      if (!this.source) this.errors.source = 'Choose a source branch.';
      else delete this.errors.source;
    } else {
      delete this.errors.branch;
      delete this.errors.location;
      delete this.errors.source;
    }
    return !Object.values(this.errors).some(Boolean);
  }

  setBusy(busy: boolean, formError?: string): void {
    this.busy = busy;
    this.formError = formError;
  }

  /** The plan to run; call after `validate()` returned true. */
  toPlan(): NewSessionPlan {
    const harness = this.harnessDef();
    const input = this.settingsInput();
    const repo = this.repo;
    const pr = this.source === PULL_REQUEST_SOURCE ? this.pullRequest() : undefined;
    return {
      harnessId: this.harness,
      harnessName: harness?.displayName ?? this.harness,
      folder: this.folder,
      worktree:
        repo && this.worktree()
          ? {
              repoRoot: repo.root,
              branch: this.branch,
              source: pr ? pr.startPoint : this.source,
              path: this.locationPath(),
              ...(pr ? { fetches: pr.fetches, upstream: pr.upstream, baseRef: pr.baseRef } : {}),
            }
          : undefined,
      prompt: this.prompt.trim(),
      title: this.title.trim() || this.defaultTitle(),
      presetId: this.presetId(),
      ...(input ? { configOptions: chosenOptions(input) } : {}),
      ...(harness?.remoteControlCommand ? { remoteControl: this.remoteControlOn() } : {}),
      mcpServers: this.mcpValue() ?? 'default',
      replaces: this.prefill?.replaces?.sessionId,
    };
  }

  view(): FormView {
    const harness = this.harnessDef();
    const presets = harness?.startPresets ?? [];
    const repo = this.repo;
    const worktree = this.worktree();
    const field = (name: FieldName, view: Omit<FieldView, 'error'>): FieldView => {
      const error = this.errors[name];
      return { ...view, ...(error ? { error } : {}) };
    };
    const presetChoices = harness ? choices(presetItems(harness, this.preset || undefined)) : [];
    const input = this.settingsInput();
    const note = this.settingsNote();
    const draft = this.startOptionDraft();
    const command = harness?.remoteControlCommand;
    const pullRequest = this.pullRequest();
    return {
      title: this.prefill?.replaces
        ? `New Session from "${this.prefill.replaces.title}"`
        : 'New Session',
      ...(this.prefill?.replaces ? { replaces: this.prefill.replaces.title } : {}),
      busy: this.busy,
      ...(this.formError ? { formError: this.formError } : {}),
      settings: input ? settingsFields(input) : [],
      ...(note ? { settingsNote: note } : {}),
      saveStartOption:
        'unavailable' in draft ? { enabled: false, reason: draft.unavailable } : { enabled: true },
      mcp: {
        choices: [...(this.context.mcpServers ?? [])],
        value: this.mcpValue(),
        presetValue: this.presetMcp(),
        // Compared again each time: the preset may have been edited to match (#159 review).
        overridden: !sameMcp(this.mcpValue(), this.presetMcp()),
      },
      fields: {
        harness: field('harness', {
          visible: true,
          value: this.harness,
          choices: choices(harnessItems(this.context.harnesses, this.context.recentHarnesses)),
          hint: harness?.launchError ? `⚠ ${harness.launchError}` : undefined,
        }),
        preset: presets.length
          ? field('preset', {
              visible: true,
              value: this.preset,
              choices: presetChoices,
              hint: presetChoices.find((c) => c.value === this.preset)?.description,
            })
          : hidden(this.preset),
        remoteControl: command
          ? field('remoteControl', {
              visible: true,
              value: this.remoteControlOn() ? 'true' : 'false',
              hint: remoteControlHint(command, harness),
            })
          : hidden('false'),
        folder: field('folder', {
          visible: true,
          value: this.folder,
          choices: choices(folderItems(this.context.workspaceFolders, this.context.recentFolders)),
          hint: repo ? `Git repository: ${repo.root}` : undefined,
        }),
        isolation: repo
          ? field('isolation', {
              visible: true,
              value: this.isolation,
              choices: choices(isolationItems(repo.branch, repo.head)),
            })
          : hidden(this.isolation),
        branch: worktree
          ? field('branch', { visible: true, value: this.branch })
          : hidden(this.branch),
        source:
          worktree && repo
            ? field('source', {
                visible: true,
                value: this.source,
                choices: [
                  ...(pullRequest
                    ? [{ value: PULL_REQUEST_SOURCE, label: pullRequest.label }]
                    : []),
                  ...choices(sourceItems(repo.branches, repo.branch, repo.head, this.source)),
                ],
                hint:
                  pullRequest && this.source === PULL_REQUEST_SOURCE
                    ? pullRequestHint(pullRequest, this.branch)
                    : undefined,
              })
            : hidden(this.source),
        location: worktree
          ? field('location', {
              visible: true,
              value: this.location,
              hint: 'Setting: sunbeam.worktrees.location',
            })
          : hidden(this.location),
        title: field('title', {
          visible: true,
          value: this.title,
          hint: 'Shown in the Sessions view and on the chat tab. The agent does not change it.',
        }),
        prompt: field('prompt', {
          visible: true,
          value: this.prompt,
          hint: this.stalePullRequestPrompt()
            ? '⚠ Written for the pull request checkout, which is no longer the Source. Choose it again or edit the prompt.'
            : 'Optional. Leave empty to just create the session.',
        }),
      },
    };
  }
}

/**
 * #154: the Source hint of a pull request's checkout. A branch named unlike the pull request's head needs an explicit
 * push target (#154 review): a plain `git push` refuses (`push.default=simple`).
 */
function pullRequestHint(pr: PullRequestCheckout, branch: string): string {
  const hint = `Fetched on Create. The session's base is ${shortRef(pr.baseRef)}.`;
  return pr.push && pr.push.ref !== branch
    ? `${hint} Push to the pull request with git push ${shellArg(pr.push.remote)} ${shellArg(`HEAD:${pr.push.ref}`)}.`
    : hint;
}

/** #222: what the Remote Control checkbox does; notes when the harness defaults run the command. */
function remoteControlHint(command: string, harness: FormHarness): string {
  const hint = `Continue the session from another device (${command}). Added here, it runs again after every reconnect.`;
  return harness.startDefaults && hasRemoteControl(harness.startDefaults, command)
    ? `${hint} The harness defaults run it; a saved start option cannot turn it off.`
    : hint;
}

/** #159: two MCP values are the same choice (a Custom list in any order). */
function sameMcp(a: McpValue, b: McpValue): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}
