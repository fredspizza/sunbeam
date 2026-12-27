/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Manage Presets (#237, #240): how a preset reads in the list. Pure: no VS Code API.
 */
import { type ConfigOption } from '../model/types';

interface SubtitlePreset {
  configOptions: readonly { configId: string; value: string | boolean }[];
  startupCommands: readonly { text: string }[];
}

/** The text for a list row's second line when a preset sets nothing. */
export const AGENT_DEFAULTS_LABEL = 'Agent defaults';

function optionText(
  configId: string,
  value: string | boolean,
  options: readonly ConfigOption[] | undefined,
): string {
  const option = options?.find((o) => o.id === configId);
  if (!option) return `${configId}: ${String(value)}`;
  const shown =
    typeof value === 'boolean' || option.type === 'boolean'
      ? String(value) === 'true'
        ? 'On'
        : 'Off'
      : (option.choices.find((c) => c.value === value)?.name ?? value);
  // The model is what tells presets apart: its name alone.
  return option.category === 'model' ? shown : `${option.name}: ${shown}`;
}

/**
 * A preset in one line, in the agent's words where the harness probe knows them (`Opus 5.5 · Effort: High ·
 * Remote Control · 1 command`). `options`: the probe's config options for the preset's model; undefined: not probed
 * (config ids and raw values). `isRemoteControl`: whether a startup command is the Remote Control one.
 */
export function presetSubtitle(
  preset: SubtitlePreset,
  options: readonly ConfigOption[] | undefined,
  isRemoteControl: (text: string) => boolean = () => false,
): string {
  const remote = preset.startupCommands.filter((c) => isRemoteControl(c.text)).length;
  const commands = preset.startupCommands.length - remote;
  const parts = [
    ...preset.configOptions.map((o) => optionText(o.configId, o.value, options)),
    ...(remote ? ['Remote Control'] : []),
    ...(commands ? [commands === 1 ? '1 command' : `${commands} commands`] : []),
  ];
  return parts.join(' · ') || AGENT_DEFAULTS_LABEL;
}
