/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Start presets in the user's `sunbeam.harnesses` list (#222): the raw form of a preset, ids, and putting one into
 * a harness entry. Used by New Session's Save as Start Option and by the Sunbeam MCP server's `set_start_preset`
 * (#158). No VS Code API.
 */
import { type StartOptionsSpec } from './startOptions';

type Raw = Record<string, unknown>;

export function isRecord(v: unknown): v is Raw {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Settings writes of `sunbeam.harnesses` and `sunbeam.mcpServers` run one at a time (module-wide: the MCP tools of
 * every session and the New Session form), so a re-read and its write are never interleaved with another's.
 */
let writes: Promise<unknown> = Promise.resolve();
export function serializedSettingsWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = writes.then(fn, fn);
  writes = run.catch(() => undefined);
  return run;
}

/** Ids of new harnesses and presets. */
export const PRESET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Indexes of the entries (harnesses or presets) whose trimmed `id` is `id`. */
export function idIndexes(list: readonly unknown[], id: string): number[] {
  return list.flatMap((e, i) =>
    isRecord(e) && typeof e['id'] === 'string' && e['id'].trim() === id ? [i] : [],
  );
}

/**
 * A preset id from a label (`Opus, high effort` → `opus-high-effort`) that is not in `taken`: `-2`, `-3`, … is
 * appended when it is (labels without Latin letters or digits all start from `start-option`).
 */
export function presetIdFromLabel(label: string, taken: ReadonlySet<string> = new Set()): string {
  const base = slugOf(label);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const id = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(id)) return id;
  }
}

function slugOf(label: string): string {
  const slug = label
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+/, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return PRESET_ID.test(slug) ? slug : 'start-option';
}

/** A preset as stored in the settings (the shape `parseStartPresets` reads). */
export function presetToRaw(
  id: string,
  label: string,
  description: string | undefined,
  spec: StartOptionsSpec,
): Raw & { id: string } {
  return {
    id,
    label,
    ...(description ? { description } : {}),
    ...(spec.configOptions.length
      ? { configOptions: Object.fromEntries(spec.configOptions.map((o) => [o.configId, o.value])) }
      : {}),
    ...(spec.meta ? { meta: spec.meta } : {}),
    ...(spec.startupCommands.length
      ? {
          startupCommands: spec.startupCommands.map((c) =>
            c.rerunOnReconnect ? { text: c.text, rerunOnReconnect: true } : c.text,
          ),
        }
      : {}),
    // #159: a Custom list of MCP server names; absent = Default.
    ...(spec.mcpServers ? { mcpServers: [...spec.mcpServers] } : {}),
  };
}

/** The raw presets of `harnessId` in the user's harness list (the entry the registry uses: the last one). */
export function userPresets(list: readonly unknown[], harnessId: string): Raw[] {
  const entry = list[idIndexes(list, harnessId).at(-1) ?? -1];
  if (!isRecord(entry) || !Array.isArray(entry['presets'])) return [];
  return (entry['presets'] as unknown[]).filter(isRecord);
}

/**
 * The user's harness list with `preset` in the entry of `harnessId`: it replaces the preset with its id, else it
 * is added; the entry is created when there is none. A string says why it cannot be written (duplicate entries or
 * presets, which the user has to sort out in the settings).
 */
export function withUserPreset(
  list: readonly unknown[],
  harnessId: string,
  preset: Raw & { id: string },
): unknown[] | string {
  const entries = idIndexes(list, harnessId);
  if (entries.length > 1)
    return (
      `User settings have ${entries.length} entries for the harness "${harnessId}"; Sunbeam uses the last one. ` +
      'Remove the duplicates in the settings first.'
    );
  const index = entries[0] ?? -1;
  const found = list[index];
  const entry: Raw = isRecord(found) ? { ...found } : { id: harnessId };
  if (entry['presets'] !== undefined && !Array.isArray(entry['presets']))
    return `The presets of "${harnessId}" in User settings are not a list; fix them first.`;
  const presets = [...((entry['presets'] as unknown[] | undefined) ?? [])];
  const at = idIndexes(presets, preset.id);
  if (at.length > 1)
    return (
      `The User settings entry of "${harnessId}" has ${at.length} presets with the id "${preset.id}"; Sunbeam ` +
      'uses the last one. Remove the duplicates in the settings first.'
    );
  if (at[0] !== undefined) presets[at[0]] = preset;
  else presets.push(preset);
  entry['presets'] = presets;
  const next = [...list];
  if (index >= 0) next[index] = entry;
  else next.push(entry);
  return next;
}

/**
 * #237: the user's harness list without the preset `presetId` of `harnessId` (an entry left without presets loses
 * its `presets` key). A string says why it cannot be written (duplicate entries or presets, no such preset in the
 * user list).
 */
export function withoutUserPreset(
  list: readonly unknown[],
  harnessId: string,
  presetId: string,
): unknown[] | string {
  const entries = idIndexes(list, harnessId);
  if (entries.length > 1)
    return (
      `User settings have ${entries.length} entries for the harness "${harnessId}"; Sunbeam uses the last one. ` +
      'Remove the duplicates in the settings first.'
    );
  const index = entries[0] ?? -1;
  const found = list[index];
  const presets = isRecord(found) && Array.isArray(found['presets']) ? found['presets'] : [];
  const at = idIndexes(presets, presetId);
  if (at.length > 1)
    return (
      `The User settings entry of "${harnessId}" has ${at.length} presets with the id "${presetId}"; Sunbeam ` +
      'uses the last one. Remove the duplicates in the settings first.'
    );
  if (!isRecord(found) || at[0] === undefined)
    return `No preset "${presetId}" for "${harnessId}" in User settings.`;
  const rest = presets.filter((_, i) => i !== at[0]);
  const entry: Raw = { ...found };
  if (rest.length) entry['presets'] = rest;
  else delete entry['presets'];
  const next = [...list];
  next[index] = entry;
  return next;
}

/**
 * #240: the user's harness list with the preset `presetId` of `harnessId` moved right before `beforeId` (undefined:
 * to the end). New Session lists presets in this order (after the built-in ones). A string says why it cannot be
 * written (duplicate entries or presets, a preset that is not in the user list).
 */
export function withUserPresetMoved(
  list: readonly unknown[],
  harnessId: string,
  presetId: string,
  beforeId: string | undefined,
): unknown[] | string {
  const entries = idIndexes(list, harnessId);
  if (entries.length > 1)
    return (
      `User settings have ${entries.length} entries for the harness "${harnessId}"; Sunbeam uses the last one. ` +
      'Remove the duplicates in the settings first.'
    );
  const index = entries[0] ?? -1;
  const found = list[index];
  const presets: unknown[] =
    isRecord(found) && Array.isArray(found['presets']) ? [...(found['presets'] as unknown[])] : [];
  const at = idIndexes(presets, presetId);
  const target = beforeId === undefined ? [] : idIndexes(presets, beforeId);
  if (at.length > 1 || target.length > 1)
    return (
      `The User settings entry of "${harnessId}" has presets with the same id; Sunbeam uses the last one. ` +
      'Remove the duplicates in the settings first.'
    );
  if (!isRecord(found) || at[0] === undefined)
    return `No preset "${presetId}" for "${harnessId}" in User settings.`;
  if (beforeId !== undefined && target[0] === undefined)
    return `No preset "${beforeId}" for "${harnessId}" in User settings.`;
  const [moved] = presets.splice(at[0], 1);
  const to = beforeId === undefined ? presets.length : idIndexes(presets, beforeId)[0];
  presets.splice(to ?? presets.length, 0, moved);
  const next = [...list];
  next[index] = { ...found, presets };
  return next;
}
