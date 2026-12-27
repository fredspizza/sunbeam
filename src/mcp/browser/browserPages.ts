/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Which integrated-browser pages belong to which session, and each session's browser grants (#71). VS Code has one
 * browser for every agent; Sunbeam keeps sessions apart: a session acts only on pages it opened or the user shared
 * with it. Lives as long as the extension (the MCP server is created per request).
 */

interface OwnedPage {
  sessionId: string;
  /** Opened by the session (closed when it ends), not shared by the user (left open). */
  opened: boolean;
}

interface SessionGrants {
  /** Hosts the user allowed for this session ("Allow for This Session"). */
  hosts: Set<string>;
  /** Every navigation allowed for this session ("Allow All Sites for This Session", #269). */
  allHosts: boolean;
  /** JavaScript allowed for this session. */
  javaScript: boolean;
}

export class BrowserPages {
  private readonly pages = new Map<string, OwnedPage>();
  private readonly grants = new Map<string, SessionGrants>();
  /** `run_playwright_code` runs still going (`deferredResultId`), by the session and page that started them. */
  private readonly deferred = new Map<string, { sessionId: string; pageId: string }>();
  /** `open_browser_page` calls under way, by URL: a failed one closes its stray tab only when it is alone. */
  private readonly opens = new Map<string, number>();

  /**
   * Gives `pageId` to `sessionId` (moving it from any other session). Runs the previous owner started on it end:
   * the new owner did not start them (#265 review).
   */
  own(sessionId: string, pageId: string, opened: boolean): void {
    const before = this.pages.get(pageId)?.sessionId;
    if (before !== undefined && before !== sessionId)
      for (const [d, run] of this.deferred) if (run.pageId === pageId) this.deferred.delete(d);
    this.pages.set(pageId, { sessionId, opened });
  }

  /** An open of `url` starts; call the result when it is over. */
  beginOpen(url: string): () => void {
    this.opens.set(url, (this.opens.get(url) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const n = (this.opens.get(url) ?? 1) - 1;
      if (n > 0) this.opens.set(url, n);
      else this.opens.delete(url);
    };
  }

  /** How many opens of `url` are under way. */
  opening(url: string): number {
    return this.opens.get(url) ?? 0;
  }

  owns(sessionId: string, pageId: string): boolean {
    return this.pages.get(pageId)?.sessionId === sessionId;
  }

  /** The session that has `pageId`, if any. */
  ownerOf(pageId: string): string | undefined {
    return this.pages.get(pageId)?.sessionId;
  }

  /** The session's pages, in the order it got them. */
  pagesOf(sessionId: string): string[] {
    return [...this.pages].filter(([, p]) => p.sessionId === sessionId).map(([id]) => id);
  }

  /** Forgets pages that are no longer open (the user closed the tab). */
  forget(pageIds: Iterable<string>): void {
    for (const id of pageIds) {
      this.pages.delete(id);
      for (const [d, run] of this.deferred) if (run.pageId === id) this.deferred.delete(d);
    }
  }

  /** Every page a session opened (closed when the extension stops). */
  allOpened(): string[] {
    return [...this.pages].filter(([, p]) => p.opened).map(([id]) => id);
  }

  /**
   * Records a run VS Code answered with a `deferredResultId` (only that session and page may wait for it). False,
   * and nothing changes, when the id is already another session's or page's run (#265).
   */
  addDeferred(sessionId: string, pageId: string, deferredId: string): boolean {
    // A page the session no longer has (closed, or handed over meanwhile) gets no run (#265 review).
    if (!this.owns(sessionId, pageId)) return false;
    const run = this.deferred.get(deferredId);
    if (run && (run.sessionId !== sessionId || run.pageId !== pageId)) return false;
    this.deferred.set(deferredId, { sessionId, pageId });
    return true;
  }

  /** Whether `deferredId` is a run this session started on this page. */
  ownsDeferred(sessionId: string, pageId: string, deferredId: string): boolean {
    const run = this.deferred.get(deferredId);
    return run?.sessionId === sessionId && run.pageId === pageId;
  }

  /** The run finished (its result was returned). */
  endDeferred(deferredId: string): void {
    this.deferred.delete(deferredId);
  }

  /** Ends a session: forgets its pages and grants; returns the pages it opened (to close). */
  release(sessionId: string): string[] {
    const opened: string[] = [];
    for (const [id, p] of this.pages) {
      if (p.sessionId !== sessionId) continue;
      if (p.opened) opened.push(id);
      this.pages.delete(id);
    }
    for (const [d, run] of this.deferred) if (run.sessionId === sessionId) this.deferred.delete(d);
    this.grants.delete(sessionId);
    return opened;
  }

  hostAllowed(sessionId: string, host: string): boolean {
    return this.grants.get(sessionId)?.hosts.has(host) ?? false;
  }

  allowHost(sessionId: string, host: string): void {
    this.sessionGrants(sessionId).hosts.add(host);
  }

  allHostsAllowed(sessionId: string): boolean {
    return this.grants.get(sessionId)?.allHosts ?? false;
  }

  allowAllHosts(sessionId: string): void {
    this.sessionGrants(sessionId).allHosts = true;
  }

  javaScriptAllowed(sessionId: string): boolean {
    return this.grants.get(sessionId)?.javaScript ?? false;
  }

  allowJavaScript(sessionId: string): void {
    this.sessionGrants(sessionId).javaScript = true;
  }

  private sessionGrants(sessionId: string): SessionGrants {
    let g = this.grants.get(sessionId);
    if (!g) {
      g = { hosts: new Set(), allHosts: false, javaScript: false };
      this.grants.set(sessionId, g);
    }
    return g;
  }
}
