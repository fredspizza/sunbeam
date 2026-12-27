/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The user's side of the browser group (#71) on VS Code: `@browser` in the composer (a page's screenshot, title,
 * URL and console errors as prompt attachments) and `sunbeam.shareBrowserPage` (gives a page the user shared with
 * agents in VS Code's browser toolbar to one session). Both list the pages VS Code shares with agents.
 */
import * as vscode from 'vscode';
import { type SessionStore } from '../../model/SessionStore';
import { type PromptAttachment } from '../../model/types';
import { type Logger } from '../../util/logger';
import { type Prompter } from '../../views/Prompter';
import { sessionTitle } from '../../views/sessionPresentation';
import {
  browserPageContext,
  canUsePages,
  consoleErrorsOf,
  CONSOLE_ERRORS_CODE,
  errorForLog,
  urlForLog,
} from './browserAttach';
import { BROWSER_TOOL_SETTINGS } from './browserControl';
import { type BrowserPages } from './browserPages';
import { parseListedPages, type ListedPage } from './browserTools';
import { type VscodeBrowser } from './VscodeBrowser';

export interface BrowserCommandsDeps {
  browser: VscodeBrowser;
  pages: BrowserPages;
  store: Pick<SessionStore, 'topLevel' | 'getSession'>;
  /** The session and page QuickPicks (tests script them). */
  prompter: () => Prompter;
  /** `sunbeam.mcp.browser` in a trusted workspace. */
  enabled: () => boolean;
  logger: Logger;
}

const OFF_MESSAGE =
  'Browser tools are off: turn on sunbeam.mcp.browser (trusted workspaces only), and use VS Code 1.110 or later ' +
  `with ${BROWSER_TOOL_SETTINGS}.`;
const NO_PAGES_MESSAGE =
  "No browser pages are shared with agents. Open the page in VS Code's integrated browser and click Share with Agent in its toolbar, then try again.";

export class BrowserCommands {
  constructor(private readonly d: BrowserCommandsDeps) {}

  /** Whether `@browser` and the share command can work now. */
  usable(): boolean {
    return this.d.enabled() && this.d.browser.available();
  }

  /** Why the browser tools are off, naming the VS Code settings that withhold them when the cause is known (#268). */
  private offMessage(): string {
    if (!this.d.enabled()) return OFF_MESSAGE;
    const blockers = this.d.browser.blockers();
    return blockers.length
      ? `Browser tools are off: VS Code withholds its integrated browser tools because ${blockers.join(' and ')}.`
      : OFF_MESSAGE;
  }

  register(): vscode.Disposable {
    return vscode.commands.registerCommand('sunbeam.shareBrowserPage', (sessionId?: unknown) =>
      this.share(typeof sessionId === 'string' ? sessionId : undefined),
    );
  }

  /** Share Browser Page with Session: a page VS Code shares with agents goes to one session. */
  async share(sessionId?: string): Promise<void> {
    if (!this.usable()) {
      void vscode.window.showInformationMessage(this.offMessage());
      return;
    }
    const page = await this.pickPage('Share Browser Page with Session');
    if (!page) return;
    let target = sessionId;
    if (!target) {
      // Only sessions whose agent has the browser tools: sharing takes the page from its current session (#265).
      const sessions = this.d.store.topLevel().filter(canUsePages);
      if (sessions.length === 0) {
        void vscode.window.showInformationMessage(
          'No connected session with the Sunbeam MCP tools to share the page with.',
        );
        return;
      }
      const picked = await this.d.prompter().pick(
        sessions.map((s) => ({ label: sessionTitle(s), description: s.record.cwd, value: s.id })),
        { title: `Share "${page.title || page.url}" with…` },
      );
      target = typeof picked?.value === 'string' ? picked.value : undefined;
    }
    if (!target) return;
    // Checked again: the session may have ended while the user picked, or been passed in without the tools.
    const session = this.d.store.getSession(target);
    if (!session || !canUsePages(session)) {
      void vscode.window.showWarningMessage(
        `"${this.d.browser.sessionTitle(target)}" cannot use browser pages now: it is not connected, or its agent does not have the Sunbeam MCP tools.`,
      );
      return;
    }
    this.d.pages.own(target, page.pageId, false);
    void vscode.window.showInformationMessage(
      `"${page.title || page.url}" is shared with "${this.d.browser.sessionTitle(target)}". Its agent finds it with list_browser_pages.`,
    );
  }

  /**
   * `@browser` (#71): a page's screenshot and its title, URL and console errors as prompt attachments; undefined
   * when cancelled or nothing could be read.
   */
  async attachments(sessionId: string): Promise<PromptAttachment[] | undefined> {
    if (!this.usable()) {
      void vscode.window.showInformationMessage(this.offMessage());
      return undefined;
    }
    const page = await this.pickPage('Attach a browser page to the prompt');
    if (!page) return undefined;
    const attachments: PromptAttachment[] = [];
    try {
      const shot = await this.d.browser.invoke('screenshot_page', { pageId: page.pageId });
      const image = shot.find((p) => p.kind === 'image');
      if (image)
        attachments.push({
          uri: '',
          name: `${page.title || 'Browser page'} (screenshot)`,
          image: { data: Buffer.from(image.data).toString('base64'), mimeType: image.mimeType },
        });
    } catch (err) {
      this.d.logger.warn(`@browser: no screenshot of ${urlForLog(page.url)}: ${errorForLog(err)}`);
    }
    let consoleErrors: string[] | undefined;
    try {
      const result = await this.d.browser.invoke('run_playwright_code', {
        pageId: page.pageId,
        code: CONSOLE_ERRORS_CODE,
      });
      consoleErrors = consoleErrorsOf(result.flatMap((p) => (p.kind === 'text' ? [p.text] : [])));
    } catch (err) {
      this.d.logger.warn(
        `@browser: no console messages of ${urlForLog(page.url)}: ${errorForLog(err)}`,
      );
    }
    attachments.push({
      uri: page.url,
      name: `Browser: ${page.title || page.url}`,
      text: browserPageContext({
        title: page.title,
        url: page.url,
        consoleErrors,
        pageId: this.d.pages.owns(sessionId, page.pageId) ? page.pageId : undefined,
      }),
    });
    return attachments;
  }

  /** A QuickPick of the pages VS Code shares with agents; undefined when cancelled or none. */
  private async pickPage(title: string): Promise<ListedPage | undefined> {
    let listed: ListedPage[];
    try {
      const parts = await this.d.browser.invoke('list_browser_pages', {});
      listed = parseListedPages(parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n'));
    } catch (err) {
      this.d.logger.warn(`Browser pages not listed: ${errorForLog(err)}`);
      listed = [];
    }
    if (listed.length === 0) {
      void vscode.window.showInformationMessage(NO_PAGES_MESSAGE);
      return undefined;
    }
    const picked = await this.d.prompter().pick(
      listed.map((page) => {
        const owner = this.d.pages.ownerOf(page.pageId);
        return {
          label: page.title || page.url,
          description: page.url,
          ...(owner ? { detail: `Used by "${this.d.browser.sessionTitle(owner)}"` } : {}),
          value: page.pageId,
        };
      }),
      { title },
    );
    return listed.find((p) => p.pageId === picked?.value);
  }
}
