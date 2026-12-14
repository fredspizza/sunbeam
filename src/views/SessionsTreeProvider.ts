import * as vscode from 'vscode';
import { type ChangeKey, type SessionStore } from '../model/SessionStore';
import { delegateOf, type SessionLive, type SessionNode } from '../model/types';
import {
  delegateContextValue,
  delegatesNodeDescription,
  delegatesUnder,
  delegateTurnLabel,
  nestedDelegate,
} from './delegatePresentation';
import {
  subagentFinished,
  subagentRow,
  harnessName,
  sessionContextValue,
  sessionDescription,
  sessionTitle,
  sessionTooltipLines,
  statusIconFile,
  statusOf,
  type StatusPresentation,
} from './sessionPresentation';
import { orderSessions } from './sessionOrder';
import {
  isTemporary,
  temporaryContextValue,
  temporaryDescription,
  temporaryGroupLabel,
  temporarySessions,
  temporaryStatus,
  temporaryTooltipLines,
} from './temporaryPresentation';
import {
  containingFolder,
  defaultViewState,
  groupOf,
  groupSessions,
  matchesFilter,
  type SessionGroup,
  type SessionsViewState,
} from './sessionFilters';

/**
 * Tree elements. Below the group level `sessionId` names the node the row belongs to: a top-level session or,
 * under Subagents (#103), a subagent.
 */
export type SessionsElement =
  | { type: 'group'; key: string }
  | { type: 'session'; sessionId: string }
  /** The Subagents node (#103): the node's direct children. */
  | { type: 'subagents'; sessionId: string }
  /** The Delegates node (#29): sessions this one started on other harnesses; `sessionId` is the caller's. */
  | { type: 'delegates'; sessionId: string }
  /** A subagent row; `sessionId` is the subagent's own id. */
  | { type: 'subagent'; sessionId: string };

/** Keys whose change can reorder, add, hide or restyle top-level rows. */
const ROOT_KEYS: ReadonlySet<ChangeKey> = new Set([
  'state',
  'record',
  'connection',
  'subagents',
  'pending',
]);

export const INTERNAL_CLICK = 'sunbeam.internal.click';
/** The key of the Temporary group (#134), shown last whatever the grouping. */
export const TEMPORARY_GROUP = 'temporary';
export const COPY_SESSION_ID = 'sunbeam.copySessionId';

/**
 * Top-level sessions with their Subagents and Delegates nodes (overview §6.1, #103, #29; settings are in Session
 * Info, #203). Reads only from `SessionStore`. Elements are
 * cached so their identity is stable (needed for `reveal` and targeted refreshes); `TreeItem.id`s are stable
 * so expansion state survives refreshes.
 */
export class SessionsTreeProvider
  implements vscode.TreeDataProvider<SessionsElement>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    SessionsElement | SessionsElement[] | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly elements = new Map<string, SessionsElement>();
  private readonly disposables: { dispose(): void }[] = [this.changeEmitter];
  private showArchived = false;
  private viewState: SessionsViewState = defaultViewState();
  private rootDirty = false;
  private readonly dirtySessions = new Set<string>();
  private lastRootIds = '';
  /** The manual order (#98): session ids. */
  private order: readonly string[] = [];
  /** Finished subagents the user removed from the panel (#106); in memory only, like the subagents. */
  private readonly removed = new Set<string>();

  constructor(
    private readonly store: SessionStore,
    private readonly harnessDisplayName: (harnessId: string) => string | undefined,
    private readonly locale: string | undefined,
    /** Extension root, for the colored status icons; without it the status shows as a `ThemeIcon`. */
    private readonly extensionUri?: vscode.Uri,
  ) {
    this.disposables.push(
      store.onDidChangeSession((c) => {
        if (c.keys.some((k) => ROOT_KEYS.has(k))) this.rootDirty = true;
        else this.dirtySessions.add(c.sessionId);
      }),
      // Fired once after each debounced batch of session changes (and when sessions are removed).
      store.onDidChangeTree(() => {
        this.flush();
      }),
    );
  }

  private flush(): void {
    const reappeared = this.restoreActiveSubagents();
    const rootIds = this.rootSignature();
    if (this.rootDirty || rootIds !== this.lastRootIds) {
      this.changeEmitter.fire(undefined);
    } else {
      // One event per batch: rows no longer move while sessions run (#98), so busy sessions only update in place.
      const changed = [...this.dirtySessions]
        .filter((id) => this.store.get(id))
        .map((id) => this.nodeElement(id));
      changed.push(...reappeared);
      if (changed.length) this.changeEmitter.fire(changed);
    }
    this.lastRootIds = rootIds;
    this.rootDirty = false;
    this.dirtySessions.clear();
  }

  /**
   * A removed subagent that runs again (#106) reappears; one that left the store is forgotten. Returns the rows
   * to refresh: the parents of reappearing subagents (their Subagents node may need to come back).
   */
  private restoreActiveSubagents(): SessionsElement[] {
    const parents = new Set<string>();
    for (const id of this.removed) {
      const node = this.store.get(id);
      if (node?.kind !== 'subagent') this.removed.delete(id);
      else if (!subagentFinished(this.store, id)) {
        this.removed.delete(id);
        parents.add(node.parentId);
      }
    }
    return [...parents].filter((id) => this.store.get(id)).map((id) => this.nodeElement(id));
  }

  /**
   * Hides a finished subagent and its nested subagents from the panel (#106). The subagent stays in the store, so
   * its chat transcript still opens. Returns false when it is not a finished subagent.
   */
  removeSubagent(id: string): boolean {
    const node = this.store.get(id);
    if (node?.kind !== 'subagent' || !subagentFinished(this.store, id)) return false;
    this.removed.add(id);
    this.changeEmitter.fire(
      this.store.get(node.parentId) ? [this.nodeElement(node.parentId)] : undefined,
    );
    return true;
  }

  /** Whether the node is shown in the panel: not a removed subagent nor nested under one (#106). */
  isShown(id: string): boolean {
    for (let node = this.store.get(id); node;) {
      if (this.removed.has(node.id)) return false;
      node = node.kind === 'subagent' ? this.store.get(node.parentId) : undefined;
    }
    return true;
  }

  /** The subagents shown under a node: its children without the removed ones (#106). */
  private shownChildren(id: string) {
    return this.store.children(id).filter((c) => !this.removed.has(c.id));
  }

  /** Order, visibility and grouping of rows: a change needs a root refresh. */
  private rootSignature(): string {
    const sessions = this.visibleSessions();
    const temporary = `${TEMPORARY_GROUP}:${this.temporary()
      .map((s) => s.id)
      .join(',')}`;
    if (this.viewState.groupBy === 'none')
      return [...sessions.map((s) => s.id), temporary].join('\n');
    return [
      ...this.groups(sessions).map((g) => `${g.key}:${g.sessions.map((s) => s.id).join(',')}`),
      temporary,
    ].join('\n');
  }

  /** The temporary sessions (#134), newest first; never filtered, archived or grouped. */
  private temporary(): SessionLive[] {
    return temporarySessions(this.store);
  }

  /** The Temporary group, when there are temporary sessions. */
  private temporaryGroup(): SessionsElement[] {
    return this.temporary().length ? [this.groupElement(TEMPORARY_GROUP)] : [];
  }

  setViewState(state: SessionsViewState): void {
    this.viewState = state;
    this.refresh();
  }

  get state(): SessionsViewState {
    return this.viewState;
  }

  setShowArchived(show: boolean): void {
    this.showArchived = show;
    this.refresh();
  }

  get archivedVisible(): boolean {
    return this.showArchived;
  }

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }

  /** The manual order (#98). */
  setOrder(order: readonly string[]): void {
    this.order = order;
    this.refresh();
  }

  private element(key: string, make: () => SessionsElement): SessionsElement {
    let e = this.elements.get(key);
    if (!e) {
      e = make();
      this.elements.set(key, e);
    }
    return e;
  }

  groupElement(key: string): SessionsElement {
    return this.element(`g:${key}`, () => ({ type: 'group', key }));
  }

  sessionElement(sessionId: string): SessionsElement {
    return this.element(`s:${sessionId}`, () => ({ type: 'session', sessionId }));
  }

  /** The row of a session or subagent. */
  nodeElement(id: string): SessionsElement {
    return this.store.get(id)?.kind === 'subagent'
      ? this.subagentElement(id)
      : this.sessionElement(id);
  }

  subagentElement(id: string): SessionsElement {
    return this.element(`a:${id}`, () => ({ type: 'subagent', sessionId: id }));
  }

  subagentsElement(id: string): SessionsElement {
    return this.element(`n:${id}`, () => ({ type: 'subagents', sessionId: id }));
  }

  delegatesElement(id: string): SessionsElement {
    return this.element(`d:${id}`, () => ({ type: 'delegates', sessionId: id }));
  }

  /** Top-level sessions after the archived toggle and the filter, in the manual order (#98). */
  visibleSessions(): SessionLive[] {
    const all = this.store
      .topLevel()
      // Delegates (#29) show under their caller while its row is shown.
      .filter((s) => this.rowShown(s) && !this.nested(s));
    return orderSessions(all, this.order);
  }

  /** Not temporary, and passes the archived toggle and the filter. */
  private rowShown(s: SessionLive): boolean {
    return (
      !isTemporary(s) &&
      (this.showArchived || !s.record.archived) &&
      matchesFilter(this.store, s, this.viewState.filter)
    );
  }

  /** A delegate in its caller's Delegates node (#29): the caller's row is shown. */
  private nested(s: SessionLive): boolean {
    return nestedDelegate(this.store, s, (caller) => this.rowShown(caller));
  }

  private groupContext() {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({
      name: f.name,
      path: f.uri.fsPath,
    }));
    return {
      folderOf: (p: string) => containingFolder(folders, p),
      harnessName: (id: string) => this.harnessDisplayName(id) ?? id,
    };
  }

  private groups(sessions: SessionLive[]): SessionGroup[] {
    const groupBy = this.viewState.groupBy;
    if (groupBy === 'none') return [];
    return groupSessions(this.store, sessions, groupBy, this.groupContext());
  }

  /** The key of the group the session is shown in; undefined without grouping. */
  groupKeyOf(session: SessionLive): string | undefined {
    if (isTemporary(session)) return TEMPORARY_GROUP;
    const groupBy = this.viewState.groupBy;
    if (groupBy === 'none') return undefined;
    return groupOf(this.store, session, groupBy, this.groupContext()).key;
  }

  private harness(session: SessionLive): string {
    return harnessName(session, this.harnessDisplayName(session.record.harnessId));
  }

  getChildren(element?: SessionsElement): SessionsElement[] {
    if (!element) {
      const sessions = this.visibleSessions();
      this.lastRootIds = this.rootSignature();
      if (this.viewState.groupBy === 'none')
        return [...sessions.map((s) => this.sessionElement(s.id)), ...this.temporaryGroup()];
      return [
        ...this.groups(sessions).map((g) => this.groupElement(g.key)),
        ...this.temporaryGroup(),
      ];
    }
    if (element.type === 'group' && element.key === TEMPORARY_GROUP)
      return this.temporary().map((s) => this.sessionElement(s.id));
    if (element.type === 'group') {
      const group = this.groups(this.visibleSessions()).find((g) => g.key === element.key);
      return (group?.sessions ?? []).map((s) => this.sessionElement(s.id));
    }
    const node = this.store.get(element.sessionId);
    if (!node) return [];
    switch (element.type) {
      case 'session':
      case 'subagent':
        // Temporary sessions (#134) are single rows.
        if (node.kind === 'session' && isTemporary(node)) return [];
        return [
          ...(this.shownChildren(node.id).length ? [this.subagentsElement(node.id)] : []),
          ...(node.kind === 'session' && delegatesUnder(this.store, node.id).length
            ? [this.delegatesElement(node.id)]
            : []),
        ];
      case 'subagents':
        return this.shownChildren(node.id).map((c) => this.subagentElement(c.id));
      case 'delegates':
        return delegatesUnder(this.store, node.id).map((d) => this.sessionElement(d.id));
    }
  }

  getParent(element: SessionsElement): SessionsElement | undefined {
    if (element.type === 'group') return undefined;
    if (element.type === 'session') {
      const session = this.store.getSession(element.sessionId);
      const callerId = session && delegateOf(session.record)?.callerId;
      if (session && callerId && this.nested(session)) return this.delegatesElement(callerId);
      const key = session ? this.groupKeyOf(session) : undefined;
      return key ? this.groupElement(key) : undefined;
    }
    if (element.type === 'subagent') {
      const node = this.store.get(element.sessionId);
      return node?.kind === 'subagent' ? this.subagentsElement(node.parentId) : undefined;
    }
    return this.nodeElement(element.sessionId);
  }

  getTreeItem(element: SessionsElement): vscode.TreeItem {
    if (element.type === 'group') return this.groupItem(element.key);
    const node = this.store.get(element.sessionId);
    if (!node) return new vscode.TreeItem('(removed)');
    switch (element.type) {
      case 'session':
        if (node.kind !== 'session') return new vscode.TreeItem('(removed)');
        return isTemporary(node) ? this.temporaryItem(node) : this.sessionItem(node);
      case 'subagent':
        return this.subagentItem(node);
      case 'subagents':
        return this.subagentsItem(node);
      case 'delegates':
        return this.delegatesItem(node);
    }
  }

  private subagentsItem(node: SessionNode): vscode.TreeItem {
    const item = new vscode.TreeItem('Subagents', vscode.TreeItemCollapsibleState.Expanded);
    const count = this.shownChildren(node.id).length;
    item.id = `subagents:${node.id}`;
    item.description = String(count);
    item.tooltip = `${count} subagent${count === 1 ? '' : 's'}`;
    item.iconPath = new vscode.ThemeIcon('type-hierarchy-sub');
    item.contextValue = 'sunbeam.subagents';
    return item;
  }

  private delegatesItem(node: SessionNode): vscode.TreeItem {
    const item = new vscode.TreeItem('Delegates', vscode.TreeItemCollapsibleState.Expanded);
    const delegates = delegatesUnder(this.store, node.id);
    item.id = `delegates:${node.id}`;
    item.description = delegatesNodeDescription(delegates);
    item.tooltip = `${delegates.length} delegate session${delegates.length === 1 ? '' : 's'}: tasks this session handed to other agents`;
    item.iconPath = new vscode.ThemeIcon('git-pull-request-go-to-changes');
    item.contextValue = 'sunbeam.delegates';
    return item;
  }

  /** Mirrors a session row (#103); a click opens its chat and points the Info Panel at it. */
  private subagentItem(node: SessionNode): vscode.TreeItem {
    if (node.kind !== 'subagent') return new vscode.TreeItem('(removed)');
    const row = subagentRow(this.store, node);
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `subagent:${node.id}`;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.iconPath = this.statusIcon(row.status);
    item.contextValue = row.contextValue;
    item.accessibilityInformation = { label: `${row.label}, subagent, ${row.status.label}` };
    item.command = { command: INTERNAL_CLICK, title: 'Select', arguments: [node.id] };
    return item;
  }

  /** The Temporary group (#134): collapsed until the user opens it; counts the running ones. */
  private temporaryGroupItem(): vscode.TreeItem {
    const sessions = this.temporary();
    const item = new vscode.TreeItem(
      temporaryGroupLabel(sessions),
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    item.id = `group:${TEMPORARY_GROUP}`;
    item.description = String(sessions.length);
    item.tooltip = `Temporary sessions: prompts run for another session (${sessions.length})`;
    item.contextValue = 'sunbeam.group temporary';
    item.iconPath = new vscode.ThemeIcon('history');
    return item;
  }

  /** A temporary session's row (#134). */
  private temporaryItem(session: SessionLive): vscode.TreeItem {
    const title = sessionTitle(session);
    const harness = this.harness(session);
    const status = temporaryStatus(this.store, session);
    const running = session.record.temporary?.state === 'running';
    const item = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.None);
    item.id = `session:${session.id}`;
    item.description = temporaryDescription(this.store, session, new Date(), this.locale);
    item.iconPath = this.statusIcon(status);
    item.contextValue = temporaryContextValue(running);
    const tooltip = new vscode.MarkdownString(undefined, true);
    for (const [label, value] of temporaryTooltipLines(this.store, session, harness, this.locale)) {
      tooltip.appendMarkdown(`**${label}:** `);
      tooltip.appendText(value);
      tooltip.appendMarkdown('  \n');
    }
    item.tooltip = tooltip;
    item.accessibilityInformation = { label: `${title}, temporary session, ${status.label}` };
    item.command = { command: INTERNAL_CLICK, title: 'Select', arguments: [session.id] };
    return item;
  }

  private groupItem(key: string): vscode.TreeItem {
    if (key === TEMPORARY_GROUP) return this.temporaryGroupItem();
    const group = this.groups(this.visibleSessions()).find((g) => g.key === key);
    const item = new vscode.TreeItem(
      group?.label ?? '(empty)',
      vscode.TreeItemCollapsibleState.Expanded,
    );
    const count = group?.sessions.length ?? 0;
    item.id = `group:${key}`;
    item.description = String(count);
    item.tooltip = `${group?.label ?? ''}: ${count} session${count === 1 ? '' : 's'}`;
    item.contextValue =
      key.startsWith('custom:') && key !== 'custom:' ? 'sunbeam.group custom' : 'sunbeam.group';
    item.iconPath = new vscode.ThemeIcon(
      key.startsWith('harness:') ? 'hubot' : key.startsWith('state:') ? 'pulse' : 'folder',
    );
    return item;
  }

  private sessionItem(session: SessionLive): vscode.TreeItem {
    const title = sessionTitle(session);
    const harness = this.harness(session);
    const status = statusOf(this.store, session);
    const item = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `session:${session.id}`;
    const delegate = delegateOf(session.record);
    item.description = sessionDescription(session, harness);
    if (delegate) item.description += ` · ${delegateTurnLabel(session)}`;
    item.iconPath = this.statusIcon(status);
    item.contextValue = delegate
      ? delegateContextValue(session)
      : sessionContextValue(this.store, session);
    const tooltip = new vscode.MarkdownString(undefined, true);
    for (const [label, value] of sessionTooltipLines(this.store, session, harness, this.locale)) {
      tooltip.appendMarkdown(`**${label}:** `);
      tooltip.appendText(value);
      tooltip.appendMarkdown('  \n');
    }
    item.tooltip = tooltip;
    item.accessibilityInformation = {
      label: `${title}, ${delegate ? 'delegate session, ' : ''}${status.label}, ${harness}`,
    };
    item.command = { command: INTERNAL_CLICK, title: 'Select', arguments: [session.id] };
    return item;
  }

  private statusIcon(status: StatusPresentation): vscode.IconPath {
    if (!this.extensionUri) {
      return new vscode.ThemeIcon(status.icon, new vscode.ThemeColor(status.color));
    }
    const files = statusIconFile(status);
    return {
      light: vscode.Uri.joinPath(this.extensionUri, files.light),
      dark: vscode.Uri.joinPath(this.extensionUri, files.dark),
    };
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
