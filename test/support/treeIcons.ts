/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import * as vscode from 'vscode';

/**
 * Codicon id of a tree item's icon: a `ThemeIcon`, or a colored status SVG pair named
 * `media/status/<codicon>.<color>.<light|dark>.svg` (#54). Undefined for anything else.
 */
export function codiconOf(item: vscode.TreeItem): string | undefined {
  const icon = item.iconPath;
  if (icon instanceof vscode.ThemeIcon) return icon.id;
  if (!icon || typeof icon !== 'object' || !('light' in icon) || !('dark' in icon))
    return undefined;
  const { light, dark } = icon;
  if (!(light instanceof vscode.Uri) || !(dark instanceof vscode.Uri)) return undefined;
  if (!/\/media\/status\/[^/]+\.light\.svg$/.test(light.path)) return undefined;
  if (!/\/media\/status\/[^/]+\.dark\.svg$/.test(dark.path)) return undefined;
  const [lightId] = path.basename(light.path).split('.');
  const [darkId] = path.basename(dark.path).split('.');
  return lightId === darkId ? lightId : undefined;
}
