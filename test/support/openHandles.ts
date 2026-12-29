/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Mocha root hook for the unit tests (#196): after the whole run, names the handles (sockets, servers, child
 * processes, timers…) that tests left open. Such a handle keeps Node alive, so without `--exit` mocha would never
 * finish; with `--exit` the run ends anyway and this report shows what leaked. Loaded with `--require`.
 */

/** How long the report waits for handles that are already closing (a socket's close callback, a child's exit). */
const SETTLE_MS = 1000;

/** Resource types open before any test ran (mocha's own stdout/stderr pipes, for example). */
const baseline = process.getActiveResourcesInfo();

/**
 * Resources open now that were not open at load time (one entry per extra instance). `own` lists the resources the
 * report itself holds, so they are not taken for leaks.
 */
function leaked(own: string[] = []): string[] {
  const left = [...baseline, ...own];
  const extra: string[] = [];
  for (const type of process.getActiveResourcesInfo()) {
    const i = left.indexOf(type);
    if (i >= 0) left.splice(i, 1);
    else extra.push(type);
  }
  return extra;
}

/** What a handle is, beyond its type: a socket's peer, a server's address, a child's command. */
function describe(handle: unknown): string {
  const name = (handle as { constructor?: { name?: string } }).constructor?.name ?? typeof handle;
  const h = handle as {
    remoteAddress?: string;
    remotePort?: number;
    spawnfile?: string;
    pid?: number;
    address?: () => unknown;
  };
  if (h.spawnfile !== undefined) return `${name} ${h.spawnfile} (pid ${String(h.pid)})`;
  if (h.remoteAddress !== undefined) return `${name} → ${h.remoteAddress}:${String(h.remotePort)}`;
  if (typeof h.address === 'function') {
    try {
      const address = h.address() as { address?: string; port?: number } | null;
      if (address?.address !== undefined)
        return `${name} on ${address.address}:${String(address.port)}`;
    } catch {
      // Not listening (or closed); the type alone has to do.
    }
  }
  return name;
}

export const mochaHooks = {
  async afterAll(this: Mocha.Context): Promise<void> {
    this.timeout(SETTLE_MS * 5);
    // Mocha arms this hook's own timeout timer (a ref'd `Timeout`) once the hook returns its promise, that is from the
    // first `await` on. It is listed like any other timer, so it is not a leak (#309). The settle wait is unref'd.
    const hook = this.runnable();
    const own = (): string[] =>
      (hook.timer as NodeJS.Timeout | undefined)?.hasRef() ? ['Timeout'] : [];
    const deadline = Date.now() + SETTLE_MS;
    let extra = leaked(own());
    while (extra.length && Date.now() < deadline) {
      await new Promise<void>((r) => setTimeout(r, 50).unref());
      extra = leaked(own());
    }
    if (!extra.length) return;
    // `_getActiveHandles` is undocumented, but it is the only way to name a handle (types alone say little).
    const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })
      ._getActiveHandles?.()
      // The process's own stdin/stdout/stderr, not a test's: each is a `Socket` when it is a pipe or socket. Only fds
      // 0–2 are left out: on Windows every stream handle reports fd -1, so stdin can only be told apart elsewhere.
      .filter((h) => {
        if (h === process.stdout || h === process.stderr) return false;
        const fd = (h as { _handle?: { fd?: number } })._handle?.fd;
        return fd === undefined || fd < 0 || fd > 2;
      })
      .map(describe)
      .filter((d) => !/^(WriteStream|ReadStream|Pipe|TTY)/.test(d));
    process.stderr.write(
      `\nOpen handles after the unit tests (a test did not clean up; #196): ${extra.join(', ')}\n` +
        (handles?.length ? handles.map((d) => `  - ${d}\n`).join('') : ''),
    );
  },
};
