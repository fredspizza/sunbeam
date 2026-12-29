/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `browser` tool group of the built-in Sunbeam MCP server (#71): what the tools need from VS Code (its integrated
 * browser's agent tools, confirmations, the remembered grants, the chat), as a port without VS Code API so the tool
 * rules can be unit tested. `VscodeBrowser` implements it.
 */

import { type BrowserPages } from './browserPages';

/**
 * VS Code's integrated-browser agent tools Sunbeam passes calls to (VS Code ≥ 1.110; IDs checked on 1.151). They
 * are internal to VS Code, so the group is attached only when every one is listed in `vscode.lm.tools`.
 */
export const VSCODE_BROWSER_TOOLS = [
  'open_browser_page',
  'list_browser_pages',
  'read_page',
  'screenshot_page',
  'navigate_page',
  'click_element',
  'type_in_page',
  'hover_element',
  'drag_element',
  'handle_dialog',
  'run_playwright_code',
] as const;

export type VscodeBrowserTool = (typeof VSCODE_BROWSER_TOOLS)[number];

/**
 * The VS Code settings that keep its integrated-browser agent tools from being registered (checked on VS Code 1.151:
 * `browserView.chatAgentTools` registers them only when chat is on, agent mode is on and the browser's chat tools are
 * on; #268). Named in the "Browser tools off" log and hint.
 */
export const BROWSER_TOOL_SETTINGS =
  'chat.agent.enabled on, chat.disableAIFeatures off and workbench.browser.enableChatTools on';

/**
 * Which of those settings are set so that VS Code withholds its browser tools, as readable reasons; empty when none
 * is. `read` returns a setting's effective value (policy included), `undefined` when unset.
 */
export function browserToolBlockers(read: (key: string) => unknown): string[] {
  const blockers: string[] = [];
  if (read('chat.disableAIFeatures') === true) blockers.push('chat.disableAIFeatures is on');
  if (read('chat.agent.enabled') === false) blockers.push('chat.agent.enabled is off');
  if (read('workbench.browser.enableChatTools') === false)
    blockers.push(
      'workbench.browser.enableChatTools is off (or the BrowserChatTools policy turns it off)',
    );
  return blockers;
}

/** One part of a VS Code tool result. */
export type BrowserPart =
  { kind: 'text'; text: string } | { kind: 'image'; mimeType: string; data: Uint8Array };

/**
 * The user's answer to a navigation or JavaScript prompt; `deny` also when the prompt was dismissed. `sessionAll` and
 * `alwaysAll` (navigation only, #269) cover every URL, not just the request's host.
 */
export type GrantChoice = 'once' | 'session' | 'always' | 'sessionAll' | 'alwaysAll' | 'deny';

/** The `sunbeam.browser.allowedHosts` entry that allows every navigation (#269). */
export const ALL_HOSTS = '*';

/** A navigation Sunbeam asks about. */
export interface NavigationRequest {
  /** The session's title, for the prompt. */
  session: string;
  kind: 'open' | 'navigate' | 'back' | 'forward';
  /** The target (open and navigate); back and forward cannot name it in advance. */
  url?: string | undefined;
  /** The target's host (`localhost:3000`), or for `file:` URLs undefined. */
  host?: string | undefined;
}

export interface BrowserPort {
  /** Calls one of VS Code's browser tools; throws when VS Code refuses the call. */
  invoke(tool: VscodeBrowserTool, input: Record<string, unknown>): Promise<BrowserPart[]>;
  /** The session's title for prompts (its id when unknown). */
  sessionTitle(sessionId: string): string;
  /**
   * Asks before a navigation. `session` and `always` are offered only when `host` is known; `sessionAll` and
   * `alwaysAll` always.
   */
  confirmNavigation(request: NavigationRequest): Promise<GrantChoice>;
  /** Asks before `run_playwright_code` runs `code` in a page. */
  confirmJavaScript(request: {
    session: string;
    code: string;
    url?: string | undefined;
  }): Promise<GrantChoice>;
  /** `sunbeam.browser.allowedHosts`. */
  allowedHosts(): readonly string[];
  /** Adds a host, or {@link ALL_HOSTS}, to `sunbeam.browser.allowedHosts` (user settings). */
  allowHostAlways(host: string): Promise<void>;
  /** `sunbeam.browser.allowJavaScript`. */
  javaScriptAllowed(): boolean;
  /** Sets `sunbeam.browser.allowJavaScript` (user settings). */
  allowJavaScriptAlways(): Promise<void>;
  /**
   * Keeps a page's tab open: VS Code opens a second page as a preview tab, which the next opened editor replaces
   * (closing the page). Never throws.
   */
  keepOpen(pageId: string): Promise<void>;
  /** Closes a page's tab (the session that opened it ended); never throws. */
  closePage(pageId: string): Promise<void>;
  /**
   * Whether this is a remote window: Sunbeam (and the session's folders) are on the remote machine, the integrated
   * browser on this one, so local paths mean different files.
   */
  isRemote(): boolean;
  /** Shows a screenshot in the session's chat as an inline image card (#187); false when that failed. */
  showScreenshot(
    sessionId: string,
    image: { mimeType: string; data: Uint8Array },
    caption: string,
  ): Promise<boolean>;
}

/** The port bound to one session. */
export interface BrowserBinding {
  port: BrowserPort;
  /** The calling session, or undefined while it is being created. */
  caller: () => string | undefined;
  /** cwd first, then additionalDirectories: `file:` URLs and dialog file uploads must be inside them. */
  roots: readonly string[];
  /** Which pages belong to which session, and the session grants (shared by all sessions). */
  pages: BrowserPages;
  /** False once the session's connection closed (a call may still be waiting); absent means always active. */
  active?: () => boolean;
}
