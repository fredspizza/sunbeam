/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `browser` tools of the built-in Sunbeam MCP server (#71): VS Code's integrated browser for every agent. The
 * tools keep VS Code's names and inputs (its results refer to them), but the schemas are Sunbeam's own, so a change
 * in VS Code's internal tools stays in this file. Sunbeam adds what VS Code does not do for an extension: a session
 * sees only its own pages, every explicit navigation and every JavaScript run is confirmed, `file:` URLs and
 * dialog uploads stay inside the session's folders (and are refused in remote windows, where the browser runs on
 * another machine), and screenshots also show in the chat.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { resolveInRoots } from '../ide/ideContext';
import { isWithinRoots } from '../../util/roots';
import { json, toolError } from '../toolResults';
import {
  type BrowserBinding,
  type BrowserPart,
  ALL_HOSTS,
  type GrantChoice,
  type NavigationRequest,
  type VscodeBrowserTool,
} from './browserControl';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
/** Acts in a page (clicks, types); the page may talk to its server. */
const INTERACT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

const STARTING = 'This session is still starting; try again in a moment.';
const ENDED = 'This session has ended.';
const REMOTE_FILES =
  "Local files cannot be used in a remote window: the browser runs on this computer, the session's folders on the remote one.";

/**
 * The page id in an `open_browser_page` result: VS Code's own part `Page ID: <id>` just before the page summary
 * (VS Code 1.151; a network note may come first). Never from the summary, which the page writes (#265 review).
 */
export function pageIdOf(parts: readonly BrowserPart[]): string | undefined {
  const part = parts.length > 1 ? parts.at(-2) : parts[0];
  return part?.kind === 'text' ? /^Page ID: ([\w-]+)\s*(\n|$)/.exec(part.text)?.[1] : undefined;
}

export interface ListedPage {
  pageId: string;
  title: string;
  url: string;
}

/**
 * What follows a page's URL in a `list_browser_pages` line: its state (`(active)`, `(not visible)`), and in VS Code
 * 1.151 `(resource-backed; navigation is limited to this resource)` for a page opened on a resource (#265).
 */
const STATE_SUFFIX = / \((?:[a-z]+(?: [a-z]+)*|resource-backed;[^()]*)\)$/;

/**
 * The pages in a `list_browser_pages` result: lines `- [<id>] <title> (<url>) (<state>)…`. Read from the end: the
 * states have no `:`, and the URL is the last parenthesised `scheme:…` without spaces (it may contain parentheses;
 * a title may too).
 */
export function parseListedPages(text: string): ListedPage[] {
  const pages: ListedPage[] = [];
  for (const raw of text.split('\n')) {
    const head = /^- \[([^\]]+)\] ?(.*)$/.exec(raw.trim());
    if (!head?.[1] || head[2] === undefined) continue;
    let rest = head[2];
    while (STATE_SUFFIX.test(rest)) rest = rest.replace(STATE_SUFFIX, '');
    const m = /^(?:(.*) )?\(([a-z][\w+.-]*:\S*)\)$/i.exec(rest);
    if (m?.[2] !== undefined) pages.push({ pageId: head[1], title: m[1] ?? '', url: m[2] });
  }
  return pages;
}

/**
 * Every page id in a `list_browser_pages` result, also of lines whose title and URL do not parse (a page whose URL
 * VS Code hides, a format change): a page is forgotten only when its id is gone, not when its line is unreadable
 * (#265).
 */
export function listedPageIds(text: string): Set<string> {
  const ids = new Set<string>();
  for (const raw of text.split('\n')) {
    const id = /^- \[([^\]]+)\]/.exec(raw.trim())?.[1];
    if (id) ids.add(id);
  }
  return ids;
}

/** Whether a `list_browser_pages` answer says that no page is shared (an empty list that parsed). */
function listsNoPages(text: string): boolean {
  return /No browser pages are (currently )?(open|shared)/i.test(text);
}

/**
 * The tools VS Code runs through Playwright (#265, verified in VS Code 1.151): their answer is `Result: <json>` (when
 * the code returned something), the error message (when it failed), the deferred-run note (when it is still going)
 * and the page summary, last, each its own text part.
 */
const PLAYWRIGHT_TOOLS: ReadonlySet<string> = new Set([
  'click_element',
  'drag_element',
  'hover_element',
  'navigate_page',
  'type_in_page',
  'run_playwright_code',
]);

const DEFERRED_NOTE = /^\[deferredResultId=([\w-]+)\] The code has not finished executing yet\./;
/**
 * VS Code's notes before a Playwright tool's answer (VS Code 1.151): `navigate_page` in a remote workspace says that
 * a `localhost` URL was rewritten to a forwarded port. They are no failure (#265 review).
 */
const VSCODE_NOTE = /^Note: `[^`]*` was rewritten to `[^`]*`/;

/**
 * Single-part answers VS Code 1.151 gives when a browser tool fails: its own checks (`Invalid parameters.`, a page
 * opened on a resource refusing another one) and Playwright session errors (no dialog to answer, a dialog blocking
 * the action), next to the older messages (#265 review).
 */
const FAILURE =
  /^(Code execution failed:|No browser page found|No page ID provided|No page summary available|Either (a |an )?"|Page "[\w-]+" not found|Invalid parameters\.|No active (modal dialog|file chooser dialog) to respond to|Cannot perform action while a dialog is open|This browser page is associated with a resource and cannot be navigated)/;

/**
 * VS Code's browser tools report failures as ordinary results (its error flag does not reach extensions): the
 * error message, else undefined. A failure is a single known message, or, for the Playwright tools, a part before
 * the page summary that is neither the result nor the deferred-run note (#265: those failures come with a summary).
 */
export function errorOfParts(parts: readonly BrowserPart[], tool?: string): string | undefined {
  const first = parts[0];
  if (parts.length === 1 && first?.kind === 'text')
    return FAILURE.test(first.text) ? first.text : undefined;
  if (tool === undefined || !PLAYWRIGHT_TOOLS.has(tool)) return undefined;
  for (const p of parts.slice(0, -1))
    if (
      p.kind === 'text' &&
      !p.text.startsWith('Result: ') &&
      !DEFERRED_NOTE.test(p.text) &&
      !VSCODE_NOTE.test(p.text)
    )
      return p.text;
  return undefined;
}

/**
 * The `deferredResultId` of a `run_playwright_code` answer whose run has not finished: only from VS Code's own note,
 * a part of its own just before the page summary (#265). The result and the summary come from the page, which could
 * print a made-up note.
 */
export function deferredIdOf(parts: readonly BrowserPart[]): string | undefined {
  const note = parts.at(-2);
  return note?.kind === 'text' ? DEFERRED_NOTE.exec(note.text)?.[1] : undefined;
}

/** The longest Playwright snippet Sunbeam runs: the user sees the whole of it before allowing it. */
export const MAX_CODE_CHARS = 3000;

/**
 * Why a Playwright snippet is refused, or undefined. The `page` object reaches every page in VS Code's browser
 * (`page.context().pages()`) and can go to any site (`goto`) without Sunbeam's navigation prompt, so snippets that
 * name those, or build property names from strings, are refused. This cannot catch everything (the user is told so
 * in the prompt); it stops the plain uses.
 */
export function codeProblem(code: string): string | undefined {
  if (code.length > MAX_CODE_CHARS)
    return `The code is ${code.length} characters long; at most ${MAX_CODE_CHARS} can be run (the user reads all of it first).`;
  const name =
    /\b(context|browser|goto|goBack|goForward|newPage|opener|waitForEvent|exposeFunction|exposeBinding)\b/.exec(
      code,
    )?.[1];
  if (name)
    return `Code using "${name}" is not run: it could reach other pages or sites. Use open_browser_page and navigate_page to change pages.`;
  if (/\[\s*[`'"]|\b(eval|Function)\s*\(/.test(code))
    return 'Code that builds property names from strings or runs eval is not run. Use plain property names.';
  return undefined;
}

/**
 * Whether `host` (`localhost:3000`) is in the allowed list: an entry with a port matches it exactly, one without any
 * port, and {@link ALL_HOSTS} every host (#269).
 */
export function hostInList(list: readonly string[], host: string): boolean {
  const h = host.toLowerCase();
  const name = h.replace(/:\d+$/, '');
  return list.some((entry) => {
    const e = entry.trim().toLowerCase();
    return e !== '' && (e === ALL_HOSTS || e === h || e === name);
  });
}

/** Whether the list allows every navigation, also `file:` URLs and back/forward (#269). */
export function allHostsInList(list: readonly string[]): boolean {
  return list.some((entry) => entry.trim() === ALL_HOSTS);
}

/** A URL an agent may open: http(s), or a `file:` URL inside the session's folders. */
export type NavigationTarget = { url: string; host?: string | undefined } | { error: string };

/**
 * Checks a URL an agent asked to open; `file:` URLs only inside `roots` (symlinks resolved), and never in a remote
 * window (`remote`): the roots are checked on the remote machine, the browser opens files on this one.
 */
export async function navigationTarget(
  raw: string,
  roots: readonly string[],
  remote = false,
): Promise<NavigationTarget> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return {
      error: `Not a complete URL: "${raw}". Give an absolute URL such as http://localhost:3000/.`,
    };
  }
  if (url.protocol === 'http:' || url.protocol === 'https:')
    // The effective port (#265): `URL.host` leaves out a default one, so an Always Allow for https://example.com/
    // would cover every port of example.com, and an allowed-hosts entry `example.com:443` would never match.
    return {
      url: url.href,
      host: `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`.toLowerCase(),
    };
  if (url.protocol === 'file:') {
    if (remote) return { error: REMOTE_FILES };
    let file: string;
    try {
      file = fileURLToPath(url);
    } catch {
      return { error: `Not a local file URL: "${raw}".` };
    }
    const real = await realFileInRoots(roots, file);
    if (!real)
      return { error: "Only files inside this session's folders can be opened in the browser." };
    // The resolved file, not the URL as given: a symlink in it could change after the check (#265).
    return { url: pathToFileURL(real).href + url.search + url.hash };
  }
  return { error: `Only http, https and file URLs can be opened, not ${url.protocol}` };
}

/**
 * The real path (symlinks resolved) of a file inside `roots`, resolved once and checked as resolved, so what is
 * used is what was checked (#265); undefined when it is outside every root or does not exist.
 */
export async function realFileInRoots(
  roots: readonly string[],
  file: string,
  opts?: { filesOnly?: boolean },
): Promise<string | undefined> {
  const realRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
  // Also a path inside the resolved roots: Sunbeam hands out resolved `file:` URLs (`/private/tmp/…` for `/tmp/…` on
  // macOS), and VS Code reports them back (#265 review).
  const inRoots =
    resolveInRoots(roots, file) ??
    (path.isAbsolute(file) && isWithinRoots(path.resolve(file), realRoots)
      ? path.resolve(file)
      : undefined);
  if (!inRoots) return undefined;
  let real: string;
  try {
    real = await fs.realpath(inRoots);
    // A folder would upload everything in it, unchecked (`webkitdirectory`; #265 review).
    if (opts?.filesOnly && !(await fs.stat(real)).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return isWithinRoots(real, realRoots) ? real : undefined;
}

/** The MCP content of VS Code's result parts. */
function content(parts: readonly BrowserPart[]) {
  return {
    content: parts.map((p) =>
      p.kind === 'text'
        ? { type: 'text' as const, text: p.text }
        : {
            type: 'image' as const,
            data: Buffer.from(p.data).toString('base64'),
            mimeType: p.mimeType,
          },
    ),
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const pageIdArg = z.string().describe('A page id from open_browser_page or list_browser_pages.');
const refArg = z.string().optional().describe('Element reference (ref=…) from a page snapshot.');
const selectorArg = z
  .string()
  .optional()
  .describe('Playwright selector of the element, when no ref is available.');

/** Registers the browser tools on `server`. */
export function registerBrowserTools(server: McpServer, b: BrowserBinding): void {
  const { port, pages } = b;

  /**
   * One VS Code tool call. A failure keeps VS Code's parts when it answered (`parts`): an interrupted run's answer
   * has its deferred id next to the error (#265 review).
   */
  const call = async (
    tool: VscodeBrowserTool,
    input: Record<string, unknown>,
  ): Promise<{ parts: BrowserPart[] } | { error: string; parts?: BrowserPart[] }> => {
    let message: string;
    let answered: BrowserPart[] | undefined;
    try {
      const parts = await port.invoke(tool, input);
      const error = errorOfParts(parts, tool);
      if (error === undefined) return { parts };
      message = error;
      answered = parts;
    } catch (err) {
      message = errorText(err);
    }
    // A tab the user closed: forget it (only the page this call was about), so list_browser_pages stays right.
    const target = input['pageId'];
    if (
      typeof target === 'string' &&
      (message.includes(`Page "${target}" not found`) ||
        message.includes(`No browser page found with ID ${target}`))
    )
      pages.forget([target]);
    return answered ? { error: message, parts: answered } : { error: message };
  };

  /** Whether the session is still the one this server serves (its agent may have exited while a call waited). */
  const live = (sessionId: string): boolean => (b.active?.() ?? true) && b.caller() === sessionId;

  /** The caller's id and the page check; an error result when the call cannot go on. */
  const forPage = (
    pageId: string,
  ): { sessionId: string } | { error: ReturnType<typeof toolError> } => {
    if (b.active?.() === false) return { error: toolError(ENDED) };
    const sessionId = b.caller();
    if (!sessionId) return { error: toolError(STARTING) };
    if (!pages.owns(sessionId, pageId))
      return {
        error: toolError(
          `Page "${pageId}" is not one of this session's pages. Open one with open_browser_page, or see list_browser_pages.`,
        ),
      };
    return { sessionId };
  };

  /** Asks the user unless a grant covers it; an error message when the navigation is not allowed. */
  const gateNavigation = async (
    sessionId: string,
    kind: NavigationRequest['kind'],
    target?: { url: string; host?: string | undefined },
  ): Promise<string | undefined> => {
    const host = target?.host;
    const allowed = port.allowedHosts();
    if (pages.allHostsAllowed(sessionId) || allHostsInList(allowed)) return undefined;
    if (host && (pages.hostAllowed(sessionId, host) || hostInList(allowed, host))) return undefined;
    const choice: GrantChoice = await port.confirmNavigation({
      session: port.sessionTitle(sessionId),
      kind,
      url: target?.url,
      host,
    });
    if (choice === 'deny') return 'The user did not allow this navigation.';
    if (!live(sessionId)) return ENDED;
    if (host && choice === 'session') pages.allowHost(sessionId, host);
    if (host && choice === 'always') await port.allowHostAlways(host);
    if (choice === 'sessionAll') pages.allowAllHosts(sessionId);
    if (choice === 'alwaysAll') await port.allowHostAlways(ALL_HOSTS);
    return undefined;
  };

  /**
   * The navigation target checked again after the user was asked (#265): a `file:` URL whose file changed meanwhile
   * (a symlink pointed elsewhere) is refused instead of opened.
   */
  const targetAgain = async (
    url: string,
    checked: { url: string },
  ): Promise<{ url: string; host?: string | undefined } | { error: string }> => {
    const again = await navigationTarget(url, b.roots, port.isRemote());
    if ('error' in again) return again;
    return again.url === checked.url
      ? again
      : { error: 'The file changed while the user was asked; try again.' };
  };

  /**
   * The pages VS Code lists now, by id; undefined when they could not be listed or the answer is not understood (an
   * error text would otherwise read as "no pages", and every page as new; #265 review).
   */
  const listedPages = async (): Promise<Map<string, ListedPage> | undefined> => {
    try {
      const parts = await port.invoke('list_browser_pages', {});
      if (errorOfParts(parts, 'list_browser_pages') !== undefined) return undefined;
      const text = parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n');
      const listed = parseListedPages(text);
      if (listed.length < listedPageIds(text).size) return undefined;
      if (!listed.length && !listsNoPages(text)) return undefined;
      return new Map(listed.map((p) => [p.pageId, p]));
    } catch {
      return undefined;
    }
  };

  /** Runs a page tool after the ownership check. */
  const pageTool =
    (
      tool: VscodeBrowserTool,
      after?: (
        sessionId: string,
        parts: BrowserPart[],
        input: Record<string, unknown>,
      ) => Promise<void>,
    ) =>
    async (input: Record<string, unknown> & { pageId: string }) => {
      const owner = forPage(input.pageId);
      if ('error' in owner) return owner.error;
      const r = await call(tool, input);
      if ('error' in r) return toolError(r.error);
      await after?.(owner.sessionId, r.parts, input);
      return content(r.parts);
    };

  server.registerTool(
    'open_browser_page',
    {
      title: 'Open browser page',
      description:
        "Opens a page in VS Code's integrated browser (a tab the user can watch) and returns its page id, title, " +
        'recent console messages and an accessibility snapshot with element refs. The user is asked first unless ' +
        "they allowed the host or all sites. Only http, https and file URLs; files only inside this session's folders. Use " +
        'read_page, screenshot_page and the interaction tools with the page id.',
      inputSchema: z.object({
        url: z
          .string()
          .describe('Absolute URL, e.g. http://localhost:3000/ or file:///path/to/page.html.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ url }) => {
      if (b.active?.() === false) return toolError(ENDED);
      const sessionId = b.caller();
      if (!sessionId) return toolError(STARTING);
      const target = await navigationTarget(url, b.roots, port.isRemote());
      if ('error' in target) return toolError(target.error);
      const denied = await gateNavigation(sessionId, 'open', target);
      if (denied) return toolError(denied);
      const checked = await targetAgain(url, target);
      if ('error' in checked) return toolError(checked.error);
      if (!live(sessionId)) return toolError(ENDED);
      const before = await listedPages();
      // Listing can take long: the session may have ended meanwhile (#265 review).
      if (!live(sessionId)) return toolError(ENDED);
      // Always a new page: VS Code would otherwise reuse a page of another session or ask the user to share one.
      const done = pages.beginOpen(checked.url);
      let r: Awaited<ReturnType<typeof call>>;
      try {
        r = await call('open_browser_page', { url: checked.url, forceNew: true });
        if ('error' in r) {
          // VS Code creates the tab before it waits for the page (VS Code 1.151): a failed wait leaves it open, owned
          // by nobody. Close it only when it is certainly this call's: the one new, unowned page at this URL, while
          // no other open of this URL is under way (it could be that one's page; #265 review).
          const after = before && (await listedPages());
          if (before && after && pages.opening(checked.url) === 1) {
            const stray = [...after].filter(
              ([id, page]) => !before.has(id) && !pages.ownerOf(id) && page.url === checked.url,
            );
            if (stray.length === 1 && stray[0])
              await port.closePage(stray[0][0]).catch(() => undefined);
          }
          return toolError(r.error);
        }
      } finally {
        done();
      }
      const pageId = pageIdOf(r.parts);
      const owner = pageId && pages.ownerOf(pageId);
      if (pageId && owner && owner !== sessionId)
        // VS Code answered with a page another session has: never take it over (#265 review).
        return toolError('VS Code answered with a page of another session; try again.');
      if (pageId && !live(sessionId)) {
        // The session ended while the page opened: it would belong to nobody.
        if (!owner) await port.closePage(pageId);
        return toolError(ENDED);
      }
      if (pageId) {
        if (!owner) pages.own(sessionId, pageId, true);
        await port.keepOpen(pageId);
      }
      return content(r.parts);
    },
  );

  server.registerTool(
    'list_browser_pages',
    {
      title: 'List browser pages',
      description:
        "This session's browser pages: the ones it opened and the ones the user shared with it.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      if (b.active?.() === false) return toolError(ENDED);
      const sessionId = b.caller();
      if (!sessionId) return toolError(STARTING);
      // The pages owned before asking: one opened meanwhile is not in VS Code's answer yet.
      const own = pages.pagesOf(sessionId);
      const r = await call('list_browser_pages', {});
      if ('error' in r) return toolError(r.error);
      const text = r.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n');
      const listed = new Map(parseListedPages(text).map((p) => [p.pageId, p]));
      // Forget a page only when the answer is understood (a list of pages, or "no pages") and its id is not in it.
      const ids = listedPageIds(text);
      if (ids.size > 0 || listsNoPages(text)) pages.forget(own.filter((id) => !ids.has(id)));
      const mine = pages.pagesOf(sessionId).flatMap((id) => listed.get(id) ?? []);
      return json(
        mine.length
          ? { pages: mine }
          : { pages: [], note: 'No browser pages. Open one with open_browser_page.' },
      );
    },
  );

  server.registerTool(
    'read_page',
    {
      title: 'Read page',
      description:
        'A snapshot of a page: title, URL, recent console messages and the accessibility tree with element refs ' +
        'for the interaction tools. Better than a screenshot for finding and acting on elements.',
      inputSchema: z.object({ pageId: pageIdArg }),
      annotations: READ_ONLY,
    },
    pageTool('read_page'),
  );

  server.registerTool(
    'screenshot_page',
    {
      title: 'Screenshot page',
      description:
        'A screenshot of the visible part of a page, or of one element. The user sees it in the chat too. Use ' +
        'read_page to act on elements.',
      inputSchema: z.object({
        pageId: pageIdArg,
        ref: refArg,
        selector: selectorArg,
        element: z
          .string()
          .optional()
          .describe('What the element is, e.g. "chart" (with ref or selector).'),
        scrollIntoViewIfNeeded: z
          .boolean()
          .optional()
          .describe('Scroll the element into view first.'),
      }),
      annotations: READ_ONLY,
    },
    pageTool('screenshot_page', async (sessionId, parts, input) => {
      const element = typeof input['element'] === 'string' ? ` (${input['element']})` : '';
      for (const p of parts)
        if (p.kind === 'image')
          await port
            .showScreenshot(sessionId, p, `Browser screenshot${element}`)
            .catch(() => false);
    }),
  );

  server.registerTool(
    'navigate_page',
    {
      title: 'Navigate page',
      description:
        'Goes to a URL, back, forward or reloads a page. Going to a URL asks the user first unless they allowed ' +
        'the host or all sites; back and forward ask unless they allowed all sites.',
      inputSchema: z.object({
        pageId: pageIdArg,
        type: z.enum(['url', 'back', 'forward', 'reload']).optional().describe('Default url.'),
        url: z.string().optional().describe('The URL, for type url.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ pageId, type, url }) => {
      const owner = forPage(pageId);
      if ('error' in owner) return owner.error;
      const kind = type ?? 'url';
      const input: Record<string, unknown> = { pageId, type: kind };
      if (kind === 'url') {
        if (!url) return toolError('Give the url to navigate to.');
        const target = await navigationTarget(url, b.roots, port.isRemote());
        if ('error' in target) return toolError(target.error);
        const denied = await gateNavigation(owner.sessionId, 'navigate', target);
        if (denied) return toolError(denied);
        const checked = await targetAgain(url, target);
        if ('error' in checked) return toolError(checked.error);
        input['url'] = checked.url;
      } else if (kind === 'back' || kind === 'forward') {
        const denied = await gateNavigation(owner.sessionId, kind);
        if (denied) return toolError(denied);
      }
      // The page may have changed hands (or the session ended) while the user was asked.
      const still = forPage(pageId);
      if ('error' in still) return still.error;
      const r = await call('navigate_page', input);
      return 'error' in r ? toolError(r.error) : content(r.parts);
    },
  );

  server.registerTool(
    'click_element',
    {
      title: 'Click element',
      description: 'Clicks an element of a page, found by ref (from a snapshot) or selector.',
      inputSchema: z.object({
        pageId: pageIdArg,
        element: z.string().describe('What the element is, e.g. "submit button".'),
        ref: refArg,
        selector: selectorArg,
        dblClick: z.boolean().optional(),
        button: z.enum(['left', 'right', 'middle']).optional(),
      }),
      annotations: INTERACT,
    },
    pageTool('click_element'),
  );

  server.registerTool(
    'type_in_page',
    {
      title: 'Type in page',
      description:
        'Types text into an element (or the focused one), or presses a key ("Enter", "Control+a"). Give text or key.',
      inputSchema: z.object({
        pageId: pageIdArg,
        text: z.string().optional(),
        key: z.string().optional(),
        submit: z.boolean().optional().describe('Press Enter after the text.'),
        ref: refArg,
        selector: selectorArg,
        element: z
          .string()
          .optional()
          .describe('What the element is; needed with ref or selector.'),
      }),
      annotations: INTERACT,
    },
    pageTool('type_in_page'),
  );

  server.registerTool(
    'hover_element',
    {
      title: 'Hover element',
      description: 'Moves the mouse over an element of a page.',
      inputSchema: z.object({
        pageId: pageIdArg,
        element: z.string().describe('What the element is.'),
        ref: refArg,
        selector: selectorArg,
      }),
      annotations: INTERACT,
    },
    pageTool('hover_element'),
  );

  server.registerTool(
    'drag_element',
    {
      title: 'Drag element',
      description: 'Drags one element of a page onto another.',
      inputSchema: z.object({
        pageId: pageIdArg,
        fromElement: z.string().describe('What is dragged.'),
        fromRef: z.string().optional(),
        fromSelector: z.string().optional(),
        toElement: z.string().describe('Where it is dropped.'),
        toRef: z.string().optional(),
        toSelector: z.string().optional(),
      }),
      annotations: INTERACT,
    },
    pageTool('drag_element'),
  );

  server.registerTool(
    'handle_dialog',
    {
      title: 'Handle dialog',
      description:
        "Answers a page's dialog: accept or dismiss an alert, confirm or prompt, or pick files for a file chooser " +
        "(files only from this session's folders; an empty list dismisses it).",
      inputSchema: z.object({
        pageId: pageIdArg,
        acceptModal: z.boolean().optional(),
        promptText: z.string().optional(),
        selectFiles: z
          .array(z.string())
          .optional()
          .describe('Absolute paths, or relative to the session folder.'),
      }),
      annotations: INTERACT,
    },
    async ({ pageId, acceptModal, promptText, selectFiles }) => {
      const owner = forPage(pageId);
      if ('error' in owner) return owner.error;
      // VS Code's own checks (1.151), here so the agent gets an error, not a result that reads as success.
      if (selectFiles !== undefined && (acceptModal !== undefined || promptText !== undefined))
        return toolError(
          'Give selectFiles for a file chooser, or acceptModal (and promptText), not both.',
        );
      if (selectFiles === undefined && acceptModal === undefined)
        return toolError(
          'Give acceptModal for an alert, confirm or prompt, or selectFiles for a file chooser.',
        );
      const input: Record<string, unknown> = { pageId };
      if (acceptModal !== undefined) input['acceptModal'] = acceptModal;
      if (promptText !== undefined) input['promptText'] = promptText;
      if (selectFiles) {
        if (selectFiles.length > 0 && port.isRemote()) return toolError(REMOTE_FILES);
        const files: string[] = [];
        for (const f of selectFiles) {
          // The resolved file: a symlink in the path could change after the check (#265).
          const real = await realFileInRoots(b.roots, f, { filesOnly: true });
          if (!real)
            return toolError(
              `Only files (not folders) inside this session's folders can be uploaded: "${f}".`,
            );
          files.push(real);
        }
        input['selectFiles'] = files;
      }
      // The page may have changed hands (or the session ended) while the files were checked (#265).
      const still = forPage(pageId);
      if ('error' in still) return still.error;
      const r = await call('handle_dialog', input);
      return 'error' in r ? toolError(r.error) : content(r.parts);
    },
  );

  server.registerTool(
    'run_playwright_code',
    {
      title: 'Run Playwright code',
      description:
        'Runs a short Playwright snippet against a page through its `page` object, e.g. ' +
        '"return page.evaluate(() => document.title)" (no direct `document` or `window`). The user is asked ' +
        `first, with the code shown. At most ${MAX_CODE_CHARS} characters; code naming context, browser, goto, ` +
        'newPage or building property names from strings is refused. Use only when the other browser tools are ' +
        'not enough.',
      inputSchema: z.object({
        pageId: pageIdArg,
        code: z
          .string()
          .optional()
          .describe('The snippet; leave out when passing deferredResultId.'),
        deferredResultId: z
          .string()
          .optional()
          .describe('From an earlier call that had not finished: waits for that run again.'),
        timeoutMs: z.number().int().min(1).max(120_000).optional().describe('Default 5000.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ pageId, code, deferredResultId, timeoutMs }) => {
      const owner = forPage(pageId);
      if ('error' in owner) return owner.error;
      if (code === undefined && deferredResultId === undefined)
        return toolError('Give the code to run, or a deferredResultId.');
      if (code !== undefined && deferredResultId !== undefined)
        return toolError('Give either code or a deferredResultId, not both.');
      if (
        deferredResultId !== undefined &&
        !pages.ownsDeferred(owner.sessionId, pageId, deferredResultId)
      )
        return toolError(
          `"${deferredResultId}" is not a run this session started on page "${pageId}".`,
        );
      if (code !== undefined) {
        const problem = codeProblem(code);
        if (problem) return toolError(problem);
        if (!pages.javaScriptAllowed(owner.sessionId) && !port.javaScriptAllowed()) {
          const choice = await port.confirmJavaScript({
            session: port.sessionTitle(owner.sessionId),
            code,
          });
          if (choice === 'deny') return toolError('The user did not allow running this code.');
          if (!live(owner.sessionId)) return toolError(ENDED);
          if (choice === 'session') pages.allowJavaScript(owner.sessionId);
          if (choice === 'always') await port.allowJavaScriptAlways();
        }
      }
      // The page may have changed hands (or the session ended) while the user was asked (#265).
      const still = forPage(pageId);
      if ('error' in still) return still.error;
      const input: Record<string, unknown> = { pageId };
      if (code !== undefined) input['code'] = code;
      if (deferredResultId !== undefined) input['deferredResultId'] = deferredResultId;
      if (timeoutMs !== undefined) input['timeoutMs'] = timeoutMs;
      const r = await call('run_playwright_code', input);
      // Only VS Code's answer ends a run: when Sunbeam stopped waiting (its own timeout), the run may still be going
      // and the agent may wait for it again (#265 review).
      if (deferredResultId !== undefined && r.parts) pages.endDeferred(deferredResultId);
      // A dialog interrupts a run with an error and a deferred id (VS Code 1.151): keep the id, so the run can be
      // waited for after the dialog is answered (#265 review). Only while the session still has the page.
      const next = r.parts && deferredIdOf(r.parts);
      if (
        next &&
        live(owner.sessionId) &&
        pages.owns(owner.sessionId, pageId) &&
        !pages.addDeferred(owner.sessionId, pageId, next)
      )
        return toolError(
          `VS Code answered with run "${next}", which belongs to another page or session.`,
        );
      if ('error' in r)
        return toolError(
          next
            ? `${r.error}\n[deferredResultId=${next}] The run was interrupted and is still going.`
            : r.error,
        );
      return content(r.parts);
    },
  );
}
