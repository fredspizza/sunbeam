/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Quota (#183): the account quota agents report through ACP, per harness. A webview view below Session Info (user
 * decision, #183: a new allowed webview) lists each harness's pools and meters; the status bar has one item per
 * meter of every connected harness. The data comes from `QuotaTracker`.
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  type QuotaHarnessView,
  type QuotaHostMessage,
  type QuotaPanelState,
  type QuotaWebviewMessage,
  type RenderedQuota,
} from '../chat/webview/quotaProtocol';
import { type ThemedIconFiles } from '../harness/harnessIcons';
import { type HarnessDefinition } from '../harness/types';
import { type QuotaTracker } from '../model/QuotaTracker';
import { errorMessage, type Logger } from '../util/logger';
import { resetPassed } from '../chat/webview/quotaFormat';
import {
  harnessCodicon,
  quotaHarnessListed,
  quotaHarnessView,
  quotaStatusEntries,
  shownPools,
  type QuotaStatusEntry,
} from './quotaPresentation';

const QUOTA_VIEW_ID = 'sunbeam.quota';
/** How often the status bar's reset countdowns are redrawn. */
const TICK_MS = 60_000;

export interface QuotaViewDeps {
  tracker: QuotaTracker;
  harness(id: string): HarnessDefinition | undefined;
  /** The harness's icon files (downloaded once), for the panel. */
  icon(def: HarnessDefinition): Promise<ThemedIconFiles | undefined>;
  /** Where `icon` keeps its files (the webview may load from there). */
  iconDir: vscode.Uri;
  /** `quota/status` through a session; false when no snapshot arrived. */
  refresh(sessionId: string): Promise<boolean>;
  extensionUri: vscode.Uri;
  log: Logger;
  testMode?: boolean | undefined;
}

function isRendered(m: Record<string, unknown>): boolean {
  return Array.isArray(m['harnesses']) && typeof m['empty'] === 'string';
}

/** Checks a message from the view (untrusted input). */
function parseQuotaMessage(raw: unknown): QuotaWebviewMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  if (m['type'] === 'ready') return { type: 'ready' };
  // Only kept in test mode, as reported.
  if (m['type'] === 'rendered' && isRendered(m))
    return m as unknown as QuotaWebviewMessage & { type: 'rendered' };
  return undefined;
}

function quotaHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'quotaPanel.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'quotaPanel.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style.toString()}">
<title>Quota</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

export class QuotaView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private ready = false;
  private lastRendered: RenderedQuota | undefined;
  private readonly items = new Map<string, vscode.StatusBarItem>();
  /** The status bar items' ids in display order, as created (their priorities follow it). */
  private itemOrder = '';
  private readonly icons = new Map<string, ThemedIconFiles>();
  /** Harnesses whose icon was asked for (only once a definition was found, #183 review). */
  private readonly iconRequested = new Set<string>();
  /** Bumped when the harnesses change, so a load that started before does not store an old icon. */
  private iconGeneration = 0;
  /**
   * Per harness, the passed reset times it was already asked about (#183 review): once each, so an agent that keeps
   * reporting an ended window is not asked again on every update.
   */
  private readonly refreshedAfterReset = new Map<string, string>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly deps: QuotaViewDeps) {
    this.disposables.push(
      vscode.window.registerWebviewViewProvider(QUOTA_VIEW_ID, this),
      vscode.commands.registerCommand('sunbeam.quota.refresh', () => this.refreshAll()),
    );
    const sub = deps.tracker.onDidChange(() => {
      this.update();
    });
    this.disposables.push(
      new vscode.Disposable(() => {
        sub.dispose();
      }),
    );
    this.timer = setInterval(() => {
      this.updateStatusBar();
      this.refreshAfterReset();
    }, TICK_MS);
    this.update();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const dist = vscode.Uri.joinPath(this.deps.extensionUri, 'dist');
    view.webview.options = { enableScripts: true, localResourceRoots: [dist, this.deps.iconDir] };
    view.webview.html = quotaHtml(view.webview, dist, randomBytes(16).toString('base64'));
    this.view = view;
    this.ready = false;
    const sub = view.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseQuotaMessage(raw);
      if (!msg) {
        this.deps.log.warn('Ignored an invalid Quota panel message');
        return;
      }
      if (msg.type === 'ready') {
        this.ready = true;
        // A (re)loaded webview asks for the icons again: another window may have pruned a cached file (#192 review).
        this.iconRequested.clear();
        this.postState();
      } else if (this.deps.testMode) {
        const { type: _type, ...rendered } = msg;
        this.lastRendered = rendered;
      }
    });
    view.onDidDispose(() => {
      sub.dispose();
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
  }

  /**
   * Asks every connected, quota-capable harness for a fresh snapshot (the panel's Refresh), also one that has not
   * reported quota yet or whose entry was cleared (#183 review).
   */
  async refreshAll(): Promise<void> {
    const ids = this.deps.tracker.refreshTargets();
    const results = await Promise.all(
      ids.map((id) =>
        this.deps.refresh(id).catch((err: unknown) => {
          this.deps.log.warn(`Refreshing the quota failed: ${errorMessage(err)}`);
          return false;
        }),
      ),
    );
    if (ids.length === 0)
      void vscode.window.showInformationMessage(
        'No connected session of an agent that reports quota, so there is nothing to refresh now.',
      );
    else if (results.some((ok) => !ok))
      void vscode.window.showWarningMessage(
        'The quota could not be refreshed for every agent. See the Sunbeam output for details.',
      );
  }

  private update(): void {
    this.updateStatusBar();
    this.postState();
    this.refreshAfterReset();
  }

  /** The registry changed: names and icons are read again (an icon may have changed or become known). */
  harnessesChanged(): void {
    this.iconGeneration++;
    this.icons.clear();
    this.iconRequested.clear();
    this.update();
  }

  /**
   * A window of a connected harness reset (#183 review): its usage is out of date, so ask the agent once per
   * snapshot for a fresh one. Disconnected harnesses keep showing the meter as reset.
   */
  private refreshAfterReset(now = Date.now()): void {
    for (const entry of this.deps.tracker.entries()) {
      if (!entry.connected) continue;
      const passed = shownPools(entry.snapshot.pools)
        .flatMap((p) => p.meters.map((m) => m.resetsAt))
        .filter((at): at is string => resetPassed(at, now))
        .sort()
        .join(',');
      if (!passed || this.refreshedAfterReset.get(entry.harnessId) === passed) continue;
      const sessionId = this.deps.tracker.connectedSession(entry.harnessId);
      if (!sessionId) continue;
      this.refreshedAfterReset.set(entry.harnessId, passed);
      void this.deps.refresh(sessionId).catch((err: unknown) => {
        this.deps.log.warn(`Refreshing the quota after a reset failed: ${errorMessage(err)}`);
      });
    }
  }

  private harnessInfo(harnessId: string): { name: string; codicon: string } {
    const def = this.deps.harness(harnessId);
    return { name: def?.displayName ?? harnessId, codicon: harnessCodicon(def?.icon) };
  }

  /**
   * The harness icon as webview URIs; loaded once per harness (again after the harnesses change), then the state is
   * posted again. Not asked for while the harness is unknown (the registry may not be loaded yet).
   */
  private image(harnessId: string, webview: vscode.Webview): QuotaHarnessView['image'] {
    if (!this.iconRequested.has(harnessId)) {
      const def = this.deps.harness(harnessId);
      if (def) {
        this.iconRequested.add(harnessId);
        const generation = this.iconGeneration;
        void this.deps.icon(def).then((files) => {
          if (!files || generation !== this.iconGeneration) return;
          this.icons.set(harnessId, files);
          this.postState();
        });
      }
    }
    const files = this.icons.get(harnessId);
    if (!files) return undefined;
    const uri = (p: string) => webview.asWebviewUri(vscode.Uri.file(p)).toString();
    return { light: uri(files.light), dark: uri(files.dark) };
  }

  private postState(): void {
    const view = this.view;
    if (!view || !this.ready) return;
    const state: QuotaPanelState = {
      harnesses: this.deps.tracker.entries().flatMap((entry) => {
        const harness = quotaHarnessView(entry, this.harnessInfo(entry.harnessId));
        // A harness that only reports meters without a percent has nothing to show (#186).
        return quotaHarnessListed(entry, harness)
          ? [{ ...harness, image: this.image(entry.harnessId, view.webview) }]
          : [];
      }),
    };
    const message: QuotaHostMessage = {
      type: 'state',
      state,
      testMode: this.deps.testMode === true,
    };
    void view.webview.postMessage(message);
  }

  private statusEntries(now = Date.now()): QuotaStatusEntry[] {
    return this.deps.tracker
      .entries()
      .flatMap((entry) => quotaStatusEntries(entry, this.harnessInfo(entry.harnessId), now));
  }

  private updateStatusBar(): void {
    const entries = this.statusEntries();
    // A priority is fixed when an item is created: when the items change, all are created again in display order
    // with falling priorities, so they never interleave (#183 review).
    const order = JSON.stringify(entries.map((e) => e.id));
    if (order !== this.itemOrder) {
      for (const item of this.items.values()) item.dispose();
      this.items.clear();
      this.itemOrder = order;
    }
    entries.forEach((entry, index) => {
      let item = this.items.get(entry.id);
      if (!item) {
        item = vscode.window.createStatusBarItem(
          `sunbeam.quota.${entry.id}`,
          vscode.StatusBarAlignment.Right,
          100 - index / 1000,
        );
        item.name = 'Sunbeam Quota';
        item.command = `${QUOTA_VIEW_ID}.focus`;
        this.items.set(entry.id, item);
      }
      item.text = entry.text;
      item.tooltip = entry.tooltip;
      item.backgroundColor =
        entry.severity === 2
          ? new vscode.ThemeColor('statusBarItem.errorBackground')
          : entry.severity === 1
            ? new vscode.ThemeColor('statusBarItem.warningBackground')
            : undefined;
      item.show();
    });
  }

  // ---------------- test seams ----------------

  rendered(): RenderedQuota | undefined {
    return this.lastRendered;
  }

  /** The status bar items, as shown: text and tooltip. */
  statusItems(): { text: string; tooltip: string }[] {
    return [...this.items.values()].map((i) => ({
      text: i.text,
      tooltip: typeof i.tooltip === 'string' ? i.tooltip : '',
    }));
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const item of this.items.values()) item.dispose();
    this.items.clear();
    for (const d of this.disposables) d.dispose();
  }
}
