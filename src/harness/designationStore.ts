/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #237: reads and writes the preset designations (`sunbeam.defaultPreset`, `sunbeam.harnessDefaultPresets`,
 * `sunbeam.reviewPresets`). They are application-scoped (user settings only), so the user's values are the only ones.
 */
import * as vscode from 'vscode';
import {
  DESIGNATION_KEYS,
  designationSettings,
  parseDesignations,
  type PresetDesignations,
} from './presetDesignations';

export function readDesignations(warn?: (message: string) => void): PresetDesignations {
  const config = vscode.workspace.getConfiguration('sunbeam');
  return parseDesignations(
    {
      defaultPreset: config.get<unknown>(DESIGNATION_KEYS.defaultPreset),
      harnessDefaultPresets: config.get<unknown>(DESIGNATION_KEYS.harnessDefaults),
      reviewPresets: config.get<unknown>(DESIGNATION_KEYS.review),
    },
    warn,
  );
}

/** Writes the settings that differ from `before` (user settings). */
export async function writeDesignations(
  next: PresetDesignations,
  before: PresetDesignations,
): Promise<void> {
  const config = vscode.workspace.getConfiguration('sunbeam');
  const values = designationSettings(next);
  const old = designationSettings(before);
  const pairs = [
    [DESIGNATION_KEYS.defaultPreset, values.defaultPreset, old.defaultPreset],
    [DESIGNATION_KEYS.harnessDefaults, values.harnessDefaultPresets, old.harnessDefaultPresets],
    [DESIGNATION_KEYS.review, values.reviewPresets, old.reviewPresets],
  ] as const;
  for (const [key, value, was] of pairs)
    if (JSON.stringify(value) !== JSON.stringify(was))
      await config.update(key, value, vscode.ConfigurationTarget.Global);
}
