/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type RawSessionUpdate, type SessionSetupResult } from '../../acp/types';
import { type Logger } from '../../util/logger';
import { type InternalEvent, type ToolCallPatch } from '../events';
import { type MessageRole } from '../types';
import {
  blocksPlainText,
  blocksText,
  cancelAllowed,
  isRecord,
  legacyPlan,
  normalizeCommands,
  normalizeConfigOptions,
  normalizeLocations,
  normalizeModes,
  normalizePlan,
  normalizeState,
  patchStr,
  safeAdapt,
  str,
  type Raw,
} from './common';

/** Maps one raw `session/update` payload to internal events. Never throws. */
export interface ProtocolAdapter {
  readonly version: 1 | 2;
  adapt(update: RawSessionUpdate): InternalEvent[];
  /** Events implied by a `session/new|load|resume` response (config options, legacy modes). */
  adaptSetup(result: SessionSetupResult): InternalEvent[];
}

const CHUNK_ROLES: Partial<Record<string, MessageRole>> = {
  user_message_chunk: 'user',
  agent_message_chunk: 'agent',
  agent_thought_chunk: 'thought',
};
const UPSERT_ROLES: Partial<Record<string, MessageRole>> = {
  user_message: 'user',
  agent_message: 'agent',
  agent_thought: 'thought',
};

/** Fields shared by v1 `tool_call` / `tool_call_update` and v2 `tool_call_update` (omit/null/value). */
function toolCallPatch(u: Raw): ToolCallPatch {
  const patch: ToolCallPatch = {
    title: patchStr(u['title']),
    name: patchStr(u['name']),
    kind: patchStr(u['kind']),
    status: patchStr(u['status']),
    content: u['content'] === null ? null : Array.isArray(u['content']) ? u['content'] : undefined,
    locations: normalizeLocations(u['locations']),
    canCancel: cancelAllowed(u['capabilities']),
  };
  if ('rawInput' in u) patch.rawInput = u['rawInput'];
  if ('rawOutput' in u) patch.rawOutput = u['rawOutput'];
  return patch;
}

/**
 * #88: each suggestion's `prompt` content as composer text (resource links become file links, like sent prompts).
 * Malformed or blank entries are dropped, and so are duplicates.
 */
function normalizeSuggestions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const texts = raw.flatMap((s: unknown) => {
    if (!isRecord(s)) return [];
    const text = blocksPlainText(s['prompt']).trim();
    return text ? [text] : [];
  });
  return [...new Set(texts)];
}

/** Mappings identical in v1 and v2. Returns undefined for variants it does not handle. */
function adaptShared(u: Raw, logger: Logger): InternalEvent[] | undefined {
  const variant = u['sessionUpdate'] as string;
  const chunkRole = CHUNK_ROLES[variant];
  if (chunkRole) {
    const { text, attachments } = blocksText(u['content']);
    return [
      {
        type: 'MessageChunk',
        role: chunkRole,
        messageId: str(u['messageId']),
        text,
        attachments,
      },
    ];
  }
  switch (variant) {
    case 'plan_update': {
      const plan = normalizePlan(u['plan'], logger);
      return plan ? [{ type: 'PlanUpsert', plan }] : [];
    }
    case 'plan_removed':
      return typeof u['planId'] === 'string' ? [{ type: 'PlanRemoved', planId: u['planId'] }] : [];
    case 'config_option_update':
      return [
        {
          type: 'ConfigOptionsReplaced',
          options: normalizeConfigOptions(u['configOptions'], logger),
        },
      ];
    case 'available_commands_update':
      return [{ type: 'CommandsChanged', commands: normalizeCommands(u['availableCommands']) }];
    case 'prompt_suggestions_update':
      return [
        { type: 'PromptSuggestionsReplaced', suggestions: normalizeSuggestions(u['suggestions']) },
      ];
    case 'session_info_update':
      return [
        { type: 'TitleChanged', title: patchStr(u['title']), updatedAt: patchStr(u['updatedAt']) },
      ];
    case 'subagent_update': {
      if (typeof u['sessionId'] !== 'string') return [];
      return [
        {
          type: 'SubagentUpsert',
          childId: u['sessionId'],
          patch: {
            title: patchStr(u['title']),
            description: patchStr(u['description']),
            cwd: patchStr(u['cwd']),
            additionalDirectories:
              u['additionalDirectories'] === null
                ? null
                : Array.isArray(u['additionalDirectories'])
                  ? (u['additionalDirectories'] as string[])
                  : undefined,
            state: normalizeState(u['state']),
            canCancel: cancelAllowed(u['capabilities']),
          },
        },
      ];
    }
    case 'session_message':
    case 'session_message_chunk': {
      // Text only: files are written in as links (#187).
      const text = blocksPlainText(u['content']);
      return [
        {
          type: 'SessionMessage',
          messageId: str(u['messageId']) ?? '',
          senderSessionId: str(u['senderSessionId']),
          recipientSessionId: str(u['recipientSessionId']),
          text,
          chunk: variant === 'session_message_chunk',
        },
      ];
    }
    case 'notice':
      return [
        {
          type: 'Notice',
          severity: str(u['severity']) ?? 'info',
          title: str(u['title']) ?? '',
          description: str(u['description']),
        },
      ];
    case 'compaction_update':
      return [
        {
          type: 'Compaction',
          compactionId: str(u['compactionId']) ?? '',
          status: str(u['status']),
          error: str(u['error']),
        },
      ];
    case 'compaction_summary_chunk':
      return [
        {
          type: 'CompactionSummaryChunk',
          compactionId: str(u['compactionId']) ?? '',
          text: typeof u['text'] === 'string' ? u['text'] : blocksPlainText(u['content']),
        },
      ];
    case 'terminal_update': {
      if (typeof u['terminalId'] !== 'string') return [];
      const output = u['output'];
      const exit = u['exitStatus'];
      return [
        {
          type: 'TerminalUpsert',
          terminalId: u['terminalId'],
          command: patchStr(u['command']),
          cwd: patchStr(u['cwd']),
          outputBase64: output === null ? null : isRecord(output) ? str(output['data']) : undefined,
          exitStatus:
            exit === null
              ? null
              : isRecord(exit)
                ? {
                    exitCode: typeof exit['exitCode'] === 'number' ? exit['exitCode'] : null,
                    signal: typeof exit['signal'] === 'string' ? exit['signal'] : null,
                  }
                : undefined,
          canCancel: 'capabilities' in u ? cancelAllowed(u['capabilities']) : undefined,
        },
      ];
    }
    case 'terminal_output_chunk':
      return typeof u['terminalId'] === 'string' && typeof u['data'] === 'string'
        ? [{ type: 'TerminalOutputChunk', terminalId: u['terminalId'], dataBase64: u['data'] }]
        : [];
    default:
      return undefined;
  }
}

export function createV1Adapter(logger: Logger): ProtocolAdapter {
  return {
    version: 1,
    adapt: (update) =>
      safeAdapt(update, logger, (u) => {
        switch (u['sessionUpdate']) {
          case 'tool_call':
            if (typeof u['toolCallId'] !== 'string') return [];
            return [
              {
                type: 'ToolCallUpsert',
                toolCallId: u['toolCallId'],
                patch: toolCallPatch(u),
                replace: true,
              },
            ];
          case 'tool_call_update':
            if (typeof u['toolCallId'] !== 'string') return [];
            return [
              {
                type: 'ToolCallUpsert',
                toolCallId: u['toolCallId'],
                patch: toolCallPatch(u),
                replace: false,
              },
            ];
          case 'plan':
            return [{ type: 'PlanUpsert', plan: legacyPlan(u) }];
          case 'current_mode_update':
            return typeof u['currentModeId'] === 'string'
              ? [{ type: 'ModeChanged', modeId: u['currentModeId'] }]
              : [];
          case 'usage_update':
            // v1: every usage_update is a full snapshot — an omitted cost means unknown.
            return [
              {
                type: 'UsageChanged',
                used: Number(u['used']),
                size: Number(u['size']),
                cost: isRecord(u['cost'])
                  ? { amount: Number(u['cost']['amount']), currency: String(u['cost']['currency']) }
                  : null,
              },
            ];
          default:
            return adaptShared(u, logger);
        }
      }),
    adaptSetup: (result) => setupEvents(result, logger),
  };
}

export function createV2Adapter(logger: Logger): ProtocolAdapter {
  return {
    version: 2,
    adapt: (update) =>
      safeAdapt(update, logger, (u) => {
        const variant = u['sessionUpdate'] as string;
        const upsertRole = UPSERT_ROLES[variant];
        if (upsertRole) {
          if (typeof u['messageId'] !== 'string') return [];
          const { text, attachments } = blocksText(u['content']);
          return [
            {
              type: 'MessageUpsert',
              role: upsertRole,
              messageId: u['messageId'],
              text,
              attachments,
            },
          ];
        }
        switch (variant) {
          case 'tool_call_update':
            // v2: the first update for an id creates the tool call; later ones patch it.
            if (typeof u['toolCallId'] !== 'string') return [];
            return [
              {
                type: 'ToolCallUpsert',
                toolCallId: u['toolCallId'],
                patch: toolCallPatch(u),
                replace: false,
              },
            ];
          case 'tool_call_content_chunk':
            if (typeof u['toolCallId'] !== 'string') return [];
            return [
              { type: 'ToolCallContentChunk', toolCallId: u['toolCallId'], content: u['content'] },
            ];
          case 'state_update': {
            const state = normalizeState(u);
            return state ? [{ type: 'StateChanged', state }] : [];
          }
          case 'usage_update':
            // v2: `cost` is a patch — omitted = unchanged, null = cleared.
            return [
              {
                type: 'UsageChanged',
                used: Number(u['used']),
                size: Number(u['size']),
                cost:
                  u['cost'] === undefined
                    ? undefined
                    : isRecord(u['cost'])
                      ? {
                          amount: Number(u['cost']['amount']),
                          currency: String(u['cost']['currency']),
                        }
                      : null,
              },
            ];
          case 'replay_complete':
            return [{ type: 'ReplayComplete' }];
          default:
            return adaptShared(u, logger);
        }
      }),
    adaptSetup: (result) => setupEvents(result, logger),
  };
}

function setupEvents(result: SessionSetupResult, logger: Logger): InternalEvent[] {
  const events: InternalEvent[] = [];
  if (result.configOptions) {
    events.push({
      type: 'ConfigOptionsReplaced',
      options: normalizeConfigOptions(result.configOptions, logger),
    });
  }
  const modes = normalizeModes(result.modes);
  if (modes) events.push({ type: 'ModesReplaced', modes });
  const raw = isRecord(result.raw) ? result.raw : {};
  if (Array.isArray(raw['availableCommands'])) {
    events.push({ type: 'CommandsChanged', commands: normalizeCommands(raw['availableCommands']) });
  }
  return events;
}

export function createAdapter(version: 1 | 2, logger: Logger): ProtocolAdapter {
  return version === 2 ? createV2Adapter(logger) : createV1Adapter(logger);
}
