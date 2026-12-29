/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Tracks serialized webview tabs (chat and prompt editor, #281) across VS Code window reloads.
 *
 * VS Code lazily calls `WebviewPanelSerializer.deserializeWebviewPanel` only when a restored tab first becomes
 * visible, and `TabInputWebview` only exposes `viewType` (not the serialized `sessionId`). Without tracking,
 * opening a session whose tab is still sitting un-deserialized in the background creates a duplicate tab.
 *
 * Pure logic (no `vscode` import): maps `(viewColumn, tab order among tabs of this viewType)` to `sessionId`
 * in `workspaceState`, matches un-deserialized tabs back to their sessions on reload, and keeps live tab
 * identities in sync as tabs open, become visible, move, rebuild and close.
 */

export interface TabSnapshot<TTab, TColumn extends number = number> {
  readonly tab: TTab;
  readonly viewColumn: TColumn;
  readonly isActive: boolean;
}

interface PersistedTabGroup {
  readonly viewColumn: number;
  readonly sessionIds: readonly (string | null)[];
}

export interface PersistedTabs {
  readonly groups: readonly PersistedTabGroup[];
}

export interface PendingTabs<TTab, TColumn extends number = number> {
  readonly tabs: readonly TTab[];
  readonly viewColumn: TColumn;
}

/** Parses untrusted persisted tab state from `workspaceState`. */
export function parsePersistedTabs(raw: unknown): PersistedTabs {
  if (!raw || typeof raw !== 'object') return { groups: [] };
  const rawGroups = (raw as Record<string, unknown>)['groups'];
  if (!Array.isArray(rawGroups)) return { groups: [] };
  const groups: PersistedTabGroup[] = [];
  for (const entry of rawGroups) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const viewColumn = obj['viewColumn'];
    const rawIds = obj['sessionIds'];
    if (typeof viewColumn !== 'number' || !Number.isInteger(viewColumn) || !Array.isArray(rawIds))
      continue;
    const sessionIds: (string | null)[] = rawIds.map((id) =>
      typeof id === 'string' && id.length > 0 ? id : null,
    );
    groups.push({ viewColumn, sessionIds });
  }
  return { groups };
}

/** Matches a `TabInputWebview.viewType` against the extension's registered webview `viewType`. */
export function matchesWebviewType(tabViewType: string, viewType: string): boolean {
  return tabViewType === viewType || tabViewType === `mainThreadWebview-${viewType}`;
}

/**
 * Tracks both live (deserialized / created) and pending (un-deserialized) tabs of one webview `viewType`.
 */
export class SerializedTabTracker<TTab, TColumn extends number = number> {
  /** Live `WebviewPanel` sessionId → its `Tab`. */
  private readonly liveTabs = new Map<string, TTab>();
  private readonly tabToLive = new Map<TTab, string>();
  /** Live sessions whose `Tab` has not yet appeared in `tabGroups.all` (or lost its reference on move). */
  private readonly unmatchedLive = new Map<string, TColumn | undefined>();
  /** Un-deserialized background tabs restored from `workspaceState`: sessionId → tabs. */
  private readonly pendingBySession = new Map<string, TTab[]>();
  private readonly tabToPending = new Map<TTab, string>();
  /** Tabs currently being closed asynchronously; excluded from persisted snapshots. */
  private readonly closingTabs = new Set<TTab>();
  /** Previous tab order per column so wholesale `Tab` object rebuilds (splitting/closing groups) preserve bindings. */
  private lastTabsByColumn = new Map<TColumn, readonly TTab[]>();

  /**
   * Maps current un-deserialized tabs to sessionIds using the persisted `workspaceState` snapshot.
   * Only maps a group when its tab count matches the persisted count so we never mis-map and close
   * the wrong session's tab.
   */
  hydrate(stored: unknown, currentTabs: readonly TabSnapshot<TTab, TColumn>[]): void {
    this.pendingBySession.clear();
    this.tabToPending.clear();
    const persisted = parsePersistedTabs(stored);
    if (persisted.groups.length > 0 && currentTabs.length > 0) {
      const byColumn = groupByColumn(currentTabs);
      const persistedByColumn = new Map<number, readonly (string | null)[]>();
      for (const group of persisted.groups)
        persistedByColumn.set(group.viewColumn, group.sessionIds);

      for (const [viewColumn, tabs] of byColumn) {
        const ids = persistedByColumn.get(viewColumn);
        if (ids?.length !== tabs.length) continue;
        for (let i = 0; i < tabs.length; i++) {
          const sessionId = ids[i];
          const snap = tabs[i];
          if (!sessionId || !snap) continue;
          if (this.tabToLive.has(snap.tab) || this.closingTabs.has(snap.tab)) continue;
          this.addPending(sessionId, snap.tab);
        }
      }
    }
    this.rememberLayout(currentTabs);
  }

  hasUnmatchedLive(): boolean {
    return this.unmatchedLive.size > 0;
  }

  hasPending(sessionId: string, currentTabs: readonly TabSnapshot<TTab, TColumn>[]): boolean {
    this.pruneDeadPending(currentTabs);
    return (this.pendingBySession.get(sessionId)?.length ?? 0) > 0;
  }

  pendingColumn(
    sessionId: string,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): TColumn | undefined {
    this.pruneDeadPending(currentTabs);
    const tabs = this.pendingBySession.get(sessionId);
    const first = tabs?.[0];
    if (!first) return undefined;
    return currentTabs.find((t) => t.tab === first)?.viewColumn;
  }

  /**
   * Removes and returns any un-deserialized tabs for `sessionId`, along with the current `viewColumn`
   * of the first tab, and marks them as closing so they are excluded from persisted snapshots until
   * VS Code finishes closing them.
   */
  takePending(
    sessionId: string,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): PendingTabs<TTab, TColumn> | undefined {
    this.pruneDeadPending(currentTabs);
    const tabs = this.pendingBySession.get(sessionId);
    if (!tabs?.length) return undefined;
    this.pendingBySession.delete(sessionId);
    for (const tab of tabs) {
      this.tabToPending.delete(tab);
      this.closingTabs.add(tab);
    }
    const first = tabs[0];
    const snap = first ? currentTabs.find((t) => t.tab === first) : undefined;
    this.rememberLayout(currentTabs);
    if (!snap) return undefined;
    return { tabs, viewColumn: snap.viewColumn };
  }

  /** Marks tabs that finished closing (or failed to close) as no longer closing. */
  finishClosing(tabs: readonly TTab[]): void {
    for (const tab of tabs) this.closingTabs.delete(tab);
  }

  /**
   * Binds a newly created live `WebviewPanel` to its `Tab`. `knownBefore` is the set of tabs of this
   * `viewType` that existed right before `createWebviewPanel` was called.
   */
  registerCreated(
    sessionId: string,
    viewColumn: TColumn | undefined,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
    knownBefore: ReadonlySet<TTab>,
  ): void {
    const added = currentTabs.filter(
      (t) =>
        !knownBefore.has(t.tab) &&
        !this.tabToLive.has(t.tab) &&
        !this.tabToPending.has(t.tab) &&
        !this.closingTabs.has(t.tab),
    );
    const match = pickBestTab(added, viewColumn, true);
    if (match) {
      this.clearPendingSession(sessionId);
      this.bindLive(sessionId, match.tab);
      this.rememberLayout(currentTabs);
      return;
    }
    this.unmatchedLive.set(sessionId, viewColumn);
    this.rememberLayout(currentTabs);
  }

  /**
   * Binds a panel restored by `WebviewPanelSerializer.deserializeWebviewPanel` to its existing `Tab`.
   * Checks the group's selected (`isActive`) tab first when `isVisible` is true so VS Code's ground-truth
   * `state.sessionId` overrides any stale persisted order.
   */
  registerRestored(
    sessionId: string,
    viewColumn: TColumn | undefined,
    isVisible: boolean,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): void {
    this.pruneDeadPending(currentTabs);
    // 1. When visible in a known column, VS Code's state.sessionId is ground truth for the group's
    //    selected (`isActive`) tab — check this BEFORE pendingBySession so stale order cannot mis-bind.
    if (isVisible && viewColumn !== undefined) {
      const selected = currentTabs.find(
        (t) =>
          t.viewColumn === viewColumn &&
          t.isActive &&
          !this.tabToLive.has(t.tab) &&
          !this.closingTabs.has(t.tab),
      );
      if (selected) {
        const prevPending = this.tabToPending.get(selected.tab);
        if (prevPending !== undefined && prevPending !== sessionId) {
          this.invalidatePendingColumn(viewColumn, currentTabs);
        }
        this.clearPendingSession(sessionId);
        this.bindLive(sessionId, selected.tab);
        this.rememberLayout(currentTabs);
        return;
      }
    }
    // 2. Otherwise prefer a pending tab already mapped to this sessionId in the same column.
    const pending = this.pendingBySession.get(sessionId);
    if (pending?.length) {
      const pendingSnaps = pending
        .map((tab) => currentTabs.find((t) => t.tab === tab))
        .filter((t): t is TabSnapshot<TTab, TColumn> => t !== undefined);
      const match = pickBestTab(pendingSnaps, viewColumn, isVisible);
      if (match) {
        this.clearPendingSession(sessionId);
        this.bindLive(sessionId, match.tab);
        this.rememberLayout(currentTabs);
        return;
      }
    }
    // 3. Only bind an unbound tab when it is unambiguous (single unbound tab in the column).
    if (viewColumn !== undefined) {
      const unboundInCol = currentTabs.filter(
        (t) =>
          t.viewColumn === viewColumn &&
          !this.tabToLive.has(t.tab) &&
          !this.tabToPending.has(t.tab) &&
          !this.closingTabs.has(t.tab),
      );
      if (unboundInCol.length === 1 && unboundInCol[0]) {
        this.clearPendingSession(sessionId);
        this.bindLive(sessionId, unboundInCol[0].tab);
        this.rememberLayout(currentTabs);
        return;
      }
    }
    this.unmatchedLive.set(sessionId, viewColumn);
    this.rememberLayout(currentTabs);
  }

  /**
   * Re-binds a live panel when it becomes visible in its editor group (handles tab moves across
   * editor groups, unfocused split groups, and delayed `tabGroups` updates after `createWebviewPanel`).
   */
  onPanelVisible(
    sessionId: string,
    viewColumn: TColumn | undefined,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): void {
    if (viewColumn === undefined) return;
    const selected = currentTabs.find(
      (t) => t.viewColumn === viewColumn && t.isActive && !this.closingTabs.has(t.tab),
    );
    if (!selected) return;
    const currentOwner = this.tabToLive.get(selected.tab);
    if (currentOwner === sessionId) {
      this.rememberLayout(currentTabs);
      return;
    }
    if (currentOwner !== undefined) return;
    const prevPending = this.tabToPending.get(selected.tab);
    if (prevPending !== undefined && prevPending !== sessionId) {
      this.invalidatePendingColumn(viewColumn, currentTabs);
    }
    this.clearPendingSession(sessionId);
    this.bindLive(sessionId, selected.tab);
    this.rememberLayout(currentTabs);
  }

  /** Removes a live panel binding when its `WebviewPanel` is disposed. */
  unregisterLive(sessionId: string): void {
    const tab = this.liveTabs.get(sessionId);
    if (tab !== undefined) {
      this.liveTabs.delete(sessionId);
      if (this.tabToLive.get(tab) === sessionId) this.tabToLive.delete(tab);
    }
    this.unmatchedLive.delete(sessionId);
  }

  /**
   * Reconciles live and pending tab references against the current `tabGroups.all` snapshot
   * (called on `onDidChangeTabs` and `onDidChangeTabGroups`).
   * `opened` lists newly opened tabs from `onDidChangeTabs` (`[]` from `onDidChangeTabGroups` so
   * pre-existing unmapped tabs are never mis-bound to newly created sessions).
   */
  syncTabs(currentTabs: readonly TabSnapshot<TTab, TColumn>[], opened: readonly TTab[] = []): void {
    const alive = new Set(currentTabs.map((t) => t.tab));
    for (const tab of [...this.closingTabs]) {
      if (!alive.has(tab)) this.closingTabs.delete(tab);
    }

    // Reconcile wholesale Tab object rebuilds (splitting/closing/moving editor groups) before pruning.
    this.reconcileRebuiltTabs(currentTabs, alive);
    this.pruneDeadPending(currentTabs);

    // Detect live tabs whose `Tab` object genuinely disappeared (e.g. dragged to another group).
    for (const [sessionId, tab] of [...this.liveTabs]) {
      if (!alive.has(tab)) {
        this.liveTabs.delete(sessionId);
        this.tabToLive.delete(tab);
        this.unmatchedLive.set(sessionId, undefined);
      }
    }

    // Bind newly opened unbound tabs to waiting live sessions in creation order.
    if (this.unmatchedLive.size > 0 && opened.length > 0) {
      const openedSet = new Set(opened);
      const candidates = currentTabs.filter(
        (t) =>
          openedSet.has(t.tab) &&
          !this.tabToLive.has(t.tab) &&
          !this.tabToPending.has(t.tab) &&
          !this.closingTabs.has(t.tab),
      );
      for (const [sessionId, preferredColumn] of [...this.unmatchedLive]) {
        const remaining = candidates.filter((t) => !this.tabToLive.has(t.tab));
        const match =
          preferredColumn !== undefined
            ? pickBestTab(remaining, preferredColumn, false)
            : this.unmatchedLive.size === 1
              ? pickBestTab(remaining, undefined, true)
              : remaining[0];
        if (match) {
          this.clearPendingSession(sessionId);
          this.bindLive(sessionId, match.tab);
        }
      }
    }

    this.rememberLayout(currentTabs);
  }

  /** Builds the `PersistedTabs` snapshot for `workspaceState` from the current `tabGroups.all`. */
  snapshot(currentTabs: readonly TabSnapshot<TTab, TColumn>[]): PersistedTabs {
    const byColumn = groupByColumn(currentTabs.filter((t) => !this.closingTabs.has(t.tab)));
    const groups: PersistedTabGroup[] = [];
    for (const [viewColumn, tabs] of byColumn) {
      const sessionIds = tabs.map(
        (t) => this.tabToLive.get(t.tab) ?? this.tabToPending.get(t.tab) ?? null,
      );
      groups.push({ viewColumn, sessionIds });
    }
    return { groups };
  }

  /**
   * When VS Code rebuilds editor groups (e.g. splitting or closing a group), it creates fresh `Tab`
   * objects for every tab in the rebuilt group(s). Re-map each bound slot by position before pruning
   * so neither live nor pending bindings are lost.
   */
  private reconcileRebuiltTabs(
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
    alive: ReadonlySet<TTab>,
  ): void {
    if (this.lastTabsByColumn.size === 0) return;
    const newByColumn = groupByColumn(currentTabs.filter((t) => !this.closingTabs.has(t.tab)));

    const deadOldCols = new Map<TColumn, readonly TTab[]>();
    for (const [col, oldTabs] of this.lastTabsByColumn) {
      let hasBound = false;
      let anyBoundAlive = false;
      for (const tab of oldTabs) {
        if (this.tabToLive.has(tab) || this.tabToPending.has(tab)) {
          hasBound = true;
          if (alive.has(tab)) {
            anyBoundAlive = true;
            break;
          }
        }
      }
      if (hasBound && !anyBoundAlive) deadOldCols.set(col, oldTabs);
    }
    if (deadOldCols.size === 0) return;

    const unboundNewCols = new Map<TColumn, readonly TabSnapshot<TTab, TColumn>[]>();
    for (const [col, newTabs] of newByColumn) {
      if (newTabs.every((t) => !this.tabToLive.has(t.tab) && !this.tabToPending.has(t.tab))) {
        unboundNewCols.set(col, newTabs);
      }
    }

    // Pass 1: same viewColumn with matching tab count.
    for (const [col, oldTabs] of [...deadOldCols]) {
      const newTabs = unboundNewCols.get(col);
      if (newTabs?.length !== oldTabs.length) continue;
      this.transferColumnBindings(oldTabs, newTabs);
      deadOldCols.delete(col);
      unboundNewCols.delete(col);
    }

    // Pass 2: shifted viewColumns (e.g. an earlier group was closed or split), matched in column order
    // when remaining columns match 1-to-1 by tab count, or when a single rebuilt column uniquely matches
    // one dead column by tab count.
    if (deadOldCols.size > 0 && deadOldCols.size === unboundNewCols.size) {
      const oldEntries = [...deadOldCols.entries()].sort((a, b) => a[0] - b[0]);
      const newEntries = [...unboundNewCols.entries()].sort((a, b) => a[0] - b[0]);
      const allLengthsMatch = oldEntries.every(
        ([, oldTabs], i) => newEntries[i]?.[1].length === oldTabs.length,
      );
      if (allLengthsMatch) {
        for (let i = 0; i < oldEntries.length; i++) {
          const oldTabs = oldEntries[i]?.[1];
          const newTabs = newEntries[i]?.[1];
          if (oldTabs && newTabs) this.transferColumnBindings(oldTabs, newTabs);
        }
      }
    } else if (unboundNewCols.size === 1) {
      const newEntry = unboundNewCols.entries().next().value;
      if (newEntry) {
        const [, newTabs] = newEntry;
        const matchingOld = [...deadOldCols.values()].filter(
          (oldTabs) => oldTabs.length === newTabs.length,
        );
        if (matchingOld.length === 1 && matchingOld[0]) {
          this.transferColumnBindings(matchingOld[0], newTabs);
        }
      }
    }
  }

  private transferColumnBindings(
    oldTabs: readonly TTab[],
    newTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): void {
    for (let i = 0; i < oldTabs.length; i++) {
      const oldTab = oldTabs[i];
      const newSnap = newTabs[i];
      if (!oldTab || !newSnap) continue;
      const liveId = this.tabToLive.get(oldTab);
      if (liveId !== undefined) {
        this.tabToLive.delete(oldTab);
        this.liveTabs.set(liveId, newSnap.tab);
        this.tabToLive.set(newSnap.tab, liveId);
        continue;
      }
      const pendingId = this.tabToPending.get(oldTab);
      if (pendingId !== undefined) {
        this.tabToPending.delete(oldTab);
        this.tabToPending.set(newSnap.tab, pendingId);
        const list = this.pendingBySession.get(pendingId);
        if (list) {
          const idx = list.indexOf(oldTab);
          if (idx >= 0) list[idx] = newSnap.tab;
        }
      }
    }
  }

  private rememberLayout(currentTabs: readonly TabSnapshot<TTab, TColumn>[]): void {
    const byCol = groupByColumn(currentTabs.filter((t) => !this.closingTabs.has(t.tab)));
    const next = new Map<TColumn, readonly TTab[]>();
    for (const [col, tabs] of byCol)
      next.set(
        col,
        tabs.map((t) => t.tab),
      );
    this.lastTabsByColumn = next;
  }

  private bindLive(sessionId: string, tab: TTab): void {
    const oldTab = this.liveTabs.get(sessionId);
    if (oldTab !== undefined && oldTab !== tab && this.tabToLive.get(oldTab) === sessionId)
      this.tabToLive.delete(oldTab);
    this.liveTabs.set(sessionId, tab);
    this.tabToLive.set(tab, sessionId);
    this.unmatchedLive.delete(sessionId);
  }

  private addPending(sessionId: string, tab: TTab): void {
    const existing = this.pendingBySession.get(sessionId);
    if (existing) existing.push(tab);
    else this.pendingBySession.set(sessionId, [tab]);
    this.tabToPending.set(tab, sessionId);
  }

  private clearPendingSession(sessionId: string): void {
    const list = this.pendingBySession.get(sessionId);
    if (!list) return;
    this.pendingBySession.delete(sessionId);
    for (const tab of list) {
      if (this.tabToPending.get(tab) === sessionId) this.tabToPending.delete(tab);
    }
  }

  private invalidatePendingColumn(
    viewColumn: TColumn,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): void {
    for (const t of currentTabs) {
      if (t.viewColumn === viewColumn && this.tabToPending.has(t.tab)) {
        this.removePendingTab(t.tab);
      }
    }
  }

  private removePendingTab(tab: TTab): void {
    const sessionId = this.tabToPending.get(tab);
    if (sessionId === undefined) return;
    this.tabToPending.delete(tab);
    const list = this.pendingBySession.get(sessionId);
    if (!list) return;
    const filtered = list.filter((t) => t !== tab);
    if (filtered.length > 0) this.pendingBySession.set(sessionId, filtered);
    else this.pendingBySession.delete(sessionId);
  }

  private pruneDeadPending(currentTabs: readonly TabSnapshot<TTab, TColumn>[]): void {
    const alive = new Set(currentTabs.map((t) => t.tab));
    for (const tab of [...this.tabToPending.keys()]) {
      if (!alive.has(tab)) this.removePendingTab(tab);
    }
  }
}

function groupByColumn<TTab, TColumn extends number>(
  tabs: readonly TabSnapshot<TTab, TColumn>[],
): Map<TColumn, TabSnapshot<TTab, TColumn>[]> {
  const byColumn = new Map<TColumn, TabSnapshot<TTab, TColumn>[]>();
  for (const t of tabs) {
    const list = byColumn.get(t.viewColumn);
    if (list) list.push(t);
    else byColumn.set(t.viewColumn, [t]);
  }
  return byColumn;
}

function pickBestTab<TTab, TColumn extends number>(
  candidates: readonly TabSnapshot<TTab, TColumn>[],
  viewColumn: TColumn | undefined,
  preferActive: boolean,
): TabSnapshot<TTab, TColumn> | undefined {
  if (candidates.length === 0) return undefined;
  const pool =
    viewColumn === undefined ? candidates : candidates.filter((t) => t.viewColumn === viewColumn);
  if (pool.length === 0) return undefined;
  if (preferActive) {
    const active = pool.find((t) => t.isActive);
    if (active) return active;
  }
  return pool[0];
}
