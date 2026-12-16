/**
 * The `browser` port (#71) on VS Code: its integrated browser's agent tools through `vscode.lm.invokeTool` (internal
 * tools, checked by ID, so the group is left out when one is missing), modal prompts, the user settings that keep
 * "Always Allow", and the chat that shows screenshots as file cards.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as vscode from 'vscode';
import { type SessionStore } from '../../model/SessionStore';
import { type Logger, errorMessage } from '../../util/logger';
import { type Prompter } from '../../views/Prompter';
import { sessionTitle } from '../../views/sessionPresentation';
import {
  type BrowserPart,
  type BrowserPort,
  type GrantChoice,
  type NavigationRequest,
  VSCODE_BROWSER_TOOLS,
  type VscodeBrowserTool,
} from './browserControl';

/** How long one VS Code browser tool call may take (`run_playwright_code` answers with a deferred id sooner). */
const CALL_TIMEOUT_MS = 120_000;
/**
 * How long opening a page may take. VS Code 1.151 sometimes never answers an open (seen while its window was in
 * the background), so the agent gets an error instead of a call that hangs.
 */
const OPEN_TIMEOUT_MS = 60_000;
/** Code shown in the JavaScript prompt, at most. */
const MAX_SHOWN_CODE = 3000;

export interface VscodeBrowserDeps {
  store: Pick<SessionStore, 'getSession' | 'addSentFiles'>;
  prompter: () => Prompter;
  /** Where screenshots shown in the chat are kept (`<storage>/browser-screenshots`). */
  screenshotDir: string;
  logger: Logger;
}

const ALLOW_ONCE = 'Allow Once';
const ALLOW_SESSION = 'Allow for This Session';
const DENY = 'Deny';

export class VscodeBrowser implements BrowserPort {
  private lastMissing: string | undefined;

  constructor(private readonly d: VscodeBrowserDeps) {}

  /** Whether VS Code offers every browser tool; logs when that changes. */
  available(): boolean {
    const names = new Set(vscode.lm.tools.map((t) => t.name));
    const missing = VSCODE_BROWSER_TOOLS.filter((t) => !names.has(t));
    const key = missing.join(',');
    if (key !== this.lastMissing) {
      this.lastMissing = key;
      if (missing.length === VSCODE_BROWSER_TOOLS.length)
        this.d.logger.info(
          "Browser tools off: VS Code's integrated browser tools are not available (VS Code 1.110 or later, " +
            'with workbench.browser.enableChatTools on and not turned off by the BrowserChatTools policy).',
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

  async invoke(tool: VscodeBrowserTool, input: Record<string, unknown>): Promise<BrowserPart[]> {
    const cts = new vscode.CancellationTokenSource();
    const limit = tool === 'open_browser_page' ? OPEN_TIMEOUT_MS : CALL_TIMEOUT_MS;
    const state = { timedOut: false };
    const timer = setTimeout(() => {
      state.timedOut = true;
      cts.cancel();
    }, limit);
    try {
      const result = await vscode.lm.invokeTool(
        tool,
        { input, toolInvocationToken: undefined },
        cts.token,
      );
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
    } catch (err) {
      if (!state.timedOut) throw err;
      throw new Error(
        `The integrated browser did not answer within ${limit / 1000} seconds. If the VS Code window is minimized ` +
          'or hidden, bring it to the front and try again.',
        { cause: err },
      );
    } finally {
      clearTimeout(timer);
      cts.dispose();
    }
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
    const actions = r.host ? [ALLOW_ONCE, ALLOW_SESSION, always ?? '', DENY] : [ALLOW_ONCE, DENY];
    const detail =
      "Sunbeam asks before an agent opens or navigates a page in VS Code's integrated browser." +
      (r.host ? ` "${ALLOW_SESSION}" and "Always Allow" cover every page on ${r.host}.` : '');
    const choice = await this.d
      .prompter()
      .choose(`"${r.session}" wants to ${what}.`, detail, actions);
    return grant(choice, always);
  }

  async confirmJavaScript(r: { session: string; code: string }): Promise<GrantChoice> {
    const code =
      r.code.length > MAX_SHOWN_CODE
        ? `${r.code.slice(0, MAX_SHOWN_CODE)}\n… (${r.code.length} characters)`
        : r.code;
    const choice = await this.d
      .prompter()
      .choose(`"${r.session}" wants to run code in a browser page.`, code, [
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

  async allowHostAlways(host: string): Promise<void> {
    const hosts = this.allowedHosts();
    if (hosts.includes(host)) return;
    await settings().update(
      'browser.allowedHosts',
      [...hosts, host],
      vscode.ConfigurationTarget.Global,
    );
  }

  javaScriptAllowed(): boolean {
    return userValue('browser.allowJavaScript') === true;
  }

  async allowJavaScriptAlways(): Promise<void> {
    await settings().update('browser.allowJavaScript', true, vscode.ConfigurationTarget.Global);
  }

  async closePage(pageId: string): Promise<void> {
    try {
      // Playwright's page.close() closes the tab; VS Code then reports the page as gone, which is fine.
      await this.invoke('run_playwright_code', {
        pageId,
        code: 'await page.close(); return "closed";',
      });
    } catch (err) {
      this.d.logger.debug(`Browser page ${pageId} not closed: ${errorMessage(err)}`);
    }
  }

  async showScreenshot(
    sessionId: string,
    image: { mimeType: string; data: Uint8Array },
    caption: string,
  ): Promise<boolean> {
    try {
      const ext = image.mimeType === 'image/png' ? 'png' : 'jpg';
      const dir = path.join(this.d.screenshotDir, safeName(sessionId));
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(
        dir,
        `screenshot-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`,
      );
      await fs.writeFile(file, image.data);
      return this.d.store.addSentFiles(
        sessionId,
        [{ type: 'resource_link', uri: pathToFileURL(file).href, name: path.basename(file) }],
        caption,
      );
    } catch (err) {
      this.d.logger.warn(`Browser screenshot not shown in the chat: ${errorMessage(err)}`);
      return false;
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

/** A session id as a folder name. */
function safeName(id: string): string {
  return id.replace(/[^\w.-]/g, '_').slice(0, 100) || 'session';
}
