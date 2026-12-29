/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { importSessions } from './ImportSessions';
import { type ChatPanels } from '../chat/ChatPanels';
import { nodeTitle } from '../chat/chatPresentation';
import {
  MIN_QUERY_LENGTH,
  searchSessions,
  targetOf,
  type SearchHit,
} from '../model/transcriptSearch';
import { searchEmptyItem, searchPickItems } from './sessionSearch';
import { type WorktreeService } from '../git/WorktreeService';
import { type HarnessRegistry, showLaunchError } from '../harness/HarnessRegistry';
import { recordRemoteControl, storedRemoteControl } from '../harness/startOptions';
import { type McpSelection } from '../mcp/mcpServers';
import { type HarnessProbes } from '../model/harnessProbe';
import { type KeyValueStore } from '../model/persistence';
import {
  getConfig,
  getOtherConfig,
  LEGACY_MODE_OPTION_ID,
  recordStartConfig,
  recordStartMcpServers,
  type ConfigView,
} from '../model/config';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { turnActive } from '../model/stateDeriver';
import { delegateOf, type SessionLive, temporaryOf, userDriven } from '../model/types';
import { errorMessage } from '../util/logger';
import { ClickRouter } from './ClickRouter';
import { inheritedOrigin } from '../model/replaceSession';
import {
  type FormPrefill,
  type NewSessionPlan,
  RECENT_HARNESSES_KEY,
} from './newSession/formModel';
import { NewSessionForms, type NewSessionFormsDeps } from './newSession/NewSessionForms';
import { pushRecent } from './newSessionPresentation';
import {
  customGroups,
  filterDescription,
  GROUP_BY_VALUES,
  isFilterActive,
  parseViewState,
  STATE_FILTER_LABELS,
  STATE_FILTER_VALUES,
  VIEW_STATE_KEY,
  type SessionsViewState,
} from './sessionFilters';
import {
  moveSessions,
  orderSessions,
  parseOrder,
  replaceInOrder,
  SESSION_ORDER_KEY,
} from './sessionOrder';
import { WorktreeCleanup, type CleanupResult } from './WorktreeCleanup';
import { type Prompter } from './Prompter';
import { type SelectionService } from './SelectionService';
import { configPickItems, harnessName, sessionTitle, type PickItem } from './sessionPresentation';
import { CHANGE_SETTING, type InfoElement } from './InfoTreeProvider';
import {
  COPY_SESSION_ID,
  INTERNAL_CLICK,
  SessionsTreeProvider,
  type SessionsElement,
  TEMPORARY_GROUP,
} from './SessionsTreeProvider';

const SESSIONS_VIEW_ID = 'sunbeam.sessions';
const SHOW_ARCHIVED_KEY = 'sunbeam.showArchived';
const GROUP_BY_CONTEXT = 'sunbeam.groupBy';
const FILTERED_CONTEXT = 'sunbeam.filtered';
const NEEDS_ATTENTION_CONTEXT = 'sunbeam.filter.needsAttention';
const NEW_GROUP = '$new';
const NO_GROUP = '$none';
/** Drag and drop of sessions inside the Sessions view (#98). */
const SESSIONS_MIME = 'application/vnd.sunbeam.sessions';

export interface SessionsPanelDeps {
  store: SessionStore;
  sessions: SessionService;
  registry: HarnessRegistry;
  chat: ChatPanels;
  selection: SelectionService;
  prompter: () => Prompter;
  log: vscode.LogOutputChannel;
  worktrees: WorktreeService;
  /** Group-by and filter (persisted per workspace). */
  workspaceState: KeyValueStore;
  /** Recently used harnesses (persisted globally). */
  globalState: KeyValueStore;
  /** #212: what each harness offers (the New Session form's settings). */
  harnessProbes: HarnessProbes;
  /** #159: the MCP servers New Session's MCP section chooses from. */
  mcpServers?: NewSessionFormsDeps['mcpServers'];
  /** For the New Session form's webview (#32). */
  extensionUri: vscode.Uri;
  /** Integration tests: the New Session form reports what it renders. */
  testMode?: boolean | undefined;
  /** Temporary sessions (#134): Cancel and Delete on their rows. */
  temporary?: { cancel(id: string): Promise<void>; delete(id: string): Promise<void> } | undefined;
  /** Delegates (#29): Cancel Turn also stops a turn waiting for its delegate to reconnect. */
  delegates?: { cancel(id: string): Promise<void> } | undefined;
}

/** #159: a session's MCP selection as New Session shows it (null: Default). */
function mcpPrefill(selection: McpSelection): string[] | null {
  return selection === 'default' ? null : [...selection];
}

/**
 * #212: a session's settings as config id → value: what it was started with (persisted, so a session restored
 * disconnected after a reload still has them), overlaid with the live select and boolean values and legacy mode.
 */
function currentSettings(session: SessionLive): { configId: string; value: string | boolean }[] {
  const values = new Map<string, string | boolean>();
  for (const o of recordStartConfig(session.record) ?? []) values.set(o.configId, o.value);
  for (const o of session.configOptions)
    if (
      (o.type === 'select' && typeof o.currentValue === 'string') ||
      (o.type === 'boolean' && typeof o.currentValue === 'boolean')
    )
      values.set(o.id, o.currentValue);
  if (session.modes) values.set(LEGACY_MODE_OPTION_ID, session.modes.current);
  return [...values].map(([configId, value]) => ({ configId, value }));
}

/** A command argument: a tree element (menus), a session id (internal calls) or nothing (palette, keys). */
/** A Sessions row, a Session Info row (Settings and Environment rows, #203), a node id, or nothing. */
type SessionArg = SessionsElement | InfoElement | string | undefined;

/** The primary-side-bar Sessions Panel (phase 3): tree view, selection, click routing and commands. */
export class SessionsPanel implements vscode.Disposable {
  readonly provider: SessionsTreeProvider;
  readonly treeView: vscode.TreeView<SessionsElement>;
  private readonly clicks: ClickRouter;
  /** Drag and drop reorders sessions (#98); a test seam too. */
  readonly dragAndDrop: vscode.TreeDragAndDropController<SessionsElement>;
  private readonly disposables: { dispose(): void }[] = [];
  readonly cleanup: WorktreeCleanup;
  /** The New Session form (#32). */
  readonly newSessionForms: NewSessionForms;

  constructor(private readonly deps: SessionsPanelDeps) {
    const { store, registry, selection, chat } = deps;
    this.newSessionForms = new NewSessionForms({
      extensionUri: deps.extensionUri,
      registry,
      store,
      worktrees: deps.worktrees,
      memory: deps.globalState,
      probes: deps.harnessProbes,
      prompter: deps.prompter,
      log: deps.log,
      testMode: deps.testMode,
      mcpServers: deps.mcpServers,
    });
    this.disposables.push(this.newSessionForms);
    this.provider = new SessionsTreeProvider(
      store,
      (id) => registry.get(id)?.displayName,
      vscode.env.language,
      deps.extensionUri,
    );
    this.dragAndDrop = {
      dragMimeTypes: [SESSIONS_MIME],
      dropMimeTypes: [SESSIONS_MIME],
      handleDrag: (source, data) => {
        const ids = source.flatMap((e) => (e.type === 'session' ? [e.sessionId] : []));
        if (ids.length) data.set(SESSIONS_MIME, new vscode.DataTransferItem(ids));
      },
      handleDrop: async (target, data) => {
        const value: unknown = data.get(SESSIONS_MIME)?.value;
        const ids = Array.isArray(value)
          ? value.filter((v): v is string => typeof v === 'string')
          : [];
        if (ids.length) await this.dropSessions(ids, target);
      },
    };
    this.treeView = vscode.window.createTreeView(SESSIONS_VIEW_ID, {
      treeDataProvider: this.provider,
      showCollapseAll: true,
      canSelectMany: false,
      dragAndDropController: this.dragAndDrop,
    });
    this.clicks = new ClickRouter(() =>
      vscode.workspace.getConfiguration('sunbeam').get<number>('doubleClickMs', 400),
    );
    this.disposables.push(
      this.provider,
      this.treeView,
      // #152: a session replaced on reconnect keeps its place and its selection.
      deps.sessions.onDidReplaceSession(({ oldId, newId }) => {
        const order = parseOrder(this.deps.workspaceState.get(SESSION_ORDER_KEY));
        if (order.includes(oldId)) {
          const next = replaceInOrder(order, oldId, newId);
          void this.deps.workspaceState.update(SESSION_ORDER_KEY, next);
          this.provider.setOrder(next);
        }
        if (selection.sessionId === oldId) void this.select(newId);
      }),
      this.treeView.onDidChangeSelection((e) => {
        const element = e.selection[0];
        // The tree reports an empty selection late when the selected row disappears (a removed session),
        // possibly after another session was selected programmatically: keep a selection that still exists.
        const current = selection.sessionId;
        if (!element && current && this.deps.store.get(current)) return;
        // A group row is not a session: keep the Info Panel on the current session.
        if (element?.type === 'group') return;
        // Rows under a subagent (#103) point the Info Panel at that subagent.
        if (element) this.focus(element.sessionId);
        else selection.set(undefined);
        // Selecting a session or subagent reveals its chat tab if one exists; it never opens a new one.
        if (element?.type === 'session' || element?.type === 'subagent')
          chat.reveal(element.sessionId, true);
      }),
    );
    void vscode.commands.executeCommand('setContext', SHOW_ARCHIVED_KEY, false);
    this.cleanup = new WorktreeCleanup({
      store,
      sessions: deps.sessions,
      worktrees: deps.worktrees,
      prompter: deps.prompter,
      log: deps.log,
    });
    this.restoreViewState();
    this.registerCommands();
  }

  /**
   * Reads group-by, filter and the manual order from workspaceState (on activation; tests call it to simulate a
   * reload).
   */
  restoreViewState(): void {
    this.applyViewState(parseViewState(this.deps.workspaceState.get(VIEW_STATE_KEY)), false);
    this.provider.setOrder(parseOrder(this.deps.workspaceState.get(SESSION_ORDER_KEY)));
  }

  /**
   * Drops sessions on a row (#98): they move next to the target session (after it when dragged down, before it
   * when dragged up), or to the end on empty space or a group header. Grouped by custom group, a drop in another
   * group moves them into it; in other groupings a drop across groups is ignored.
   */
  private async dropSessions(ids: string[], target: SessionsElement | undefined): Promise<void> {
    const { store, sessions } = this.deps;
    // Rows inside a session (Config, Subagents, #103) count as the session.
    const targetRoot =
      target && target.type !== 'group' ? store.rootOf(target.sessionId) : undefined;
    // A delegate's row (#29) counts as its caller's.
    const targetCaller = targetRoot && delegateOf(targetRoot.record)?.callerId;
    const targetSession = (targetCaller && store.getSession(targetCaller)) || targetRoot;
    const targetGroup =
      target?.type === 'group'
        ? target.key
        : targetSession
          ? this.provider.groupKeyOf(targetSession)
          : undefined;
    // Temporary sessions (#134) keep their own group and order: they are neither moved nor drop targets.
    if (targetGroup === TEMPORARY_GROUP) return;
    let moving = ids.filter((id) => {
      const session = store.getSession(id);
      // Delegates (#29) stay under their caller.
      return session !== undefined && !session.record.temporary && !session.record.delegate;
    });
    if (targetGroup !== undefined) {
      if (this.provider.state.groupBy === 'custom') {
        const name = targetGroup.slice('custom:'.length) || undefined;
        for (const id of moving) {
          const session = store.getSession(id);
          if (session && (session.record.group ?? undefined) !== name)
            await this.run('Moving the session', () => {
              sessions.setGroup(id, name);
              return Promise.resolve();
            });
        }
      } else {
        moving = moving.filter((id) => {
          const session = store.getSession(id);
          return session !== undefined && this.provider.groupKeyOf(session) === targetGroup;
        });
      }
    }
    if (!moving.length) return;
    const current = orderSessions(
      store.topLevel(),
      parseOrder(this.deps.workspaceState.get(SESSION_ORDER_KEY)),
    ).map((s) => s.id);
    const order = moveSessions(current, moving, targetSession?.id);
    await this.deps.workspaceState.update(SESSION_ORDER_KEY, order);
    this.provider.setOrder(order);
  }

  private applyViewState(state: SessionsViewState, persist = true): void {
    this.provider.setViewState(state);
    const description = filterDescription(
      state.filter,
      (id) => this.deps.registry.get(id)?.displayName ?? id,
    );
    this.treeView.description = description ?? '';
    void vscode.commands.executeCommand('setContext', GROUP_BY_CONTEXT, state.groupBy);
    void vscode.commands.executeCommand(
      'setContext',
      FILTERED_CONTEXT,
      isFilterActive(state.filter),
    );
    void vscode.commands.executeCommand(
      'setContext',
      NEEDS_ATTENTION_CONTEXT,
      state.filter.needsAttention,
    );
    if (persist) void this.deps.workspaceState.update(VIEW_STATE_KEY, state);
  }

  private updateViewState(patch: (s: SessionsViewState) => SessionsViewState): void {
    const current = this.provider.state;
    this.applyViewState(patch({ groupBy: current.groupBy, filter: { ...current.filter } }));
  }

  /** The path from the top-level session down to `id` (a session or subagent); empty when unknown. */
  private pathTo(id: string): string[] {
    const path: string[] = [];
    for (let node = this.deps.store.get(id); node && path.length < 1000;) {
      path.unshift(node.id);
      node = node.kind === 'subagent' ? this.deps.store.get(node.parentId) : undefined;
    }
    return path;
  }

  /** Points the Info Panel at a session (resetting any drill-in) or a subagent (drilled in, #103). */
  private focus(id: string): void {
    const path = this.pathTo(id);
    if (path.length) this.deps.selection.focus(path);
  }

  /**
   * Selects a session or subagent (#103) in the tree. The selection model is set first, so the Info Panel follows
   * even if the tree has not caught up yet (a session that was just created); the reveal is retried briefly and
   * never fails the caller.
   */
  async select(sessionId: string): Promise<void> {
    this.deps.store.flush();
    if (this.deps.store.get(sessionId)?.kind === 'subagent') this.focus(sessionId);
    else this.deps.selection.set(sessionId);
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await this.treeView.reveal(this.provider.nodeElement(sessionId), { select: true });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    this.deps.log.debug(`Could not reveal session ${sessionId} in the Sessions view`);
  }

  private sessionId(arg: SessionArg): string | undefined {
    if (typeof arg === 'string') return arg;
    if (arg && 'nodeId' in arg) return arg.nodeId;
    if (arg) return arg.type === 'group' ? undefined : arg.sessionId;
    const selected = this.treeView.selection[0];
    return (
      this.deps.selection.sessionId ??
      (selected?.type === 'group' ? undefined : selected?.sessionId)
    );
  }

  /**
   * A session or subagent (#103): the row's node (Session Info rows resolve to their node); without an
   * argument (palette, Enter) the node the Info Panel shows, i.e. the selected row's.
   */
  private nodeId(arg: SessionArg): string | undefined {
    const id = arg === undefined ? this.deps.selection.focusedId : this.sessionId(arg);
    if (id && this.deps.store.get(id)) return id;
    void vscode.window.showInformationMessage('Select a session first.');
    return undefined;
  }

  /**
   * The session for Rename and Archive, which only apply to the user's own sessions (#139). Their menus hide them on
   * temporary rows, but the palette or a keybinding falls back to the selection, which can be one; that is refused
   * with a message, so the session changes only through `TemporarySessions`. (Close and Delete route to the
   * temporary row's Cancel and Delete instead.)
   */
  private userSession(arg: SessionArg, verb: 'renamed' | 'archived'): SessionLive | undefined {
    const session = this.session(arg);
    if (session && temporaryOf(session.record)) {
      void vscode.window.showInformationMessage(
        `Temporary sessions can't be ${verb}. Use Delete on its row in the Temporary group to remove it.`,
      );
      return undefined;
    }
    return session;
  }

  private session(arg: SessionArg): SessionLive | undefined {
    const id = this.sessionId(arg);
    const session = id ? this.deps.store.getSession(id) : undefined;
    if (!session) void vscode.window.showInformationMessage('Select a session first.');
    return session;
  }

  /**
   * The folder a working-directory action targets: a Session Info directory row's own path (the working
   * directory or an additional directory, #203; a subagent's is inherited), else the session's working directory.
   */
  private directory(arg: SessionArg): string | undefined {
    if (typeof arg === 'object' && arg.type === 'directory') return arg.path;
    return this.session(arg)?.record.cwd;
  }

  /** Runs a session action, reporting failures as a toast and in the log. */
  private async run(what: string, action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (err) {
      this.deps.log.error(`${what} failed: ${errorMessage(err)}`);
      void vscode.window.showErrorMessage(`${what} failed: ${errorMessage(err)}`);
    }
  }

  private registerCommands(): void {
    const { sessions, chat } = this.deps;
    const register = (id: string, fn: (...args: never[]) => unknown) =>
      this.disposables.push(vscode.commands.registerCommand(id, fn));

    // A single click opens or reveals the chat and leaves the focus in the panel (#98); a double click focuses it.
    // A subagent row also points the Info Panel at the subagent again (after Back, the row stays selected; #103).
    register(INTERNAL_CLICK, (sessionId: string) => {
      if (this.deps.store.get(sessionId)?.kind === 'subagent') this.focus(sessionId);
      chat.open(sessionId, { preserveFocus: !this.clicks.click(sessionId) });
    });
    register('sunbeam.changeEffort', async (arg: SessionArg) => {
      const session = this.session(arg);
      const effort = session ? getConfig(session, 'thought_level') : undefined;
      if (session && effort) await this.changeSetting(session.id, effort.option.id);
    });
    register('sunbeam.openChat', (arg: SessionArg) => {
      const id = this.nodeId(arg);
      if (id) chat.open(id);
    });
    register('sunbeam.cancelSubagent', async (arg: SessionArg) => {
      const id = this.nodeId(arg);
      if (id) await this.run('Cancel', () => sessions.cancel(id));
    });
    // Hides a finished subagent from the panel (#106); its chat card still opens the transcript.
    register('sunbeam.removeSubagent', (arg: SessionArg) => {
      const id = this.nodeId(arg);
      if (!id || !this.provider.removeSubagent(id)) return;
      // An Info Panel drilled into the removed subtree pops back to the nearest visible ancestor.
      this.deps.selection.prune((n) => this.provider.isShown(n));
    });
    register('sunbeam.showInSessionInfo', async (arg: SessionArg) => {
      const id = this.nodeId(arg);
      if (!id) return;
      await this.select(id);
      await vscode.commands.executeCommand('workbench.view.extension.sunbeamInfo');
    });
    register(CHANGE_SETTING, (sessionId: string, optionId: string) =>
      this.changeSetting(sessionId, optionId),
    );
    register(COPY_SESSION_ID, async (arg: SessionArg) => {
      const id = this.nodeId(arg);
      if (!id) return;
      await vscode.env.clipboard.writeText(id);
      vscode.window.setStatusBarMessage('Copied', 2000);
    });
    register('sunbeam.renameSession', async (arg: SessionArg) => {
      const session = this.userSession(arg, 'renamed');
      if (!session) return;
      const value = await this.deps.prompter().input({
        title: 'Rename session',
        value: session.record.titleOverride ?? sessionTitle(session),
        prompt: 'Leave empty to use the title from the agent.',
      });
      if (value !== undefined) sessions.rename(session.id, value);
    });
    register('sunbeam.archiveSession', async (arg: SessionArg) => {
      const session = this.userSession(arg, 'archived');
      if (session) await this.archive(session);
    });
    register('sunbeam.newSessionFromSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) await this.newSessionFrom(session);
    });
    register('sunbeam.unarchiveSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) await this.run('Unarchive', () => sessions.setArchived(session.id, false));
    });
    register('sunbeam.moveToGroup', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) await this.moveToGroup(session);
    });
    register('sunbeam.cleanupWorktrees', (): Promise<CleanupResult | undefined> =>
      this.cleanup.run(),
    );
    register('sunbeam.archiveAllIdle', () => this.archiveAllIdle());
    register('sunbeam.closeAll', () => this.closeAll());
    for (const groupBy of GROUP_BY_VALUES) {
      register(`sunbeam.groupBy.${groupBy}`, () => {
        this.updateViewState((s) => ({ ...s, groupBy }));
      });
    }
    register('sunbeam.filter.state', () => this.filterByState());
    register('sunbeam.filter.harness', () => this.filterByHarness());
    register('sunbeam.filter.needsAttention', () => {
      this.updateViewState((s) => ({ ...s, filter: { ...s.filter, needsAttention: true } }));
    });
    register('sunbeam.filter.allSessions', () => {
      this.updateViewState((s) => ({ ...s, filter: { ...s.filter, needsAttention: false } }));
    });
    register('sunbeam.filter.text', async () => {
      const value = await this.deps.prompter().input({
        title: 'Filter Sessions',
        value: this.provider.state.filter.text,
        prompt: 'Matches title, working directory or branch. Leave empty to clear.',
      });
      if (value !== undefined)
        this.updateViewState((s) => ({ ...s, filter: { ...s.filter, text: value.trim() } }));
    });
    register('sunbeam.filter.clear', () => {
      this.updateViewState((s) => ({
        ...s,
        filter: { states: [], harnesses: [], needsAttention: false, text: '' },
      }));
    });
    register('sunbeam.reconnectSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      const outcome = await sessions.reconnect(session.id);
      const issue = this.deps.store.getSession(session.id)?.issue;
      if (outcome === 'failed' && issue?.kind === 'failed')
        void vscode.window.showErrorMessage(`Reconnect failed: ${issue.message}`);
      else if (outcome === 'missingFolder')
        void vscode.window.showWarningMessage(
          `The working directory ${session.record.cwd} no longer exists.`,
        );
      else if (outcome === 'cannotReconnect')
        void vscode.window.showWarningMessage(
          'This agent cannot resume or load sessions; the session stays read-only.',
        );
      return outcome;
    });
    register('sunbeam.reconnectAll', () => sessions.reconnectAll());
    register('sunbeam.searchSessions', () => this.searchSessions());
    register('sunbeam.importSessions', () =>
      importSessions({
        sessions,
        registry: this.deps.registry,
        prompter: this.deps.prompter,
        log: this.deps.log,
        folders: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      }),
    );
    register('sunbeam.cancelTurn', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      const { delegates } = this.deps;
      if (delegates && delegateOf(session.record))
        await this.run('Cancel', () => delegates.cancel(session.id));
      else await this.run('Cancel', () => sessions.cancel(session.id));
    });
    register('sunbeam.closeSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      const temp = temporaryOf(session.record);
      if (temp) {
        // #139: a keybinding on a temporary row: closing a running one is its Cancel; an ended one is closed.
        if (temp.state === 'running')
          await vscode.commands.executeCommand('sunbeam.temporary.cancel', session.id);
        return;
      }
      const active = session.state === 'running' || session.state === 'requires_action';
      if (
        active &&
        !(await this.deps
          .prompter()
          .confirm(
            `Close "${sessionTitle(session)}"?`,
            'The agent is still working. Closing stops the turn and the agent process.',
            'Close Session',
          ))
      ) {
        return;
      }
      await this.run('Close session', () => sessions.close(session.id));
    });
    register('sunbeam.deleteSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      // #139: a keybinding on a temporary row: its own Delete (Sunbeam forgets it; the agent was asked at the end).
      if (temporaryOf(session.record)) {
        await vscode.commands.executeCommand('sunbeam.temporary.delete', session.id);
        return;
      }
      const confirmed = await this.deps
        .prompter()
        .confirm(
          `Delete "${sessionTitle(session)}"?`,
          'The agent deletes this session from its history. This cannot be undone.',
          'Delete Session',
        );
      if (!confirmed) return;
      // Deleting forgets the record, and with it which worktree we created: the removal is offered first, and done
      // after the agent deleted the session (that needs the connection, which removing the worktree would close).
      await this.run('Delete session', () =>
        this.cleanup.deleteSession(session.id, () => sessions.delete(session.id)),
      );
    });
    // Temporary sessions (#134).
    register('sunbeam.temporary.revealOrigin', async (arg: SessionArg) => {
      const session = this.session(arg);
      const originId = session && temporaryOf(session.record)?.originId;
      if (!originId) return;
      if (!this.deps.store.getSession(originId)) {
        void vscode.window.showInformationMessage('The original session was removed.');
        return;
      }
      await this.select(originId);
      chat.open(originId);
    });
    register('sunbeam.temporary.cancel', async (arg: SessionArg) => {
      const session = this.session(arg);
      const temporary = this.deps.temporary;
      if (session && temporary) await this.run('Cancel', () => temporary.cancel(session.id));
    });
    register('sunbeam.temporary.delete', async (arg: SessionArg) => {
      const session = this.session(arg);
      const temporary = this.deps.temporary;
      if (!session || !temporary) return;
      const confirmed = await this.deps
        .prompter()
        .confirm(
          `Delete "${sessionTitle(session)}"?`,
          'Sunbeam forgets this temporary session and its chat. The card in the original chat stays.',
          'Delete',
        );
      if (confirmed) await this.run('Delete', () => temporary.delete(session.id));
    });
    register('sunbeam.revealWorkingDirectory', async (arg: SessionArg) => {
      const dir = this.directory(arg);
      if (dir) await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(dir));
    });
    register('sunbeam.openWorkingDirectoryInNewWindow', async (arg: SessionArg) => {
      const dir = this.directory(arg);
      if (dir) {
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), {
          forceNewWindow: true,
        });
      }
    });
    register('sunbeam.copyWorkingDirectory', async (arg: SessionArg) => {
      const dir = this.directory(arg);
      if (!dir) return;
      await vscode.env.clipboard.writeText(dir);
      vscode.window.setStatusBarMessage('Copied', 2000);
    });
    register('sunbeam.openSessionProtocolLog', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) await vscode.commands.executeCommand('sunbeam.showProtocolLog', session.id);
    });
    // An optional folder (#61: New Session… from an IDE action); menus pass tree items, which are ignored.
    register('sunbeam.newSession', (folder?: unknown) =>
      this.newSession(typeof folder === 'string' ? folder : undefined),
    );
    register('sunbeam.refreshSessions', () => {
      this.provider.refresh();
    });
    for (const [id, show] of [
      ['sunbeam.showArchived', true],
      ['sunbeam.hideArchived', false],
    ] as const) {
      register(id, async () => {
        this.provider.setShowArchived(show);
        await vscode.commands.executeCommand('setContext', SHOW_ARCHIVED_KEY, show);
      });
    }
  }

  /** The config option behind a row: a category option, a legacy mode, or an `other` option. */
  private configView(session: SessionLive, optionId: string): ConfigView | undefined {
    if (optionId === LEGACY_MODE_OPTION_ID) return getConfig(session, 'mode');
    const categories = ['mode', 'model', 'model_config', 'speed', 'thought_level'] as const;
    for (const c of categories) {
      const view = getConfig(session, c);
      if (view?.option.id === optionId) return view;
    }
    return getOtherConfig(session).find((o) => o.option.id === optionId);
  }

  private async changeSetting(sessionId: string, optionId: string): Promise<void> {
    const session = this.deps.store.getSession(sessionId);
    const view = session ? this.configView(session, optionId) : undefined;
    if (!session || !view) return;
    if (!userDriven(session.record)) {
      void vscode.window.showInformationMessage(
        'This session keeps the settings it was started with: only the session that started it drives it.',
      );
      return;
    }
    if (!session.connected) {
      void vscode.window.showInformationMessage('The session is not connected.');
      return;
    }
    if (view.option.type !== 'select' && view.option.type !== 'boolean') {
      void vscode.window.showInformationMessage(
        `"${view.option.name}" cannot be changed here (unsupported option type).`,
      );
      return;
    }
    const picked = await this.deps.prompter().pick(configPickItems(view), {
      title: `${view.option.name} — ${sessionTitle(session)}`,
      placeholder: `Current: ${view.currentLabel}`,
    });
    if (!picked || picked.separator || picked.value === undefined || picked.picked) return;
    const value = picked.value;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Setting ${view.option.name}…` },
      () =>
        this.run(`Changing ${view.option.name}`, () =>
          this.deps.sessions.setConfig(sessionId, optionId, value),
        ),
    );
  }

  /** `sunbeam.newSession`: opens the New Session form (#32); Create runs the plan. */
  private async newSession(folder?: string): Promise<void> {
    await this.newSessionForms.open(
      (plan) => this.submitPlan(plan),
      folder ? { folder } : undefined,
    );
  }

  /**
   * #240: the New Session form filled in with a harness and preset (Start Session in Manage Presets). An open form
   * (or one being built) is replaced only after the user agrees: it may hold a title, a prompt or a worktree.
   */
  async newSessionWithPreset(harnessId: string, presetId: string | undefined): Promise<void> {
    await this.newSessionWithPrefill(
      { harnessId, ...(presetId !== undefined ? { presetId } : {}) },
      'this preset',
    );
  }

  /**
   * The New Session form filled in with `prefill` (#240 a preset, #154 a GitHub issue or pull request). An open
   * form (or one being built) is replaced only after the user agrees; `what` names the new content in that question.
   */
  async newSessionWithPrefill(prefill: FormPrefill, what: string): Promise<void> {
    if (
      this.newSessionForms.isOpen &&
      !(await this.deps
        .prompter()
        .confirm(
          'Replace the open New Session form?',
          `It is filled in with ${what} instead; what you entered there is lost.`,
          'Replace',
        ))
    )
      return;
    await this.newSessionForms.open((plan) => this.submitPlan(plan), prefill);
  }

  /**
   * `sunbeam.newSessionFromSession` (#33): the form, prefilled from a session that is not connected;
   * the new session replaces it.
   */
  private async newSessionFrom(session: SessionLive): Promise<void> {
    if (session.connected) {
      void vscode.window.showInformationMessage(
        'The session is still connected. Close it first to replace it with a new one.',
      );
      return;
    }
    await this.newSessionForms.open((plan) => this.submitPlan(plan), {
      harnessId: session.record.harnessId,
      presetId: session.record.startPresetId,
      remoteControl: recordRemoteControl(
        session.record,
        this.deps.registry.get(session.record.harnessId)?.startPresets,
      ),
      folder: session.record.cwd,
      // #212: the form starts with the settings the session had.
      settings: currentSettings(session),
      // #159: and its MCP servers (null: Default).
      mcpServers: mcpPrefill(recordStartMcpServers(session.record)),
      replaces: { sessionId: session.id, title: sessionTitle(session) },
    });
  }

  /**
   * #158: the New Session form prefilled by an agent (Sunbeam MCP server); the user starts the session. A form that
   * is open or still being built is never replaced (the user may be filling it in, or it may be creating a
   * worktree): `busy`.
   */
  async openNewSessionForm(prefill: FormPrefill): Promise<'opened' | 'busy'> {
    const shown = await this.newSessionForms.openIfNone((plan) => this.submitPlan(plan), prefill);
    return shown ? 'opened' : 'busy';
  }

  private async submitPlan(plan: NewSessionPlan): Promise<boolean> {
    return (await this.startPlan(plan)) !== undefined;
  }

  /** Creates the worktree (if any), starts the session, selects it, opens its chat and sends the prompt. */
  async startPlan(plan: NewSessionPlan): Promise<string | undefined> {
    const { sessions, worktrees, log } = this.deps;
    let cwd = plan.folder;
    let origin: Parameters<SessionService['startSession']>[3] = {};
    // #33: a replacement in the same folder keeps the base and takes over the worktree the extension created.
    const replaced = plan.replaces ? this.deps.store.getSession(plan.replaces) : undefined;
    const inherited = replaced
      ? inheritedOrigin(replaced.record, plan.folder, plan.worktree !== undefined)
      : undefined;
    if (inherited) origin = inherited;
    if (plan.worktree) {
      const wt = plan.worktree;
      try {
        const created = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Creating worktree ${wt.branch}…`,
          },
          () => worktrees.create(wt),
        );
        cwd = created.path;
        origin = {
          baseRef: wt.baseRef ?? wt.source,
          startCommit: created.startCommit,
          createdWorktree: created.path,
          createdBranch: created.branch,
          worktreeRepo: created.repoRoot,
        };
      } catch (err) {
        log.error(`Creating worktree ${wt.path} failed: ${errorMessage(err)}`);
        void vscode.window.showErrorMessage(`Creating the worktree failed: ${errorMessage(err)}`);
        return undefined;
      }
    }
    let sessionId: string;
    try {
      const session = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Starting ${plan.harnessName}…` },
        () =>
          sessions.startSession(plan.harnessId, cwd, [], origin, {
            presetId: plan.presetId,
            remoteControl: plan.remoteControl,
            title: plan.title,
            configOptions: plan.configOptions,
            mcpServers: plan.mcpServers,
          }),
      );
      sessionId = session.id;
    } catch (err) {
      log.error(`Starting ${plan.harnessName} failed: ${errorMessage(err)}`);
      // Only a worktree this attempt created (#154 review): an inherited one belongs to the replaced session.
      if (plan.worktree && origin.createdWorktree) await this.offerWorktreeRollback(origin);
      // Launch problems offer "Configure command…" (opens the harness setting).
      await showLaunchError(err);
      return undefined;
    }
    const recent = this.deps.globalState.get(RECENT_HARNESSES_KEY);
    // Not awaited: the session starts either way. A write that cannot be stored (#184) is only logged.
    void this.deps.globalState
      .update(
        RECENT_HARNESSES_KEY,
        pushRecent(
          Array.isArray(recent) ? recent.filter((r): r is string => typeof r === 'string') : [],
          plan.harnessId,
        ),
      )
      .then(undefined, (err: unknown) => {
        log.warn(`Remembering the recent harness failed: ${errorMessage(err)}`);
      });
    if (replaced) {
      await this.run('Replacing the session', () =>
        sessions.replaceSession(replaced.id, sessionId, !!inherited?.createdWorktree),
      );
    }
    await this.select(sessionId);
    this.deps.chat.open(sessionId);
    // Startup commands of the harness / preset (#28), then the initial prompt.
    sessions.runStartup(sessionId, { initialPrompt: plan.prompt }).catch((err: unknown) => {
      log.error(`Initial prompt failed: ${errorMessage(err)}`);
      void vscode.window.showErrorMessage(`The initial prompt failed: ${errorMessage(err)}`);
    });
    return sessionId;
  }

  /**
   * #178: `/clear` (or `/reset`, `/new`) in a session whose agent can't start a new conversation in it. A session
   * with the same harness, folder, preset, settings and title takes its place, as "New session from this one"
   * (#33) does; `firstPrompt` (the text after the command) is its first prompt. `intercepted`: the service already
   * holds the old session busy (`whileReplacing`). `refused`: the agent already refused the command, so ask first.
   */
  async startInPlaceOf(
    oldId: string,
    firstPrompt: string,
    how: 'intercepted' | 'refused',
  ): Promise<void> {
    const old = this.deps.store.getSession(oldId);
    if (!old) return;
    if (how === 'intercepted') {
      await this.replaceInPlace(oldId, firstPrompt);
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      `${harnessName(old, this.deps.registry.get(old.record.harnessId)?.displayName)} can't clear the context of this session. Start a new session in its place?`,
      'Start New Session',
    );
    if (choice !== 'Start New Session') return;
    await this.deps.sessions.whileReplacing(oldId, async () => {
      await this.replaceInPlace(oldId, firstPrompt);
    });
  }

  /**
   * #180: the composer's Reset button, for any agent: a new session takes this one's place at once. A running turn
   * is stopped once the new session is up (until then it goes on; a failed launch changes nothing). Returns the new
   * session's id, undefined when it did not start (or a replacement was already starting).
   */
  async resetSession(oldId: string): Promise<string | undefined> {
    const old = this.deps.store.getSession(oldId);
    if (!old?.connected || !userDriven(old.record)) return undefined;
    let newId: string | undefined;
    await this.deps.sessions.whileReplacing(oldId, async () => {
      newId = await this.replaceInPlace(oldId, '', { reset: true });
    });
    return newId;
  }

  /**
   * #178: the replacement itself. Once the new session is up, it takes the old one's input (`handOff`): the queued
   * prompts, and whatever is submitted to the old session while it closes; they follow the new one's startup.
   * `reset` (#180): a running turn is cancelled before the old session closes, and no startup commands or first
   * prompt are sent. Returns the new session's id.
   */
  private async replaceInPlace(
    oldId: string,
    firstPrompt: string,
    options: { reset?: boolean } = {},
  ): Promise<string | undefined> {
    const { sessions, store, log } = this.deps;
    const old = store.getSession(oldId);
    if (!old?.connected || old.record.archived) return undefined;
    const { record } = old;
    const inherited = inheritedOrigin(record, record.cwd, false);
    let newId: string;
    try {
      const session = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Starting a new session…' },
        () =>
          sessions.startSession(
            record.harnessId,
            record.cwd,
            record.additionalDirectories,
            inherited,
            {
              presetId: record.startPresetId,
              remoteControl: storedRemoteControl(record),
              title: sessionTitle(old),
              // #159: the same MCP servers (a Custom list, or the default set as it is now).
              mcpServers: recordStartMcpServers(record),
            },
          ),
      );
      newId = session.id;
    } catch (err) {
      log.error(`Starting a new session in place of ${oldId} failed: ${errorMessage(err)}`);
      await showLaunchError(err);
      return undefined;
    }
    await this.run('Copying the session settings', () => sessions.copySettings(old, newId));
    // Before the old session closes (cancelling or closing hands its queue back to its composer); from here on,
    // prompts sent to the old session go to the new one, held until its startup is over.
    sessions.handOff(oldId, newId);
    try {
      const current = store.getSession(oldId);
      if (options.reset && current && turnActive(current))
        await this.run('Stopping the turn', () => sessions.cancel(oldId));
      await this.run('Replacing the session', () =>
        sessions.replaceSession(oldId, newId, !!inherited?.createdWorktree, true),
      );
      await this.select(newId);
      // The old session's chat tab already shows the new session (`onDidReplaceSession`).
      if (!this.deps.chat.isOpen(newId)) this.deps.chat.open(newId);
    } catch (err) {
      sessions.releaseHandOff(newId);
      throw err;
    }
    // A reset sends nothing on its own (#180); `/clear` runs the startup, then its trailing text.
    if (options.reset) {
      sessions.releaseHandOff(newId);
      return newId;
    }
    void sessions
      .runStartup(newId, { initialPrompt: firstPrompt || undefined })
      .catch((err: unknown) => {
        log.error(`Initial prompt failed: ${errorMessage(err)}`);
        void vscode.window.showErrorMessage(`The initial prompt failed: ${errorMessage(err)}`);
      })
      .finally(() => {
        sessions.releaseHandOff(newId);
      });
    return newId;
  }

  /** The session did not start: offer to remove the worktree that was just created for it. */
  private async offerWorktreeRollback(
    origin: Parameters<SessionService['startSession']>[3],
  ): Promise<void> {
    if (!origin?.createdWorktree) return;
    const remove = await this.deps
      .prompter()
      .confirm(
        'The session did not start. Remove the worktree that was just created for it?',
        `${origin.createdWorktree} (branch ${origin.createdBranch ?? '?'})`,
        'Remove Worktree',
      );
    if (!remove) return;
    await this.run('Removing the worktree', () => this.deps.worktrees.rollBackNew(origin));
  }

  /** Archive: confirm when running, close the connection, hide; then offer to remove a clean worktree. */
  private async archive(session: SessionLive): Promise<void> {
    const active = this.deps.store.aggregateState(session.id);
    // #236: a delegate's turn runs while it still reconnects, before the session reports any state.
    const delegateWorking = delegateOf(session.record)?.turn?.state === 'running';
    if (
      (active === 'running' || active === 'requires_action' || delegateWorking) &&
      !(await this.deps
        .prompter()
        .confirm(
          `Archive "${sessionTitle(session)}"?`,
          'The agent is still working. Archiving stops the turn and closes the session.',
          'Archive Session',
        ))
    ) {
      return;
    }
    await this.run('Archive', () => this.deps.sessions.setArchived(session.id, true));
    await this.run('Worktree cleanup', () => this.cleanup.offerForSession(session.id));
  }

  private async archiveAllIdle(): Promise<void> {
    const { store, sessions } = this.deps;
    const idle = store
      .topLevel()
      .filter((s) => !s.record.archived && !s.record.temporary && !s.record.delegate)
      .filter((s) => {
        const state = store.aggregateState(s.id);
        return state !== 'running' && state !== 'requires_action';
      });
    if (!idle.length) {
      void vscode.window.showInformationMessage('No idle sessions to archive.');
      return;
    }
    const confirmed = await this.deps
      .prompter()
      .confirm(
        `Archive ${idle.length} idle session${idle.length === 1 ? '' : 's'}?`,
        `${idle.map((s) => `• ${sessionTitle(s)}`).join('\n')}\n\nTheir connections are closed. Worktrees are kept (use Clean Up Worktrees).`,
        'Archive All Idle',
      );
    if (!confirmed) return;
    for (const s of idle) await this.run('Archive', () => sessions.setArchived(s.id, true));
  }

  private async closeAll(): Promise<void> {
    const { store, sessions } = this.deps;
    // Temporary sessions (#134) close by themselves after their turn; delegates (#29) with their caller.
    const open = store
      .topLevel()
      .filter((s) => s.connected && !s.record.temporary && !s.record.delegate);
    if (!open.length) {
      void vscode.window.showInformationMessage('No connected sessions.');
      return;
    }
    const running = open.filter((s) => {
      const state = store.aggregateState(s.id);
      return state === 'running' || state === 'requires_action';
    }).length;
    const confirmed = await this.deps
      .prompter()
      .confirm(
        `Close ${open.length} session${open.length === 1 ? '' : 's'}?`,
        `${running ? `${running} of them ${running === 1 ? 'is' : 'are'} still working; their turns are stopped. ` : ''}Agent processes are stopped. The sessions stay in the list.`,
        'Close All',
      );
    if (!confirmed) return;
    for (const s of open) await this.run('Close session', () => sessions.close(s.id));
  }

  private async moveToGroup(session: SessionLive): Promise<void> {
    const groups = customGroups(this.deps.store.topLevel());
    const current = session.record.group;
    const items: PickItem[] = [
      ...groups.map((g) => ({
        label: `$(folder) ${g}`,
        value: g,
        ...(g === current ? { description: 'current', picked: true } : {}),
      })),
      { label: '', separator: true },
      { label: '$(add) New Group…', value: NEW_GROUP },
      ...(current ? [{ label: '$(close) Remove from Group', value: NO_GROUP }] : []),
    ];
    const picked = await this.deps
      .prompter()
      .pick(items, { title: `Move "${sessionTitle(session)}" to Group` });
    if (typeof picked?.value !== 'string') return;
    let group: string | undefined = picked.value;
    if (group === NO_GROUP) group = undefined;
    else if (group === NEW_GROUP) {
      group = await this.deps.prompter().input({ title: 'New Group', prompt: 'Group name' });
      if (!group?.trim()) return;
    }
    this.deps.sessions.setGroup(session.id, group);
    // Moving to a group only shows when grouping by custom group: switch to it.
    if (group && this.provider.state.groupBy !== 'custom')
      this.updateViewState((s) => ({ ...s, groupBy: 'custom' }));
  }

  /**
   * Search Sessions (#77): titles and chats of every session, archived ones and subagents too; the picked match
   * opens its chat scrolled to it.
   */
  private async searchSessions(): Promise<void> {
    const { store, registry, chat } = this.deps;
    const titleOf = (id: string) => nodeTitle(store, id);
    let hits: SearchHit[] = [];
    const picked = await this.deps.prompter().search({
      title: 'Search Sessions',
      placeholder: 'Search session titles and chats, including archived sessions',
      results: (query) => {
        hits = searchSessions(store, query, { titleOf });
        return hits.length
          ? searchPickItems(
              { store, titleOf, harnessName: (id) => registry.get(id)?.displayName ?? id },
              hits,
            )
          : [searchEmptyItem(query, MIN_QUERY_LENGTH)];
      },
    });
    const hit = typeof picked?.value === 'string' ? hits[Number(picked.value)] : undefined;
    const node = hit ? store.get(hit.nodeId) : undefined;
    if (!hit || !node) return;
    chat.open(hit.nodeId, hit.item ? { scrollToItem: targetOf(node.transcript, hit.item) } : {});
  }

  private async filterByState(): Promise<void> {
    const current = this.provider.state.filter.states;
    const picked = await this.deps.prompter().pickMany(
      STATE_FILTER_VALUES.map((v) => ({
        label: STATE_FILTER_LABELS[v],
        value: v,
        picked: current.includes(v),
      })),
      { title: 'Filter Sessions by State', placeholder: 'None selected = all states' },
    );
    if (!picked) return;
    const states = STATE_FILTER_VALUES.filter((v) => picked.some((p) => p.value === v));
    this.updateViewState((s) => ({ ...s, filter: { ...s.filter, states } }));
  }

  private async filterByHarness(): Promise<void> {
    const current = this.provider.state.filter.harnesses;
    const ids = new Set([
      ...this.deps.registry.getAll().map((h) => h.id),
      ...this.deps.store.topLevel().map((s) => s.record.harnessId),
    ]);
    const picked = await this.deps.prompter().pickMany(
      [...ids].map((id) => ({
        label: this.deps.registry.get(id)?.displayName ?? id,
        description: id,
        value: id,
        picked: current.includes(id),
      })),
      { title: 'Filter Sessions by Harness', placeholder: 'None selected = all harnesses' },
    );
    if (!picked) return;
    const harnesses = picked.map((p) => p.value).filter((v): v is string => typeof v === 'string');
    this.updateViewState((s) => ({ ...s, filter: { ...s.filter, harnesses } }));
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
