/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Messages between the New Session form (webview, #32) and the extension host. Shared by both sides, so it
 * holds types only.
 */

export type FieldName =
  | 'harness'
  | 'preset'
  /** #222: a checkbox (`true` / `false`), for harnesses with a Remote Control command. */
  | 'remoteControl'
  | 'folder'
  | 'isolation'
  | 'branch'
  | 'source'
  | 'location'
  | 'title'
  | 'prompt';

export interface Choice {
  value: string;
  label: string;
  description?: string | undefined;
}

export interface FieldView {
  visible: boolean;
  value: string;
  /** Options of a select / radio group, or suggestions of a text field. */
  choices?: Choice[] | undefined;
  /** A line under the field (e.g. what a choice means). */
  hint?: string | undefined;
  error?: string | undefined;
}

/** #212: one harness setting (Model, Effort, Mode, …) as the harness probe reported it. */
export interface SettingField {
  configId: string;
  label: string;
  type: 'select' | 'boolean';
  /** Booleans: `true` / `false`. */
  value: string;
  choices: Choice[];
  hint?: string | undefined;
}

/** #159: a user, workspace or managed MCP server a Default/Custom list chooses from. */
export interface McpChoiceView {
  name: string;
  scope: 'user' | 'workspace' | 'managed';
  inDefault: boolean;
  transport: string;
}

/** #159: an MCP selection: null = Default (the default set when the session starts), else a Custom list of names. */
export type McpValue = string[] | null;

/** #159: the MCP Servers section of New Session. */
interface McpSectionView {
  choices: McpChoiceView[];
  value: McpValue;
  /** What Reset goes back to: the preset's value. */
  presetValue: McpValue;
  /** The value differs from the preset's (an override for this session only). */
  overridden: boolean;
}

/** #212: why settings are missing or may be out of date. */
export interface SettingsNote {
  text: string;
  /** Offer Retry (probe the harness again). */
  retry: boolean;
}

export interface FormView {
  title: string;
  /** "New session from this one" (#33): the session that will be archived. */
  replaces?: string | undefined;
  fields: Record<FieldName, FieldView>;
  /** #212: the harness's settings, after the preset. */
  settings: SettingField[];
  settingsNote?: SettingsNote | undefined;
  /** #159: the MCP Servers section. */
  mcp: McpSectionView;
  /** #222: the Save as Start Option button; `reason` says why it is disabled. */
  saveStartOption: { enabled: boolean; reason?: string | undefined };
  /** Creating: fields and buttons are disabled. */
  busy: boolean;
  /** An error that belongs to no field (starting the session failed). */
  formError?: string | undefined;
  /** Integration tests only: report what was rendered and accept `test*` messages. */
  testMode?: boolean | undefined;
}

/** What the form shows for one field (integration tests). */
export interface RenderedField {
  visible: boolean;
  value: string;
  error: string;
  choices: string[];
}

// ---------------- host → webview ----------------

export type HostMessage =
  | { type: 'view'; view: FormView }
  /** Test mode only: set a field like a user would (fires `change`). */
  | { type: 'testSet'; field: FieldName; value: string }
  /** Test mode only: choose a setting like a user would. */
  | { type: 'testSetting'; configId: string; value: string }
  /** Test mode only: press a button. */
  | { type: 'testClick'; action: TestAction }
  /** Test mode only (#159): choose Default (null) or a Custom list, like a user would. */
  | { type: 'testMcp'; value: McpValue }
  /** Test mode only (#159): press the MCP section's Reset. */
  | { type: 'testMcpReset' };

export type TestAction =
  'create' | 'cancel' | 'browse' | 'manageHarnesses' | 'retryProbe' | 'saveStartOption';

/** What the form shows for one setting (integration tests). */
export interface RenderedSetting {
  configId: string;
  label: string;
  value: string;
  choices: string[];
}

// ---------------- webview → host ----------------

export type FormMessage =
  | { type: 'ready' }
  | { type: 'change'; field: FieldName; value: string }
  /** #212: a setting changed. */
  | { type: 'setting'; configId: string; value: string }
  /** #212: probe the harness again. */
  | { type: 'retryProbe' }
  /** #159: the MCP Servers section changed (null: Default). */
  | { type: 'mcp'; value: McpValue }
  | { type: 'browse' }
  /** #160: open Manage Harnesses. */
  | { type: 'manageHarnesses' }
  /** #159: open Manage MCP Servers. */
  | { type: 'manageMcpServers' }
  /** #222: save the form's settings as a start option. */
  | { type: 'saveStartOption' }
  | { type: 'create' }
  | { type: 'cancel' }
  /** Test mode only: what is on screen after a view. */
  | {
      type: 'rendered';
      fields: Record<FieldName, RenderedField>;
      settings: RenderedSetting[];
      settingsNote: string;
      replaces: string;
      busy: boolean;
      /** #222: the Save as Start Option button is enabled. */
      canSaveStartOption: boolean;
      /** #159: the MCP section as shown: null = Default, else the checked names. */
      mcp: McpValue;
      mcpOverridden: boolean;
      formError: string;
    };
