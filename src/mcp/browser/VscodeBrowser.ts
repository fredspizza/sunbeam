/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `browser` port (#71) on VS Code: its integrated browser's agent tools through `vscode.lm.invokeTool` (internal
 * tools, checked by ID, so the group is left out when one is missing), modal prompts, the user settings that keep
 * "Always Allow", and the chat that shows screenshots as inline image cards.
 */
import * as vscode from 'vscode';
import { type SessionStore } from '../../model/SessionStore';
import { type Logger, errorMessage } from '../../util/logger';
import { type Prompter } from '../../views/Prompter';
import { sessionTitle } from '../../views/sessionPresentation';
import {
  BROWSER_TOOL_SETTINGS,
  type BrowserPart,
  type BrowserPort,
  browserToolBlockers,
  type GrantChoice,
  type NavigationRequest,
  VSCODE_BROWSER_TOOLS,
  type VscodeBrowserTool,
} from './browserControl';
import { errorForLog } from './browserAttach';
import { errorOfParts, pageIdOf } from './browserTools';

/**
 * How long one VS Code browser tool call may take. More than the longest `run_playwright_code` `timeoutMs` (120 s),
 * so VS Code answers with its deferred id before Sunbeam gives up (#265 review).
 */
const CALL_TIMEOUT_MS = 150_000;
/**
 * How long opening a page may take. VS Code 1.151 sometimes never answers an open (seen while its window was in
 * the background), so the agent gets an error instead of a call that hangs.
 */
const OPEN_TIMEOUT_MS = 60_000;
/** Shown in the JavaScript prompt: what code run in a page can do beyond the page. */
const CODE_REACH =
  "Code runs with Playwright's access to VS Code's integrated browser: it can read and change this page, and " +
  "might reach the browser's other pages (other sessions' and yours) or open sites without Sunbeam asking. " +
  'Sunbeam refuses code that plainly does so, but cannot catch every way.';

export interface VscodeBrowserDeps {
  store: Pick<SessionStore, 'getSession' | 'addSentFiles'>;
  /** The session that has a page; a page that opened after its call timed out is closed only when nobody has it. */
  pageOwner?: (pageId: string) => string | undefined;
  prompter: () => Prompter;
  logger: Logger;
}

const ALLOW_ONCE = 'Allow Once';
const ALLOW_SESSION = 'Allow for This Session';
const ALLOW_ALL_SESSION = 'Allow All Sites for This Session';
const ALLOW_ALL_ALWAYS = 'Always Allow All Sites';
const DENY = 'Deny';

export class VscodeBrowser implements BrowserPort {
  private lastState: string | undefined;
  /** `sunbeam.browser.allowedHosts` writes, one at a time, so two Always Allows cannot overwrite each other. */
  private hostWrites: Promise<void> = Promise.resolve();

  constructor(private readonly d: VscodeBrowserDeps) {}

  /** Whether VS Code offers every browser tool; logs when that changes, naming the settings that withhold them. */
  available(): boolean {
    const names = new Set(vscode.lm.tools.map((t) => t.name));
    const missing = VSCODE_BROWSER_TOOLS.filter((t) => !names.has(t));
    const blockers = missing.length ? this.blockers() : [];
    const key = `${missing.join(',')}|${blockers.join(',')}`;
    if (key !== this.lastState) {
      this.lastState = key;
      if (blockers.length)
        this.d.logger.info(
          `Browser tools off: VS Code withholds its integrated browser tools because ${blockers.join(' and ')}.`,
        );
      else if (missing.length === VSCODE_BROWSER_TOOLS.length)
        this.d.logger.info(
          "Browser tools off: VS Code's integrated browser tools are not available (they need VS Code 1.110 or " +
            `later, with ${BROWSER_TOOL_SETTINGS}).`,
        );
      else if (missing.length)
        this.d.logger.warn(
          `Browser tools off: VS Code lacks the browser tools ${missing.join(', ')}.`,
        );
      else
        this.d.logger.info("Browser tools on: VS Code's integrated browser tools are available.");
    }
    return missing.length === 0;
  }

  /** The VS Code settings that now keep its browser tools from being registered (#268). */
  blockers(): string[] {
    const config = vscode.workspace.getConfiguration();
    return browserToolBlockers((key) => config.get(key));
  }

  async invoke(tool: VscodeBrowserTool, input: Record<string, unknown>): Promise<BrowserPart[]> {
    const cts = new vscode.CancellationTokenSource();
    const limit = tool === 'open_browser_page' ? OPEN_TIMEOUT_MS : CALL_TIMEOUT_MS;
    const state = { timedOut: false };
    let call: Promise<vscode.LanguageModelToolResult> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Inside the try: a synchronous throw still disposes the token source (#265 review).
      call = Promise.resolve(
        vscode.lm.invokeTool(tool, { input, toolInvocationToken: undefined }, cts.token),
      );
      // VS Code does not always end a call when its token is cancelled, so the caller stops waiting on its own.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          state.timedOut = true;
          cts.cancel();
          reject(
            new Error(
              `The integrated browser did not answer within ${limit / 1000} seconds. If the VS Code window is ` +
                'minimized or hidden, bring it to the front and try again.',
            ),
          );
        }, limit);
      });
      const result = await Promise.race([call, timeout]);
      return result.content.flatMap((part): BrowserPart[] => {
        if (part instanceof vscode.LanguageModelTextPart)
          return [{ kind: 'text', text: part.value }];
        if (part instanceof vscode.LanguageModelDataPart) {
          if (part.mimeType.startsWith('image/'))
            return [{ kind: 'image', mimeType: part.mimeType, data: part.data }];
          if (part.mimeType.startsWith('text/'))
            return [{ kind: 'text', text: new TextDecoder().decode(part.data) }];
        }
        return [];
      });
    } finally {
      clearTimeout(timer);
      if (state.timedOut && call) this.settleLate(tool, call, cts);
      else cts.dispose();
    }
  }

  /** A call that answers after its timeout: nobody waits for it, and a page it opened would belong to nobody. */
  private settleLate(
    tool: VscodeBrowserTool,
    call: Promise<vscode.LanguageModelToolResult>,
    cts: vscode.CancellationTokenSource,
  ): void {
    void call.then(
      (result) => {
        cts.dispose();
        if (tool !== 'open_browser_page') return;
        const texts = result.content.flatMap((p): BrowserPart[] =>
          p instanceof vscode.LanguageModelTextPart ? [{ kind: 'text', text: p.value }] : [],
        );
        const pageId = pageIdOf(texts);
        // A page a session has is not this call's to close (#265 review).
        if (pageId && !this.d.pageOwner?.(pageId)) {
          this.d.logger.info(`Closing browser page ${pageId}: it opened after its call timed out.`);
          void this.closePage(pageId);
        }
      },
      () => {
        cts.dispose();
      },
    );
  }

  async keepOpen(pageId: string): Promise<void> {
    try {
      // Opening the page's editor again, not as a preview, pins its tab; the keyboard focus stays where it is.
      await vscode.commands.executeCommand(
        'vscode.open',
        vscode.Uri.parse(`vscode-browser:/${pageId}`),
        {
          preview: false,
          preserveFocus: true,
        },
      );
    } catch (err) {
      this.d.logger.debug(`Browser page ${pageId} not pinned: ${errorMessage(err)}`);
    }
  }

  sessionTitle(sessionId: string): string {
    const session = this.d.store.getSession(sessionId);
    return session ? sessionTitle(session) : sessionId;
  }

  async confirmNavigation(r: NavigationRequest): Promise<GrantChoice> {
    const what =
      r.kind === 'back' || r.kind === 'forward'
        ? `go ${r.kind} in a browser page`
        : `${r.kind === 'open' ? 'open' : 'go to'} ${r.url ?? 'a page'} in the browser`;
    const always = r.host ? `Always Allow ${r.host}` : undefined;
    const actions = [
      ALLOW_ONCE,
      ...(r.host ? [ALLOW_SESSION, always ?? ''] : []),
      ALLOW_ALL_SESSION,
      ALLOW_ALL_ALWAYS,
      DENY,
    ];
    const detail =
      "Sunbeam asks before an agent opens or navigates a page in VS Code's integrated browser." +
      (r.host ? ` "${ALLOW_SESSION}" and "Always Allow" cover every page on ${r.host}.` : '') +
      ` "All Sites" covers every page, local files in the session's folders and back and forward.`;
    const choice = await this.d
      .prompter()
      .choose(`"${r.session}" wants to ${what}.`, detail, actions);
    if (choice === ALLOW_ALL_SESSION) return 'sessionAll';
    if (choice === ALLOW_ALL_ALWAYS) return 'alwaysAll';
    return grant(choice, always);
  }

  /** Shows all of the code (the tools refuse code longer than they let the user read). */
  async confirmJavaScript(r: { session: string; code: string }): Promise<GrantChoice> {
    const choice = await this.d
      .prompter()
      .choose(`"${r.session}" wants to run code in a browser page.`, `${r.code}\n\n${CODE_REACH}`, [
        'Run Once',
        ALLOW_SESSION,
        'Always Allow',
        DENY,
      ]);
    return choice === 'Run Once' ? 'once' : grant(choice, 'Always Allow');
  }

  allowedHosts(): readonly string[] {
    const hosts = userValue('browser.allowedHosts');
    return Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === 'string') : [];
  }

  allowHostAlways(host: string): Promise<void> {
    const write = this.hostWrites.then(async () => {
      // Read when this write's turn comes, so it adds to the hosts an earlier write saved.
      const hosts = this.allowedHosts();
      if (hosts.includes(host)) return;
      await settings().update(
        'browser.allowedHosts',
        [...hosts, host],
        vscode.ConfigurationTarget.Global,
      );
    });
    this.hostWrites = write.catch(() => undefined);
    return write;
  }

  javaScriptAllowed(): boolean {
    return userValue('browser.allowJavaScript') === true;
  }

  async allowJavaScriptAlways(): Promise<void> {
    await settings().update('browser.allowJavaScript', true, vscode.ConfigurationTarget.Global);
  }

  isRemote(): boolean {
    return vscode.env.remoteName !== undefined;
  }

  async closePage(pageId: string): Promise<void> {
    try {
      // Playwright's page.close() closes the tab; VS Code then reports the page as gone, which is fine.
      let failed = await this.closeOnce(pageId);
      if (failed?.includes('while a dialog is open')) {
        // VS Code runs no page code while a dialog is open (1.151): dismiss it, then close (#265 review).
        await this.invoke('handle_dialog', { pageId, acceptModal: false });
        failed = await this.closeOnce(pageId);
      }
      if (failed) this.d.logger.debug(`Browser page ${pageId} not closed: ${errorForLog(failed)}`);
    } catch (err) {
      this.d.logger.debug(`Browser page ${pageId} not closed: ${errorForLog(err)}`);
    }
  }

  /** One try at closing a page: VS Code's error, or undefined when it closed (or was gone already). */
  private async closeOnce(pageId: string): Promise<string | undefined> {
    const parts = await this.invoke('run_playwright_code', {
      pageId,
      code: 'await page.close(); return "closed";',
    });
    const error = errorOfParts(parts, 'run_playwright_code');
    return error && !/not found|No browser page found/.test(error) ? error : undefined;
  }

  showScreenshot(
    sessionId: string,
    image: { mimeType: string; data: Uint8Array },
    caption: string,
  ): Promise<boolean> {
    try {
      // An inline image block: the chat shows it with a preview, and no file is left behind.
      const shown = this.d.store.addSentFiles(
        sessionId,
        [
          {
            type: 'image',
            mimeType: image.mimeType,
            data: Buffer.from(image.data).toString('base64'),
          },
        ],
        caption,
        // After its own screenshot_page call, never a send_file one (#265 review).
        { screenshot: true },
      );
      return Promise.resolve(shown);
    } catch (err) {
      this.d.logger.warn(`Browser screenshot not shown in the chat: ${errorMessage(err)}`);
      return Promise.resolve(false);
    }
  }
}

function grant(choice: string | undefined, always: string | undefined): GrantChoice {
  if (choice === ALLOW_ONCE) return 'once';
  if (choice === ALLOW_SESSION) return 'session';
  if (always !== undefined && choice === always) return 'always';
  return 'deny';
}

function settings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('sunbeam');
}

/**
 * The user-settings value: these settings grant agents access, so a repository's workspace settings must not set
 * them (they are `application` scoped too).
 */
function userValue(key: string): unknown {
  return settings().inspect(key)?.globalValue;
}
