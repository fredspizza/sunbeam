/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { type KeyValueStore } from '../model/persistence';
import {
  matchesWebviewType,
  SerializedTabTracker,
  type PendingTabs,
  type TabSnapshot,
} from './serializedTabs';

/**
 * VS Code `tabGroups` + `workspaceState` host for `SerializedTabTracker` (#281).
 * Tracks open tabs of one webview `viewType` so un-deserialized background tabs after a reload
 * can be identified by `sessionId` and closed instead of duplicated.
 */
export class VscodeSerializedTabs implements vscode.Disposable {
  private readonly tracker = new SerializedTabTracker<vscode.Tab, vscode.ViewColumn>();
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;
  private lastPersisted = '';

  constructor(
    private readonly viewType: string,
    private readonly storageKey: string,
    private readonly workspaceState: KeyValueStore | undefined,
  ) {
    this.rehydrate();
    this.disposables.push(
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        if (this.disposed) return;
        const opened = e.opened.filter((t) => this.isOwnTab(t));
        this.tracker.syncTabs(this.currentTabs(), opened);
        this.persist();
      }),
      vscode.window.tabGroups.onDidChangeTabGroups(() => {
        if (this.disposed) return;
        // Pass `[]` for `opened` so pre-existing unmapped tabs are never mis-bound to waiting creations.
        this.tracker.syncTabs(this.currentTabs(), []);
        this.persist();
      }),
    );
  }

  /** Reads `workspaceState` and maps currently open tabs of this `viewType` as pending (un-deserialized). */
  rehydrate(): void {
    const stored = this.workspaceState?.get(this.storageKey);
    this.tracker.hydrate(stored, this.currentTabs());
  }

  /** Resolves a concrete editor column right after `createWebviewPanel` (where `panel.viewColumn` may be undefined). */
  resolveColumn(
    panelColumn: vscode.ViewColumn | undefined,
    requestedColumn: vscode.ViewColumn,
  ): vscode.ViewColumn {
    if (panelColumn !== undefined && panelColumn >= vscode.ViewColumn.One) return panelColumn;
    if (requestedColumn >= vscode.ViewColumn.One) return requestedColumn;
    return vscode.window.tabGroups.activeTabGroup.viewColumn;
  }

  /** Snapshot of all current `Tab`s of this `viewType`, for passing to `registerCreated`. */
  knownTabs(): Set<vscode.Tab> {
    return new Set(this.currentTabs().map((t) => t.tab));
  }

  hasPending(sessionId: string): boolean {
    return this.tracker.hasPending(sessionId, this.currentTabs());
  }

  pendingColumn(sessionId: string): vscode.ViewColumn | undefined {
    return this.tracker.pendingColumn(sessionId, this.currentTabs());
  }

  takePending(sessionId: string): PendingTabs<vscode.Tab, vscode.ViewColumn> | undefined {
    return this.tracker.takePending(sessionId, this.currentTabs());
  }

  /** Closes un-deserialized tabs taken via `takePending`, preserving focus. */
  closePending(pending: PendingTabs<vscode.Tab, vscode.ViewColumn>): void {
    const tabs = [...pending.tabs];
    if (tabs.length === 0) return;
    void Promise.resolve(vscode.window.tabGroups.close(tabs, true)).then(
      () => {
        this.tracker.finishClosing(tabs);
        this.persist();
      },
      () => {
        this.tracker.finishClosing(tabs);
        this.persist();
      },
    );
  }

  registerCreated(
    sessionId: string,
    viewColumn: vscode.ViewColumn | undefined,
    knownBefore: ReadonlySet<vscode.Tab>,
  ): void {
    this.tracker.registerCreated(sessionId, viewColumn, this.currentTabs(), knownBefore);
    this.persist();
  }

  registerRestored(
    sessionId: string,
    viewColumn: vscode.ViewColumn | undefined,
    isVisible: boolean,
  ): void {
    this.tracker.registerRestored(sessionId, viewColumn, isVisible, this.currentTabs());
    this.persist();
  }

  onPanelVisible(sessionId: string, viewColumn: vscode.ViewColumn | undefined): void {
    this.tracker.onPanelVisible(sessionId, viewColumn, this.currentTabs());
    this.persist();
  }

  unregisterLive(sessionId: string): void {
    if (this.disposed) return;
    this.tracker.unregisterLive(sessionId);
    this.persist();
  }

  private isOwnTab(tab: vscode.Tab): boolean {
    return (
      tab.input instanceof vscode.TabInputWebview &&
      matchesWebviewType(tab.input.viewType, this.viewType)
    );
  }

  private currentTabs(): TabSnapshot<vscode.Tab, vscode.ViewColumn>[] {
    const result: TabSnapshot<vscode.Tab, vscode.ViewColumn>[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (this.isOwnTab(tab)) {
          result.push({ tab, viewColumn: group.viewColumn, isActive: tab.isActive });
        }
      }
    }
    return result;
  }

  private persist(): void {
    if (this.disposed || !this.workspaceState) return;
    const current = this.currentTabs();
    // Don't overwrite stored layout with a degraded snapshot while live panels await Tab binding.
    if (current.length > 0 && this.tracker.hasUnmatchedLive()) return;
    const snap = this.tracker.snapshot(current);
    const json = JSON.stringify(snap);
    if (json === this.lastPersisted) return;
    this.lastPersisted = json;
    void this.workspaceState.update(this.storageKey, snap);
  }

  dispose(): void {
    this.disposed = true;
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}
