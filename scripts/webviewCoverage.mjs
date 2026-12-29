/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// #339: collects V8 precise coverage from the webviews of the test VS Code over the DevTools protocol and writes it in
// the format NODE_V8_COVERAGE uses, so c8 merges it with the Node coverage and maps it to `src/`.
//
// The runner starts VS Code with site isolation off (SITE_ISOLATION_OFF), so the webviews run inside the workbench
// renderer instead of a process per panel. Precise coverage keeps the counts of every function it has seen for the
// life of that process, also after a panel closes, so one take after the last test has everything.
// test/integration/index.ts asks for that take through a handshake directory (SUNBEAM_WEBVIEW_COVERAGE): it writes
// `request` after the last test and waits for `done`, which the collector writes after its take.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** VS Code argument that keeps the webviews in the workbench process, whose coverage outlives each panel. */
export const SITE_ISOLATION_OFF = '--disable-site-isolation-trials';

const REQUEST_TIMEOUT_MS = 60_000;
const debug = process.env.SUNBEAM_COVERAGE_DEBUG === '1';

/**
 * Connects to the DevTools port of the test VS Code once it opens, starts precise coverage in every page (the
 * workbench window) and takes it when `<handshake>/request` appears.
 * `bundles` maps a webview bundle's file name (e.g. `webview.js`) to its path in `dist/`.
 */
export function startWebviewCoverage({ port, outDir, bundles, handshake }) {
  let stopped = false;
  let ws;
  let nextId = 1;
  let fileIndex = 0;
  const pending = new Map();
  const pages = new Set();

  const log = (...args) => {
    if (debug) console.log('[webview-coverage]', ...args);
  };

  // Fails on a closed connection or after REQUEST_TIMEOUT_MS, so the run never waits on VS Code forever.
  function send(method, params = {}, sessionId) {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => settle(id, new Error(`${method}: no answer`)),
        REQUEST_TIMEOUT_MS,
      );
      pending.set(id, { resolve, reject, method, timer });
    });
  }

  function settle(id, error, result) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (error) p.reject(error);
    else p.resolve(result);
  }

  async function onAttached({ sessionId, targetInfo }) {
    log('attached', targetInfo.type, targetInfo.url.slice(0, 120));
    if (targetInfo.type !== 'page') return;
    try {
      await send('Profiler.enable', {}, sessionId);
      await send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }, sessionId);
      pages.add(sessionId);
    } catch (err) {
      console.error('[webview-coverage] could not start coverage:', err.message);
    }
  }

  // Maps a script URL to the bundle in dist/ it was loaded from, or undefined for other scripts.
  function bundleFor(url) {
    const name = /\/dist\/([^/?#]+\.js)(?:[?#]|$)/.exec(url)?.[1];
    return name ? bundles[name] : undefined;
  }

  async function take() {
    for (const sessionId of pages) {
      let result;
      try {
        ({ result } = await send('Profiler.takePreciseCoverage', {}, sessionId));
      } catch (err) {
        console.error('[webview-coverage] take failed:', err.message);
        continue;
      }
      const ours = [];
      for (const script of result) {
        const file = bundleFor(script.url);
        if (!file) continue;
        ours.push({ ...script, url: pathToFileURL(file).href });
      }
      log('took', ours.map((s) => path.basename(s.url)).join(','));
      if (ours.length === 0) continue;
      for (const file of new Set(ours.map((s) => new URL(s.url).pathname))) writeSourceMap(file);
      const name = `coverage-webview-${process.pid}-${fileIndex++}.json`;
      writeFileSync(path.join(outDir, name), JSON.stringify({ result: ours }));
    }
  }

  // c8 checks every remapped range against `.c8rc.json`. The source maps on disk name their sources relative to
  // dist/ (`../src/…`), which `**/src/**` does not match, so every range would be dropped and the file read as fully
  // covered. Node's own coverage files avoid this with a `source-map-cache` of absolute `file://` sources; write the
  // same entry for each bundle.
  function writeSourceMap(file) {
    const map = JSON.parse(readFileSync(`${file}.map`, 'utf8'));
    map.sources = map.sources.map((s) => pathToFileURL(path.resolve(path.dirname(file), s)).href);
    const lineLengths = readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.length);
    const cache = { [pathToFileURL(file).href]: { lineLengths, data: map } };
    const name = `coverage-webview-${process.pid}-map-${path.basename(file, '.js')}.json`;
    writeFileSync(
      path.join(outDir, name),
      JSON.stringify({ result: [], 'source-map-cache': cache }),
    );
  }

  async function connect() {
    while (!stopped) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        return (await res.json()).webSocketDebuggerUrl;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  let timer;
  const ready = (async () => {
    const url = await connect();
    if (!url) return;
    ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== undefined) {
        const method = pending.get(msg.id)?.method;
        settle(msg.id, msg.error && new Error(`${method}: ${msg.error.message}`), msg.result);
      } else if (msg.method === 'Target.attachedToTarget') {
        void onAttached(msg.params);
      } else if (msg.method === 'Target.detachedFromTarget') {
        pages.delete(msg.params.sessionId);
      }
    });
    ws.addEventListener('close', () => {
      for (const id of [...pending.keys()]) settle(id, new Error('DevTools connection closed'));
      pages.clear();
    });
    await send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    // Answer the request from test/integration/index.ts once.
    timer = setInterval(() => {
      if (!existsSync(path.join(handshake, 'request'))) return;
      clearInterval(timer);
      void take()
        .catch((err) => console.error('[webview-coverage] take failed:', err.message))
        .finally(() => writeFileSync(path.join(handshake, 'done'), ''));
    }, 100);
  })().catch((err) => console.error('[webview-coverage] DevTools connection failed:', err.message));

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await ready;
      ws?.close();
    },
  };
}
