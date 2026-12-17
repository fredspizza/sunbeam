/**
 * Tracks serialized webview tabs (chat and prompt editor, #281) across VS Code window reloads.
 *
 * VS Code lazily calls `WebviewPanelSerializer.deserializeWebviewPanel` only when a restored tab first becomes
 * visible, and `TabInputWebview` only exposes `viewType` (not the serialized `sessionId`). Without tracking,
 * opening a session whose tab is still sitting un-deserialized in the background creates a duplicate tab.
 *
 * Pure logic (no `vscode` import): maps `(viewColumn, tab order among tabs of this viewType)` to `sessionId`
 * in `workspaceState`, matches un-deserialized tabs back to their sessions on reload, and keeps live tab
 * identities in sync as tabs open, activate, move and close.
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

  /**
   * Maps current un-deserialized tabs to sessionIds using the persisted `workspaceState` snapshot.
   * Only maps a group when its tab count matches the persisted count so we never mis-map and close
   * the wrong session's tab.
   */
  hydrate(stored: unknown, currentTabs: readonly TabSnapshot<TTab, TColumn>[]): void {
    this.pendingBySession.clear();
    this.tabToPending.clear();
    const persisted = parsePersistedTabs(stored);
    if (persisted.groups.length === 0 || currentTabs.length === 0) return;
    const byColumn = groupByColumn(currentTabs);
    const persistedByColumn = new Map<number, readonly (string | null)[]>();
    for (const group of persisted.groups) persistedByColumn.set(group.viewColumn, group.sessionIds);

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
      this.bindLive(sessionId, match.tab);
      return;
    }
    this.unmatchedLive.set(sessionId, viewColumn);
  }

  /**
   * Binds a panel restored by `WebviewPanelSerializer.deserializeWebviewPanel` to its existing `Tab`.
   */
  registerRestored(
    sessionId: string,
    viewColumn: TColumn | undefined,
    isActive: boolean,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): void {
    this.pruneDeadPending(currentTabs);
    // 1. Prefer a pending tab already mapped to this sessionId.
    const pending = this.pendingBySession.get(sessionId);
    if (pending?.length) {
      const pendingSnaps = pending
        .map((tab) => currentTabs.find((t) => t.tab === tab))
        .filter((t): t is TabSnapshot<TTab, TColumn> => t !== undefined);
      const match = pickBestTab(pendingSnaps, viewColumn, isActive);
      if (match) {
        this.removePendingTab(match.tab);
        this.bindLive(sessionId, match.tab);
        return;
      }
    }
    // 2. When active, VS Code's state.sessionId is ground truth for the active tab in viewColumn
    //    even if a stale pending mapping pointed elsewhere.
    if (isActive && viewColumn !== undefined) {
      const active = currentTabs.find(
        (t) =>
          t.viewColumn === viewColumn &&
          t.isActive &&
          !this.tabToLive.has(t.tab) &&
          !this.closingTabs.has(t.tab),
      );
      if (active) {
        this.removePendingTab(active.tab);
        this.bindLive(sessionId, active.tab);
        return;
      }
    }
    // 3. Otherwise pick an unbound tab in viewColumn.
    const unbound = currentTabs.filter(
      (t) =>
        !this.tabToLive.has(t.tab) && !this.tabToPending.has(t.tab) && !this.closingTabs.has(t.tab),
    );
    const match = pickBestTab(unbound, viewColumn, isActive);
    if (match) {
      this.bindLive(sessionId, match.tab);
      return;
    }
    this.unmatchedLive.set(sessionId, viewColumn);
  }

  /**
   * Re-binds a live panel when it becomes active (handles tab moves across editor groups where VS Code
   * replaces the `Tab` object, or delayed `tabGroups` updates after `createWebviewPanel`).
   */
  onPanelActive(
    sessionId: string,
    viewColumn: TColumn | undefined,
    currentTabs: readonly TabSnapshot<TTab, TColumn>[],
  ): void {
    if (viewColumn === undefined) return;
    const active = currentTabs.find(
      (t) => t.viewColumn === viewColumn && t.isActive && !this.closingTabs.has(t.tab),
    );
    if (!active) return;
    const currentOwner = this.tabToLive.get(active.tab);
    if (currentOwner === sessionId) return;
    // Another live panel shouldn't own the active tab, but clear any stale pending binding on it.
    if (currentOwner !== undefined) return;
    this.removePendingTab(active.tab);
    this.bindLive(sessionId, active.tab);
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
   */
  syncTabs(currentTabs: readonly TabSnapshot<TTab, TColumn>[], opened?: readonly TTab[]): void {
    const alive = new Set(currentTabs.map((t) => t.tab));
    for (const tab of [...this.closingTabs]) {
      if (!alive.has(tab)) this.closingTabs.delete(tab);
    }
    this.pruneDeadPending(currentTabs);

    // Detect live tabs whose `Tab` object disappeared (e.g. moved to another editor group).
    for (const [sessionId, tab] of [...this.liveTabs]) {
      if (!alive.has(tab)) {
        this.liveTabs.delete(sessionId);
        this.tabToLive.delete(tab);
        this.unmatchedLive.set(sessionId, undefined);
      }
    }

    // Bind any newly opened unbound tabs to waiting live sessions.
    if (this.unmatchedLive.size > 0) {
      const openedSet = opened ? new Set(opened) : undefined;
      const candidates = currentTabs.filter(
        (t) =>
          !this.tabToLive.has(t.tab) &&
          !this.tabToPending.has(t.tab) &&
          !this.closingTabs.has(t.tab) &&
          (!openedSet || openedSet.has(t.tab)),
      );
      if (this.unmatchedLive.size === 1) {
        const entry = this.unmatchedLive.entries().next().value;
        if (entry) {
          const [sessionId, preferredColumn] = entry;
          const match = pickBestTab(candidates, preferredColumn, true);
          if (match) this.bindLive(sessionId, match.tab);
        }
      } else {
        for (const [sessionId, preferredColumn] of [...this.unmatchedLive]) {
          if (preferredColumn === undefined) continue;
          const inCol = candidates.filter(
            (t) => t.viewColumn === preferredColumn && !this.tabToLive.has(t.tab),
          );
          if (inCol.length === 1 && inCol[0]) this.bindLive(sessionId, inCol[0].tab);
        }
      }
    }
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
  const inColumn =
    viewColumn === undefined ? candidates : candidates.filter((t) => t.viewColumn === viewColumn);
  const pool = inColumn.length > 0 ? inColumn : candidates;
  if (preferActive) {
    const active = pool.find((t) => t.isActive);
    if (active) return active;
  }
  return pool[0];
}
