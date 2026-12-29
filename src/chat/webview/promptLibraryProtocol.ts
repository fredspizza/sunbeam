/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Messages between the Prompt Library editor panel (#131) and the extension host (types only, shared by both
 * sides).
 */

/** The fields the form edits. */
export interface LibraryEditorFields {
  name: string;
  description: string;
  body: string;
  /** Harness id → body. */
  overrides: Record<string, string>;
}

export type LibraryEditorTarget = 'user' | 'workspace';

/** What the panel shows. */
export interface LibraryEditorInit {
  /** Undefined: a new prompt. */
  id?: string | undefined;
  fields: LibraryEditorFields;
  /** Where it comes from, in words (Built-in, User, Repository …). */
  source: string;
  required: boolean;
  /** A built-in: Reset to Default is offered (enabled when it was edited). */
  builtin: boolean;
  edited: boolean;
  /** A new prompt: where it can be saved (only shown with two choices). */
  targets: { value: LibraryEditorTarget; label: string }[];
  /** Harnesses an override can be added for. */
  harnesses: { id: string; name: string }[];
  /** The variables, for the help list. */
  variables: { name: string; description: string }[];
}

export type LibraryEditorHostMessage =
  | { type: 'init'; init: LibraryEditorInit; testMode: boolean }
  /** Save failed (a name clash, a write error): shown above the buttons. */
  | { type: 'error'; message: string }
  /** Test mode only. */
  | { type: 'testClick'; seq: number; selector: string }
  | { type: 'testField'; seq: number; field: 'name' | 'description'; value: string }
  /** #133: a keydown in Name or Description, e.g. the Enter that confirms an input method's composition. */
  | {
      type: 'testKey';
      seq: number;
      field: 'name' | 'description';
      key: string;
      isComposing: boolean;
    }
  /** Sets the text of a tab (`default` or a harness id), opening it first. */
  | { type: 'testBody'; seq: number; tab: string; text: string }
  | { type: 'testAddOverride'; seq: number; harnessId: string };

export type LibraryEditorWebviewMessage =
  | { type: 'ready' }
  | { type: 'save'; fields: LibraryEditorFields; target?: LibraryEditorTarget | undefined }
  | { type: 'cancel' }
  | { type: 'reset' }
  | { type: 'testAck'; seq: number }
  | ({ type: 'rendered' } & RenderedLibraryEditor);

/** What the panel shows (test mode). */
export interface RenderedLibraryEditor {
  name: string;
  description: string;
  /** Tab labels in order; the first is Default. */
  tabs: string[];
  activeTab: string;
  /** The active tab's text. */
  body: string;
  error: string;
  /** Reset to Default is shown, and enabled. */
  reset?: { disabled: boolean } | undefined;
  /** The Save-to list is shown. */
  targetShown: boolean;
  /** Buttons without a hover tooltip; should be empty. */
  untitledButtons: string[];
}
