/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #237: which start presets are designated for what — the global default (New Session's first choice), a default
 * preset per harness, and the presets code reviews run on (Run With…). Stored in user settings
 * `sunbeam.defaultPreset`, `sunbeam.harnessDefaultPresets` and `sunbeam.reviewPresets`. A designation that points to
 * a harness or preset that is gone (removed, disabled) is skipped, never thrown. Pure: no VS Code API.
 */

/** A harness and one of its presets; no preset: the harness defaults only. */
export interface PresetRef {
  harness: string;
  preset?: string | undefined;
}

export interface PresetDesignations {
  defaultPreset?: PresetRef | undefined;
  /** Harness id → preset id. */
  harnessDefaults: Readonly<Record<string, string>>;
  review: readonly PresetRef[];
}

/** The setting keys (under `sunbeam.`). */
export const DESIGNATION_KEYS = {
  defaultPreset: 'defaultPreset',
  harnessDefaults: 'harnessDefaultPresets',
  review: 'reviewPresets',
} as const;

/** The raw settings values (untrusted). */
export interface RawDesignations {
  defaultPreset?: unknown;
  harnessDefaultPresets?: unknown;
  reviewPresets?: unknown;
}

/** A harness as the designations need it: offered (enabled) harnesses with their presets' ids. */
export interface DesignationHarness {
  id: string;
  presets: readonly { id: string }[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

/**
 * A reference from the settings. An omitted `preset` means the harness defaults only; one that is given but is no
 * preset id (blank, not a string) makes the reference invalid, so it never runs with the defaults by mistake.
 */
function parseRef(raw: unknown): PresetRef | undefined {
  if (!isRecord(raw)) return undefined;
  const harness = text(raw['harness']);
  if (!harness) return undefined;
  if (raw['preset'] === undefined) return { harness };
  const preset = text(raw['preset']);
  return preset ? { harness, preset } : undefined;
}

const sameRef = (a: PresetRef, b: PresetRef) =>
  a.harness === b.harness && (a.preset ?? '') === (b.preset ?? '');

/** Reads the settings; invalid parts are left out (and reported through `warn`). */
export function parseDesignations(
  raw: RawDesignations,
  warn: (message: string) => void = () => undefined,
): PresetDesignations {
  let defaultPreset: PresetRef | undefined;
  if (raw.defaultPreset !== undefined && raw.defaultPreset !== null) {
    defaultPreset = parseRef(raw.defaultPreset);
    if (!defaultPreset)
      warn('sunbeam.defaultPreset: expected { "harness": "…", "preset": "…" }; ignored.');
  }
  const harnessDefaults: Record<string, string> = {};
  if (raw.harnessDefaultPresets !== undefined) {
    if (!isRecord(raw.harnessDefaultPresets))
      warn('sunbeam.harnessDefaultPresets: expected an object of harness id → preset id; ignored.');
    else
      for (const [harness, preset] of Object.entries(raw.harnessDefaultPresets)) {
        const id = text(preset);
        if (id && harness.trim()) harnessDefaults[harness.trim()] = id;
        else warn(`sunbeam.harnessDefaultPresets.${harness}: expected a preset id; ignored.`);
      }
  }
  const review: PresetRef[] = [];
  if (raw.reviewPresets !== undefined) {
    if (!Array.isArray(raw.reviewPresets))
      warn('sunbeam.reviewPresets: expected an array; ignored.');
    else
      raw.reviewPresets.forEach((r: unknown, i) => {
        const ref = parseRef(r);
        if (!ref)
          warn(`sunbeam.reviewPresets[${i}]: expected { "harness": "…", "preset": "…" }; ignored.`);
        else if (!review.some((x) => sameRef(x, ref))) review.push(ref);
      });
  }
  return { ...(defaultPreset ? { defaultPreset } : {}), harnessDefaults, review };
}

/** `ref` when its harness is offered and its preset (if any) exists; else undefined. */
function available(
  ref: PresetRef,
  harnesses: readonly DesignationHarness[],
): PresetRef | undefined {
  const h = harnesses.find((x) => x.id === ref.harness);
  if (!h) return undefined;
  if (ref.preset !== undefined && !h.presets.some((p) => p.id === ref.preset)) return undefined;
  return ref;
}

/** The preset New Session selects when `harnessId` is chosen: its default preset when it exists, else none. */
export function harnessDefaultPreset(
  d: PresetDesignations,
  harness: DesignationHarness | undefined,
): string | undefined {
  if (!harness || !Object.hasOwn(d.harnessDefaults, harness.id)) return undefined;
  const id = d.harnessDefaults[harness.id];
  return harness.presets.some((p) => p.id === id) ? id : undefined;
}

/**
 * The harness and preset New Session opens with: the global default when its harness is offered — its preset, or
 * the harness defaults only when it names none; a named preset that is gone falls back to the harness's default
 * preset, else its defaults. Undefined: no usable global default (New Session then picks the most recently used
 * harness).
 */
export function initialChoice(
  d: PresetDesignations,
  harnesses: readonly DesignationHarness[],
): PresetRef | undefined {
  const ref = d.defaultPreset;
  if (!ref) return undefined;
  const harness = harnesses.find((h) => h.id === ref.harness);
  if (!harness) return undefined;
  // The harness defaults only, chosen on purpose: no harness default preset takes their place.
  if (ref.preset === undefined) return { harness: harness.id };
  if (harness.presets.some((p) => p.id === ref.preset)) return ref;
  // The named preset is gone: the harness's default preset, else its defaults.
  const fallback = harnessDefaultPreset(d, harness);
  return fallback ? { harness: harness.id, preset: fallback } : { harness: harness.id };
}

/** The review presets that can run now, in the order set. */
export function reviewTargets(
  d: PresetDesignations,
  harnesses: readonly DesignationHarness[],
): PresetRef[] {
  return d.review.flatMap((r) => available(r, harnesses) ?? []);
}

/** The settings values for `d` (undefined removes a setting). */
export function designationSettings(d: PresetDesignations): {
  defaultPreset: PresetRef | undefined;
  harnessDefaultPresets: Record<string, string> | undefined;
  reviewPresets: PresetRef[] | undefined;
} {
  const ref = (r: PresetRef): PresetRef =>
    r.preset !== undefined ? { harness: r.harness, preset: r.preset } : { harness: r.harness };
  return {
    defaultPreset: d.defaultPreset ? ref(d.defaultPreset) : undefined,
    harnessDefaultPresets: Object.keys(d.harnessDefaults).length
      ? { ...d.harnessDefaults }
      : undefined,
    reviewPresets: d.review.length ? d.review.map(ref) : undefined,
  };
}

/** `ref` as the global default; undefined clears it. */
export function withDefault(d: PresetDesignations, ref: PresetRef | undefined): PresetDesignations {
  const { defaultPreset: _old, ...rest } = d;
  return ref ? { ...rest, defaultPreset: ref } : rest;
}

/** `presetId` as the default preset of `harnessId`; undefined: the harness defaults only. */
export function withHarnessDefault(
  d: PresetDesignations,
  harnessId: string,
  presetId: string | undefined,
): PresetDesignations {
  const harnessDefaults = Object.fromEntries(
    Object.entries(d.harnessDefaults).filter(([id]) => id !== harnessId),
  );
  if (presetId) harnessDefaults[harnessId] = presetId;
  return { ...d, harnessDefaults };
}

/** `ref` added to the review presets (`on`), or taken out. */
export function withReview(d: PresetDesignations, ref: PresetRef, on: boolean): PresetDesignations {
  const rest = d.review.filter((r) => !sameRef(r, ref));
  return { ...d, review: on ? [...rest, ref] : rest };
}

export const isDefault = (d: PresetDesignations, ref: PresetRef): boolean =>
  !!d.defaultPreset && sameRef(d.defaultPreset, ref);

export const isReview = (d: PresetDesignations, ref: PresetRef): boolean =>
  d.review.some((r) => sameRef(r, ref));

/**
 * The designations once preset `presetId` of `harnessId` is deleted: every designation of it is cleared (the global
 * default falls back to nothing, the harness default to the harness defaults only). `cleared` says what changed, for
 * the message to the user.
 */
export function afterPresetRemoved(
  d: PresetDesignations,
  harnessId: string,
  presetId: string,
): { designations: PresetDesignations; cleared: string[] } {
  const ref = { harness: harnessId, preset: presetId };
  const cleared: string[] = [];
  let next = d;
  if (isDefault(d, ref)) {
    next = withDefault(next, undefined);
    cleared.push('the default preset');
  }
  if (d.harnessDefaults[harnessId] === presetId) {
    next = withHarnessDefault(next, harnessId, undefined);
    cleared.push('the harness’s default preset');
  }
  if (isReview(d, ref)) {
    next = withReview(next, ref, false);
    cleared.push('the review presets');
  }
  return { designations: next, cleared };
}
