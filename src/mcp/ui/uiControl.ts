/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `uiControl` tool group of the built-in Sunbeam MCP server (#158): what the tools need from Sunbeam (the
 * Prompt Library, the sessions, navigation, confirmations), as a port without VS Code API so the tool rules can be
 * unit tested. `VscodeUiControl` implements it.
 */

import { type ProposalOutcome, type ProposalTracker } from './proposals';

export type { ProposalOutcome };

/** Where a prompt lives. */
type PromptSourceName = 'builtin' | 'user' | 'workspace';

/** A Prompt Library entry as agents see it. */
export interface PromptInfo {
  id: string;
  name: string;
  description: string;
  source: PromptSourceName;
  /** Powers a Sunbeam feature (Review): cannot be deleted. */
  required: boolean;
  /** A built-in the user changed (can be reset). */
  edited: boolean;
  body: string;
  /** Harness id → body for that harness. */
  overrides: Record<string, string>;
  /** Repository prompts: the file. */
  file?: string | undefined;
}

/** A prompt as proposed by an agent. */
export interface PromptDraft {
  name: string;
  description: string;
  body: string;
  overrides: Record<string, string>;
}

/** A top-level session as agents see it (temporary and delegate sessions are not listed). */
export interface SessionInfo {
  id: string;
  title: string;
  harnessId: string;
  harness: string;
  /** Aggregate run state (§6.4); `unknown` while disconnected. */
  state: string;
  connected: boolean;
  cwd: string;
  additionalDirectories: string[];
  branch?: string | undefined;
  model?: string | undefined;
  archived: boolean;
  group?: string | undefined;
  /**
   * Temporary sessions (#134: Run With…, Improve) running for this one. The session itself may be idle meanwhile,
   * but closing it cancels them.
   */
  temporaryRuns: number;
}

/** A harness the New Session form can start, with its start presets. */
export interface HarnessChoice {
  id: string;
  name: string;
  presets: { id: string; label: string }[];
}

/** What the New Session form is prefilled with. */
export interface NewSessionDraft {
  harnessId?: string | undefined;
  presetId?: string | undefined;
  folder: string;
  title?: string | undefined;
  prompt?: string | undefined;
}

export interface UiControlPort {
  prompts(): Promise<PromptInfo[]>;
  /** Opens the Prompt Library editor prefilled; resolves when the user saves or closes it. */
  proposePrompt(
    id: string | undefined,
    draft: PromptDraft,
    target: 'user' | 'workspace',
  ): Promise<ProposalOutcome>;
  /** Whether new prompts can go to the repository (a workspace folder is open). */
  canWriteRepositoryPrompts(): boolean;
  deletePrompt(id: string): Promise<void>;
  resetPrompt(id: string): Promise<void>;

  sessions(): SessionInfo[];
  /**
   * The session a temporary session runs for (#134), or undefined for any other session. Closing that original
   * cancels its temporary runs, so a temporary caller must not archive it.
   */
  originOf(id: string): string | undefined;
  renameSession(id: string, title: string | undefined): void;
  setArchived(id: string, archived: boolean): Promise<void>;
  setGroup(id: string, group: string | undefined): void;
  openChat(id: string): void;
  revealSession(id: string): Promise<void>;
  harnesses(): HarnessChoice[];
  /** Opens the New Session form prefilled; `busy` (nothing changed) when a form is already open. */
  openNewSessionForm(draft: NewSessionDraft): Promise<'opened' | 'busy'>;

  openFile(file: string, line: number | undefined): Promise<void>;
  /**
   * Shows files in session `sessionId`'s chat as file cards (#187), after its `send_file` tool call; false when the
   * session is unknown.
   */
  sendFiles(sessionId: string, files: readonly string[], caption: string | undefined): boolean;
  /** What opened: the diff vs the merge-base, vs the agent's previous text, just the file, or nothing. */
  openFileDiff(
    sessionId: string,
    file: string,
  ): Promise<'merge-base' | 'agent-text' | 'file' | 'nothing'>;
  /**
   * The multi-file diff of the session's branch, with only the changes whose paths `keep` accepts. Resolves to the
   * numbers shown and left out, or undefined when git has no changes for the session.
   */
  openAllChanges(
    sessionId: string,
    keep: (paths: readonly string[]) => Promise<boolean>,
  ): Promise<{ shown: number; hidden: number } | undefined>;
  /** Which graph opened, `unavailable` (none installed) or `no-repository`. */
  openBranchGraph(
    sessionId: string,
  ): Promise<'gitlens' | 'builtin' | 'unavailable' | 'no-repository'>;

  /** A modal confirmation; true when the user chose `action`. */
  confirm(message: string, detail: string, action: string): Promise<boolean>;
}

/** The port bound to one session: its id (known once `session/new` answered) and its roots. */
export interface UiControlBinding {
  port: UiControlPort;
  /** The calling top-level session, or undefined while it is being created. */
  caller: () => string | undefined;
  /** cwd first, then additionalDirectories. */
  roots: readonly string[];
  /** This session's prompt proposals still waiting for the user. */
  proposals: ProposalTracker;
  /** How long a call waits for the user's decision on a proposal (default `PROPOSAL_WAIT_MS`; tests). */
  proposalWaitMs?: number | undefined;
}
