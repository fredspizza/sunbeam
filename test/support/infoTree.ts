/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import type * as vscode from 'vscode';
import {
  type InfoElement,
  type InfoSection,
  type InfoTreeProvider,
} from '../../src/views/InfoTreeProvider';

/** A Session Info section of a node (#203); its children render whether or not the node is focused. */
export function infoSection(nodeId: string, section: InfoSection): InfoElement {
  return { type: 'section', nodeId, section };
}

export interface InfoRow {
  element: InfoElement;
  item: vscode.TreeItem;
}

/** The rows directly under a Session Info element, with their tree items. */
export async function infoRows(
  provider: InfoTreeProvider,
  parent: InfoElement,
): Promise<InfoRow[]> {
  const out: InfoRow[] = [];
  for (const element of await provider.getChildren(parent)) {
    out.push({ element, item: await provider.getTreeItem(element) });
  }
  return out;
}

/** The Settings rows of a node (#203, #218): Model, Mode, further options, Agent Instructions (Context is under Environment, #216). */
export function settingsRows(provider: InfoTreeProvider, nodeId: string): Promise<InfoRow[]> {
  return infoRows(provider, infoSection(nodeId, 'settings'));
}
