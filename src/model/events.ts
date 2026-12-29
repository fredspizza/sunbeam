/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import {
  type AvailableCommand,
  type ConfigOption,
  type Cost,
  type MessageRole,
  type ModesState,
  type Plan,
  type ReportedState,
  type TerminalExitStatus,
  type ToolCallLocation,
} from './types';

/**
 * Patch value semantics used by v2 (and v1 updates): `undefined` = unchanged, `null` = clear, value = replace.
 */
export type Patch<T> = T | null | undefined;

export interface ToolCallPatch {
  title?: Patch<string> | undefined;
  name?: Patch<string> | undefined;
  kind?: Patch<string> | undefined;
  status?: Patch<string> | undefined;
  content?: Patch<unknown[]> | undefined;
  locations?: Patch<ToolCallLocation[]> | undefined;
  rawInput?: unknown;
  rawOutput?: unknown;
  canCancel?: Patch<boolean> | undefined;
}

export interface SubagentPatch {
  title?: Patch<string> | undefined;
  description?: Patch<string> | undefined;
  cwd?: Patch<string> | undefined;
  additionalDirectories?: Patch<string[]> | undefined;
  /** Replaced whole; `null` clears (state unconfirmed). */
  state?: Patch<ReportedState> | undefined;
  /** Replaced whole; omitted/null cancel = not allowed. */
  canCancel?: Patch<boolean> | undefined;
}

/** The single internal event vocabulary both protocol adapters produce. */
export type InternalEvent =
  | {
      type: 'MessageChunk';
      role: MessageRole;
      messageId?: string | undefined;
      text: string;
      attachments?: unknown[] | undefined;
    }
  | {
      type: 'MessageUpsert';
      role: MessageRole;
      messageId: string;
      text: string;
      attachments?: unknown[] | undefined;
      /** A user message sent into the running turn (#84). */
      steered?: boolean | undefined;
      /** A generated prompt (#231): shown collapsed under this name. */
      title?: string | undefined;
    }
  | { type: 'ToolCallUpsert'; toolCallId: string; patch: ToolCallPatch; replace: boolean }
  | { type: 'ToolCallContentChunk'; toolCallId: string; content: unknown }
  | { type: 'PlanUpsert'; plan: Plan }
  | { type: 'PlanRemoved'; planId: string }
  | { type: 'ConfigOptionsReplaced'; options: ConfigOption[] }
  | { type: 'ModesReplaced'; modes: ModesState }
  | { type: 'ModeChanged'; modeId: string }
  | {
      type: 'TitleChanged';
      title?: string | null | undefined;
      updatedAt?: string | null | undefined;
    }
  | { type: 'UsageChanged'; used: number; size: number; cost: Patch<Cost> }
  | { type: 'SubagentUpsert'; childId: string; patch: SubagentPatch }
  | {
      type: 'SessionMessage';
      messageId: string;
      senderSessionId?: string | undefined;
      recipientSessionId?: string | undefined;
      text: string;
      chunk: boolean;
    }
  | { type: 'StateChanged'; state: ReportedState }
  | { type: 'Notice'; severity: string; title: string; description?: string | undefined }
  | {
      type: 'Compaction';
      compactionId: string;
      status?: string | undefined;
      error?: string | undefined;
    }
  | { type: 'CompactionSummaryChunk'; compactionId: string; text: string }
  | {
      type: 'TerminalUpsert';
      terminalId: string;
      command?: Patch<string> | undefined;
      cwd?: Patch<string> | undefined;
      /** Full output snapshot, base64 (v2 `output.data`); `null` clears. */
      outputBase64?: Patch<string> | undefined;
      exitStatus?: Patch<TerminalExitStatus> | undefined;
      canCancel?: Patch<boolean> | undefined;
    }
  /** One base64 chunk of terminal output (v2 `terminal_output_chunk`); decoded per terminal, streaming. */
  | { type: 'TerminalOutputChunk'; terminalId: string; dataBase64: string }
  | { type: 'CommandsChanged'; commands: AvailableCommand[] }
  /** #88: `prompt_suggestions_update` (draft ACP): the whole list, most likely first; empty withdraws it. */
  | { type: 'PromptSuggestionsReplaced'; suggestions: string[] }
  | { type: 'ReplayComplete' }
  | { type: 'Unknown'; variant: string; raw: unknown };
