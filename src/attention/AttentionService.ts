/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { nodeTitle } from '../chat/chatPresentation';
import { type SessionStore } from '../model/SessionStore';
import {
  badgeOf,
  NotificationGate,
  parsePolicy,
  shouldNotify,
  statusBarText,
  summarize,
  TransitionTracker,
  type AttentionEvent,
  type AttentionSummary,
} from './attentionModel';

const FOCUS_ATTENTION_COMMAND = 'sunbeam.focusAttention';

/** What the attention signals need from the chat tabs. */
interface AttentionChats {
  isVisible(nodeId: string): boolean;
  open(nodeId: string, options?: { scrollToRequest?: string | undefined }): void;
}

/** A notification about to be shown (tests replace `show` to record them and pick a button). */
export interface AttentionNotification {
  nodeId: string;
  kind: AttentionEvent['kind'];
  message: string;
  actions: string[];
}

export interface AttentionDeps {
  store: SessionStore;
  /** The Sessions tree view (badge). */
  view: { badge?: vscode.ViewBadge | undefined };
  chats: AttentionChats;
  log: vscode.LogOutputChannel;
  focusSessionsView(): Thenable<unknown>;
  /** Replaceable for tests: window focus and the notification UI. */
  windowFocused?: (() => boolean) | undefined;
  show?: ((n: AttentionNotification) => Thenable<string | undefined>) | undefined;
  now?: (() => number) | undefined;
}

const OPEN = 'Open';
const DISMISS = 'Dismiss';

/**
 * Badge on the Sessions view, status bar item, and notifications on transitions into `requires_action` and
 * (opt-in) turn completion (phase 7 §4). Reads only from the store.
 */
export class AttentionService implements vscode.Disposable {
  readonly statusBar: vscode.StatusBarItem;
  private readonly tracker = new TransitionTracker();
  private gate: NotificationGate;
  private readonly disposables: { dispose(): void }[] = [];
  private current: AttentionSummary = { sessions: 0, running: 0, needsYou: [] };

  constructor(private readonly deps: AttentionDeps) {
    this.gate = new NotificationGate(deps.now ?? (() => Date.now()));
    this.statusBar = vscode.window.createStatusBarItem(
      'sunbeam.attention',
      vscode.StatusBarAlignment.Left,
      100,
    );
    this.statusBar.name = 'Sunbeam Sessions';
    this.statusBar.command = FOCUS_ATTENTION_COMMAND;
    this.disposables.push(
      this.statusBar,
      deps.store.onDidChangeTree(() => {
        this.refresh();
      }),
      vscode.commands.registerCommand(FOCUS_ATTENTION_COMMAND, () => this.focus()),
    );
    this.refresh();
  }

  /** Tests: fake window focus and record notifications instead of showing them. */
  setTestHooks(hooks: Pick<AttentionDeps, 'windowFocused' | 'show' | 'now'>): void {
    this.deps.windowFocused = hooks.windowFocused;
    this.deps.show = hooks.show;
    if (hooks.now) this.gate = new NotificationGate(hooks.now);
  }

  get summary(): AttentionSummary {
    return this.current;
  }

  private title(id: string): string {
    return nodeTitle(this.deps.store, id);
  }

  /** Recomputes the badge and status bar and notifies about new transitions. */
  refresh(): void {
    const { store } = this.deps;
    this.current = summarize(store, (id) => this.title(id));
    this.deps.view.badge = badgeOf(this.current);
    const text = statusBarText(this.current);
    if (text) {
      this.statusBar.text = text;
      const needs = this.current.needsYou;
      this.statusBar.tooltip = needs.length
        ? `Needs your input:\n${needs.map((n) => (n.request ? `${n.title}: ${n.request}` : n.title)).join('\n')}\nClick to open the first.`
        : 'Sunbeam sessions. Click to show them.';
      this.statusBar.backgroundColor = needs.length
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
      this.statusBar.accessibilityInformation = {
        label: text.replace(/^\$\([a-z~-]+\) /, 'AI sessions: '),
      };
      this.statusBar.show();
    } else {
      this.statusBar.hide();
    }
    for (const event of this.tracker.update(store)) this.notify(event);
  }

  /** Status bar click: the first session needing input (its chat, scrolled to the card), else the view. */
  async focus(): Promise<void> {
    const first = this.current.needsYou[0];
    if (first) {
      this.deps.chats.open(first.id, { scrollToRequest: first.requestKey });
      return;
    }
    await this.deps.focusSessionsView();
  }

  private notify(event: AttentionEvent): void {
    const config = vscode.workspace.getConfiguration('sunbeam');
    const policy = parsePolicy(config.get('notifications'));
    if (event.kind === 'turnEnd' && !config.get<boolean>('notifyOnTurnEnd', false)) return;
    const focused = (this.deps.windowFocused ?? (() => vscode.window.state.focused))();
    const visible = this.deps.chats.isVisible(event.id);
    // Turn-end notices only for a chat that is not visible, whatever the policy.
    if (event.kind === 'turnEnd' && visible && focused) return;
    if (!shouldNotify(policy, focused, visible)) return;
    if (!this.gate.allow(event.id)) return;
    const title = this.title(event.id);
    let message: string;
    let requestKey: string | undefined;
    if (event.kind === 'needsYou') {
      const entry = this.current.needsYou.find((n) => n.id === event.id);
      requestKey = entry?.requestKey;
      message = entry?.request
        ? `${title} needs your input: ${entry.request}`
        : `${title} needs your input`;
    } else {
      const reason =
        event.stopReason && event.stopReason !== 'end_turn'
          ? ` (${event.stopReason.replace(/_/g, ' ')})`
          : '';
      message = `${title} finished its turn${reason}`;
    }
    const show =
      this.deps.show ??
      ((n: AttentionNotification) => vscode.window.showInformationMessage(n.message, ...n.actions));
    void Promise.resolve(
      show({ nodeId: event.id, kind: event.kind, message, actions: [OPEN, DISMISS] }),
    )
      .then((choice) => {
        if (choice === OPEN) this.deps.chats.open(event.id, { scrollToRequest: requestKey });
      })
      .catch((err: unknown) => {
        this.deps.log.debug(`Notification failed: ${String(err)}`);
      });
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
