/**
 * The user's side of the browser group (#71): `@browser` attaches a page to a prompt (screenshot, title, URL and
 * console errors), and Share Browser Page with Session gives a page the user opened to a session. Pure helpers
 * here; `browserCommands.ts` has the VS Code side.
 */

/** Console errors a `@browser` attachment carries, at most (the newest). */
const MAX_CONSOLE_ERRORS = 20;

/**
 * Playwright code that returns the page's console errors (Sunbeam runs it for the user's `@browser`, not an
 * agent). `page.consoleMessages()` keeps the page's whole history; older Playwright builds lack it.
 */
export const CONSOLE_ERRORS_CODE =
  'if (typeof page.consoleMessages !== "function") return null; ' +
  'return (await page.consoleMessages()).filter((m) => m.type() === "error")' +
  `.slice(-${MAX_CONSOLE_ERRORS}).map((m) => m.text());`;

/** The errors in a `run_playwright_code` answer (`Result: [...]`); undefined when unknown. */
export function consoleErrorsOf(texts: readonly string[]): string[] | undefined {
  for (const t of texts) {
    const m = /^Result: (.*)$/m.exec(t);
    if (!m?.[1]) continue;
    try {
      const value: unknown = JSON.parse(m[1]);
      return Array.isArray(value) ? value.map(String) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The text a `@browser` attachment sends with the screenshot. */
export function browserPageContext(page: {
  title: string;
  url: string;
  /** Undefined when they could not be read. */
  consoleErrors: readonly string[] | undefined;
  /** Set when the session may use the page with its browser tools. */
  pageId?: string | undefined;
}): string {
  const lines = [`Browser page: ${page.title || page.url}`, `URL: ${page.url}`];
  if (page.pageId) lines.push(`Page id (for the browser tools): ${page.pageId}`);
  if (page.consoleErrors === undefined) lines.push('Console errors: unknown');
  else if (page.consoleErrors.length === 0) lines.push('Console errors: none');
  else lines.push('Console errors:', ...page.consoleErrors.map((e) => `- ${e}`));
  return lines.join('\n');
}
