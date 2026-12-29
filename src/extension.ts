/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import os from 'node:os';
import * as vscode from 'vscode';
import { createAuthHandler, createProbeAuthHandler, forgetAuthMethods } from './acp/authentication';
import { ConnectionManager } from './acp/ConnectionManager';
import { QuickPickInteractionBroker } from './acp/QuickPickInteractionBroker';
import { VscodeFileAccess } from './acp/VscodeFileAccess';
import { registerDevCommands } from './devCommands';
import {
  HarnessIconCache,
  ICON_KEEP_ALIVE_MS,
  iconSource,
  type IconSource,
} from './harness/harnessIcons';
import { readDesignations } from './harness/designationStore';
import { HarnessRegistry } from './harness/HarnessRegistry';
import { launchFingerprint } from './harness/resolve';
import { removeProbeLeftovers } from './harness/probeLeftovers';
import { HarnessProbes } from './model/harnessProbe';
import { resolveStartOptions } from './harness/startOptions';
import { DEFAULT_AGENT_INSTRUCTIONS, resolveAgentInstructions } from './harness/agentInstructions';
import { ManagedMcpServers } from './mcp/ManagedMcpServers';
import { McpServerSettings } from './mcp/McpServerSettings';
import { BuiltinMcpHost } from './mcp/BuiltinMcpHost';
import { BrowserPages } from './mcp/browser/browserPages';
import { VscodeBrowser } from './mcp/browser/VscodeBrowser';
import { BrowserCommands } from './mcp/browser/browserCommands';
import { type UiControlPort } from './mcp/ui/uiControl';
import { type DelegationPort } from './mcp/delegation/delegationControl';
import { CapAllowances } from './mcp/delegation/capAllowances';
import { VscodeDelegation } from './mcp/delegation/VscodeDelegation';
import { VscodeConfigControl } from './mcp/config/VscodeConfigControl';
import { VscodeUiControl } from './mcp/ui/VscodeUiControl';
import { LoopbackMcpServer } from './mcp/LoopbackMcpServer';
import { VscodeIdeContext } from './mcp/ide/VscodeIdeContext';
import { RecordPersistence, TranscriptCache } from './model/persistence';
import { QueuePersistence } from './model/queuePersistence';
import { QuotaTracker } from './model/QuotaTracker';
import { type ReconnectOutcome, SessionService } from './model/SessionService';
import { DEFAULT_MAX_TERMINAL_OUTPUT, SessionStore } from './model/SessionStore';
import { TrackingBroker } from './model/TrackingBroker';
import { type InteractionBroker } from './acp/InteractionBroker';
import { ChatPanelManager } from './chat/ChatPanels';
import { registerChatCommands } from './chat/chatCommands';
import { Dictation } from './chat/dictation';
import { ReviewActions } from './chat/reviewActions';
import { IdeActions } from './chat/ideActions';
import { GitHubActions } from './links/githubActions';
import { PromptEditors } from './chat/promptEditor';
import { PresetManager } from './views/PresetManager';
import { McpManager } from './views/McpManager';
import { VscodePrompter, type Prompter } from './views/Prompter';
import { SelectionService } from './views/SelectionService';
import { SessionsPanel } from './views/SessionsPanel';
import { InfoPanel } from './views/InfoPanel';
import { ShellChangeTracker } from './git/ShellChangeTracker';
import { VscodeGitService, type GitService } from './git/GitService';
import { DefaultLinkService, type LinkService } from './links/LinkService';
import { WorktreeService } from './git/WorktreeService';
import { AttentionService } from './attention/AttentionService';
import { ErrorNotifier } from './attention/ErrorNotifier';
import { nodeTitle } from './chat/chatPresentation';
import { PromptRunner } from './chat/promptRunner';
import { PromptLibrary, USER_LIBRARY_KEY } from './prompts/PromptLibrary';
import { composerPrompts } from './prompts/presentation';
import { usedVariables } from './prompts/variables';
import { Committee } from './chat/committee';
import { bodyFor } from './prompts/libraryModel';
import { transformPrompts } from './prompts/libraryModel';
import { fallbackPrompt } from './prompts/slashFallback';
import { PromptLibraryEditors } from './views/PromptLibraryEditors';
import { HarnessManager } from './views/HarnessManager';
import { QuotaView } from './views/QuotaView';
import { PromptLibraryPanel } from './views/PromptLibraryPanel';
import { type ConnectionIssue } from './model/types';
import { DEFAULT_TEMPORARY_KEEP, TemporarySessions } from './model/TemporarySessions';
import { DelegateSessions } from './model/DelegateSessions';
import { TemporaryRuns } from './chat/temporaryRuns';
import { ConsistentMemento } from './util/consistentMemento';

/** Returned from `activate` so integration tests can drive the extension without UI. */
export interface SunbeamApi {
  registry: HarnessRegistry;
  connections: ConnectionManager;
  store: SessionStore;
  sessions: SessionService;
  /** Replaces the user-facing broker; pending requests are still tracked in the store. */
  setInteractionBroker(broker: InteractionBroker | undefined): void;
  sessionsPanel: SessionsPanel;
  git: GitService;
  links: LinkService;
  infoPanel: InfoPanel;
  selection: SelectionService;
  chat: ChatPanelManager;
  /** The rich prompt editor (#94). */
  promptEditors: PromptEditors;
  /** Voice dictation via the operating system's dictation (#89, #128). */
  dictation: Dictation;
  /** Code review actions (#82). */
  review: ReviewActions;
  /** Temporary sessions (#134): the runs, and starting them from the UI. */
  temporarySessions: TemporarySessions;
  temporaryRuns: TemporaryRuns;
  /** Delegate sessions (#29). */
  delegateSessions: DelegateSessions;
  /** What the delegation MCP tools call (#29). */
  delegation: DelegationPort;
  /** The Prompt Library (#131). */
  promptLibrary: PromptLibrary;
  /** Fills a library prompt's variables for a session (#131). */
  promptRunner: PromptRunner;
  /** The Prompt Library editor tabs and view (#131). */
  promptLibraryEditors: PromptLibraryEditors;
  promptLibraryPanel: PromptLibraryPanel;
  /** Manage Harnesses (#160). */
  harnessManager: HarnessManager;
  /** Manage Presets (#237). */
  presetManager: PresetManager;
  /** Manage MCP Servers (#159). */
  mcpManager: McpManager;
  /** Quota panel and status bar items (#183). */
  quota: QuotaView;
  quotaTracker: QuotaTracker;
  /** Fix with Sunbeam, Source Control Add to Chat, Fix Test, Resolve Merge Conflicts (#61). */
  ideActions: IdeActions;
  /** #154: Sunbeam actions on the GitHub Pull Requests extension's Issues and Pull Requests rows. */
  githubActions: GitHubActions;
  /** #212: harness probes (tests run them; automatic probing is off in test mode). */
  harnessProbes: HarnessProbes;
  /** #159: managed MCP servers (kept in `globalState`). */
  managedMcpServers: ManagedMcpServers;
  /** #71: `@browser` attachments and Share Browser Page with Session. */
  browserCommands: BrowserCommands;
  /** #71: which browser pages belong to which session. */
  browserPages: BrowserPages;
  /** Replaces the QuickPick/InputBox/confirm prompts used by panel commands (tests). */
  setPrompter(prompter: Prompter): void;
  worktrees: WorktreeService;
  attention: AttentionService;
  /** Where session records and the Sessions view state persist (tests check what survives a reload). */
  workspaceState: vscode.Memento;
  log: vscode.LogOutputChannel;
  errors: ErrorNotifier;
  /**
   * Tests: what a window reload does to sessions — every agent process stops, the store forgets all sessions,
   * then they are restored from the persisted records and cache and (per `reconnectOnStartup`) reconnected.
   * Resolves when the restore is done; the returned reconnects can be awaited too.
   * With `resetRegistry`, also resets `HarnessRegistry` to cold-start state and kicks off `refresh()` without
   * awaiting it (#182).
   */
  simulateReload(options?: {
    resetRegistry?: boolean;
  }): Promise<{ reconnected: Promise<ReconnectOutcome[]>; registryRefreshed?: Promise<unknown> }>;
}

/** #212: harness changes come in bursts (settings edits, the registry load); probe once they settle. */
const PROBE_DEBOUNCE_MS = 1000;

let manager: ConnectionManager | undefined;
let sessions: SessionService | undefined;

export function activate(context: vscode.ExtensionContext): SunbeamApi {
  const log = vscode.window.createOutputChannel('Sunbeam', { log: true });
  context.subscriptions.push(log);
  const version = (context.extension.packageJSON as { version?: string }).version ?? '0.0.0';
  log.info(`Sunbeam ${version} activated (${vscode.env.appName} ${vscode.version})`);
  // #184: VS Code can lose overlapping globalState writes; every module writes through this wrapper.
  const globalState = new ConsistentMemento(context.globalState, (key, attempt) => {
    log.warn(`globalState "${key}" was overwritten by an older value; writing again (${attempt}).`);
  });

  const registry = new HarnessRegistry(context.globalStorageUri.fsPath, log);
  context.subscriptions.push(registry);
  const registryLoaded = registry.refresh();

  // The store asks git whether a subagent's cwd is a worktree root, and git needs the store: the probe
  // closure refers to `gitService`, which exists before the store can call it.
  const settings = () => vscode.workspace.getConfiguration('sunbeam');
  const store: SessionStore = new SessionStore({
    logger: log,
    maxTerminalOutput: () =>
      settings().get<number>('transcript.maxTerminalOutput', DEFAULT_MAX_TERMINAL_OUTPUT),
    worktreeProbe: {
      isWorktreeRoot: (dir: string): Promise<boolean> => gitService.isWorktreeRoot(dir),
    },
  });
  const gitService: VscodeGitService = new VscodeGitService(store, log);
  context.subscriptions.push(gitService);
  // Files changed by shell commands (#112): snapshots around each `execute` tool call.
  context.subscriptions.push(
    new ShellChangeTracker({
      store,
      cli: () => gitService.cli(),
      enabled: () => settings().get<boolean>('chat.trackShellChanges', true),
      logger: log,
    }),
  );
  context.subscriptions.push({
    dispose: () => {
      store.dispose();
    },
  });
  const records = new RecordPersistence(context.workspaceState);
  const queues = new QueuePersistence(context.workspaceState, log);
  const transcripts = new TranscriptCache(
    vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'transcripts').fsPath,
    log,
  );
  // Requests wait for the chat cards; QuickPicks serve session-less requests and the fallback command.
  const broker = new TrackingBroker(
    store,
    new QuickPickInteractionBroker((sessionId) => {
      return store.get(sessionId) ? nodeTitle(store, sessionId) : sessionId.slice(0, 8);
    }),
  );

  manager = new ConnectionManager({
    registry,
    logger: log,
    files: new VscodeFileAccess(),
    broker,
    authHandler: createAuthHandler(globalState, (message) => {
      log.info(message);
    }),
    probeAuthHandler: createProbeAuthHandler(globalState, (message) => {
      log.info(message);
    }),
    clientInfo: { name: 'sunbeam', title: 'Sunbeam', version },
  });
  // #212: a short-lived probe session per enabled harness, for the New Session form's settings. Integration tests
  // start probes themselves (the built-in harnesses would launch real agents).
  const testMode = context.extensionMode === vscode.ExtensionMode.Test;
  const connections = manager;
  const harnessProbes = new HarnessProbes({
    connections,
    cache: globalState,
    logger: log,
    cwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir(),
    fingerprint: (id) => launchFingerprint(registry.get(id)),
    // #213: agents without `session/delete` keep the probe's session files (Antigravity).
    afterClose: (id, sessionId) =>
      removeProbeLeftovers(registry.get(id)?.probeLeftovers ?? [], sessionId, os.homedir(), (m) => {
        log.info(`${id}: ${m}`);
      }),
  });
  context.subscriptions.push(harnessProbes);
  const syncProbes = () => {
    if (testMode || !vscode.workspace.isTrusted) return;
    void harnessProbes.sync(registry.getEnabled().map((h) => h.id));
  };
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    // Settings edits and the registry load fire in bursts.
    registry.onDidChange(() => {
      clearTimeout(probeTimer);
      probeTimer = setTimeout(syncProbes, PROBE_DEBOUNCE_MS);
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(syncProbes),
    {
      dispose: () => {
        clearTimeout(probeTimer);
      },
    },
  );
  syncProbes();
  // #159: managed MCP servers, kept in `globalState` on this machine.
  const managedMcpServers = new ManagedMcpServers(globalState);
  const mcpSettings = new McpServerSettings(registry, log, globalState, managedMcpServers);
  // Built-in Sunbeam MCP server (#66): IDE context tools; never in untrusted workspaces.
  const ideContext = new VscodeIdeContext();
  const loopback = new LoopbackMcpServer(log);
  context.subscriptions.push(ideContext, { dispose: () => void loopback.dispose() });
  // #158: the UI control tools reach the views, which are created below.
  const late: {
    uiControl?: UiControlPort;
    delegation?: DelegationPort;
    /** #178: the Sessions panel's replacement for a refused `/clear` (the panel exists only later). */
    startInPlaceOf?: SessionsPanel['startInPlaceOf'];
  } = {};
  // #71: VS Code's integrated browser for every agent; one page registry for all sessions.
  const browserPages = new BrowserPages();
  const vscodeBrowser = new VscodeBrowser({
    store,
    pageOwner: (pageId) => browserPages.ownerOf(pageId),
    prompter: () => prompter,
    logger: log,
  });
  // Pages agents opened would outlive a window reload with no session to own them: close them (best effort,
  // VS Code may already be tearing the window down).
  context.subscriptions.push({
    dispose: () => {
      for (const pageId of browserPages.allOpened()) void vscodeBrowser.closePage(pageId);
    },
  });
  const browserCommands = new BrowserCommands({
    browser: vscodeBrowser,
    prompter: () => prompter,
    pages: browserPages,
    store,
    enabled: () => vscode.workspace.isTrusted && settings().get<boolean>('mcp.browser', true),
    logger: log,
  });
  context.subscriptions.push(browserCommands.register());
  const builtinMcp = new BuiltinMcpHost({
    groups: () => {
      const trusted = vscode.workspace.isTrusted;
      return {
        ideContext: trusted && settings().get<boolean>('mcp.ideContext', true),
        uiControl: trusted && settings().get<boolean>('mcp.uiControl', true),
        configuration: trusted && settings().get<boolean>('mcp.configuration', true),
        delegation: trusted && settings().get<boolean>('mcp.delegation', true),
        browser: trusted && settings().get<boolean>('mcp.browser', true),
      };
    },
    source: ideContext,
    ui: () => late.uiControl,
    config: new VscodeConfigControl({
      registry,
      prompter: () => prompter,
      managed: managedMcpServers,
    }),
    delegation: () => late.delegation,
    browser: {
      port: vscodeBrowser,
      pages: browserPages,
      available: () => vscodeBrowser.available(),
    },
    delegationWaitMs: () =>
      Math.max(1, settings().get<number>('delegation.waitSeconds', 45)) * 1000,
    loopback,
    bridge: {
      command: process.execPath,
      args: [context.asAbsolutePath('dist/mcpBridge.js')],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
    version,
    logger: log,
  });
  sessions = new SessionService({
    store,
    connections: manager,
    records,
    transcripts,
    queues,
    baseRefs: gitService,
    logger: log,
    cacheItems: () => settings().get<number>('transcript.cacheItems', 500),
    reconnectConcurrency: () => settings().get<number>('reconnectConcurrency', 3),
    startBlocked: (harnessId) => registry.startBlocked(harnessId),
    newConversation: (id, firstPrompt, how) =>
      late.startInPlaceOf?.(id, firstPrompt, how) ?? Promise.resolve(),
    startOptions: (harnessId, presetId, remoteControl) =>
      resolveStartOptions(registry.get(harnessId) ?? {}, presetId, remoteControl),
    agentInstructions: (harnessId) =>
      resolveAgentInstructions(
        registry.get(harnessId)?.agentInstructions,
        settings().get<string>('agentInstructions', DEFAULT_AGENT_INSTRUCTIONS),
      ),
    mcpServers: (harnessId, cwd, selection) => mcpSettings.resolve(harnessId, cwd, selection),
    onMcpServersSkipped: (harnessId, skipped) => {
      mcpSettings.skipped(harnessId, skipped);
    },
    builtinMcp: (connection, roots, session) => builtinMcp.attach(connection, roots, session),
  });
  const temps = new TemporarySessions({
    store,
    sessions,
    logger: log,
    // Untrusted (user JSON): `TemporarySessions` checks it before forgetting anything (#139).
    keep: () => settings().get<unknown>('temporarySessions.keep', DEFAULT_TEMPORARY_KEEP),
  });
  // Delegate sessions (#29): another harness runs a task for a session, started by the delegation MCP tools.
  const delegates = new DelegateSessions({
    store,
    sessions,
    logger: log,
    lifetime: () =>
      settings().get<string>('delegation.lifetime', 'turn') === 'caller' ? 'caller' : 'turn',
    turnTimeoutMs: () =>
      Math.max(0, settings().get<number>('delegation.turnTimeoutMinutes', 0)) * 60_000,
  });
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      // Debounced: the Settings editor saves the number while it is typed (#139).
      if (e.affectsConfiguration('sunbeam.temporarySessions.keep')) temps.pruneSoon();
    }),
  );
  context.subscriptions.push({
    dispose: () => {
      temps.dispose();
      delegates.dispose();
    },
  });
  const errors = new ErrorNotifier({
    log,
    title: (id) => nodeTitle(store, id),
    showProtocolLog: (id) => {
      void manager?.showProtocolLog(id);
    },
  });
  // Persisted sessions appear disconnected (`unknown`) with their cached transcript, then reconnect (phase 8).
  const sessionService = sessions;
  const restoreAndReconnect = async (): Promise<{ reconnected: Promise<ReconnectOutcome[]> }> => {
    await sessionService.restore();
    temps.markInterrupted();
    // #236: delegates of archived callers are archived, and ones whose caller is gone are forgotten.
    delegates.restored();
    // #139: a cap lowered since the last run applies now, not only when the next run ends.
    void temps.prune();
    if (!settings().get<boolean>('reconnectOnStartup', true))
      return { reconnected: Promise.resolve([]) };
    if (!vscode.workspace.isTrusted) {
      log.info('Reconnecting sessions waits for workspace trust.');
      return { reconnected: Promise.resolve([]) };
    }
    const reconnected = sessionService.reconnectAll({ auto: true }).then((outcomes) => {
      const failed = outcomes.filter((o) => o === 'failed').length;
      if (failed)
        void vscode.window.showWarningMessage(
          `${failed} session${failed === 1 ? '' : 's'} could not be reconnected. They are shown as disconnected.`,
        );
      return outcomes;
    });
    return { reconnected };
  };
  void restoreAndReconnect();
  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      if (settings().get<boolean>('reconnectOnStartup', true))
        void sessionService.reconnectAll({ auto: true });
    }),
  );
  // An agent that exits unexpectedly: a throttled toast (the chat shows a banner with Reconnect).
  const lastIssue = new Map<string, ConnectionIssue['kind'] | undefined>();
  context.subscriptions.push(
    store.onDidChangeSession((c) => {
      if (!c.keys.includes('connection')) return;
      const issue = store.getSession(c.sessionId)?.issue;
      const before = lastIssue.get(c.sessionId);
      lastIssue.set(c.sessionId, issue?.kind);
      if (issue?.kind === 'exited' && before !== 'exited')
        errors.report(
          c.sessionId,
          new Error(
            `The agent exited (${issue.signal ? `signal ${issue.signal}` : `code ${issue.code ?? 'unknown'}`}).`,
          ),
        );
    }),
  );

  // Prompt Library (#131): the user library syncs with Settings Sync.
  context.globalState.setKeysForSync([USER_LIBRARY_KEY]);
  const promptLibrary = new PromptLibrary({ globalState, log });
  context.subscriptions.push(promptLibrary);
  const selection = new SelectionService();
  const links = new DefaultLinkService(store, gitService, log);
  // The chat's "Show in Session Info" needs the Sessions panel, which needs the chat: bound late.
  let focusInfo: (id: string) => void = () => undefined;
  // #180: the composer's Reset button needs the Sessions panel too.
  let resetSession: (id: string) => Promise<string | undefined> = () => Promise.resolve(undefined);
  // A file URI: `globalStorageUri` may use the `vscode-userdata` scheme, and a webview root of another scheme than the
  // icons' `file:` URIs never matches them, so the Quota panel's harness logos would not load (#191).
  const iconDir = vscode.Uri.file(vscode.Uri.joinPath(context.globalStorageUri, 'icons').fsPath);
  const icons = new HarnessIconCache(iconDir.fsPath, (message) => {
    log.warn(message);
  });
  // The default chat tab icon: drawn in `currentColor`, so it goes through the cache to be themed.
  const fallbackIcon: IconSource = {
    kind: 'file',
    path: vscode.Uri.joinPath(context.extensionUri, 'media', 'sessions.svg').fsPath,
  };
  // #192: drop icons no harness uses any more, once the harness list is known. Without a registry document the
  // registry's icon URLs are unknown, and their offline copies must stay.
  void registryLoaded.then(async (result) => {
    if (!result.doc) return;
    const sources = registry.getAll().map((h) => iconSource(h));
    const removed = await icons.prune([
      fallbackIcon,
      ...sources.filter((s): s is IconSource => s !== undefined),
    ]);
    if (removed) log.info(`Harness icon cache: removed ${removed} unused file(s)`);
  });
  // Icons shown in this window stay marked as used, so other windows' prune keeps them (#192 review).
  const iconKeepAlive = setInterval(() => {
    void icons.keepAlive();
  }, ICON_KEEP_ALIVE_MS);
  context.subscriptions.push({
    dispose: () => {
      clearInterval(iconKeepAlive);
    },
  });
  // #248: the Review Branch Committee and the cap allowances its turns carry.
  const allowances = new CapAllowances();
  const committee = new Committee({
    store,
    harnesses: () =>
      registry.getEnabled().map((h) => ({
        id: h.id,
        name: h.displayName,
        presets: (h.startPresets ?? []).map((p) => ({ id: p.id, label: p.label })),
      })),
    designations: () => readDesignations(),
    allowances,
  });
  // The reviewers are cached: the chat reads them on every render (#248 review).
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('sunbeam.reviewPresets') ||
        e.affectsConfiguration('sunbeam.harnesses')
      )
        committee.invalidate();
    }),
    registry.onDidChange(() => {
      committee.invalidate();
    }),
  );
  /**
   * The prompts that need delegation (#248: they use `{{reviewPresets}}`) for a harness, per library version: the
   * `//` list asks on every chat render (#248 review).
   */
  const reviewPresetPrompts = new WeakMap<object, Map<string, Set<string>>>();
  const usesReviewPresets = (id: string, promptId: string): boolean => {
    const harnessId = store.getSession(id)?.record.harnessId;
    if (harnessId === undefined) return false;
    const lib = promptLibrary.current();
    let byHarness = reviewPresetPrompts.get(lib);
    if (!byHarness) reviewPresetPrompts.set(lib, (byHarness = new Map<string, Set<string>>()));
    let ids = byHarness.get(harnessId);
    if (!ids) {
      ids = new Set(
        lib.prompts
          .filter((p) => usedVariables(bodyFor(p, harnessId)).includes('reviewPresets'))
          .map((p) => p.id),
      );
      byHarness.set(harnessId, ids);
    }
    return ids.has(promptId);
  };
  const chat = new ChatPanelManager({
    store,
    sessions,
    broker,
    links,
    log,
    extensionUri: context.extensionUri,
    prompter: () => prompter,
    harnessDisplayName: (id) => registry.get(id)?.displayName,
    tabIcon: async (id, options) => {
      // The default icon is themed too: it is drawn in `currentColor`, which is black in a tab icon.
      const files =
        (await icons.forHarness(registry.get(id), options)) ??
        (await icons.forSource(fallbackIcon, options));
      return files && { light: vscode.Uri.file(files.light), dark: vscode.Uri.file(files.dark) };
    },
    onDidChangeHarnesses: registry.onDidChange,
    focusInfo: (id) => {
      focusInfo(id);
    },
    showProtocolLog: (id) => {
      void manager?.showProtocolLog(id);
    },
    changeSetting: async (id, optionId) => {
      await vscode.commands.executeCommand('sunbeam.changeSetting', id, optionId);
    },
    reportError: (id, err) => {
      errors.report(id, err);
    },
    editPrompt: (id, text): Promise<void> => promptEditors.openEditor(id, text),
    dictate: (): Promise<void> => dictation.start(),
    browserUsable: () => browserCommands.usable(),
    browserAttachments: (id) => browserCommands.attachments(id),
    review: (id): Promise<void> => review.run(id, 'branch'),
    reviewCommittee: (id): Promise<void> => review.runCommittee(id),
    committeeButton: (id) => {
      const block = committee.blocked(id);
      const n = committee.reviewers().length;
      return block
        ? { enabled: false, title: `Review branch with committee: ${block.reason}` }
        : {
            enabled: true,
            title: `Review branch with committee (${n} reviewer${n === 1 ? '' : 's'})`,
          };
    },
    resetSession: async (id, draft) => {
      const newId = await resetSession(id);
      if (!newId) return;
      // The old tab now shows the new session (`onDidReplaceSession`): the draft goes to its composer.
      if (draft.text) chat.setInput(newId, draft.text);
      for (const attachment of draft.attachments()) chat.attach(newId, attachment);
    },
    prompts: (id) => {
      let block: ReturnType<Committee['blocked']> | null = null;
      return composerPrompts(promptLibrary.current()).map((p) => {
        if (!usesReviewPresets(id, p.id)) return p;
        if (block === null) block = committee.blocked(id);
        return block ? { ...p, unavailable: block.reason } : p;
      });
    },
    turnFor: (id, text) => committee.turnFor(id, text),
    onDidChangePrompts: promptLibrary.onDidChange,
    usePrompt: async (id, promptId) => {
      const prompt = promptLibrary.get(promptId);
      return prompt ? promptRunner.resolve(id, prompt) : undefined;
    },
    slashFallback: async (id, text) => {
      const session = store.getSession(id);
      const enabled = vscode.workspace
        .getConfiguration('sunbeam')
        .get<boolean>('prompts.slashCommandFallback', true);
      if (!session || !enabled) return undefined;
      const match = fallbackPrompt(promptLibrary.current(), session.commands, text);
      if (!match) return undefined;
      log.info(
        `Slash command fallback: ${text.trim().split(/\s/)[0] ?? ''} → "${match.prompt.name}"`,
      );
      const resolved = await promptRunner.resolve(id, match.prompt, {
        parameters: match.parameters,
      });
      return resolved === undefined ? 'cancelled' : { text: resolved, title: match.prompt.name };
    },
    cancelTemporary: (runId) => temps.cancel(runId),
    workspaceState: context.workspaceState,
    testMode: context.extensionMode === vscode.ExtensionMode.Test,
  });
  const promptEditors: PromptEditors = new PromptEditors({
    store,
    target: chat,
    extensionUri: context.extensionUri,
    log,
    dictate: (): Promise<void> => dictation.start(),
    workspaceState: context.workspaceState,
    testMode: context.extensionMode === vscode.ExtensionMode.Test,
    improve: {
      prompts: () => transformPrompts(promptLibrary.current()),
      // Created below; read when Improve is used.
      get runs(): TemporaryRuns {
        return temporaryRuns;
      },
      prompter: () => prompter,
    },
  });
  context.subscriptions.push(
    promptLibrary.onDidChange(() => {
      promptEditors.refreshStatus();
    }),
  );
  const dictation = new Dictation(log);
  let prompter: Prompter = new VscodePrompter();
  const ideActions = new IdeActions({
    store,
    chat,
    git: gitService,
    selectedSession: () => selection.sessionId,
  });
  const promptRunner = new PromptRunner({
    store,
    git: gitService,
    prompter: () => prompter,
    committee,
  });
  context.subscriptions.push(promptRunner);
  const temporaryRuns = new TemporaryRuns({
    store,
    temps,
    runner: promptRunner,
    prompter: () => prompter,
    harnesses: () =>
      registry.getEnabled().map((h) => ({
        id: h.id,
        name: h.displayName,
        presets: (h.startPresets ?? []).map((p) => ({
          id: p.id,
          label: p.label,
          description: p.description,
        })),
        launchError: h.launchError,
      })),
    designations: () => readDesignations(),
    openChat: (id) => {
      chat.open(id);
    },
  });
  const review: ReviewActions = new ReviewActions({
    store,
    sessions,
    git: gitService,
    library: promptLibrary,
    runner: promptRunner,
    prompter: () => prompter,
    currentSession: () =>
      chat.lastActiveChat() ?? [selection.sessionId].find((id) => id && store.get(id)),
    openChat: (id) => {
      chat.open(id);
    },
    temporary: temporaryRuns,
    committee,
  });
  const promptLibraryEditors = new PromptLibraryEditors({
    library: promptLibrary,
    harnesses: () =>
      registry
        .getAll()
        .map((h) => ({ id: h.id, name: h.displayName }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    prompter: () => prompter,
    extensionUri: context.extensionUri,
    log,
    testMode: context.extensionMode === vscode.ExtensionMode.Test,
  });
  const promptLibraryPanel = new PromptLibraryPanel({
    library: promptLibrary,
    editors: promptLibraryEditors,
    prompter: () => prompter,
    workspaceState: context.workspaceState,
  });
  context.subscriptions.push(promptLibraryEditors, promptLibraryPanel);
  const harnessManager = new HarnessManager({
    registry,
    prompter: () => prompter,
    extensionUri: context.extensionUri,
    log,
    probes: harnessProbes,
    testMode,
  });
  context.subscriptions.push(harnessManager);
  const presetManager = new PresetManager({
    registry,
    probes: harnessProbes,
    mcpServers: mcpSettings,
    prompter: () => prompter,
    // Created below; only called from the panel, after activation.
    startSession: (harness, preset) => sessionsPanel.newSessionWithPreset(harness, preset),
    extensionUri: context.extensionUri,
    log,
    testMode,
  });
  context.subscriptions.push(presetManager);
  const mcpManager = new McpManager({
    registry,
    managed: managedMcpServers,
    approvals: mcpSettings.approvals,
    probes: harnessProbes,
    prompter: () => prompter,
    extensionUri: context.extensionUri,
    log,
    testMode,
  });
  context.subscriptions.push(mcpManager);
  // #183: account quota per harness; disabled or removed harnesses drop out.
  const quotaTracker = new QuotaTracker(store, (id) => {
    const def = registry.get(id);
    return def !== undefined && !def.disabled;
  });
  const quota = new QuotaView({
    tracker: quotaTracker,
    harness: (id) => registry.get(id),
    icon: (def) => icons.forHarness(def),
    iconDir,
    refresh: (id) => sessionService.refreshQuota(id),
    extensionUri: context.extensionUri,
    log,
    testMode: context.extensionMode === vscode.ExtensionMode.Test,
  });
  context.subscriptions.push(
    quotaTracker,
    quota,
    registry.onDidChange(() => {
      quotaTracker.harnessesChanged();
      quota.harnessesChanged();
    }),
  );
  const worktrees = new WorktreeService(gitService, log);
  late.delegation = new VscodeDelegation({
    store,
    registry,
    delegates,
    worktrees,
    confirm: (message, detail, action) => prompter.confirm(message, detail, action),
    logger: log,
    allowances,
  });
  const sessionsPanel = new SessionsPanel({
    store,
    sessions,
    registry,
    chat,
    selection,
    prompter: () => prompter,
    log,
    worktrees,
    workspaceState: context.workspaceState,
    globalState,
    harnessProbes,
    mcpServers: mcpSettings,
    extensionUri: context.extensionUri,
    testMode,
    temporary: { cancel: (id) => temps.cancel(id), delete: (id) => temps.delete(id) },
    delegates: { cancel: (id) => delegates.cancel(id) },
  });
  late.startInPlaceOf = (id, firstPrompt, how) =>
    sessionsPanel.startInPlaceOf(id, firstPrompt, how);
  late.uiControl = new VscodeUiControl({
    store,
    sessions,
    registry,
    library: promptLibrary,
    editors: promptLibraryEditors,
    links,
    temporaryRunsFor: (id) => temps.runningFor(id),
    openChat: (id) => {
      chat.open(id);
    },
    revealSession: async (id) => {
      await vscode.commands.executeCommand('sunbeam.showInSessionInfo', id);
    },
    openNewSessionForm: (prefill) => sessionsPanel.openNewSessionForm(prefill),
    prompter: () => prompter,
  });
  const attention = new AttentionService({
    store,
    view: sessionsPanel.treeView,
    chats: chat,
    log,
    focusSessionsView: () => vscode.commands.executeCommand('sunbeam.sessions.focus'),
  });
  const infoPanel = new InfoPanel({
    store,
    selection,
    git: gitService,
    links,
    chat,
    log,
  });
  resetSession = (id) => sessionsPanel.resetSession(id);
  focusInfo = (id) => {
    if (!store.get(id)) return;
    // Selects the session or subagent row (#103), which points the Info Panel at it.
    void sessionsPanel.select(id).then(async () => {
      await vscode.commands.executeCommand('workbench.view.extension.sunbeamInfo');
    });
  };
  // #154: actions on the GitHub Pull Requests extension's Issues and Pull Requests rows.
  const githubActions = new GitHubActions({
    store,
    chat,
    worktrees,
    promptsReady: () => promptLibrary.ready(),
    promptForBuiltin: (id) => promptLibrary.forBuiltin(id),
    openForm: (prefill, what) => sessionsPanel.newSessionWithPrefill(prefill, what),
    prompter: () => prompter,
    selectedSession: () => selection.sessionId,
  });
  context.subscriptions.push(
    sessionsPanel,
    githubActions,
    attention,
    infoPanel,
    links,
    chat,
    promptEditors,
    review,
    ideActions,
    selection,
    registerChatCommands({ store, broker, chat, selectedSession: () => selection.sessionId }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('sunbeam.showHarnesses', async () => {
      const status = registry.registryStatus;
      const items = registry.getAll().map((h) => ({
        label: `$(${h.icon && !h.icon.includes('/') ? h.icon : 'hubot'}) ${h.displayName}`,
        // The registry version does not describe a local CLI (#150).
        description: `${h.id} · ${h.source}${h.registry?.version && h.source !== 'local' ? ` · v${h.registry.version}` : ''}${h.disabled ? ' · disabled' : ''}`,
        detail: registry.describe(h),
      }));
      await vscode.window.showQuickPick(items, {
        title: 'Harnesses',
        placeHolder: status?.error
          ? `${status.error}${status.doc ? ' — showing cached registry' : ''}`
          : status?.fetchedAt
            ? `ACP Registry as of ${new Date(status.fetchedAt).toLocaleString()}`
            : 'ACP Registry not loaded yet',
        matchOnDescription: true,
        matchOnDetail: true,
      });
    }),
    vscode.commands.registerCommand('sunbeam.manageHarnesses', () => {
      harnessManager.open();
    }),
    vscode.commands.registerCommand('sunbeam.managePresets', () => {
      presetManager.open();
    }),
    vscode.commands.registerCommand('sunbeam.manageMcpServers', () => {
      mcpManager.open();
    }),
    vscode.commands.registerCommand('sunbeam.manageMcpMarketplaces', () => {
      mcpManager.open('marketplaces');
    }),
    vscode.commands.registerCommand('sunbeam.showProtocolLog', (sessionId?: unknown) =>
      manager?.showProtocolLog(typeof sessionId === 'string' ? sessionId : undefined),
    ),
    vscode.commands.registerCommand('sunbeam.resetMcpServerApprovals', async () => {
      await mcpSettings.approvals.reset();
      void vscode.window.showInformationMessage(
        'Sunbeam will ask again before passing MCP servers from .mcp.json files.',
      );
    }),
    vscode.commands.registerCommand('sunbeam.forgetAuthMethods', () =>
      forgetAuthMethods(globalState, (id) => registry.get(id)?.displayName),
    ),
    vscode.commands.registerCommand('sunbeam.refreshRegistry', async () => {
      const result = await registry.refresh(true);
      if (result.error) void vscode.window.showWarningMessage(result.error);
      else
        void vscode.window.showInformationMessage(
          `ACP Registry refreshed (${result.doc?.agents.length} agents).`,
        );
    }),
  );

  const devMode = context.extensionMode !== vscode.ExtensionMode.Production;
  void vscode.commands.executeCommand('setContext', 'sunbeam.dev', devMode);
  registerDevCommands(context, sessions, () => selection.sessionId, log);

  return {
    browserCommands,
    browserPages,
    registry,
    connections: manager,
    store,
    sessions,
    setInteractionBroker: (b) => {
      broker.setInner(b);
    },
    sessionsPanel,
    infoPanel,
    git: gitService,
    links,
    selection,
    chat,
    promptEditors,
    dictation,
    review,
    temporarySessions: temps,
    temporaryRuns,
    delegateSessions: delegates,
    delegation: late.delegation,
    promptLibrary,
    promptRunner,
    promptLibraryEditors,
    promptLibraryPanel,
    harnessManager,
    presetManager,
    mcpManager,
    quota,
    quotaTracker,
    ideActions,
    githubActions,
    setPrompter: (p) => {
      prompter = p;
    },
    worktrees,
    attention,
    harnessProbes,
    managedMcpServers,
    workspaceState: context.workspaceState,
    log,
    errors,
    simulateReload: async (options) => {
      const ids = store.topLevel().map((s) => s.id);
      await Promise.all(ids.map((id) => sessionService.close(id).catch(() => undefined)));
      store.flush();
      await records.flush();
      await transcripts.flush();
      for (const id of ids) store.removeSession(id);
      store.flush();
      const registryRefreshed = options?.resetRegistry ? registry.resetForTests() : undefined;
      const result = await restoreAndReconnect();
      return registryRefreshed ? { ...result, registryRefreshed } : result;
    },
  };
}

/**
 * Writes pending records and transcript caches first, then `session/close` for every session (when the agent
 * supports it, with a short timeout) and stops the agent processes.
 */
export async function deactivate(): Promise<void> {
  await sessions?.dispose();
  await manager?.dispose();
  manager = undefined;
  sessions = undefined;
}
