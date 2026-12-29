/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import * as vscode from 'vscode';
import { type LinkService } from '../links/LinkService';
import { getConfig, nextMode } from '../model/config';
import { type KeyValueStore } from '../model/persistence';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { type TrackingBroker } from '../model/TrackingBroker';
import {
  type PromptAttachment,
  type QueuedPrompt,
  type TurnScope,
  type SessionNode,
  userDriven,
} from '../model/types';
import { type TranscriptTarget } from '../model/transcriptSearch';
import { errorMessage, type Logger } from '../util/logger';
import { LatestRequest } from '../util/latest';
import { ImageRegistry, imageSync } from './imageRegistry';
import {
  chatImageKeys,
  chatItemIdOf,
  chatItems,
  chatView,
  delegationOf,
  nodeTitle,
  reviewFinding,
  fileCardSource,
  reviewFindings,
  walkthroughFile,
  titleLink,
  type ChatContext,
} from './chatPresentation';
import {
  findingFingerprint,
  fixFindingsPrompt,
  fixFindingsTitle,
  fixPrompt,
  requestedFindings,
} from './reviewFindings';
import { FileExistenceCache, isFileInRoots } from './fileExistence';
import {
  DEFAULT_INLINE_LIMIT_MB,
  disposeEmbeddedFiles,
  FileFactsCache,
  writeChatImage,
} from './fileCards';
import { runFileAction } from './fileActions';
import { type Prompter } from '../views/Prompter';
import { type PromptTarget } from './promptEditor';
import { VscodeSerializedTabs } from './vscodeSerializedTabs';
import { isString, parseWebviewMessage } from './webviewMessages';
import { imageAttachmentProblem, imagesNotRestoredNotice } from './imageAttachments';
import { restoreNotices } from '../model/queuePersistence';
import {
  imageDataUri,
  imageMimeForName,
  MAX_IMAGE_FILE_BYTES,
  MAX_IMAGES,
  NO_IMAGES_NOTICE,
  TOO_MANY_IMAGES_NOTICE,
} from './webview/images';
import {
  type AttachmentView,
  type ChatItem,
  type CommitteeButton,
  type ComposerPrompt,
  type HostMessage,
  type RenderedComposer,
  type RenderedImages,
  type RenderedFileCard,
  type RenderedItem,
  type RenderedMarkdown,
  type RenderedScroll,
  type RenderedSuggestions,
  type RenderedTheme,
  type RenderedToolGroup,
  type RenderedUsage,
  type RenderedButton,
  type TestFile,
  type RenderedHeaderToggle,
  type RenderedTooltip,
  type WebviewMessage,
} from './webview/protocol';

export const CHAT_VIEW_TYPE = 'sunbeam.chat';
/** workspaceState key for open chat tabs (#281: identify un-deserialized background tabs after reload). */
export const OPEN_CHAT_TABS_KEY = 'sunbeam.openChatTabs';
/** workspaceState key for unsent chat composer drafts mirrored from webviews (#281). */
export const CHAT_DRAFTS_KEY = 'sunbeam.chatDrafts';
const SHOW_TOOL_CALLS = 'chat.showToolCalls';
/** File cards' inline limit in MB (#187). */
const INLINE_CONTENT_LIMIT = 'chat.inlineContentLimit';
const SHOW_WALKTHROUGHS = 'chat.showWalkthroughs';
const SHOW_PLANS = 'chat.showPlans';
/** #88: show agents' follow-up prompt suggestions (also decides the capability new connections advertise). */
const PROMPT_SUGGESTIONS = 'chat.promptSuggestions';
/** The chat settings the header toggles (#81, #120); every open chat follows them at once. */
const CHAT_TOGGLES = [SHOW_TOOL_CALLS, SHOW_WALKTHROUGHS, SHOW_PLANS];

function chatFlag(key: string): boolean {
  return vscode.workspace.getConfiguration('sunbeam').get<boolean>(key, true);
}

/** Flips the setting where it is set: a workspace value would hide a user-level change. */
async function toggleChatFlag(key: string): Promise<void> {
  const config = vscode.workspace.getConfiguration('sunbeam');
  const info = config.inspect<boolean>(key);
  const target =
    info?.workspaceFolderValue !== undefined
      ? vscode.ConfigurationTarget.WorkspaceFolder
      : info?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
  await config.update(key, !chatFlag(key), target);
}

/** Chat editor tabs, one per session or subagent (overview D6, §6.3). */
export interface ChatPanels {
  isOpen(sessionId: string): boolean;
  /** The node's chat tab is open and visible. */
  isVisible(sessionId: string): boolean;
  /**
   * Opens the node's chat tab, or reveals it if it is already open; with `preserveFocus` the focus stays where it
   * is (a single click in the Sessions panel, #98).
   */
  open(sessionId: string, options?: OpenChatOptions): void;
  /** Reveals an existing tab; never creates one. Returns false when the node has no tab. */
  reveal(sessionId: string, preserveFocus: boolean): boolean;
  /** Adds an attachment to the node's composer (opens the tab). */
  attach(sessionId: string, attachment: PromptAttachment): void;
  /** The node whose chat tab is the active editor now, if any (#62). */
  activeChat(): string | undefined;
  /** The node whose chat tab was active last (it may be closed since), if it still exists (#62). */
  lastActiveChat(): string | undefined;
}

export interface OpenChatOptions {
  /** Scroll to the card of this permission / elicitation request. */
  scrollToRequest?: string | undefined;
  /** Scroll to this transcript entry (#77: a search result), also once a history replay brings it back. */
  scrollToItem?: TranscriptTarget | undefined;
  preserveFocus?: boolean | undefined;
  /** Editor group to open the tab in when creating a new panel (#281). */
  viewColumn?: vscode.ViewColumn | undefined;
}

/**
 * How long a transcript scroll target waits for its item to appear in the chat once the session is settled (not
 * reconnecting or replaying history; while it is, the target is kept).
 */
const PENDING_SCROLL_MS = 30_000;

type ScrollTarget =
  | { kind: 'request'; key: string }
  | {
      kind: 'item';
      item: TranscriptTarget;
      until: number;
      /** The chat item last scrolled to; a replay rebuilds the chat with new IDs, and then it scrolls again. */
      scrolledTo?: string | undefined;
    };

export interface ChatPanelDeps {
  store: SessionStore;
  sessions: SessionService;
  broker: TrackingBroker;
  links: LinkService;
  log: Logger;
  extensionUri: vscode.Uri;
  /** Dialogs for file cards (#187): Save As and opening a file outside the session's folders. */
  prompter: () => Prompter;
  harnessDisplayName(harnessId: string): string | undefined;
  /**
   * The chat tab icon for a harness (overview §6.3), from files cached on disk; undefined keeps the default.
   * `onDidChangeHarnesses` re-applies it to open tabs (the registry may load after the tabs were restored).
   */
  tabIcon?(
    harnessId: string,
    options?: { archived?: boolean | undefined },
  ): Promise<TabIcon | undefined>;
  onDidChangeHarnesses?: vscode.Event<void> | undefined;
  /** Shows the node in the Sessions and Session Info panels. */
  focusInfo(nodeId: string): void;
  showProtocolLog(sessionId: string): void;
  /** The Sessions panel's QuickPick for a setting (#37): `sunbeam.changeSetting`. */
  changeSetting(sessionId: string, optionId: string): Promise<void>;
  /** Reports a failed action (throttled toast, details in the logs). */
  reportError(sessionId: string, err: unknown): void;
  /** The composer's Edit button (#94): opens the prompt editor with the composer's text. */
  editPrompt?(sessionId: string, text: string): Promise<void>;
  /** The composer's mic button (#89, #128): starts the OS dictation; the webview has focused the input. */
  dictate?(): Promise<void>;
  /**
   * `@browser` (#71): whether the `@` picker offers a browser page, and the page's attachments (screenshot, title,
   * URL, console errors); undefined when cancelled.
   */
  browserUsable?(): boolean;
  browserAttachments?(sessionId: string): Promise<PromptAttachment[] | undefined>;
  /** The composer's Review button (#82): Review branch on this session (#248). */
  review?(sessionId: string): Promise<void>;
  /** The composer's Review Branch Committee button (#248). */
  reviewCommittee?(sessionId: string): Promise<void>;
  /** #248: the committee button's state for a session; without it, disabled. */
  committeeButton?(sessionId: string): CommitteeButton;
  /**
   * The composer's Reset button (#180): a new session takes this one's place; the draft (text and attachments)
   * goes to the new session's composer. `attachments` is read once the new session is up: IDE actions may add some
   * while it starts (the composer itself is disabled meanwhile).
   */
  resetSession?(
    sessionId: string,
    draft: { text: string; attachments: () => PromptAttachment[] },
  ): Promise<void>;
  /** The Prompt Library prompts the composer offers after `//` (#131) in a session, and when they change. */
  prompts?(sessionId: string): ComposerPrompt[];
  onDidChangePrompts?: vscode.Event<void> | undefined;
  /** A prompt's text for the session, its variables filled; undefined when cancelled or impossible (#131). */
  usePrompt?(sessionId: string, promptId: string): Promise<string | undefined>;
  /**
   * #248: what the turn of a prompt sent with `text` carries (the committee's cap allowance), for every send: the
   * `//` list, a prompt inserted from it and sent by hand, the slash-command fallback.
   */
  turnFor?(sessionId: string, text: string): TurnScope | undefined;
  /**
   * The slash-command fallback (#223): the library prompt's text for a `/command` the agent does not offer;
   * undefined to send `text` as typed; `cancelled` when the prompt's question was cancelled (nothing is sent).
   */
  slashFallback?(
    sessionId: string,
    text: string,
  ): Promise<{ text: string; title?: string | undefined } | 'cancelled' | undefined>;
  /** Cancels a temporary session's run (#134), by run id: the card's Cancel. */
  cancelTemporary?(runId: string): Promise<void>;
  /** Persists open chat tab layout so un-deserialized background tabs are not duplicated after reload (#281). */
  workspaceState?: KeyValueStore | undefined;
  /** Integration tests: webviews report what they render and accept `test*` messages. */
  testMode?: boolean | undefined;
}

/** Runs `start` after the session's earlier sends have started; resolves when its own turn is done (#223). */
type SendInOrder = (
  sessionId: string,
  start: () => Promise<{ done: Promise<void> } | undefined>,
) => Promise<void>;

interface TabIcon {
  light: vscode.Uri;
  dark: vscode.Uri;
}

/** #248: settings the Review Branch Committee button depends on (its presets, delegation, the harnesses). */
const COMMITTEE_SETTINGS = ['reviewPresets', 'mcp.delegation', 'harnesses'];

/** Messages that prompt or reconfigure the session: refused for temporary and delegate sessions (#134, #29). */
const USER_DRIVEN_ONLY: ReadonlySet<WebviewMessage['type']> = new Set<WebviewMessage['type']>([
  'send',
  'usePrompt',
  'editPrompt',
  'review',
  'reviewCommittee',
  'resetSession',
  'fixFinding',
  'fixFindings',
  'applySetting',
  'cycleMode',
  'changeSetting',
  'reconnect',
  'archive',
]);

export interface RenderedChat {
  items: RenderedItem[];
  title: string;
  composerVisible: boolean;
  composerEnabled: boolean;
  /** Text of the queued prompts, oldest first. */
  queued: string[];
  /** #291: the agent's suggestion shown as grey text in the empty input; '' when none. */
  promptSuggestion: string;
  banner: string;
  scroll: RenderedScroll;
  /** Header settings as `Label: value` (#37). */
  settings: string[];
  theme: RenderedTheme;
  /** The tool calls' lines (#81, #233). */
  toolGroups: RenderedToolGroup[];
  /** The header's tool calls toggle (#81, #231). */
  toolToggle?: RenderedHeaderToggle | undefined;
  /** The header's walkthrough toggle (#120). */
  walkthroughToggle?: RenderedHeaderToggle | undefined;
  /** The header's plan toggle (#122). */
  planToggle?: RenderedHeaderToggle | undefined;
  /** The drawn tooltip on screen (#125). */
  tooltip?: RenderedTooltip | undefined;
  /** Header and composer buttons with the serial of their element (#120): kept across updates. */
  buttons: RenderedButton[];
  /** The composer's button row (#91). */
  composer?: RenderedComposer | undefined;
  /** The slash-command completion popup (#80), and the argument hint shown in the input. */
  suggestions?: RenderedSuggestions | undefined;
  input: string;
  /** The composer's input has the focus (#128). */
  inputFocused: boolean;
  /** The caret's offset in the input (#291). */
  inputCaret: number;
  inputHint: string;
  /** Attachment chip labels (#62). */
  attachments: string[];
  /** The notice under the composer (#59; empty when none). */
  composerNotice?: string | undefined;
  /** The header's context usage bar; undefined when hidden. */
  usage?: RenderedUsage | undefined;
  /** Inline images and placeholders (#59). */
  images?: RenderedImages | undefined;
  /** File cards (#187), in transcript order. */
  fileCards?: RenderedFileCard[] | undefined;
  /** Buttons without a hover tooltip (#108); should be empty. */
  untitledButtons: string[];
  /** Item ids the webview keeps review state for (#164); only items in the chat. */
  findingState: string[];
  /** Highlighting, math, Mermaid and CSP violations (#69). */
  markdown?: RenderedMarkdown | undefined;
}

/** Strict CSP: nothing by default; our bundle's script (nonce) and the extension's dist folder only. */
export function chatHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
  // Loaded by the webview on the first Mermaid diagram (#69), with the same nonce.
  const mermaid = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'mermaid.js'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
    // Inline audio players on file cards (#188): `data:` URIs of accepted audio types only.
    'media-src data:',
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="sunbeam-mermaid" content="${mermaid.toString()}">
<link rel="stylesheet" nonce="${nonce}" href="${style.toString()}">
<title>Chat</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

const UPDATE_DELAY_MS = 30;

/** One chat tab. Sends a snapshot when the webview (re)loads, then only changed items. */
class ChatPanel implements vscode.Disposable {
  private ready = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** JSON of each item as last sent, by id; order as last sent. */
  private sent = new Map<string, string>();
  private sentOrder: string[] = [];
  /** Image keys whose data the webview has (#59). */
  private readonly sentImages = new Set<string>();
  private readonly attachments = new Map<string, { label: string; attachment: PromptAttachment }>();
  private attachmentSeq = 0;
  private pendingScroll: ScrollTarget | undefined;
  /** Composer text to set once the webview is ready (#94). */
  private pendingInput: { text: string; onlyIfEmpty: boolean } | undefined;
  /** Test mode: the last `rendered` report (cleared while the webview is not loaded). */
  rendered: RenderedChat | undefined;
  /** Test messages not acknowledged yet, by sequence; re-sent after every `ready` (the page may reload). */
  private readonly testMessages = new Map<number, HostMessage>();
  private testSeq = 0;
  private readonly disposables: { dispose(): void }[] = [];
  /** Closed, or replaced by a tab for another session (#178): nothing is posted any more. */
  private disposed = false;

  constructor(
    readonly sessionId: string,
    readonly panel: vscode.WebviewPanel,
    private readonly deps: ChatPanelDeps,
    private readonly ctx: ChatContext,
    private readonly openChat: (sessionId: string) => void,
    private readonly onDispose: () => void,
    /** The session's send order, shared with sends made while the session has no chat tab (#223). */
    private readonly sendInOrder: SendInOrder,
    /**
     * Files (`<itemId>/<path>`) outside the session's folders the user agreed to open (#187, #210); kept by the
     * manager, so closing and reopening the tab does not ask again (item ids are unique in the window).
     */
    private readonly confirmedOutside: Set<string> = new Set(),
    /** Mirrors unsent composer drafts to host workspaceState (#281). */
    private readonly onDraft: (text: string) => void = () => undefined,
  ) {
    const dist = vscode.Uri.joinPath(deps.extensionUri, 'dist');
    panel.webview.options = { enableScripts: true, localResourceRoots: [dist] };
    panel.webview.html = chatHtml(panel.webview, dist, randomBytes(16).toString('base64'));
    this.updateTitle();
    this.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => {
        void this.receive(raw);
      }),
      panel.onDidChangeViewState((e) => {
        // Hidden webviews are destroyed (no retainContextWhenHidden); they send `ready` when shown again.
        if (!e.webviewPanel.visible) {
          this.ready = false;
          this.rendered = undefined;
        } else this.markSeen();
      }),
      panel.onDidDispose(() => {
        this.dispose();
      }),
    );
    this.markSeen();
  }

  private node(): SessionNode | undefined {
    return this.deps.store.get(this.sessionId);
  }

  post(message: HostMessage): void {
    // A closed tab gets nothing (a file picker can answer after it closed; #188 review).
    if (this.disposed) return;
    // Until the (re)loaded webview says `ready`, messages are dropped: its snapshot covers them.
    if (!this.ready && message.type !== 'snapshot') return;
    void this.panel.webview.postMessage(message);
  }

  /** The node's title, prefixed with "● " while it needs the user (phase 7 §4). */
  updateTitle(): void {
    const needsYou = this.node()?.state === 'requires_action';
    this.panel.title = `${needsYou ? '● ' : ''}${nodeTitle(this.deps.store, this.sessionId)}`;
  }

  /** Test mode: a click or input, delivered once the webview has the element (re-sent after reloads). */
  sendTest(
    message:
      | { type: 'testClick'; selector: string; detail?: number | undefined }
      | { type: 'testInput'; text: string }
      | { type: 'testScroll'; to: 'top' | 'bottom' }
      | {
          type: 'testKey';
          key: string;
          shift?: boolean | undefined;
          mod?: boolean | undefined;
          alt?: boolean | undefined;
          code?: string | undefined;
        }
      | { type: 'testHover'; selector: string; still?: boolean | undefined }
      | { type: 'testWidth'; width?: number | undefined }
      | { type: 'testPaste'; files: TestFile[]; data?: Record<string, string> | undefined }
      | { type: 'testDrop'; files?: TestFile[] | undefined; uris?: string[] | undefined },
  ): void {
    const seq = ++this.testSeq;
    const full: HostMessage = { ...message, seq };
    this.testMessages.set(seq, full);
    this.post(full);
  }

  /** The webview is about to (re)load (revealing a hidden tab): hold messages until it is `ready`. */
  reloading(): void {
    this.ready = false;
    this.rendered = undefined;
  }

  /** Calls `onActive` when this tab becomes active and `onVisible` whenever it becomes visible (#281). */
  trackViewState(onActive: () => void, onVisible: () => void): void {
    this.disposables.push(
      this.panel.onDidChangeViewState((e) => {
        if (e.webviewPanel.active) onActive();
        if (e.webviewPanel.visible) onVisible();
      }),
    );
  }

  markSeen(): void {
    if (this.panel.visible && this.deps.store.isUnseen(this.sessionId))
      this.deps.sessions.markViewed(this.sessionId);
  }

  scheduleUpdate(): void {
    if (!this.ready || this.timer || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sendUpdate();
    }, UPDATE_DELAY_MS);
  }

  private sendSnapshot(): void {
    const node = this.node();
    if (!node) {
      this.post({ type: 'gone', reason: 'This session no longer exists.' });
      return;
    }
    const items = chatItems(this.ctx, node);
    this.sent = new Map(items.map((i) => [i.id, JSON.stringify(i)]));
    this.sentOrder = items.map((i) => i.id);
    // A snapshot renders the chat afresh: the webview starts its image data over too.
    this.sentImages.clear();
    this.sendImages(items, items, true);
    this.post({ type: 'snapshot', view: this.view(node), items });
    this.postAttachments();
    if (this.pendingInput) {
      this.post({ type: 'setInput', ...this.pendingInput });
      this.pendingInput = undefined;
    }
    this.takeRestoredDraft();
    // A new snapshot renders the chat afresh: scroll to the target again.
    if (this.pendingScroll?.kind === 'item') this.pendingScroll.scrolledTo = undefined;
    this.scrollToPending();
  }

  private sendUpdate(): void {
    const node = this.node();
    if (!node) {
      this.post({ type: 'gone', reason: 'This session no longer exists.' });
      return;
    }
    const items = chatItems(this.ctx, node);
    const changed: ChatItem[] = [];
    const next = new Map<string, string>();
    for (const item of items) {
      const json = JSON.stringify(item);
      next.set(item.id, json);
      if (this.sent.get(item.id) !== json) changed.push(item);
    }
    const order = items.map((i) => i.id);
    const orderChanged =
      order.length !== this.sentOrder.length || order.some((id, i) => this.sentOrder[i] !== id);
    this.sent = next;
    this.sentOrder = order;
    this.sendImages(items, changed);
    this.post({
      type: 'update',
      view: this.view(node),
      items: changed,
      ...(orderChanged ? { order } : {}),
    });
    this.takeRestoredDraft();
    this.updateTitle();
    this.scrollToPending();
  }

  private view(node: SessionNode) {
    const view = chatView(this.ctx, node);
    return {
      ...view,
      composer: chatFlag(PROMPT_SUGGESTIONS)
        ? view.composer
        : { ...view.composer, promptSuggestions: [] },
      showToolCalls: chatFlag(SHOW_TOOL_CALLS),
      showWalkthroughs: chatFlag(SHOW_WALKTHROUGHS),
      showPlans: chatFlag(SHOW_PLANS),
      testMode: this.deps.testMode === true,
    };
  }

  scrollToRequest(key: string): void {
    this.pendingScroll = { kind: 'request', key };
    this.scrollToPending();
  }

  scrollToItem(item: TranscriptTarget): void {
    this.pendingScroll = { kind: 'item', item, until: Date.now() + PENDING_SCROLL_MS };
    this.scrollToPending();
  }

  /**
   * Scrolls to the pending target once the webview is ready and shows it; else it stays pending. A transcript
   * target is kept while the session reconnects or replays its history (opening a restored session reconnects
   * it): the replay replaces the cached transcript the chat scrolled to, so it scrolls again once the item is back.
   */
  private scrollToPending(): void {
    const target = this.pendingScroll;
    const node = this.node();
    if (!target || !node || !this.ready) return;
    if (target.kind === 'request') {
      const itemId = chatItems(this.ctx, node).find((i) => 'key' in i && i.key === target.key)?.id;
      if (!itemId) return;
      this.pendingScroll = undefined;
      this.post({ type: 'scrollTo', itemId });
      return;
    }
    const phase = this.reconnectPhase();
    if (phase) target.until = Date.now() + PENDING_SCROLL_MS;
    else if (Date.now() > target.until) {
      this.pendingScroll = undefined;
      return;
    }
    // While the replay streams, the chat below the item is still growing: scroll once it has ended.
    if (phase === 'replaying') return;
    const itemId = chatItemIdOf(node, target.item);
    if (!itemId) return;
    if (!phase) this.pendingScroll = undefined;
    if (itemId === target.scrolledTo) return;
    target.scrolledTo = itemId;
    this.post({ type: 'scrollTo', itemId });
  }

  /**
   * Where the node's session is in a reconnect: `launching` (the agent is starting; the chat still shows the cached
   * history, which a replay may replace), `replaying` (the history is being rebuilt), or undefined when settled.
   */
  private reconnectPhase(): 'launching' | 'replaying' | undefined {
    const root = this.deps.store.rootOf(this.sessionId);
    if (!root) return undefined;
    if (this.deps.store.isReplaying(root.id)) return 'replaying';
    return root.issue?.kind === 'reconnecting' ? 'launching' : undefined;
  }

  addAttachment(attachment: PromptAttachment): void {
    this.attachments.set(`a${++this.attachmentSeq}`, { label: attachment.name, attachment });
    this.postAttachments();
  }

  /** Replaces the composer's text (#94), now or once the (re)loaded webview is ready. */
  setInput(text: string, onlyIfEmpty: boolean): void {
    if (this.ready) this.post({ type: 'setInput', text, onlyIfEmpty });
    else this.pendingInput = { text, onlyIfEmpty };
  }

  /**
   * Sends a prompt with the given (or all) attachments, like the composer's Send; with `steer`, into the running
   * turn like its Steer button (#84).
   */
  async submit(
    text: string,
    attachmentIds?: string[],
    steer = false,
    options: { fallback?: boolean } = {},
  ): Promise<void> {
    // Taken at once, so a message sent while a slash-command fallback asks a question (#223) can't take them.
    const attachments = (attachmentIds ?? [...this.attachments.keys()])
      .map((id) => this.attachments.get(id)?.attachment)
      .filter((a): a is PromptAttachment => a !== undefined);
    this.attachments.clear();
    this.postAttachments();
    this.onDraft('');
    await this.sendInOrder(this.sessionId, async () => {
      // A Prompt Library prompt picked with `//` is already resolved: its text is sent as it is (#223).
      const resolved =
        options.fallback === false ? { text } : await this.resolveFallback(text, attachments);
      if (resolved === undefined) return undefined;
      // A fallback prompt shows collapsed under its name (#231).
      const opts = { title: resolved.title };
      return {
        done: steer
          ? this.deps.sessions.steer(this.sessionId, resolved.text, attachments, opts)
          : this.deps.sessions.submit(this.sessionId, resolved.text, attachments, {
              ...opts,
              turn: this.deps.turnFor?.(this.sessionId, resolved.text),
            }),
      };
    });
  }

  /**
   * The text to send for `text` (#223): the library prompt's for an unadvertised slash command, with its name
   * (#231), else `text`; undefined when the prompt's question was cancelled, and the command and its attachments are given back.
   */
  private async resolveFallback(
    text: string,
    attachments: PromptAttachment[],
  ): Promise<{ text: string; title?: string | undefined } | undefined> {
    const fallback = await this.deps.slashFallback?.(this.sessionId, text);
    if (fallback !== 'cancelled') return fallback ?? { text };
    this.restoreDraft(text, attachments);
    return undefined;
  }

  /**
   * Gives back a prompt that was not sent (#223: a cancelled fallback question), keeping what was typed since: its
   * text goes above the draft and its attachments pass the usual checks.
   */
  restoreDraft(text: string, attachments: PromptAttachment[]): void {
    if (this.ready) this.restoreInput({ id: 'not-sent', text, attachments });
    else {
      for (const a of attachments) this.addAttachment(a);
      this.setInput(text, true);
    }
  }

  /**
   * Puts a prompt back into the composer: its text above what is typed, its attachments as chips. `handed` (#316):
   * the store keeps it saved until the webview reports its composer draft with this id.
   */
  private restoreInput(prompt: QueuedPrompt, handed = false): void {
    // Images pass the same checks as pasted ones (#59): merged queued prompts can bring back more than the limit,
    // and the agent may no longer accept images (it reconnected with other options).
    let images = this.imageCount();
    const dropped: string[] = [];
    let reason = '';
    for (const a of prompt.attachments) {
      if (a.image) {
        const problem = imageAttachmentProblem({
          acceptsImages: this.acceptsImages(),
          imageCount: images,
          mimeType: a.image.mimeType,
          data: a.image.data,
        });
        if (problem) {
          dropped.push(a.name);
          reason ||= problem;
          continue;
        }
        images++;
      }
      this.addAttachment(a);
    }
    const restoreId = handed && prompt.text.trim() !== '' ? prompt.id : undefined;
    this.post({ type: 'restoreInput', text: prompt.text, ...(restoreId ? { restoreId } : {}) });
    // Nothing for the webview's draft to save: the saved copy may go now.
    if (handed && !restoreId) this.deps.store.confirmHandedDraft(this.sessionId, prompt.id);
    // #316: what a window reload left out, or a prompt that may have been sent already: shown until dismissed.
    const restored = restoreNotices(prompt);
    const notices = [
      ...restored,
      ...(dropped.length ? [imagesNotRestoredNotice(dropped, reason)] : []),
    ];
    if (notices.length) this.notice(notices.join(' '), restored.length > 0);
  }

  /** Queued prompts handed back by a cancel or a disconnect, once the webview can show them. */
  private takeRestoredDraft(): void {
    if (!this.ready) return;
    const draft = this.deps.store.takeRestoredDraft(this.sessionId);
    if (draft) this.restoreInput(draft, true);
  }

  /**
   * Image data (#59), before the items that show it: what the changed items show that the webview does not have
   * yet, and which keys no item shows any more (the webview drops their data). `reset`: a snapshot, the webview
   * starts over.
   */
  private sendImages(
    items: readonly ChatItem[],
    changed: readonly ChatItem[],
    reset = false,
  ): void {
    const { send, drop } = imageSync(this.sentImages, chatImageKeys(items), chatImageKeys(changed));
    const images: { key: string; mimeType: string; data: string }[] = [];
    for (const key of send) {
      const image = this.ctx.images?.get(key);
      if (!image) continue;
      this.sentImages.add(key);
      images.push({ key, ...image });
    }
    for (const key of drop) this.sentImages.delete(key);
    if (images.length || drop.length || reset)
      this.post({
        type: 'images',
        images,
        ...(drop.length ? { drop } : {}),
        ...(reset ? { reset: true } : {}),
      });
  }

  private postAttachments(): void {
    const attachments: AttachmentView[] = [...this.attachments].map(([id, a]) => {
      const image = a.attachment.image;
      const thumbnail = image && imageDataUri(image.mimeType, image.data);
      return { id, label: a.label, ...(thumbnail ? { thumbnail } : {}) };
    });
    if (this.ready) this.post({ type: 'attachments', attachments });
  }

  private ownsToolCall(toolCallId: string): SessionNode | undefined {
    const node = this.node();
    return node?.toolCalls.has(toolCallId) ? node : undefined;
  }

  private ownsRequest(key: string): boolean {
    return this.node()?.pendingRequests.some((r) => r.key === key) ?? false;
  }

  /** A message from the webview (untrusted): parsed, then handled; failures are reported, never thrown. */
  async receive(raw: unknown): Promise<void> {
    const msg = parseWebviewMessage(raw);
    if (!msg) {
      this.deps.log.warn(`Ignored an invalid chat webview message for ${this.sessionId}`);
      return;
    }
    try {
      await this.handle(msg);
    } catch (err) {
      this.deps.reportError(this.sessionId, err);
    }
  }

  private async handle(msg: WebviewMessage): Promise<void> {
    const { deps } = this;
    // The webview is untrusted: a read-only chat (temporary or delegate session) never prompts or reconfigures.
    const session = deps.store.getSession(this.sessionId);
    if (USER_DRIVEN_ONLY.has(msg.type) && session && !userDriven(session.record)) {
      deps.log.warn(`Chat ${this.sessionId}: ${msg.type} ignored, the session is read-only`);
      return;
    }
    // #180: the queue moves to the session taking this one's place; it can't be edited meanwhile.
    if ((msg.type === 'editQueued' || msg.type === 'removeQueued') && session?.replacing) return;
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        this.sendSnapshot();
        for (const pending of this.testMessages.values()) this.post(pending);
        return;
      case 'send':
        await this.submit(msg.text, msg.attachmentIds, msg.steer === true);
        return;
      case 'editPrompt':
        if (deps.store.getSession(this.sessionId) && deps.editPrompt)
          await deps.editPrompt(this.sessionId, msg.text);
        return;
      case 'dictate':
        if (deps.dictate) await deps.dictate();
        return;
      case 'review':
        if (deps.store.getSession(this.sessionId) && deps.review) await deps.review(this.sessionId);
        return;
      case 'reviewCommittee':
        if (deps.store.getSession(this.sessionId) && deps.reviewCommittee)
          await deps.reviewCommittee(this.sessionId);
        return;
      case 'resetSession':
        try {
          if (deps.store.getSession(this.sessionId) && deps.resetSession)
            await deps.resetSession(this.sessionId, {
              text: msg.draft,
              attachments: () => [...this.attachments.values()].map((a) => a.attachment),
            });
        } finally {
          // The webview froze its composer on the click: no reset (or a failed one) must leave it frozen.
          this.scheduleUpdate();
        }
        return;
      case 'draft':
        this.onDraft(msg.text);
        // #316: the composer's draft (#281) now holds a restored prompt: its own saved copy may go.
        if (msg.restoreId) this.deps.store.confirmHandedDraft(this.sessionId, msg.restoreId);
        return;
      case 'usePrompt': {
        if (!deps.store.getSession(this.sessionId) || !deps.usePrompt) return;
        // Cancelled (undefined) or failed: the typed text stays and the list opens again.
        let text: string | undefined;
        try {
          text = await deps.usePrompt(this.sessionId, msg.id);
        } finally {
          if (text === undefined) this.post({ type: 'promptNotUsed' });
        }
        if (text === undefined) return;
        this.setInput(msg.send ? '' : text, false);
        if (msg.send) await this.submit(text, msg.attachmentIds, false, { fallback: false });
        return;
      }
      case 'openFinding': {
        const node = this.node();
        const found = node && reviewFinding(this.ctx, node, msg.itemId, msg.index);
        // Re-check the path: the rendered link may be stale, and the webview is untrusted.
        if (found?.path && (await isFileInRoots(found.path, found.roots)))
          await deps.links.openLocation(found.path, found.finding.line);
        return;
      }
      case 'openTurnFile': {
        const node = this.node();
        const file = node && walkthroughFile(node, msg.itemId, msg.index);
        if (node && file) await deps.links.openFileDiff(node.id, file);
        return;
      }
      case 'fixFinding': {
        const node = this.node();
        const found =
          node?.kind === 'session' && reviewFinding(this.ctx, node, msg.itemId, msg.index);
        // Only the finding the user saw: the answer may have changed under the card (#164).
        if (found && findingFingerprint(found.finding) === msg.key)
          await deps.sessions.submit(this.sessionId, fixPrompt(found.finding), [], {
            title: fixFindingsTitle(1),
          });
        return;
      }
      case 'fixFindings': {
        const node = this.node();
        const all =
          node?.kind === 'session' && node.connected ? reviewFindings(node, msg.itemId) : undefined;
        // Card order, each once; a stale or forged index, or a finding that changed since it was rendered (the
        // answer still streaming), refuses the whole request.
        const findings = all && requestedFindings(all, msg.indices, msg.keys);
        // Answered before the prompt runs (submit lasts the whole turn): the webview keeps its selection
        // unless the findings were handed to the session.
        this.post({ type: 'findingsSent', itemId: msg.itemId, sent: findings !== undefined });
        if (findings)
          await deps.sessions.submit(this.sessionId, fixFindingsPrompt(findings), [], {
            title: fixFindingsTitle(findings.length),
          });
        return;
      }
      case 'applySetting':
        // Not a settings command (any more, e.g. the agent dropped it): it goes to the agent as typed.
        if (!(await deps.sessions.applySettingsCommand(this.sessionId, msg.text)))
          await deps.sessions.submit(this.sessionId, msg.text, []);
        return;
      case 'editQueued': {
        const queued = deps.sessions.takeQueuedPrompt(this.sessionId, msg.id);
        if (queued) this.restoreInput(queued);
        return;
      }
      case 'removeQueued':
        deps.sessions.takeQueuedPrompt(this.sessionId, msg.id);
        return;
      case 'cancel':
        await deps.sessions.cancel(this.sessionId);
        return;
      case 'cycleMode': {
        const session = deps.store.getSession(this.sessionId);
        const next = session?.connected ? nextMode(session) : undefined;
        if (next) await deps.sessions.setConfig(this.sessionId, next.optionId, next.value);
        return;
      }
      case 'mentionFile':
        await this.pickFile();
        return;
      case 'removeAttachment':
        this.attachments.delete(msg.id);
        this.postAttachments();
        return;
      case 'attachImage':
        this.attachImage(msg.name, msg.mimeType, msg.data, msg.uri);
        return;
      case 'dropUris':
        await this.attachDropped(msg.uris);
        return;
      case 'fileAction': {
        const node = this.node();
        const found = node && fileCardSource(this.ctx, node, msg.itemId, msg.index, msg.ref);
        if (!node || !found) return;
        if (found === 'changed') {
          // The card was replaced after it was shown (#210): act only on what the user saw.
          deps.log.info(
            `File card ${msg.itemId}/${String(msg.index)} changed; ${msg.action} refused`,
          );
          vscode.window.setStatusBarMessage('The file changed; click it again', 4000);
          return;
        }
        await runFileAction(found.source, found.roots, msg.action, {
          logger: deps.log,
          cwd: this.ctx.store.effectiveRoots(node.id)?.cwd,
          prompter: deps.prompter(),
          confirmOutside: async (file) => {
            // Asked once per item and path (#187, #210).
            if (this.confirmedOutside.has(found.confirmKey)) return true;
            const ok = await deps
              .prompter()
              .confirm(
                `${path.basename(file)} is outside this session's folders.`,
                `${file}\n\nThe agent sent it. Open it anyway?`,
                'Open',
              );
            if (ok) this.confirmedOutside.add(found.confirmKey);
            return ok;
          },
          checked: (file) => {
            this.ctx.fileFacts?.markChecked(file);
          },
        });
        return;
      }
      case 'openImage':
        await openImage(msg.mimeType, msg.data, this.deps.log);
        return;
      case 'openLocation': {
        const location = this.ownsToolCall(msg.toolCallId)?.toolCalls.get(msg.toolCallId)
          ?.locations[msg.index];
        if (location) await deps.links.openLocation(location.path, location.line);
        return;
      }
      case 'openDiff': {
        const node = this.ownsToolCall(msg.toolCallId);
        if (node) await deps.links.openEditDiff(node.id, msg.toolCallId, msg.index);
        return;
      }
      case 'openShellChange': {
        const node = this.ownsToolCall(msg.toolCallId);
        if (node) await deps.links.openShellChange(node.id, msg.toolCallId, msg.index);
        return;
      }
      case 'openTitlePath': {
        const node = this.ownsToolCall(msg.toolCallId);
        const target = node && titleLink(this.ctx, node, msg.toolCallId, msg.index);
        // The cached check may be up to 30 s old: check again before opening.
        if (target && (await isFileInRoots(target.path, target.roots)))
          await deps.links.openLocation(target.path, target.line);
        return;
      }
      case 'openChat':
        if (deps.store.get(msg.sessionId)) this.openChat(msg.sessionId);
        return;
      case 'openTemporary': {
        const node = this.node();
        const card = node && delegationOf(node, msg.itemId);
        if (card?.tempId && deps.store.get(card.tempId)) this.openChat(card.tempId);
        return;
      }
      case 'cancelTemporary': {
        const node = this.node();
        const card = node && delegationOf(node, msg.itemId);
        if (card?.state === 'running') await deps.cancelTemporary?.(card.runId);
        return;
      }
      case 'openParent': {
        const node = this.node();
        if (node?.kind === 'subagent') this.openChat(node.parentId);
        return;
      }
      case 'openInfo':
        deps.focusInfo(this.sessionId);
        return;
      case 'changeSetting': {
        // Top-level sessions only; the host's command checks the option and the connection again.
        const session = deps.store.getSession(this.sessionId);
        if (!session) return;
        // #88: the header's boolean Speed (Claude Agent's Fast mode) flips with one click instead of an On/Off
        // QuickPick; any other option goes through the command and its checks.
        const option = getConfig(session, 'speed')?.option;
        if (option?.id === msg.optionId && option.type === 'boolean' && session.connected) {
          await deps.sessions.setConfig(this.sessionId, option.id, option.currentValue !== true);
          return;
        }
        await deps.changeSetting(this.sessionId, msg.optionId);
        return;
      }
      case 'reconnect':
        if (deps.store.getSession(this.sessionId)) await deps.sessions.reconnect(this.sessionId);
        return;
      case 'newSessionHere':
        if (deps.store.getSession(this.sessionId))
          await vscode.commands.executeCommand('sunbeam.newSessionFromSession', this.sessionId);
        return;
      case 'archive':
        if (deps.store.getSession(this.sessionId))
          await vscode.commands.executeCommand('sunbeam.archiveSession', this.sessionId);
        return;
      case 'toggleToolCalls':
        await toggleChatFlag(SHOW_TOOL_CALLS);
        return;
      case 'toggleWalkthroughs':
        await toggleChatFlag(SHOW_WALKTHROUGHS);
        return;
      case 'togglePlans':
        await toggleChatFlag(SHOW_PLANS);
        return;
      case 'openLog': {
        const root = deps.store.rootOf(this.sessionId);
        if (root) deps.showProtocolLog(root.id);
        return;
      }
      case 'answerPermission':
        if (this.ownsRequest(msg.key)) deps.broker.answerPermission(msg.key, msg.optionId);
        return;
      case 'answerElicitation':
        if (this.ownsRequest(msg.key))
          deps.broker.answerElicitation(
            msg.key,
            msg.action === 'accept'
              ? { action: 'accept', content: msg.content ?? {} }
              : { action: msg.action },
          );
        return;
      case 'openElicitationUrl':
        await this.openElicitationUrl(msg.key);
        return;
      case 'copy':
        await vscode.env.clipboard.writeText(msg.text);
        vscode.window.setStatusBarMessage('Copied', 2000);
        return;
      case 'openLink':
        await openHttpLink(msg.href);
        return;
      case 'testAck':
        this.testMessages.delete(msg.seq);
        return;
      case 'rendered':
        if (deps.testMode) {
          const { type: _type, ...rendered } = msg;
          this.rendered = rendered;
        }
        return;
    }
  }

  /** URL-mode elicitation: confirm, open externally, then accept (consent to open, per ACP). */
  private async openElicitationUrl(key: string): Promise<void> {
    if (!this.ownsRequest(key)) return;
    const detail = this.deps.store.interaction(key)?.detail;
    if (detail?.kind !== 'elicitation' || !detail.url) return;
    let uri: vscode.Uri;
    try {
      uri = vscode.Uri.parse(detail.url, true);
    } catch {
      return;
    }
    if (uri.scheme !== 'https' && uri.scheme !== 'http') {
      void vscode.window.showWarningMessage(`Refusing to open a ${uri.scheme}: link.`);
      return;
    }
    const open = 'Open Link';
    const choice = await vscode.window.showWarningMessage(
      `The agent asks you to open ${detail.url}`,
      { modal: true, detail: detail.message },
      open,
    );
    if (choice !== open) return;
    await vscode.env.openExternal(uri);
    this.deps.broker.answerElicitation(key, { action: 'accept' });
  }

  /** A file's name relative to the session's cwd (or the workspace when it is outside). */
  private relativeLabel(uri: vscode.Uri, cwd: string | undefined): string {
    const rel = cwd ? path.relative(cwd, uri.fsPath) : vscode.workspace.asRelativePath(uri);
    return rel.startsWith('..') ? vscode.workspace.asRelativePath(uri) : rel;
  }

  private acceptsImages(): boolean {
    const node = this.node();
    return node?.kind === 'session' && node.capabilities?.images === true;
  }

  private imageCount(): number {
    return [...this.attachments.values()].filter((a) => a.attachment.image).length;
  }

  /** `sticky`: shown until the user dismisses it, edits the text or sends (#316). */
  private notice(text: string, sticky = false): void {
    if (this.ready)
      this.post({ type: 'composerNotice', text, ...(sticky ? { sticky: true } : {}) });
  }

  /** A pasted or dropped image from the webview (#59), checked again here: the webview is untrusted. */
  private attachImage(name: string, mimeType: string, data: string, uri?: string): void {
    const problem = imageAttachmentProblem({
      acceptsImages: this.acceptsImages(),
      imageCount: this.imageCount(),
      mimeType,
      data,
    });
    if (problem) {
      this.notice(problem);
      return;
    }
    let fileUri = '';
    if (uri) {
      try {
        fileUri = vscode.Uri.parse(uri, true).toString();
      } catch {
        // Not a URI: attach the image without one.
      }
    }
    this.addAttachment({
      uri: fileUri,
      name: path.basename(name) || 'image',
      image: { data, mimeType: mimeType.toLowerCase() },
    });
  }

  /**
   * URIs dragged into the composer (#59): image files are read and handed back to the webview to downscale,
   * other files become file-reference chips like `@`. Folders and unreadable URIs are skipped with a notice.
   */
  private async attachDropped(uris: string[]): Promise<void> {
    const cwd = this.deps.store.effectiveRoots(this.sessionId)?.cwd;
    let images = this.imageCount();
    for (const raw of uris) {
      let uri: vscode.Uri;
      try {
        uri = vscode.Uri.parse(raw, true);
      } catch {
        continue;
      }
      const name = path.basename(uri.path);
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type & vscode.FileType.Directory) {
          this.notice(`${name} is a folder; only files can be attached.`);
          continue;
        }
        const mimeType = imageMimeForName(name);
        if (!mimeType) {
          this.addAttachment({ uri: uri.toString(), name: this.relativeLabel(uri, cwd) });
          continue;
        }
        const problem = !this.acceptsImages()
          ? NO_IMAGES_NOTICE
          : images >= MAX_IMAGES
            ? TOO_MANY_IMAGES_NOTICE
            : stat.size > MAX_IMAGE_FILE_BYTES
              ? `${name} is too large to attach.`
              : undefined;
        if (problem) {
          this.notice(problem);
          continue;
        }
        const data = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('base64');
        images++;
        if (this.ready)
          this.post({ type: 'prepareImage', name, mimeType, data, uri: uri.toString() });
      } catch (err) {
        this.deps.log.warn(`Could not attach ${uri.toString()}: ${errorMessage(err)}`);
        this.notice(`${name} could not be read.`);
      }
    }
  }

  private async pickFile(): Promise<void> {
    const files = await vscode.workspace.findFiles('**/*', undefined, 5000);
    const cwd = this.deps.store.effectiveRoots(this.sessionId)?.cwd;
    type Item = vscode.QuickPickItem & { uri?: vscode.Uri; rel?: string };
    const items: Item[] = files
      .map((uri) => {
        const label = this.relativeLabel(uri, cwd);
        return { label: path.basename(uri.fsPath), description: label, uri, rel: label };
      })
      .sort((a, b) => a.rel.localeCompare(b.rel));
    // `@browser` (#71): a browser page first, when the browser tools work.
    const browser: Item | undefined = this.deps.browserUsable?.()
      ? {
          label: '$(globe) Browser page…',
          description: 'screenshot, URL and console errors of a page in the integrated browser',
          alwaysShow: true,
        }
      : undefined;
    const picked = await vscode.window.showQuickPick(browser ? [browser, ...items] : items, {
      title: 'Attach a file to the prompt',
      matchOnDescription: true,
      canPickMany: true,
    });
    for (const p of picked ?? [])
      if (p.uri && p.rel !== undefined) this.addAttachment({ uri: p.uri.toString(), name: p.rel });
    if (browser && picked?.includes(browser)) {
      const attachments = await this.deps.browserAttachments?.(this.sessionId);
      for (const a of attachments ?? []) {
        if (!a.image) {
          this.addAttachment(a);
          continue;
        }
        // The screenshot goes the way of a dropped image (#59): the webview scales it down, then the size and type
        // checks run on what comes back. Without the webview, the checks run on it as it is.
        if (!this.acceptsImages() || this.imageCount() >= MAX_IMAGES) {
          this.notice(this.acceptsImages() ? TOO_MANY_IMAGES_NOTICE : NO_IMAGES_NOTICE);
          continue;
        }
        if (this.ready) {
          const { mimeType, data } = a.image;
          this.post({ type: 'prepareImage', name: a.name, mimeType, data, uri: a.uri });
        } else this.attachImage(a.name, a.image.mimeType, a.image.data, a.uri || undefined);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.ready = false;
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.onDispose();
  }
}

/** Opens an inline chat image (#59) in VS Code's image preview, written by `writeChatImage`. */
async function openImage(mimeType: string, data: string, logger: Logger): Promise<void> {
  try {
    const file = await writeChatImage(mimeType, data);
    if (file) await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
  } catch (err) {
    logger.warn(`Could not open the image: ${errorMessage(err)}`);
    void vscode.window.showWarningMessage(`Could not open the image: ${errorMessage(err)}`);
  }
}

/** Opens http(s) links from agent Markdown; anything else is refused. */
async function openHttpLink(href: string): Promise<void> {
  let uri: vscode.Uri;
  try {
    uri = vscode.Uri.parse(href, true);
  } catch {
    return;
  }
  if (uri.scheme === 'http' || uri.scheme === 'https') await vscode.env.openExternal(uri);
}

function parseChatDrafts(raw: unknown): Map<string, string> {
  const result = new Map<string, string>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [id, text] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof text === 'string' && text.length > 0) result.set(id, text);
  }
  return result;
}

/**
 * `ChatPanels` on `WebviewPanel`s (phase 6): one tab per node, restored after reload by a serializer
 * (disconnected sessions show their cached transcript until phase 8 reconnects them).
 */
export class ChatPanelManager implements ChatPanels, PromptTarget, vscode.Disposable {
  private readonly panels = new Map<string, ChatPanel>();
  private readonly tabs: VscodeSerializedTabs;
  /** Unsent composer drafts mirrored from live webviews to workspaceState (#281). */
  private savedDrafts = new Map<string, string>();
  /** See `ChatPanel.confirmedOutside` (#187). */
  private readonly confirmedOutside = new Set<string>();
  /** The newest tab icon request per tab (see `applyIcon`). */
  private readonly iconRequests = new LatestRequest<ChatPanel>();
  /** Last `(harnessId, archived)` icon requested per tab, so unrelated record updates are no-ops (#200). */
  private readonly iconKeys = new WeakMap<ChatPanel, string>();
  private readonly disposables: { dispose(): void }[] = [];
  private readonly ctx: ChatContext;
  private lastActive: string | undefined;
  /** Composer text for sessions whose chat tab is closed (#94), set when the tab opens. */
  private readonly pendingInputs = new Map<string, { text: string; onlyIfEmpty: boolean }>();
  /** Per session: settles when its last send has started (#223). */
  private readonly sendChains = new Map<string, Promise<void>>();

  constructor(private readonly deps: ChatPanelDeps) {
    const rerender = () => {
      for (const panel of this.panels.values()) panel.scheduleUpdate();
    };
    const files = new FileExistenceCache(rerender);
    const images = new ImageRegistry();
    const fileFacts = new FileFactsCache(rerender, images);
    this.ctx = {
      store: deps.store,
      harnessDisplayName: (id) => deps.harnessDisplayName(id),
      locale: vscode.env.language,
      remote: vscode.env.remoteName !== undefined,
      fileExists: (absPath, roots) => files.get(absPath, roots),
      prompts: (sessionId) => deps.prompts?.(sessionId) ?? [],
      committee: (sessionId) =>
        deps.committeeButton?.(sessionId) ?? {
          enabled: false,
          title: 'Review branch with committee',
        },
      images,
      fileFacts,
      get inlineLimitMb() {
        return vscode.workspace
          .getConfiguration('sunbeam')
          .get<number>(INLINE_CONTENT_LIMIT, DEFAULT_INLINE_LIMIT_MB);
      },
    };
    this.tabs = new VscodeSerializedTabs(CHAT_VIEW_TYPE, OPEN_CHAT_TABS_KEY, deps.workspaceState);
    this.savedDrafts = parseChatDrafts(deps.workspaceState?.get(CHAT_DRAFTS_KEY));
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(CHAT_VIEW_TYPE, {
        deserializeWebviewPanel: (panel, state: unknown) => {
          this.restore(panel, state);
          return Promise.resolve();
        },
      }),
      deps.store.onDidChangeSession((c) => {
        const own = this.panels.get(c.sessionId);
        own?.scheduleUpdate();
        // Hidden tabs get no content updates, but their title (and "● ") must follow.
        if (c.keys.some((k) => k === 'title' || k === 'state' || k === 'pending' || k === 'record'))
          own?.updateTitle();
        // #200: toggling archived flips the tab icon on the session and its open subagent tabs.
        if (c.keys.includes('record')) {
          for (const id of deps.store.subtree(c.sessionId)) {
            const chat = this.panels.get(id);
            if (chat) this.applyIcon(chat);
          }
        }
        // Titles and states of related nodes appear in links and headers.
        if (c.keys.includes('title') || c.keys.includes('state')) {
          const node = deps.store.get(c.sessionId);
          if (node?.kind === 'subagent') this.panels.get(node.parentId)?.scheduleUpdate();
          for (const child of node?.children ?? []) this.panels.get(child)?.scheduleUpdate();
        }
      }),
      // #152: a session replaced on reconnect (it never ran a prompt): its tab shows the new session instead.
      deps.sessions.onDidReplaceSession(({ oldId, newId }) => {
        this.setDraft(oldId, '');
        const chat = this.panels.get(oldId);
        if (chat) {
          const preserveFocus = !chat.panel.active;
          const viewColumn = chat.panel.viewColumn;
          chat.panel.dispose();
          this.open(newId, { preserveFocus, viewColumn });
          return;
        }
        const pending = this.tabs.takePending(oldId);
        if (!pending) return;
        this.open(newId, { preserveFocus: true, viewColumn: pending.viewColumn });
        this.tabs.closePending(pending);
      }),
      deps.store.onDidChangeTree(() => {
        for (const [id, panel] of this.panels) {
          if (!deps.store.get(id)) panel.scheduleUpdate();
        }
      }),
      // Every open chat follows the settings at once, including its history (#81, #120).
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          [...CHAT_TOGGLES, INLINE_CONTENT_LIMIT, PROMPT_SUGGESTIONS, ...COMMITTEE_SETTINGS].some(
            (key) => e.affectsConfiguration(`sunbeam.${key}`),
          )
        )
          for (const panel of this.panels.values()) panel.scheduleUpdate();
      }),
      // #248: the committee button follows workspace trust.
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        for (const panel of this.panels.values()) panel.scheduleUpdate();
      }),
    );
    if (deps.onDidChangePrompts)
      this.disposables.push(
        deps.onDidChangePrompts(() => {
          for (const panel of this.panels.values()) panel.scheduleUpdate();
        }),
      );
    if (deps.onDidChangeHarnesses)
      this.disposables.push(
        deps.onDidChangeHarnesses(() => {
          for (const chat of this.panels.values()) this.applyIcon(chat, true);
        }),
      );
  }

  /**
   * Replaces the default tab icon with the harness icon once its files are ready. Only the newest request of a
   * tab applies: a restored tab asks before the ACP Registry has loaded (no registry icon yet, so the default)
   * and again when it has, and the first answer may arrive last.
   */
  private applyIcon(chat: ChatPanel, force = false): void {
    const root = this.deps.store.rootOf(chat.sessionId);
    if (!root || !this.deps.tabIcon) return;
    const archived = root.record.archived;
    const key = `${root.record.harnessId}:${archived ? 'archived' : 'active'}`;
    if (!force && this.iconKeys.get(chat) === key) return;
    this.iconKeys.set(chat, key);
    const current = this.iconRequests.begin(chat);
    void this.deps.tabIcon(root.record.harnessId, { archived }).then((icon) => {
      if (icon && current() && this.panels.get(chat.sessionId) === chat) chat.panel.iconPath = icon;
    });
  }

  private setDraft(sessionId: string, text: string): void {
    const prev = this.savedDrafts.get(sessionId) ?? '';
    if (prev === text) return;
    if (text.length > 0) this.savedDrafts.set(sessionId, text);
    else this.savedDrafts.delete(sessionId);
    if (this.deps.workspaceState) {
      void this.deps.workspaceState.update(CHAT_DRAFTS_KEY, Object.fromEntries(this.savedDrafts));
    }
  }

  private adopt(
    sessionId: string,
    panel: vscode.WebviewPanel,
    registration:
      | {
          kind: 'created';
          knownBefore: ReadonlySet<vscode.Tab>;
          requestedColumn: vscode.ViewColumn;
        }
      | { kind: 'restored' },
  ): ChatPanel {
    const openChat = (id: string) => {
      this.open(id);
    };
    const chat = new ChatPanel(
      sessionId,
      panel,
      this.deps,
      this.ctx,
      openChat,
      () => {
        if (this.panels.get(sessionId) === chat) {
          this.panels.delete(sessionId);
          this.tabs.unregisterLive(sessionId);
        }
      },
      this.sendInOrder,
      this.confirmedOutside,
      (text) => {
        this.setDraft(sessionId, text);
      },
    );
    this.panels.set(sessionId, chat);
    if (registration.kind === 'created') {
      const col = this.tabs.resolveColumn(panel.viewColumn, registration.requestedColumn);
      this.tabs.registerCreated(sessionId, col, registration.knownBefore);
    } else {
      this.tabs.registerRestored(sessionId, panel.viewColumn, panel.visible);
    }
    const input = this.pendingInputs.get(sessionId);
    if (input) {
      this.pendingInputs.delete(sessionId);
      chat.setInput(input.text, input.onlyIfEmpty);
    }
    if (panel.active) this.lastActive = sessionId;
    chat.trackViewState(
      () => {
        this.lastActive = sessionId;
      },
      () => {
        this.tabs.onPanelVisible(sessionId, panel.viewColumn);
      },
    );
    panel.iconPath = vscode.Uri.joinPath(this.deps.extensionUri, 'media', 'sessions.svg');
    this.applyIcon(chat);
    return chat;
  }

  private createPanel(
    sessionId: string,
    viewColumn: vscode.ViewColumn,
    preserveFocus: boolean,
  ): ChatPanel {
    const knownBefore = this.tabs.knownTabs();
    const panel = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      nodeTitle(this.deps.store, sessionId),
      { viewColumn, preserveFocus },
      {
        enableScripts: true,
        enableFindWidget: true,
        retainContextWhenHidden: false,
        localResourceRoots: [vscode.Uri.joinPath(this.deps.extensionUri, 'dist')],
      },
    );
    return this.adopt(sessionId, panel, {
      kind: 'created',
      knownBefore,
      requestedColumn: viewColumn,
    });
  }

  isOpen(sessionId: string): boolean {
    return this.panels.has(sessionId) || this.tabs.hasPending(sessionId);
  }

  /** The node's chat tab is open and visible. */
  isVisible(sessionId: string): boolean {
    return this.panels.get(sessionId)?.panel.visible ?? false;
  }

  open(sessionId: string, options: OpenChatOptions = {}): void {
    void this.deps.sessions.reconnectIfRestored(sessionId);
    const preserveFocus = options.preserveFocus === true;
    if (!this.reveal(sessionId, preserveFocus)) {
      this.createPanel(sessionId, options.viewColumn ?? vscode.ViewColumn.Active, preserveFocus);
    }
    if (options.scrollToRequest)
      this.panels.get(sessionId)?.scrollToRequest(options.scrollToRequest);
    if (options.scrollToItem) this.panels.get(sessionId)?.scrollToItem(options.scrollToItem);
  }

  reveal(sessionId: string, preserveFocus: boolean): boolean {
    const chat = this.panels.get(sessionId);
    if (chat) {
      if (!chat.panel.visible) chat.reloading();
      chat.panel.reveal(undefined, preserveFocus);
      return true;
    }
    const pending = this.tabs.takePending(sessionId);
    if (!pending) return false;
    const hadPendingInput = this.pendingInputs.has(sessionId);
    const created = this.createPanel(sessionId, pending.viewColumn, preserveFocus);
    const savedDraft = this.savedDrafts.get(sessionId);
    if (!hadPendingInput && savedDraft) created.setInput(savedDraft, true);
    this.tabs.closePending(pending);
    return true;
  }

  attach(sessionId: string, attachment: PromptAttachment): void {
    this.open(sessionId);
    this.panels.get(sessionId)?.addAttachment(attachment);
  }

  /**
   * The prompt editor's Send (#94) or Steer (#84): the text goes with the composer's attachments, and the
   * composer empties.
   */
  sendPrompt(sessionId: string, text: string, steer = false): void {
    const chat = this.panels.get(sessionId);
    chat?.setInput('', false);
    this.pendingInputs.delete(sessionId);
    this.setDraft(sessionId, '');
    const sent = chat
      ? chat.submit(text, undefined, steer)
      : this.submitWithoutChat(sessionId, text, steer);
    sent.catch((err: unknown) => {
      this.deps.reportError(sessionId, err);
    });
  }

  /** `sendPrompt` for a session without a chat tab, with the slash-command fallback (#223) like the chat's. */
  private submitWithoutChat(sessionId: string, text: string, steer: boolean): Promise<void> {
    return this.sendInOrder(sessionId, async () => {
      const fallback = await this.deps.slashFallback?.(sessionId, text);
      if (fallback === 'cancelled') {
        this.restoreDraft(sessionId, text);
        return undefined;
      }
      const resolved = fallback?.text ?? text;
      const opts = { title: fallback?.title };
      return {
        done: steer
          ? this.deps.sessions.steer(sessionId, resolved, [], opts)
          : this.deps.sessions.submit(sessionId, resolved, [], {
              ...opts,
              // The same committee allowance (#248) as a send from the chat tab.
              turn: this.deps.turnFor?.(sessionId, resolved),
            }),
      };
    });
  }

  /** A prompt that was not sent goes back above the draft: into the chat tab, or kept for it (#223). */
  private restoreDraft(sessionId: string, text: string): void {
    const chat = this.panels.get(sessionId);
    if (chat) {
      chat.restoreDraft(text, []);
      return;
    }
    if (!this.deps.store.get(sessionId)) return;
    const pending = this.pendingInputs.get(sessionId);
    this.pendingInputs.set(sessionId, {
      text: pending?.text ? `${text}\n\n${pending.text}` : text,
      onlyIfEmpty: pending?.onlyIfEmpty ?? true,
    });
  }

  /**
   * Starts a session's sends in the order they were made (#223): each waits until the one before it has started
   * (a slash-command fallback may ask a question first), not for its turn (the session queues turns). Shared by
   * the chat tab and sends made without one.
   */
  private readonly sendInOrder: SendInOrder = async (sessionId, start) => {
    const started = (this.sendChains.get(sessionId) ?? Promise.resolve()).then(start);
    const tail = started.then(
      () => undefined,
      () => undefined,
    );
    this.sendChains.set(sessionId, tail);
    void tail.then(() => {
      if (this.sendChains.get(sessionId) === tail) this.sendChains.delete(sessionId);
    });
    const send = await started;
    if (send) await send.done;
  };

  chatColumn(sessionId: string): vscode.ViewColumn | undefined {
    return this.panels.get(sessionId)?.panel.viewColumn ?? this.tabs.pendingColumn(sessionId);
  }

  setInput(sessionId: string, text: string, options: { onlyIfEmpty?: boolean } = {}): void {
    const onlyIfEmpty = options.onlyIfEmpty === true;
    const chat = this.panels.get(sessionId);
    if (chat) chat.setInput(text, onlyIfEmpty);
    else if (this.deps.store.get(sessionId))
      this.pendingInputs.set(sessionId, { text, onlyIfEmpty });
  }

  activeChat(): string | undefined {
    for (const [id, chat] of this.panels) if (chat.panel.active) return id;
    return undefined;
  }

  lastActiveChat(): string | undefined {
    return this.lastActive && this.deps.store.get(this.lastActive) ? this.lastActive : undefined;
  }

  /**
   * Restores a chat tab after a window reload (`WebviewPanelSerializer`). The webview state holds the session
   * id; tabs of sessions that no longer exist are closed. If a live tab already exists for the session, the
   * duplicate is closed and the live tab is revealed (#281).
   */
  restore(panel: vscode.WebviewPanel, state: unknown): boolean {
    const sessionId =
      typeof state === 'object' &&
      state !== null &&
      isString((state as { sessionId?: unknown }).sessionId)
        ? (state as { sessionId: string }).sessionId
        : undefined;
    if (!sessionId || !this.deps.store.get(sessionId)) {
      panel.dispose();
      return false;
    }
    if (this.panels.has(sessionId)) {
      const preserveFocus = !panel.active;
      panel.dispose();
      this.reveal(sessionId, preserveFocus);
      return false;
    }
    this.adopt(sessionId, panel, { kind: 'restored' });
    return true;
  }

  /** Test seam (#281): re-reads persisted tab layout and drafts from workspaceState as after a window reload. */
  rehydrateTabs(): void {
    this.savedDrafts = parseChatDrafts(this.deps.workspaceState?.get(CHAT_DRAFTS_KEY));
    this.tabs.rehydrate();
  }

  /** Test seam: the webview panel of a node's chat. */
  panelFor(sessionId: string): vscode.WebviewPanel | undefined {
    return this.panels.get(sessionId)?.panel;
  }

  /** Test mode: what the node's webview last reported as rendered. */
  rendered(sessionId: string): RenderedChat | undefined {
    return this.panels.get(sessionId)?.rendered;
  }

  /** Test mode: click an element in the node's webview, or type into its composer. */
  testClick(sessionId: string, selector: string, detail?: number): void {
    this.panels
      .get(sessionId)
      ?.sendTest({ type: 'testClick', selector, ...(detail === undefined ? {} : { detail }) });
  }

  /** Test mode: a raw message as if the node's webview had sent it. */
  testReceive(sessionId: string, raw: unknown): Promise<void> {
    return this.panels.get(sessionId)?.receive(raw) ?? Promise.resolve();
  }

  testInput(sessionId: string, text: string): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testInput', text });
  }

  testScroll(sessionId: string, to: 'top' | 'bottom'): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testScroll', to });
  }

  /** Test mode (#80): press a key in the composer, move the mouse over an element, narrow the composer. */
  testKey(
    sessionId: string,
    key: string,
    options: { shift?: boolean; mod?: boolean; alt?: boolean; code?: string } = {},
  ): void {
    this.panels.get(sessionId)?.sendTest({
      type: 'testKey',
      key,
      shift: options.shift,
      mod: options.mod,
      alt: options.alt,
      code: options.code,
    });
  }

  /** `still`: the events of a pointer resting where the element appears, without a move (#355). */
  testHover(sessionId: string, selector: string, still = false): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testHover', selector, still });
  }

  testWidth(sessionId: string, width: number | undefined): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testWidth', width });
  }

  /**
   * Test mode (#59): paste image files (and clipboard data by MIME type, #145) into the composer, or drop files or
   * VS Code URIs onto it.
   */
  testPaste(sessionId: string, files: TestFile[], data?: Record<string, string>): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testPaste', files, data });
  }

  testDrop(sessionId: string, drop: { files?: TestFile[]; uris?: string[] }): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testDrop', ...drop });
  }

  dispose(): void {
    // Stop persisting before disposing panels so a window reload keeps the open tab layout (#281).
    this.tabs.dispose();
    for (const p of [...this.panels.values()]) p.panel.dispose();
    this.panels.clear();
    for (const d of this.disposables) d.dispose();
    void disposeEmbeddedFiles();
  }
}
