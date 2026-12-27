/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import type { McpSelection } from '../mcp/mcpServers';
import { toText } from '../util/text';
import {
  type ConfigCategory,
  type ConfigOption,
  type SessionNode,
  type SessionRecord,
} from './types';

/** Synthetic option ID used when legacy session modes stand in for a `mode` config option. */
export const LEGACY_MODE_OPTION_ID = '__legacy_mode';

export interface ConfigView {
  option: ConfigOption;
  currentLabel: string;
  /** True when the option is backed by legacy `modes` (`session/set_mode`). */
  legacyMode: boolean;
}

/** Display label of an option's current value: select choice name (flat or grouped), On/Off for booleans. */
export function currentLabel(option: ConfigOption): string {
  if (option.type === 'boolean') return option.currentValue === true ? 'On' : 'Off';
  const value = option.currentValue;
  const choice = option.choices.find((c) => c.value === toText(value));
  if (choice)
    return choice.groupName && option.grouped
      ? `${choice.name} (${choice.groupName})`
      : choice.name;
  return value === undefined || value === null ? '—' : toText(value);
}

function legacyModeOption(node: SessionNode): ConfigOption | undefined {
  if (!node.modes) return undefined;
  return {
    id: LEGACY_MODE_OPTION_ID,
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: node.modes.current,
    choices: node.modes.available.map((m) => ({
      value: m.id,
      name: m.name,
      description: m.description,
    })),
    grouped: false,
  };
}

/**
 * The option shown in the row for a category (`mode`, `model`, `model_config`, `speed`, `thought_level`).
 * Legacy modes populate "Mode" when the agent has no `mode` config option. Undefined = not exposed.
 */
export function getConfig(
  node: SessionNode,
  category: Exclude<ConfigCategory, 'other'>,
): ConfigView | undefined {
  const option = node.configOptions.find((o) => o.category === category);
  if (option) return { option, currentLabel: currentLabel(option), legacyMode: false };
  if (category === 'mode') {
    const legacy = legacyModeOption(node);
    if (legacy) return { option: legacy, currentLabel: currentLabel(legacy), legacyMode: true };
  }
  return undefined;
}

/** Every `other`-category option (incl. unknown categories, #10) for the "Other settings" node. */
export function getOtherConfig(node: SessionNode): ConfigView[] {
  return node.configOptions
    .filter((o) => o.category === 'other')
    .map((option) => ({ option, currentLabel: currentLabel(option), legacyMode: false }));
}

/**
 * The value actually in use (#36). Agents may report a "default" choice whose description names what it runs:
 * Claude Agent's `default` model row describes the resolved model ("Opus 5.5"). Then that name is shown; a
 * description that is long or spans lines is prose, not a name, and the choice's own label stays.
 */
export function resolvedLabel(view: ConfigView): string {
  const { option } = view;
  if (option.type !== 'select' || toText(option.currentValue) !== 'default')
    return view.currentLabel;
  const description = option.choices.find((c) => c.value === 'default')?.description?.trim();
  return description && description.length <= 40 && !/[\r\n]/.test(description)
    ? description
    : view.currentLabel;
}

/** Model display (overview §3.6): the model in use, from the `model`-category option. */
export function modelLabel(node: SessionNode): string | undefined {
  const view = getConfig(node, 'model');
  return view && resolvedLabel(view);
}

/**
 * The Sessions row's speed tag (#88): the label of the `speed` option's value when it is faster than the
 * default. Booleans: `true` means faster (ACP), shown as "Fast", like a select's `on`. Selects list values slowest
 * first (ACP), so the first choice, `off` and `default` show nothing; other option types show nothing.
 */
export function speedTag(node: SessionNode): string | undefined {
  const view = getConfig(node, 'speed');
  if (!view) return undefined;
  const { option } = view;
  if (option.type === 'boolean') return option.currentValue === true ? 'Fast' : undefined;
  if (option.type !== 'select') return undefined;
  const value = toText(option.currentValue);
  if (!value || value === 'off' || value === 'default') return undefined;
  if (option.choices[0]?.value === value) return undefined;
  // Claude Agent's select form of Fast mode (`off` / `on`, for clients without boolean options).
  return value === 'on' ? 'Fast' : view.currentLabel;
}

/**
 * The mode after the current one (#62, Shift+Tab in the composer): the `mode`-category select option, or legacy
 * modes, wrapping around. Undefined when there is no mode with at least two choices.
 */
export function nextMode(node: SessionNode): { optionId: string; value: string } | undefined {
  const view = getConfig(node, 'mode');
  if (view?.option.type !== 'select') return undefined;
  const { choices, currentValue, id } = view.option;
  if (choices.length < 2) return undefined;
  const at = choices.findIndex((c) => c.value === toText(currentValue));
  const next = choices[(at + 1) % choices.length];
  return next && { optionId: id, value: next.value };
}

/** #212: the settings a session was started with from New Session, if well-formed (records come from storage). */
export function recordStartConfig(
  record: SessionRecord,
): { configId: string; value: string | boolean }[] | undefined {
  const raw: unknown = record.startConfigOptions;
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((o: unknown) => {
    if (typeof o !== 'object' || o === null) return [];
    const { configId, value } = o as Record<string, unknown>;
    return typeof configId === 'string' && (typeof value === 'string' || typeof value === 'boolean')
      ? [{ configId, value }]
      : [];
  });
}

/**
 * #159: the session's MCP selection from its record (records come from storage): its Custom list, else Default.
 */
export function recordStartMcpServers(record: SessionRecord): McpSelection {
  const raw: unknown = record.startMcpServers;
  return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string') : 'default';
}
