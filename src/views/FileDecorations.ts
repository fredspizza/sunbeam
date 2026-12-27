/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';

/** Query marker on Info Panel file URIs, so these decorations never leak into the Explorer or SCM. */
const INFO_URI_QUERY = 'sunbeam';

const COLORS: Record<string, string> = {
  A: 'gitDecoration.addedResourceForeground',
  M: 'gitDecoration.modifiedResourceForeground',
  D: 'gitDecoration.deletedResourceForeground',
  R: 'gitDecoration.renamedResourceForeground',
  C: 'gitDecoration.addedResourceForeground',
  U: 'gitDecoration.untrackedResourceForeground',
};

const NAMES: Record<string, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  U: 'Untracked',
};

/** Info Panel file URI: the file plus a query that scopes decorations to the panel's rows. */
export function infoFileUri(nodeId: string, filePath: string): vscode.Uri {
  return vscode.Uri.file(filePath).with({
    query: `${INFO_URI_QUERY}=${encodeURIComponent(nodeId)}`,
  });
}

/**
 * Git status letters (A/M/D/R/U with git decoration colors) on Modified Files rows (overview §6.2). Only
 * URIs created by `infoFileUri` are decorated.
 */
export class InfoFileDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  /** Letter by decorated URI (`Uri.toString()`). */
  private readonly letters = new Map<string, string>();
  /**
   * The URIs each node's rows decorate, so `set` drops exactly those (#175: matching the node's query in the
   * URI string missed them, as `toString()` encodes the query's `=`, and clean files kept their letter).
   */
  private readonly byNode = new Map<string, string[]>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private readonly registration = vscode.window.registerFileDecorationProvider(this);

  /** Replaces the letters for one node's rows. */
  set(nodeId: string, entries: Iterable<[string, string]>): void {
    const changed = new Map<string, vscode.Uri>();
    for (const key of this.byNode.get(nodeId) ?? []) {
      this.letters.delete(key);
      changed.set(key, vscode.Uri.parse(key));
    }
    const keys: string[] = [];
    for (const [filePath, letter] of entries) {
      const uri = infoFileUri(nodeId, filePath);
      const key = uri.toString();
      this.letters.set(key, letter);
      keys.push(key);
      changed.set(key, uri);
    }
    if (keys.length) this.byNode.set(nodeId, keys);
    else this.byNode.delete(nodeId);
    if (changed.size) this.emitter.fire([...changed.values()]);
  }

  /** Drops the letters of every node `keep` rejects (sessions and subagents no longer in the store). */
  retain(keep: (nodeId: string) => boolean): void {
    const changed: vscode.Uri[] = [];
    for (const [nodeId, keys] of this.byNode) {
      if (keep(nodeId)) continue;
      this.byNode.delete(nodeId);
      for (const key of keys) {
        this.letters.delete(key);
        changed.push(vscode.Uri.parse(key));
      }
    }
    if (changed.length) this.emitter.fire(changed);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (!uri.query.startsWith(`${INFO_URI_QUERY}=`)) return undefined;
    const letter = this.letters.get(uri.toString());
    if (!letter) return undefined;
    return new vscode.FileDecoration(
      letter,
      NAMES[letter] ?? letter,
      new vscode.ThemeColor(COLORS[letter] ?? 'gitDecoration.modifiedResourceForeground'),
    );
  }

  dispose(): void {
    this.registration.dispose();
    this.emitter.dispose();
  }
}
