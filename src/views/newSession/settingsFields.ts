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

/**
 * What the session starts with: every value that differs from the agent's own, and every value the harness
 * defaults or the preset set (so a value changed back to the agent's own still replaces the preset's), in field
 * order (model first).
 */
export function chosenOptions(input: SettingsInput): InitialConfigOption[] {
  return resolve(input).flatMap(({ option, value, agentValue }) => {
    if (value === agentValue && startValue(input.start, option) === undefined) return [];
    return [{ configId: option.id, value: option.type === 'boolean' ? value === 'true' : value }];
  });
}
