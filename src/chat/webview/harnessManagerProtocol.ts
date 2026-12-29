/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Messages between the Manage Harnesses panel (#160) and the extension host (types only, shared by both sides).
 * The panel only shows the host's state and sends edits; the host validates them and writes user settings.
 */

/** The edit form's fields (the same shape as `HarnessForm` in `src/harness/harnessCatalog.ts`). */
export interface ManagerForm {
  displayName: string;
  command: string;
  /** Exactly as typed; null keeps the default arguments. */
  args: string[] | null;
  env: { name: string; value: string }[];
  cwdPolicy: '' | 'session' | 'workspace' | 'home';
  instructionsMode: 'global' | 'custom' | 'off';
  agentInstructions: string;
  presets: string;
  mcpServers: string;
}

/** One configured harness. */
export interface ManagerHarness {
  id: string;
  name: string;
  /** `Built-in`, `ACP Registry`, `Custom`, `Local CLI`, plus `· overridden` when settings change its launch. */
  source: string;
  version?: string | undefined;
  /** #212: the agent's name and version as its last probe reported them. */
  agent?: string | undefined;
  /** How it launches now (env values never shown), or why it cannot. */
  launch: string;
  launchError?: string | undefined;
  disabled: boolean;
  /** Built-ins can be reset, not removed. */
  builtin: boolean;
  /** It has an entry in user settings (Reset/Remove act on it). */
  hasUserEntry: boolean;
  /** A custom harness: the form requires a command. */
  needsCommand: boolean;
  /** The user settings entry as form fields. */
  form: ManagerForm;
}

/** One ACP Registry agent (see `CatalogEntry`). */
export interface ManagerAgent {
  agentId: string;
  name: string;
  version?: string | undefined;
  description?: string | undefined;
  kinds: string[];
  group: 'popular' | 'available' | 'other';
  note?: string | undefined;
  addable: boolean;
  addedAs?: { id: string; name: string; builtin: boolean } | undefined;
}

export interface ManagerState {
  harnesses: ManagerHarness[];
  agents: ManagerAgent[];
  /** The registry's state in words: loaded when, from cache, or the error. */
  registryStatus: string;
  /** This workspace sets its own `sunbeam.harnesses`, which replaces the user list here. */
  shadowed: boolean;
}

export type ManagerHostMessage =
  | { type: 'state'; state: ManagerState; testMode: boolean }
  /** A save or another action failed; `id` names the harness whose form shows it. */
  | { type: 'error'; message: string; id?: string | undefined }
  /** The form for `id` was saved: close it. */
  | { type: 'saved'; id: string }
  /** Test mode only. */
  | { type: 'testClick'; seq: number; selector: string }
  | { type: 'testInput'; seq: number; selector: string; value: string };

export type ManagerWebviewMessage =
  | { type: 'ready' }
  /** `newId` is set for a new custom harness. */
  | { type: 'save'; id: string; newId?: string | undefined; form: ManagerForm }
  | { type: 'setEnabled'; id: string; enabled: boolean }
  | { type: 'remove'; id: string }
  | { type: 'add'; agentId: string }
  | { type: 'refresh' }
  | { type: 'openSettingsJson' }
  | { type: 'testAck'; seq: number }
  | ({ type: 'rendered' } & RenderedManager);

/** What the panel shows (test mode). Env values are never reported. */
export interface RenderedManager {
  harnesses: { id: string; name: string; source: string; disabled: boolean; actions: string[] }[];
  /** Registry rows in order: group, agent id and the row's state (`add`, `added`, `unavailable`). */
  agents: { group: string; agentId: string; state: string; note: string }[];
  /** The harness whose form is open (`new` for a new custom harness), else empty. */
  editing: string;
  /** Env value inputs in the open form: true while masked. */
  envMasked: boolean[];
  error: string;
  shadowed: boolean;
  /** Buttons without a hover tooltip; should be empty. */
  untitledButtons: string[];
}
