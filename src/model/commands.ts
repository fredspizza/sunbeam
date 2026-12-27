/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { errorMessage } from '../util/logger';
import { toText } from '../util/text';
import { getConfig, resolvedLabel } from './config';
import { type ConfigCategory, type SessionLive, type TranscriptItem } from './types';

const CLEAR_COMMAND = /^\/clear(?:\s|$)/;

/** Whether a prompt is the agent's `/clear` command, which drops the conversation before it (#38, #41). */
export function isClearCommand(text: string): boolean {
  return CLEAR_COMMAND.test(text.trim());
}

/** Index of the last `/clear` prompt in the transcript, or 0: the chat starts there (#38). */
export function clearedFrom(transcript: readonly TranscriptItem[]): number {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const t = transcript[i];
    if (t?.kind === 'message' && t.role === 'user' && isClearCommand(t.text)) return i;
  }
  return 0;
}

/**
 * `/clear` and its aliases as Claude Code reads them (#178): the command must start the text (no leading
 * whitespace), case-sensitively, followed by whitespace or the end. `rest` is the text after it, trimmed.
 */
const NEW_CONVERSATION_COMMAND = /^\/(clear|reset|new)(?!\S)\s*([\s\S]*)$/;

export interface NewConversationCommand {
  /** The name typed: `clear`, `reset` or `new`. */
  name: string;
  /** Text after the command; the replacement session's first prompt when not empty. */
  rest: string;
}

/** `/clear`, `/reset` or `/new` (with any text after it), else undefined (#178). */
export function newConversationCommand(text: string): NewConversationCommand | undefined {
  const match = NEW_CONVERSATION_COMMAND.exec(text);
  if (!match) return undefined;
  return { name: match[1] ?? 'clear', rest: (match[2] ?? '').trim() };
}

/** `agentInfo.name` of the Claude Agent ACP adapter (`@agentclientprotocol/claude-agent-acp`, older scopes too). */
const CLAUDE_AGENT_NAME = /(^|\/)claude-(agent|code)-acp$/;

/** The first Claude Agent adapter version that refuses a typed `/clear` (upstream #906). */
const CLAUDE_REFUSES_CLEAR_FROM: readonly number[] = [0, 117, 0];

function versionAtLeast(version: string, minimum: readonly number[]): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (!parts) return true; // An unreadable version is taken as current.
  for (let i = 0; i < minimum.length; i++) {
    const a = parts[i] ?? 0;
    const b = minimum[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Whether the session's agent refuses `/<name>` as a new conversation it can't follow (#178): the Claude Agent
 * adapter from 0.117 on, unless the agent advertises a command of that name (the user's own command, which the
 * adapter runs instead of Claude Code's).
 */
export function agentRefusesNewConversation(session: SessionLive, name: string): boolean {
  const info = session.agentInfo;
  if (!info || !CLAUDE_AGENT_NAME.test(info.name)) return false;
  if (info.version !== undefined && !versionAtLeast(info.version, CLAUDE_REFUSES_CLEAR_FROM))
    return false;
  return !session.commands.some((c) => c.name === name);
}

/** The Claude Agent adapter's refusal of a typed `/clear` (JSON-RPC -32600), by its message (#178). */
export function isNewConversationRefusal(err: unknown): boolean {
  return errorMessage(err).includes(
    "would start a new conversation that this session can't follow",
  );
}

/** Slash commands that change a setting the agent also exposes as a config option (#56). */
const SETTINGS_COMMANDS: Readonly<Record<string, Exclude<ConfigCategory, 'other'>>> = {
  model: 'model',
  effort: 'thought_level',
  mode: 'mode',
  fast: 'speed',
};

export interface SettingsCommand {
  /** Config option to set (may be the legacy-mode stand-in). */
  optionId: string;
  value: string | boolean;
  /** For the notice: option name and the chosen value's name. */
  optionName: string;
  valueName: string;
}

/**
 * A slash command that only changes a setting, as a config change (#56). Only `/<command> <value>` where the agent
 * advertises the command, exposes a config option of the matching category, and `<value>` names one of its
 * choices (by value or name, any case); a boolean option takes on/off/true/false. Anything else is undefined, so it
 * goes to the agent as a prompt.
 */
export function settingsCommand(session: SessionLive, text: string): SettingsCommand | undefined {
  const match = /^\/(\S+)\s+(.+)$/.exec(text.trim());
  if (!match) return undefined;
  const [, name = '', arg = ''] = match;
  const category = SETTINGS_COMMANDS[name.toLowerCase()];
  if (!category || !session.commands.some((c) => c.name.toLowerCase() === name.toLowerCase()))
    return undefined;
  const view = getConfig(session, category);
  if (!view) return undefined;
  const { option } = view;
  const wanted = arg.trim().toLowerCase();
  if (option.type === 'boolean') {
    const on = ['on', 'true'].includes(wanted);
    if (!on && !['off', 'false'].includes(wanted)) return undefined;
    return {
      optionId: option.id,
      value: on,
      optionName: option.name,
      valueName: on ? 'On' : 'Off',
    };
  }
  if (option.type !== 'select') return undefined;
  const choice =
    option.choices.find((c) => c.value.toLowerCase() === wanted) ??
    option.choices.find((c) => c.name.toLowerCase() === wanted);
  if (!choice) return undefined;
  return {
    optionId: option.id,
    value: choice.value,
    optionName: option.name,
    valueName: choice.name,
  };
}

/** A value a settings command takes, for argument completion in the composer (#80). */
interface SettingsChoice {
  /** What to type after the command; `settingsCommand` accepts it. */
  value: string;
  name: string;
  description?: string | undefined;
  current: boolean;
}

export interface SettingsCommandArgument {
  optionName: string;
  /** The value in use, as the Sessions panel shows it. */
  currentLabel: string;
  choices: SettingsChoice[];
}

/**
 * The values `/<name>` accepts when it is a settings command `settingsCommand` would apply (#56, #80): the select
 * choices of the matching config option, or on/off for a boolean one. Undefined for any other command.
 */
export function settingsCommandArgument(
  session: SessionLive,
  name: string,
): SettingsCommandArgument | undefined {
  const category = SETTINGS_COMMANDS[name.toLowerCase()];
  if (!category || !session.commands.some((c) => c.name.toLowerCase() === name.toLowerCase()))
    return undefined;
  const view = getConfig(session, category);
  if (!view) return undefined;
  const { option } = view;
  let choices: SettingsChoice[];
  if (option.type === 'boolean')
    choices = [
      { value: 'on', name: 'On', current: option.currentValue === true },
      { value: 'off', name: 'Off', current: option.currentValue !== true },
    ];
  else if (option.type === 'select') {
    const current = toText(option.currentValue);
    choices = option.choices.map((c) => ({
      value: c.value,
      name: c.groupName && option.grouped ? `${c.name} (${c.groupName})` : c.name,
      description: c.description,
      current: c.value === current,
    }));
  } else return undefined;
  return { optionName: option.name, currentLabel: resolvedLabel(view), choices };
}
