/**
 * The prompt editor panel (#97): the composer's Edit button opens the session's prompt in a webview tab right of
 * the chat tab, in the chat's editor group. Send sends it like the composer and closes the panel; Cancel or
 * closing the tab discards it, and the composer keeps the text it had.
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { type KeyValueStore } from '../model/persistence';
import { type SessionStore } from '../model/SessionStore';
import { type LibraryPrompt } from '../prompts/types';
import { bodySummary } from '../prompts/variables';
import { type Prompter } from '../views/Prompter';
import { turnActive } from '../model/stateDeriver';
import { type Logger } from '../util/logger';
import { composerDisabledReason, nodeTitle } from './chatPresentation';
import { type TemporaryRuns } from './temporaryRuns';
import { VscodeSerializedTabs } from './vscodeSerializedTabs';
import { parsePromptMessage } from './webviewMessages';
import {
  isPromptFormat,
  type PromptEditorStatus,
  type PromptFormatId,
  type PromptHostMessage,
  type PromptWebviewMessage,
  type RenderedPromptEditor,
} from './webview/promptEditorProtocol';

export const PROMPT_EDITOR_VIEW_TYPE = 'sunbeam.promptEditor';
/** workspaceState key for open prompt editor tabs (#281: identify un-deserialized tabs after reload). */
export const OPEN_PROMPT_TABS_KEY = 'sunbeam.openPromptTabs';
/** workspaceState key for unsaved prompt editor drafts mirrored from webviews (#281). */
export const PROMPT_DRAFTS_KEY = 'sunbeam.promptDrafts';
const FORMAT_SETTING = 'chat.promptFormat';

/** What the prompt editor needs from the chat tabs. */
export interface PromptTarget {
  /**
   * Sends a prompt like the composer's Send (with the composer's attachments) and empties the composer; with
   * `steer`, into the running turn like its Steer button (#84).
   */
  sendPrompt(sessionId: string, text: string, steer?: boolean): void;
  /** Replaces the composer's text; with `onlyIfEmpty`, only when nothing is typed there. */
  setInput(sessionId: string, text: string, options?: { onlyIfEmpty?: boolean }): void;
  /** The editor group of the session's chat tab, if it is open. */
  chatColumn(sessionId: string): vscode.ViewColumn | undefined;
  /** Shows the session's chat tab, if it is open. */
  reveal(sessionId: string, preserveFocus: boolean): boolean;
}

export interface PromptEditorDeps {
  store: SessionStore;
  target: PromptTarget;
  extensionUri: vscode.Uri;
  log: Logger;
  /** The mic button (#89, #128): starts the OS dictation; the webview has focused the editor. */
  dictate?(): Promise<void>;
  /** Persists open prompt editor tab layout so un-deserialized tabs are not duplicated after reload (#281). */
  workspaceState?: KeyValueStore | undefined;
  /** Integration tests: the webview reports what it shows and accepts `test*` messages. */
  testMode?: boolean | undefined;
  /** Improve (#134): the transform prompts, and runs on temporary sessions. */
  improve?: { prompts(): LibraryPrompt[]; runs: TemporaryRuns; prompter(): Prompter } | undefined;
}

/** The format the last panel used (`sunbeam.chat.promptFormat`). */
function lastFormat(): PromptFormatId {
  const value = vscode.workspace.getConfiguration('sunbeam').get<string>(FORMAT_SETTING);
  return isPromptFormat(value) ? value : 'markdown';
}

function editorHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'promptEditor.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'promptEditor.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    // CodeMirror adds its styles as constructable style sheets, or a <style> element with this nonce.
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" nonce="${nonce}" href="${style.toString()}">
<title>Prompt</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

/** One open prompt panel. */
class PromptPanel {
  ready = false;
  /** Sent or cancelled: closing must not touch the composer. */
  done = false;
  rendered: RenderedPromptEditor | undefined;
  /** Improve (#134) is running; `runId` once its temporary session's run started. */
  improving = false;
  improveRun: string | undefined;
  disposed = false;
  private readonly testMessages = new Map<number, PromptHostMessage>();
  private testSeq = 0;

  constructor(
    readonly sessionId: string,
    readonly panel: vscode.WebviewPanel,
    /** The text to start with: the composer's, or the one saved before a window reload. */
    private readonly text: string,
    private readonly format: PromptFormatId,
    /** The composer's text when Edit was clicked (empty after a reload: unknown). */
    readonly original: string,
  ) {}

  /** Read through a call: these change while Improve awaits, which narrowing does not see. */
  isDisposed(): boolean {
    return this.disposed;
  }

  isImproving(): boolean {
    return this.improving;
  }

  post(message: PromptHostMessage): void {
    if (!this.ready) return;
    void this.panel.webview.postMessage(message);
  }

  init(status: PromptEditorStatus, testMode: boolean): void {
    this.post({
      type: 'init',
      sessionId: this.sessionId,
      text: this.text,
      format: this.format,
      status,
      testMode,
    });
    for (const pending of this.testMessages.values()) this.post(pending);
  }

  sendTest(
    message:
      | { type: 'testClick'; selector: string }
      | { type: 'testSetText'; text: string; from: number; to: number }
      | { type: 'testKey'; key: string; mod: boolean }
      | { type: 'testFormat'; format: PromptFormatId },
  ): void {
    const full: PromptHostMessage = { ...message, seq: ++this.testSeq };
    this.testMessages.set(full.seq, full);
    this.post(full);
  }

  acknowledged(seq: number): void {
    this.testMessages.delete(seq);
  }
}

interface SavedPromptDraft {
  readonly text: string;
  readonly format: PromptFormatId;
}

function parsePromptDrafts(raw: unknown): Map<string, SavedPromptDraft> {
  const result = new Map<string, SavedPromptDraft>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const obj = value as Record<string, unknown>;
    if (typeof obj['text'] === 'string' && isPromptFormat(obj['format'])) {
      result.set(id, { text: obj['text'], format: obj['format'] });
    }
  }
  return result;
}

export class PromptEditors implements vscode.Disposable {
  private readonly panels = new Map<string, PromptPanel>();
  private readonly tabs: VscodeSerializedTabs;
  /** Unsaved prompt editor text and format mirrored from live webviews to workspaceState (#281). */
  private savedDrafts = new Map<string, SavedPromptDraft>();
  private disposing = false;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(private readonly deps: PromptEditorDeps) {
    this.tabs = new VscodeSerializedTabs(
      PROMPT_EDITOR_VIEW_TYPE,
      OPEN_PROMPT_TABS_KEY,
      deps.workspaceState,
    );
    this.savedDrafts = parsePromptDrafts(deps.workspaceState?.get(PROMPT_DRAFTS_KEY));
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(PROMPT_EDITOR_VIEW_TYPE, {
        deserializeWebviewPanel: (panel, state: unknown) => {
          this.restore(panel, state);
          return Promise.resolve();
        },
      }),
      // The editor's own shortcuts (Cmd+B, Cmd+Z, …) also reach the workbench: these keybindings swallow them.
      vscode.commands.registerCommand('sunbeam.promptEditor.handledInWebview', () => undefined),
      // Right-click on Improve (#134): the webview sends its text back with `runWith`.
      vscode.commands.registerCommand('sunbeam.promptEditor.improveWith', (arg?: unknown) => {
        const id =
          typeof arg === 'object' && arg !== null
            ? (arg as Record<string, unknown>)['sessionId']
            : undefined;
        const panel = typeof id === 'string' ? this.panels.get(id) : undefined;
        panel?.post({ type: 'improveRequest', runWith: true });
      }),
      deps.store.onDidChangeSession((c) => {
        const panel = this.panels.get(c.sessionId);
        if (panel) this.updateStatus(panel);
      }),
      deps.store.onDidChangeTree(() => {
        for (const panel of this.panels.values()) this.updateStatus(panel);
      }),
    );
  }

  /** Opens the session's prompt panel with `text` right of its chat tab, or reveals the open one. */
  openEditor(sessionId: string, text: string): Promise<void> {
    const open = this.panels.get(sessionId);
    if (open) {
      open.panel.reveal(undefined, false);
      return Promise.resolve();
    }
    const pending = this.tabs.takePending(sessionId);
    // The chat tab is the active one when Edit is clicked, so the new tab opens just right of it
    // (or in the pending un-deserialized tab's editor group if replacing one, #281).
    const column =
      pending?.viewColumn ?? this.deps.target.chatColumn(sessionId) ?? vscode.ViewColumn.Active;
    // When replacing an un-deserialized tab, preserve its mirrored unsaved text and format (#281).
    const saved = pending ? this.savedDrafts.get(sessionId) : undefined;
    const initialText = saved ? saved.text : text;
    const initialFormat = saved ? saved.format : lastFormat();
    const original = saved ? '' : text;
    const knownBefore = this.tabs.knownTabs();
    const panel = vscode.window.createWebviewPanel(
      PROMPT_EDITOR_VIEW_TYPE,
      this.title(sessionId),
      { viewColumn: column, preserveFocus: false },
      this.panelOptions(),
    );
    this.adopt(sessionId, panel, initialText, initialFormat, original, {
      kind: 'created',
      knownBefore,
      requestedColumn: column,
    });
    if (pending) this.tabs.closePending(pending);
    return Promise.resolve();
  }

  private panelOptions(): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return {
      enableScripts: true,
      // Small, and its text must survive switching back to the chat tab.
      retainContextWhenHidden: true,
      enableFindWidget: true,
      localResourceRoots: [vscode.Uri.joinPath(this.deps.extensionUri, 'dist')],
    };
  }

  private title(sessionId: string): string {
    return `Prompt: ${nodeTitle(this.deps.store, sessionId)}`;
  }

  private saveDraft(sessionId: string, text: string, format: PromptFormatId): void {
    const prev = this.savedDrafts.get(sessionId);
    if (prev?.text === text && prev.format === format) return;
    this.savedDrafts.set(sessionId, { text, format });
    this.persistDrafts();
  }

  private clearDraft(sessionId: string): void {
    if (!this.savedDrafts.delete(sessionId)) return;
    this.persistDrafts();
  }

  private persistDrafts(): void {
    if (this.disposing || !this.deps.workspaceState) return;
    void this.deps.workspaceState.update(PROMPT_DRAFTS_KEY, Object.fromEntries(this.savedDrafts));
  }

  private adopt(
    sessionId: string,
    panel: vscode.WebviewPanel,
    text: string,
    format: PromptFormatId,
    original: string,
    registration:
      | {
          kind: 'created';
          knownBefore: ReadonlySet<vscode.Tab>;
          requestedColumn: vscode.ViewColumn;
        }
      | { kind: 'restored' },
  ): PromptPanel {
    const dist = vscode.Uri.joinPath(this.deps.extensionUri, 'dist');
    panel.webview.options = this.panelOptions();
    panel.webview.html = editorHtml(panel.webview, dist, randomBytes(16).toString('base64'));
    const prompt = new PromptPanel(sessionId, panel, text, format, original);
    this.panels.set(sessionId, prompt);
    this.saveDraft(sessionId, text, format);
    if (registration.kind === 'created') {
      const col = this.tabs.resolveColumn(panel.viewColumn, registration.requestedColumn);
      this.tabs.registerCreated(sessionId, col, registration.knownBefore);
    } else {
      this.tabs.registerRestored(sessionId, panel.viewColumn, panel.visible);
    }
    const subscription = panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parsePromptMessage(raw);
      if (!msg) {
        this.deps.log.warn(`Ignored an invalid prompt editor message for ${sessionId}`);
        return;
      }
      this.handle(prompt, msg);
    });
    const viewState = panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) this.tabs.onPanelVisible(sessionId, e.webviewPanel.viewColumn);
    });
    panel.onDidDispose(() => {
      prompt.disposed = true;
      subscription.dispose();
      viewState.dispose();
      if (this.panels.get(sessionId) === prompt) {
        this.panels.delete(sessionId);
        this.tabs.unregisterLive(sessionId);
        if (!this.disposing) this.clearDraft(sessionId);
      }
      // Closed without Send: the editor's text is dropped; the composer keeps (or gets back) what it had.
      if (!prompt.done && prompt.original.trim())
        this.deps.target.setInput(sessionId, prompt.original, { onlyIfEmpty: true });
    });
    return prompt;
  }

  /**
   * Restores a panel after a window reload, from the webview state (session id, text, format).
   * If a live prompt editor already exists for the session, the duplicate is closed and the live tab is
   * revealed (#281).
   */
  restore(panel: vscode.WebviewPanel, state: unknown): boolean {
    const s = typeof state === 'object' && state !== null ? (state as Record<string, unknown>) : {};
    const sessionId = typeof s['sessionId'] === 'string' ? s['sessionId'] : undefined;
    if (!sessionId || !this.deps.store.getSession(sessionId)) {
      panel.dispose();
      return false;
    }
    const existing = this.panels.get(sessionId);
    if (existing) {
      const preserveFocus = !panel.active;
      panel.dispose();
      existing.panel.reveal(undefined, preserveFocus);
      return false;
    }
    const text = typeof s['text'] === 'string' ? s['text'] : '';
    const format = isPromptFormat(s['format']) ? s['format'] : lastFormat();
    panel.title = this.title(sessionId);
    this.adopt(sessionId, panel, text, format, '', { kind: 'restored' });
    return true;
  }

  /** Test seam (#281): re-reads persisted tab layout and drafts from workspaceState as after a window reload. */
  rehydrateTabs(): void {
    this.savedDrafts = parsePromptDrafts(this.deps.workspaceState?.get(PROMPT_DRAFTS_KEY));
    this.tabs.rehydrate();
  }

  private status(sessionId: string): PromptEditorStatus {
    const session = this.deps.store.getSession(sessionId);
    if (!session)
      return { title: sessionId, canSend: false, disabledReason: 'This session no longer exists.' };
    const reason = composerDisabledReason(session);
    const canImprove = !session.record.temporary && (this.deps.improve?.prompts().length ?? 0) > 0;
    return {
      title: nodeTitle(this.deps.store, sessionId),
      canSend: reason === undefined,
      canImprove,
      canSteer:
        reason === undefined && session.capabilities?.steering === true && turnActive(session),
      disabledReason: reason,
    };
  }

  private updateStatus(prompt: PromptPanel): void {
    prompt.post({ type: 'status', status: this.status(prompt.sessionId) });
    if (this.deps.store.get(prompt.sessionId)) prompt.panel.title = this.title(prompt.sessionId);
  }

  private handle(prompt: PromptPanel, msg: PromptWebviewMessage): void {
    const { sessionId } = prompt;
    switch (msg.type) {
      case 'ready':
        prompt.ready = true;
        prompt.init(this.status(sessionId), this.deps.testMode === true);
        return;
      case 'send': {
        // The webview disables Send while it cannot send; check again, the state may have changed since.
        const status = this.status(sessionId);
        if (!status.canSend) {
          void vscode.window.showWarningMessage(
            `Can't send the prompt. ${status.disabledReason ?? ''}`.trim(),
          );
          prompt.post({ type: 'status', status });
          return;
        }
        if (!msg.text.trim()) return;
        prompt.done = true;
        this.deps.target.sendPrompt(sessionId, msg.text, msg.steer === true);
        prompt.panel.dispose();
        this.deps.target.reveal(sessionId, false);
        return;
      }
      case 'cancel':
        prompt.panel.dispose();
        this.deps.target.reveal(sessionId, false);
        return;
      case 'dictate':
        if (this.deps.dictate) void this.deps.dictate();
        return;
      case 'improve':
        void this.improve(prompt, msg.text, msg.runWith === true);
        return;
      case 'cancelImprove':
        if (prompt.improveRun) void this.deps.improve?.runs.cancel(prompt.improveRun);
        return;
      case 'setFormat':
        void vscode.workspace
          .getConfiguration('sunbeam')
          .update(FORMAT_SETTING, msg.format, vscode.ConfigurationTarget.Global);
        return;
      case 'draft':
        this.saveDraft(sessionId, msg.text, msg.format);
        return;
      case 'testAck':
        prompt.acknowledged(msg.seq);
        return;
      case 'rendered':
        if (this.deps.testMode) {
          const { type: _type, ...rendered } = msg;
          prompt.rendered = rendered;
        }
        return;
    }
  }

  /**
   * Improve (#134): runs a transform prompt on the editor's text in a temporary session (the session's own
   * harness with its defaults, or with `runWith` a picked harness and preset), with the editor locked, and
   * replaces the text with the result as one undoable step. A failure leaves the text as it was. The editor is
   * locked before the pickers (#139), so nothing typed after `text` was taken can be replaced.
   */
  private async improve(panel: PromptPanel, text: string, runWith: boolean): Promise<void> {
    const improve = this.deps.improve;
    // Already running: the webview's lock is that run's, so leave it.
    if (panel.isImproving()) return;
    if (!improve || !text.trim()) {
      // The webview locked itself on the click (#139): release it.
      panel.post({ type: 'improveState', running: false });
      return;
    }
    const { sessionId } = panel;
    panel.improving = true;
    panel.post({ type: 'improveState', running: true, label: 'Improve…' });
    try {
      const prompt = await this.pickTransform(improve.prompts(), improve.prompter());
      if (!prompt) return;
      const target = runWith
        ? await improve.runs.pickTarget(sessionId, prompt.name)
        : improve.runs.defaultTarget(sessionId);
      if (!target || panel.isDisposed()) return;
      panel.post({
        type: 'improveState',
        running: true,
        label: `${prompt.name} with ${target.harnessName}…`,
      });
      const result = await improve.runs.transform(sessionId, prompt, text, target, (runId) => {
        panel.improveRun = runId;
      });
      if (result?.state !== 'done' || result.result === undefined) return;
      if (panel.isDisposed()) {
        improve.runs.setOutcome(result, 'Prompt editor closed; text not replaced');
        return;
      }
      panel.post({ type: 'replaceText', text: result.result });
      improve.runs.setOutcome(result, 'Prompt replaced');
    } finally {
      panel.improving = false;
      panel.improveRun = undefined;
      panel.post({ type: 'improveState', running: false });
    }
  }

  /** The transform to run: the only one, else a QuickPick. */
  private async pickTransform(
    prompts: LibraryPrompt[],
    prompter: Prompter,
  ): Promise<LibraryPrompt | undefined> {
    if (prompts.length <= 1) {
      if (!prompts.length)
        void vscode.window.showInformationMessage(
          'No prompt in the Prompt Library uses {{input}}, so there is nothing to improve with.',
        );
      return prompts[0];
    }
    const picked = await prompter.pick(
      prompts.map((p) => ({
        label: p.name,
        description: p.description.trim() || bodySummary(p.body),
        value: p.id,
      })),
      { title: 'Improve', placeholder: 'Which prompt should rewrite the text?' },
    );
    return prompts.find((p) => p.id === picked?.value);
  }

  /** Re-sends every panel's status (the Prompt Library changed: Improve may come or go). */
  refreshStatus(): void {
    for (const panel of this.panels.values()) this.updateStatus(panel);
  }

  /** Shows the session's prompt editor with focus; false when it is not open. */
  reveal(sessionId: string): boolean {
    const prompt = this.panels.get(sessionId);
    prompt?.panel.reveal(undefined, false);
    return prompt !== undefined;
  }

  // ---------------- test seams ----------------

  panelFor(sessionId: string): vscode.WebviewPanel | undefined {
    return this.panels.get(sessionId)?.panel;
  }

  rendered(sessionId: string): RenderedPromptEditor | undefined {
    return this.panels.get(sessionId)?.rendered;
  }

  testClick(sessionId: string, selector: string): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testClick', selector });
  }

  /** Sets the editor's text and selects `from`–`to` (default: the caret at the end). */
  testSetText(sessionId: string, text: string, from = text.length, to = from): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testSetText', text, from, to });
  }

  /** A key pressed in the editor, with Cmd (macOS) or Ctrl when `mod`. */
  testKey(sessionId: string, key: string, mod: boolean): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testKey', key, mod });
  }

  /** Picks a format in the toolbar's list. */
  testFormat(sessionId: string, format: PromptFormatId): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testFormat', format });
  }

  dispose(): void {
    // Stop persisting before disposing panels so a window reload keeps open tab layout and unsaved drafts (#281).
    this.disposing = true;
    this.tabs.dispose();
    for (const p of [...this.panels.values()]) {
      p.done = true;
      p.panel.dispose();
    }
    this.panels.clear();
    for (const d of this.disposables) d.dispose();
  }
}
