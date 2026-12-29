/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Messages between the Manage Presets panel (#237, master-detail layout #240) and the extension host (types only, shared by both sides). The
 * panel only shows the host's state and sends edits; the host validates them and writes user settings.
 */
import {
  type McpChoiceView,
  type McpValue,
  type SettingField,
} from '../../views/newSession/webview/protocol';

/** A harness and one of its presets; no preset: the harness defaults only. */
export interface PresetRefMessage {
  harness: string;
  preset?: string | undefined;
}

export interface PresetRow {
  id: string;
  label: string;
  description?: string | undefined;
  /** One line: `model = opus · effort = high · /hello`. */
  summary: string;
  /** The list's second line, in the agent's words where known: `Opus 5.5 · Effort: High · 1 command` (#240). */
  subtitle: string;
  /** A user preset that is not a copy of a built-in one: it can be dragged to another place (#240). */
  movable: boolean;
  /** A built-in preset the user has not replaced: editing saves a user copy with the same id; no delete. */
  builtin: boolean;
  /** In the user list (can be deleted). */
  inUserSettings: boolean;
  isDefault: boolean;
  isHarnessDefault: boolean;
  isReview: boolean;
  /** The config options as stored (shown read-only while the harness has no probe result). */
  configOptions: { configId: string; value: string }[];
  /** Startup commands in order; the Remote Control command is marked (the form locks it to the checkbox). */
  commands: { text: string; rerunOnReconnect: boolean; remoteControl?: boolean | undefined }[];
  remoteControl: boolean;
  /** #159: the preset's MCP servers: null = Default, else its Custom list. */
  mcpServers: McpValue;
  /** `_meta` as JSON; kept as it is on save. */
  meta?: string | undefined;
  /** The user settings entry as the panel showed it (JSON; empty when none): a save refuses when it changed since. */
  version: string;
}

export interface PresetHarness {
  id: string;
  name: string;
  disabled: boolean;
  /** Presets can be saved for it (a built-in, or a harness with a user settings entry). */
  writable: boolean;
  /** Why not, when it is not writable. */
  readOnlyReason?: string | undefined;
  /** The harness defaults in one line (every session of it starts with these, then a preset's). */
  defaultsSummary: string;
  /** The preset New Session selects for this harness, in words ("Harness defaults" when none). */
  harnessDefaultLabel: string;
  /** The "harness defaults only" choice is the global default / a review preset. */
  defaultsIsDefault: boolean;
  defaultsIsReview: boolean;
  /** No default preset is set for the harness (a stale one counts as set, so it can be cleared). */
  defaultsIsHarnessDefault: boolean;
  /** The harness offers a Remote Control checkbox (#222). */
  remoteControl: boolean;
  /** Settings (model, effort, mode, …) can be edited: the harness probe has a result. */
  probed: boolean;
  /** Why settings cannot be edited now (not probed yet, probe failed, disabled), and whether Check Again helps. */
  probeNote?: { text: string; retry: boolean } | undefined;
  /** In the order New Session lists them: built-in presets first, then the user's own (#240). */
  presets: PresetRow[];
}

/** A preset (or a harness with its defaults only) that can be the default or a review preset. */
export interface PresetChoice {
  ref: PresetRefMessage;
  /** `Claude Agent · Opus deep`. */
  label: string;
}

/** A designation that points to a preset or harness that is gone; `clear` removes it. */
export interface StaleNote {
  text: string;
  clear?:
    | { what: 'default' }
    | { what: 'harnessDefault'; harness: string }
    | { what: 'review'; ref: PresetRefMessage }
    | undefined;
}

export interface PresetsState {
  harnesses: PresetHarness[];
  /** The global default in words (`Claude Agent · Opus deep`), or why it is not used. */
  defaultLabel: string;
  /** The global default as New Session uses it (after fallbacks); undefined: none. */
  defaultRef?: PresetRefMessage | undefined;
  /** The review presets in words, in order. */
  reviewLabels: string[];
  /** The usable review presets, in order. */
  reviews: PresetChoice[];
  /** Everything the default and review pickers offer (enabled harnesses only). */
  choices: PresetChoice[];
  /** Designations that point to presets or harnesses that are gone: they are skipped. */
  staleNotes: StaleNote[];
  /** This workspace sets its own `sunbeam.harnesses`, which replaces the user list here. */
  shadowed: boolean;
  /** #159: the user, workspace and managed MCP servers a Custom list chooses from. */
  mcpServers: McpChoiceView[];
}

/** The edit form's values. `settings` is null when the harness has no probe result (config options kept). */
export interface PresetForm {
  label: string;
  description: string;
  settings: Record<string, string> | null;
  commands: { text: string; rerunOnReconnect: boolean }[];
  remoteControl: boolean;
  /** #159: null = Default, else the Custom list. */
  mcpServers: McpValue;
}

/** #240 review: the open editor's unsaved changes, kept by the host when the panel closes. */
export interface PresetDraft {
  harness: string;
  /** Undefined: a new preset. */
  preset?: string | undefined;
  /** The row's `version` the editor was built from (Save still refuses when the preset changed since). */
  version: string;
  values: PresetForm;
  /** Settings the user picked (config id → value). */
  edited: Record<string, string>;
}

export type PresetsHostMessage =
  | { type: 'state'; state: PresetsState; testMode: boolean }
  /** The settings fields for an open form (answer to `fields`). */
  /** `note`: why there are no settings to edit now (the form keeps the preset's config options as they are). */
  | {
      type: 'fields';
      form: string;
      request: number;
      fields: SettingField[];
      note?: string | undefined;
      /** Config ids the preset sets itself (marked "Set by this preset"). */
      setByPreset?: string[] | undefined;
    }
  /** An action failed; `form` names the open form that shows it. */
  | { type: 'error'; message: string; form?: string | undefined }
  /** The form was saved; `preset`: its id (a new preset gets one), so the panel keeps it selected. */
  | { type: 'saved'; form: string; preset: string }
  /** The user confirmed deleting this preset: its editor goes with it, unsaved changes too. */
  | { type: 'deleting'; harness: string; preset: string }
  /** Unsaved changes from before the panel was closed: the editor opens with them. */
  | { type: 'restoreDraft'; draft: PresetDraft }
  /** The answer to `leave` (#240): what to do with unsaved changes. */
  | { type: 'leave'; request: number; choice: 'save' | 'discard' | 'cancel' }
  /** Test mode only. */
  | { type: 'testClick'; seq: number; selector: string }
  | { type: 'testInput'; seq: number; selector: string; value: string }
  /** Drags `from` onto `to` (its lower half when `after`). */
  | { type: 'testDrag'; seq: number; from: string; to: string; after: boolean }
  /** #159: chooses Default (null) or a Custom list in the open form's MCP section. */
  | { type: 'testMcp'; seq: number; value: McpValue }
  /** #159: presses the open form's MCP Reset. */
  | { type: 'testMcpReset'; seq: number };

export type PresetsWebviewMessage =
  | { type: 'ready' }
  /** The settings fields for `form` with `edited` chosen (`preset` undefined: a new preset). */
  | {
      type: 'fields';
      form: string;
      request: number;
      harness: string;
      preset?: string | undefined;
      edited: Record<string, string>;
    }
  /** `preset` undefined: a new preset of `harness`; `version`: the row's `version` when the form opened. */
  | {
      type: 'save';
      form: string;
      harness: string;
      preset?: string | undefined;
      version?: string | undefined;
      values: PresetForm;
    }
  | { type: 'remove'; harness: string; preset: string }
  /** Drag and drop (#240): `preset` goes right before `before` (undefined: after the harness's other presets). */
  | { type: 'move'; harness: string; preset: string; before?: string | undefined }
  /** Opens New Session filled in with the preset (#240); `preset` undefined: the harness defaults. */
  | { type: 'startSession'; harness: string; preset?: string | undefined }
  /** The open editor's unsaved changes (undefined: none), so closing the panel does not lose them. */
  | { type: 'draft'; draft?: PresetDraft | undefined }
  /** The open form has unsaved changes and the user picked something else (#240): ask Save / Discard / Cancel. */
  | { type: 'leave'; request: number; label: string }
  /** `ref` undefined: no global default. */
  | { type: 'setDefault'; ref?: PresetRefMessage | undefined }
  /** `preset` undefined: the harness defaults only. */
  | { type: 'setHarnessDefault'; harness: string; preset?: string | undefined }
  | { type: 'setReview'; ref: PresetRefMessage; on: boolean }
  | { type: 'retryProbe'; harness: string }
  | { type: 'openSettingsJson' }
  /** #159: open Manage MCP Servers. */
  | { type: 'manageMcpServers' }
  | { type: 'testAck'; seq: number }
  | ({ type: 'rendered' } & RenderedPresets);

/** What the panel shows (test mode). */
export interface RenderedPresets {
  /** List rows in order: `harness/preset`, the subtitle, and markers. */
  rows: {
    key: string;
    subtitle: string;
    label: string;
    isDefault: boolean;
    isHarnessDefault: boolean;
    isReview: boolean;
    movable: boolean;
  }[];
  /** The open form's key (`harness/preset`, `harness/+new`), else empty. */
  editing: string;
  /** The open form has unsaved changes. */
  dirty: boolean;
  /** The open form's values (without settings). */
  values?: Omit<PresetForm, 'settings'> | undefined;
  /** Narrow layout: which pane shows (`both` when wide). */
  pane: 'both' | 'list' | 'editor';
  /** The open form's settings fields: config id → value. */
  fields: Record<string, string>;
  defaultLabel: string;
  reviewLabels: string[];
  error: string;
  shadowed: boolean;
  /** Buttons without a hover tooltip; should be empty. */
  untitledButtons: string[];
}
