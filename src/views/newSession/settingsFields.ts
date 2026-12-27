/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #212: the New Session form's settings (Model, Effort, Mode, then speed, model config and other options), built
 * from what the harness probe learned. Pure: no VS Code API.
 */
import { type InitialConfigOption } from '../../harness/startOptions';
import { LEGACY_MODE_OPTION_ID } from '../../model/config';
import { type HarnessProbeResult, modelOption, optionsForModel } from '../../model/harnessProbe';
import { type ConfigCategory, type ConfigOption } from '../../model/types';
import { toText } from '../../util/text';
import { type SettingField } from './webview/protocol';

/** Field order: model first (it decides the others' choices), then effort and mode, then the rest. */
const ORDER: readonly ConfigCategory[] = [
  'model',
  'thought_level',
  'mode',
  'speed',
  'model_config',
  'other',
];

const LABELS: Partial<Record<ConfigCategory, string>> = {
  model: 'Model',
  thought_level: 'Effort',
  mode: 'Mode',
};

/** A start option given for `mode` applies to legacy modes too (as `SessionService.applyConfigOptions` does). */
function startValue(
  start: readonly InitialConfigOption[],
  option: ConfigOption,
): string | undefined {
  const entry =
    start.find((o) => o.configId === option.id) ??
    (option.id === LEGACY_MODE_OPTION_ID ? start.find((o) => o.configId === 'mode') : undefined);
  return entry === undefined ? undefined : String(entry.value);
}

function valid(option: ConfigOption, value: string | undefined): value is string {
  if (value === undefined) return false;
  return option.type === 'boolean'
    ? value === 'true' || value === 'false'
    : option.choices.some((c) => c.value === value);
}

/** The options the form shows with `model` chosen: legacy modes stand in for a missing `mode` option. */
function shownOptions(result: HarnessProbeResult, model: string | undefined): ConfigOption[] {
  const options = optionsForModel(result, model).filter(
    (o) => o.type === 'select' || o.type === 'boolean',
  );
  const modes = result.modes;
  if (modes && !options.some((o) => o.category === 'mode'))
    options.push({
      id: LEGACY_MODE_OPTION_ID,
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: modes.current,
      choices: modes.available.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
      grouped: false,
    });
  return ORDER.flatMap((category) => options.filter((o) => o.category === category));
}

export interface SettingsInput {
  result: HarnessProbeResult;
  /** The harness defaults merged with the chosen preset (#28). */
  start: readonly InitialConfigOption[];
  /** Values the user picked in the form (or the replaced session had), by config id. */
  edited: ReadonlyMap<string, string>;
}

interface ResolvedSetting {
  option: ConfigOption;
  value: string;
  /** The agent's own value with this model (what the session gets when nothing is sent). */
  agentValue: string;
}

function resolve({ result, start, edited }: SettingsInput): ResolvedSetting[] {
  const pick = (option: ConfigOption) => {
    const agentValue = toText(option.currentValue);
    const mine = edited.get(option.id);
    if (valid(option, mine)) return { option, value: mine, agentValue };
    const preset = startValue(start, option);
    if (valid(option, preset)) return { option, value: preset, agentValue };
    return { option, value: agentValue, agentValue };
  };
  const model = modelOption(result.options);
  const modelSetting = model ? pick(model) : undefined;
  return shownOptions(result, modelSetting?.value).map((o) =>
    // The model list is the one of the default options: every model is offered whatever is chosen.
    o.category === 'model' && o.id === modelSetting?.option.id ? modelSetting : pick(o),
  );
}

/** The fields to show. */
export function settingsFields(input: SettingsInput): SettingField[] {
  return resolve(input).map(({ option, value }) => ({
    configId: option.id,
    label: LABELS[option.category] ?? option.name,
    type: option.type === 'boolean' ? 'boolean' : 'select',
    value,
    choices:
      option.type === 'boolean'
        ? [
            { value: 'true', label: 'On' },
            { value: 'false', label: 'Off' },
          ]
        : option.choices.map((c) => ({
            value: c.value,
            label: option.grouped && c.groupName ? `${c.name} (${c.groupName})` : c.name,
            ...(c.description ? { description: c.description } : {}),
          })),
    ...(option.description ? { hint: option.description } : {}),
  }));
}

/** Every config id the probe saw with any model; legacy modes also answer to `mode` (the presets' name). */
function knownIds(result: HarnessProbeResult): Set<string> {
  const ids = new Set<string>();
  for (const list of [result.options, ...Object.values(result.byModel ?? {})])
    for (const o of list) ids.add(o.id);
  if (result.modes) {
    ids.add(LEGACY_MODE_OPTION_ID);
    ids.add('mode');
  }
  return ids;
}

/**
 * The complete config option list the session starts with (it replaces the defaults' and preset's, #212): in field
 * order (model first) every value that differs from the agent's own, and every value the defaults or preset set
 * (so a value changed back to the agent's own still replaces the preset's). Then the defaults' and preset's entries
 * for options the probe never saw (passed on as before). Entries for options the chosen model does not offer (an
 * effort for a model without one) are left out: agents with initial options may refuse the whole session.
 */
export function chosenOptions(input: SettingsInput): InitialConfigOption[] {
  const shown = resolve(input).flatMap(({ option, value, agentValue }) => {
    if (value === agentValue && startValue(input.start, option) === undefined) return [];
    return [{ configId: option.id, value: option.type === 'boolean' ? value === 'true' : value }];
  });
  const known = knownIds(input.result);
  return [...shown, ...input.start.filter((o) => !known.has(o.configId))];
}

/**
 * #222: the config options of a saved start option: every shown setting as chosen (model first), pinned even where
 * it is the agent's own value, so the start option does not change with the agent's defaults. Then the defaults'
 * and preset's entries for options the probe never saw (passed on as before).
 */
export function pinnedOptions(input: SettingsInput): InitialConfigOption[] {
  const shown = resolve(input).flatMap(({ option, value }) =>
    value === ''
      ? []
      : [{ configId: option.id, value: option.type === 'boolean' ? value === 'true' : value }],
  );
  const known = knownIds(input.result);
  return [...shown, ...input.start.filter((o) => !known.has(o.configId))];
}
