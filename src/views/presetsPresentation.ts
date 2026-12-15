/**
 * Manage Presets (#237): start presets grouped by harness, then by model (the preset's value for the harness's model
 * option). Presets that set no model start with the agent's own default model and are grouped under that. Pure: no
 * VS Code API.
 */

/** The config id presets use for the model when the harness was never probed. */
const FALLBACK_MODEL_ID = 'model';

export const NO_MODEL_LABEL = 'Agent’s default model';

interface GroupPreset {
  id: string;
  label: string;
  configOptions: readonly { configId: string; value: string | boolean }[];
}

export interface GroupHarness<P extends GroupPreset> {
  id: string;
  name: string;
  presets: readonly P[];
  /** The probe's model option, when known: its id and choices (value → display name). */
  model?: { configId: string; choices: readonly { value: string; name: string }[] } | undefined;
}

export interface ModelGroup<P> {
  /** The model value; undefined: presets that set no model. */
  model: string | undefined;
  label: string;
  presets: P[];
}

/** The model value a preset sets, if any. */
export function presetModel(
  preset: GroupPreset,
  modelConfigId: string | undefined,
): string | undefined {
  const id = modelConfigId ?? FALLBACK_MODEL_ID;
  const value = preset.configOptions.find((o) => o.configId === id)?.value;
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * A harness's presets by model: presets without a model first, then the models by display name (the probe's choice
 * name, else the raw value); presets by label within a group.
 */
export function groupByModel<P extends GroupPreset>(harness: GroupHarness<P>): ModelGroup<P>[] {
  const groups = new Map<string | undefined, ModelGroup<P>>();
  for (const p of harness.presets) {
    const model = presetModel(p, harness.model?.configId);
    let group = groups.get(model);
    if (!group) {
      const label =
        model === undefined
          ? NO_MODEL_LABEL
          : (harness.model?.choices.find((c) => c.value === model)?.name ?? model);
      group = { model, label, presets: [] };
      groups.set(model, group);
    }
    group.presets.push(p);
  }
  const byLabel = (a: { label: string }, b: { label: string }) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  const list = [...groups.values()];
  for (const g of list) g.presets.sort(byLabel);
  return list.sort(
    (a, b) => Number(b.model === undefined) - Number(a.model === undefined) || byLabel(a, b),
  );
}
