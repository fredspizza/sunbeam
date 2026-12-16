/**
 * The `browser` tools of the built-in Sunbeam MCP server (#71): VS Code's integrated browser for every agent. The
 * tools keep VS Code's names and inputs (its results refer to them), but the schemas are Sunbeam's own, so a change
 * in VS Code's internal tools stays in this file. Sunbeam adds what VS Code does not do for an extension: a session
 * sees only its own pages, every explicit navigation and every JavaScript run is confirmed, `file:` URLs and
 * dialog uploads stay inside the session's folders, and screenshots also show in the chat.
 */
import { fileURLToPath } from 'node:url';
import { type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { keepInRealRoots, resolveInRoots } from '../ide/ideContext';
import { json, toolError } from '../toolResults';
import {
  type BrowserBinding,
  type BrowserPart,
  type GrantChoice,
  type NavigationRequest,
  type VscodeBrowserTool,
} from './browserControl';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
/** Acts in a page (clicks, types); the page may talk to its server. */
const INTERACT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

const STARTING = 'This session is still starting; try again in a moment.';

/** The page id in an `open_browser_page` result (`Page ID: <id>`). */
export function pageIdOf(parts: readonly BrowserPart[]): string | undefined {
  for (const p of parts) {
    if (p.kind !== 'text') continue;
    const m = /Page ID:\s*([\w-]+)/.exec(p.text);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

export interface ListedPage {
  pageId: string;
  title: string;
  url: string;
}

/** The pages in a `list_browser_pages` result: lines `- [<id>] <title> (<url>) (<state>)…`. */
export function parseListedPages(text: string): ListedPage[] {
  const pages: ListedPage[] = [];
  for (const line of text.split('\n')) {
    const m = /^- \[([^\]]+)\] (.*?) ?\(([a-z][\w+.-]*:[^)\s]*)\)/i.exec(line.trim());
    if (m?.[1] && m[3] !== undefined) pages.push({ pageId: m[1], title: m[2] ?? '', url: m[3] });
  }
  return pages;
}

/** Whether `host` (`localhost:3000`) is in the allowed list: an entry with a port matches it exactly, one without any port. */
export function hostInList(list: readonly string[], host: string): boolean {
  const h = host.toLowerCase();
  const name = h.replace(/:\d+$/, '');
  return list.some((entry) => {
    const e = entry.trim().toLowerCase();
    return e !== '' && (e === h || e === name);
  });
}

/** A URL an agent may open: http(s), or a `file:` URL inside the session's folders. */
export type NavigationTarget = { url: string; host?: string | undefined } | { error: string };

/** Checks a URL an agent asked to open; `file:` URLs only inside `roots` (symlinks resolved). */
export async function navigationTarget(
  raw: string,
  roots: readonly string[],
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
    return { url: url.href, host: url.host.toLowerCase() };
  if (url.protocol === 'file:') {
    let file: string;
    try {
      file = fileURLToPath(url);
    } catch {
      return { error: `Not a local file URL: "${raw}".` };
    }
    const inRoots = resolveInRoots(roots, file);
    const [real] = inRoots ? await keepInRealRoots([inRoots], (p) => p, roots) : [];
    if (!real)
      return { error: "Only files inside this session's folders can be opened in the browser." };
    return { url: url.href };
  }
  return { error: `Only http, https and file URLs can be opened, not ${url.protocol}` };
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

  const call = async (tool: VscodeBrowserTool, input: Record<string, unknown>) => {
    try {
      return { parts: await port.invoke(tool, input) };
    } catch (err) {
      const message = errorText(err);
      // A tab the user closed: forget it, so list_browser_pages stays right.
      const gone = /Page "([\w-]+)" not found/.exec(message)?.[1];
      if (gone) pages.forget([gone]);
      return { error: message };
    }
  };

  /** The caller's id and the page check; an error result when the call cannot go on. */
  const forPage = (
    pageId: string,
  ): { sessionId: string } | { error: ReturnType<typeof toolError> } => {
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
    if (host && (pages.hostAllowed(sessionId, host) || hostInList(port.allowedHosts(), host)))
      return undefined;
    const choice: GrantChoice = await port.confirmNavigation({
      session: port.sessionTitle(sessionId),
      kind,
      url: target?.url,
      host,
    });
    if (choice === 'deny') return 'The user did not allow this navigation.';
    if (host && choice === 'session') pages.allowHost(sessionId, host);
    if (host && choice === 'always') await port.allowHostAlways(host);
    return undefined;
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
        "they allowed the host. Only http, https and file URLs; files only inside this session's folders. Use " +
        'read_page, screenshot_page and the interaction tools with the page id.',
      inputSchema: z.object({
        url: z
          .string()
          .describe('Absolute URL, e.g. http://localhost:3000/ or file:///path/to/page.html.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ url }) => {
      const sessionId = b.caller();
      if (!sessionId) return toolError(STARTING);
      const target = await navigationTarget(url, b.roots);
      if ('error' in target) return toolError(target.error);
      const denied = await gateNavigation(sessionId, 'open', target);
      if (denied) return toolError(denied);
      // Always a new page: VS Code would otherwise reuse a page of another session or ask the user to share one.
      const r = await call('open_browser_page', { url: target.url, forceNew: true });
      if ('error' in r) return toolError(r.error);
      const pageId = pageIdOf(r.parts);
      if (pageId) {
        pages.own(sessionId, pageId, true);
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
      const sessionId = b.caller();
      if (!sessionId) return toolError(STARTING);
      const r = await call('list_browser_pages', {});
      if ('error' in r) return toolError(r.error);
      const text = r.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n');
      const listed = new Map(parseListedPages(text).map((p) => [p.pageId, p]));
      const own = pages.pagesOf(sessionId);
      pages.forget(own.filter((id) => !listed.has(id)));
      const mine = own.flatMap((id) => listed.get(id) ?? []);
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
        'Goes to a URL, back, forward or reloads a page. Going to a URL, back or forward asks the user first ' +
        'unless they allowed the host (back and forward always ask).',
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
        const target = await navigationTarget(url, b.roots);
        if ('error' in target) return toolError(target.error);
        const denied = await gateNavigation(owner.sessionId, 'navigate', target);
        if (denied) return toolError(denied);
        input['url'] = target.url;
      } else if (kind === 'back' || kind === 'forward') {
        const denied = await gateNavigation(owner.sessionId, kind);
        if (denied) return toolError(denied);
      }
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
      const input: Record<string, unknown> = { pageId };
      if (acceptModal !== undefined) input['acceptModal'] = acceptModal;
      if (promptText !== undefined) input['promptText'] = promptText;
      if (selectFiles) {
        const files: string[] = [];
        for (const f of selectFiles) {
          const inRoots = resolveInRoots(b.roots, f);
          const [real] = inRoots ? await keepInRealRoots([inRoots], (p) => p, b.roots) : [];
          if (!real)
            return toolError(`Only files inside this session's folders can be uploaded: "${f}".`);
          files.push(real);
        }
        input['selectFiles'] = files;
      }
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
        'first, with the code shown. Use only when the other browser tools are not enough.',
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
      if (
        code !== undefined &&
        !pages.javaScriptAllowed(owner.sessionId) &&
        !port.javaScriptAllowed()
      ) {
        const choice = await port.confirmJavaScript({
          session: port.sessionTitle(owner.sessionId),
          code,
        });
        if (choice === 'deny') return toolError('The user did not allow running this code.');
        if (choice === 'session') pages.allowJavaScript(owner.sessionId);
        if (choice === 'always') await port.allowJavaScriptAlways();
      }
      const input: Record<string, unknown> = { pageId };
      if (code !== undefined) input['code'] = code;
      if (deferredResultId !== undefined) input['deferredResultId'] = deferredResultId;
      if (timeoutMs !== undefined) input['timeoutMs'] = timeoutMs;
      const r = await call('run_playwright_code', input);
      return 'error' in r ? toolError(r.error) : content(r.parts);
    },
  );
}
