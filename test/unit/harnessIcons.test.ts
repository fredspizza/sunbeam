/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  archivedSvgFromPng,
  archivedSvgFromSvg,
  HarnessIconCache,
  iconFormat,
  iconSource,
  themedSvg,
} from '../../src/harness/harnessIcons';
import { type FetchLike } from '../../src/harness/registryCache';
import { LatestRequest } from '../../src/util/latest';

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M0 0h1v1z"/></svg>';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function fakeFetch(body: Uint8Array | string, status = 200): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const fn = (url: string) => {
    calls.push(url);
    return Promise.resolve({
      ok: status === 200,
      status,
      text: () => Promise.resolve(new TextDecoder().decode(bytes)),
      arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
    });
  };
  return Object.assign(fn, { calls });
}

suite('harness icons (#24)', () => {
  let dir: string;
  setup(async () => (dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-icons-'))));
  teardown(() => fs.rm(dir, { recursive: true, force: true }));

  test('source: settings URL or path first, codicon IDs fall back to the registry iconUrl', () => {
    const registry = { agentId: 'a', iconUrl: 'https://cdn.example/a.svg' };
    assert.deepEqual(iconSource({ icon: 'https://x/i.png', registry }), {
      kind: 'url',
      url: 'https://x/i.png',
    });
    assert.deepEqual(iconSource({ icon: '~/icons/a.svg' }, '/home/me'), {
      kind: 'file',
      path: path.join('/home/me', 'icons/a.svg'),
    });
    assert.deepEqual(iconSource({ icon: path.resolve('/i/a.svg') }), {
      kind: 'file',
      path: path.resolve('/i/a.svg'),
    });
    assert.deepEqual(iconSource({ icon: 'sparkle', registry }), {
      kind: 'url',
      url: 'https://cdn.example/a.svg',
    });
    assert.equal(iconSource({ icon: 'sparkle' }), undefined);
    assert.equal(iconSource({ registry: { agentId: 'a', iconUrl: 'file:///etc/x' } }), undefined);
    assert.equal(iconSource(undefined), undefined);
  });

  test('format and theming: SVG and PNG only; currentColor becomes light and dark variants', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    assert.equal(iconFormat(enc(SVG)), 'svg');
    assert.equal(iconFormat(enc(`<?xml version="1.0"?>\n<!-- x -->\n${SVG}`)), 'svg');
    assert.equal(iconFormat(PNG), 'png');
    assert.equal(iconFormat(enc('<html><svg></svg></html>')), undefined);
    const themed = themedSvg(SVG);
    assert.ok(themed);
    assert.doesNotMatch(themed.light + themed.dark, /currentColor/);
    assert.notEqual(themed.light, themed.dark);
    assert.equal(themedSvg('<svg fill="#f00"/>'), undefined);
  });

  test('archived variants dim the icon and draw a masked diagonal slash for SVG and PNG (#200)', () => {
    const withAttrs =
      '<?xml version="1.0"?>\n<!-- c -->\n<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path d="M0 0h24"/></svg>';
    const archived = archivedSvgFromSvg(withAttrs);
    assert.doesNotMatch(archived.light + archived.dark, /currentColor/);
    assert.doesNotMatch(archived.light, /<\?xml/);
    assert.match(archived.light, /id="sunbeam-archived-mask"/);
    assert.match(archived.light, /opacity:0\.55/);
    assert.match(archived.light, /stroke:#424242/);
    assert.match(archived.dark, /stroke:#C5C5C5/);
    assert.match(archived.light, /stroke-width="1\.5"/, 'stroke-width preserved');
    assert.match(archived.light, /viewBox="0 0 24 24"[^>]*x="0" y="0" width="16" height="16"/);

    // Without a viewBox, positive pixel width/height synthesize one so the icon scales instead of clipping.
    const noViewBox = archivedSvgFromSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24px" height="24px"><circle r="10" fill="#f00"/></svg>',
    );
    assert.match(noViewBox.light, /viewBox="0 0 24 24" x="0" y="0" width="16" height="16"/);
    assert.match(noViewBox.light, /fill="#f00"/);
    assert.notEqual(noViewBox.light, noViewBox.dark, 'slash is themed even for fixed-color SVGs');

    // The root is found after the prolog (#200 review): an `<svg>` inside a leading comment, a doctype and a `>` in a
    // quoted attribute do not cut the wrapper short.
    const tricky = [
      '<?xml version="1.0"?>',
      '<!-- exported from <svg> editor -->',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [<!ENTITY a "b">]>',
      '<svg xmlns="http://www.w3.org/2000/svg" data-note="a > b" width="24" height="24"><path d="M0 0h24"/></svg>',
    ].join('\n');
    for (const variant of Object.values(archivedSvgFromSvg(tricky))) {
      assert.doesNotMatch(
        variant,
        /<!--|<!DOCTYPE|editor/,
        'nothing of the prolog inside the wrapper',
      );
      assert.match(
        variant,
        /<g [^>]*><svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" data-note="a > b" viewBox="0 0 24 24" x="0" y="0" width="16" height="16"><path d="M0 0h24"\/><\/svg><\/g>/,
      );
    }
    // A self-closing root stays self-closing.
    assert.match(
      archivedSvgFromSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>').light,
      /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 8 8" x="0" y="0" width="16" height="16"\/><\/g>/,
    );

    const pngArchived = archivedSvgFromPng(PNG);
    assert.match(pngArchived.light, /href="data:image\/png;base64,/);
    assert.match(pngArchived.light, /id="sunbeam-archived-mask"/);
    assert.match(pngArchived.light, /opacity:0\.55/);
    assert.match(pngArchived.light, /stroke:#424242/);
    assert.match(pngArchived.dark, /stroke:#C5C5C5/);
  });

  test('archived cache variants reuse disk base offline and follow prune and keepAlive (#200)', async () => {
    const fetch = fakeFetch(SVG);
    const def = { registry: { agentId: 'a', iconUrl: 'https://cdn.example/a.svg' } };
    const cache = new HarnessIconCache(dir, () => undefined, fetch);
    const base = await cache.forHarness(def);
    assert.ok(base);

    // Offline cache derives archived files from the base already on disk without re-fetching.
    const offline = fakeFetch('', 500);
    const offlineCache = new HarnessIconCache(dir, () => undefined, offline);
    const archived = await offlineCache.forHarness(def, { archived: true });
    assert.ok(archived);
    assert.match(path.basename(archived.light), /-archived-light\.svg$/);
    assert.match(path.basename(archived.dark), /-archived-dark\.svg$/);
    assert.deepEqual(offline.calls, [], 'derived from cached base without network');
    assert.match(await fs.readFile(archived.dark, 'utf8'), /sunbeam-archived-mask/);
    assert.deepEqual(await offlineCache.forHarness(def, { archived: true }), archived);

    // PNG icons also produce themed archived SVGs.
    const pngPath = path.join(dir, '..', `${path.basename(dir)}-archived.png`);
    await fs.writeFile(pngPath, PNG);
    try {
      const pngArchived = await offlineCache.forSource(
        { kind: 'file', path: pngPath },
        { archived: true },
      );
      assert.ok(pngArchived);
      assert.match(await fs.readFile(pngArchived.light, 'utf8'), /data:image\/png;base64,/);

      // keepAlive refreshes archived files too.
      const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
      await fs.utimes(archived.light, old, old);
      await offlineCache.keepAlive();
      assert.ok((await fs.stat(archived.light)).mtimeMs > Date.now() - 60_000);

      // prune keeps archived files for referenced sources and removes unreferenced ones.
      const freshCache = new HarnessIconCache(dir, () => undefined, offline);
      const removed = await freshCache.prune(
        [{ kind: 'url', url: 'https://cdn.example/a.svg' }],
        -1,
      );
      assert.equal(removed, 3, 'unreferenced PNG + its two archived SVGs removed');
      const left = (await fs.readdir(dir)).sort();
      assert.deepEqual(
        left,
        [base.dark, base.light, archived.dark, archived.light].map((f) => path.basename(f)).sort(),
      );
    } finally {
      await fs.rm(pngPath, { force: true });
    }
  });

  test('a registry icon is downloaded once and reused from disk (offline) by a new cache', async () => {
    const fetch = fakeFetch(SVG);
    const def = {
      icon: 'sparkle',
      registry: { agentId: 'a', iconUrl: 'https://cdn.example/a.svg' },
    };
    const files = await new HarnessIconCache(dir, () => undefined, fetch).forHarness(def);
    assert.ok(files);
    assert.notEqual(files.light, files.dark);
    assert.match(await fs.readFile(files.dark, 'utf8'), /#C5C5C5/);
    const offline = fakeFetch('', 500);
    const again = await new HarnessIconCache(dir, () => undefined, offline).forHarness(def);
    assert.deepEqual(again, files);
    assert.deepEqual(offline.calls, [], 'no network');
    assert.deepEqual(fetch.calls, ['https://cdn.example/a.svg']);
  });

  test('failures give no icon and one warning; a local PNG is used as is', async () => {
    const warnings: string[] = [];
    const html = new HarnessIconCache(dir, (m) => warnings.push(m), fakeFetch('<html></html>'));
    assert.equal(await html.forSource({ kind: 'url', url: 'https://x/bad' }), undefined);
    assert.match(warnings[0] ?? '', /not an SVG or PNG/);
    const failing = new HarnessIconCache(dir, (m) => warnings.push(m), fakeFetch('', 404));
    assert.equal(await failing.forSource({ kind: 'url', url: 'https://x/404' }), undefined);
    assert.match(warnings[1] ?? '', /HTTP 404/);
    assert.equal(
      await failing.forSource({ kind: 'file', path: path.join(dir, 'nope.svg') }),
      undefined,
    );

    const png = path.join(dir, 'icon.png');
    await fs.writeFile(png, PNG);
    const files = await new HarnessIconCache(dir, () => undefined).forSource({
      kind: 'file',
      path: png,
    });
    assert.ok(files);
    assert.equal(files.light, files.dark);
    assert.deepEqual(new Uint8Array(await fs.readFile(files.light)), PNG);
  });

  test('local files are keyed by content: a reinstalled copy shares the entry, an edit gets a new one (#192)', async () => {
    const src = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-icon-src-'));
    try {
      const install1 = path.join(src, 'v1', 'sessions.svg');
      const install2 = path.join(src, 'v2', 'sessions.svg');
      await fs.mkdir(path.dirname(install1));
      await fs.mkdir(path.dirname(install2));
      await fs.writeFile(install1, SVG);
      await fs.writeFile(install2, SVG);
      const first = await new HarnessIconCache(dir, () => undefined).forSource({
        kind: 'file',
        path: install1,
      });
      const second = await new HarnessIconCache(dir, () => undefined).forSource({
        kind: 'file',
        path: install2,
      });
      assert.ok(first);
      assert.deepEqual(second, first);
      assert.equal((await fs.readdir(dir)).length, 2, 'one light and one dark file');

      await fs.writeFile(install2, SVG.replace('M0 0', 'M1 1'));
      const edited = await new HarnessIconCache(dir, () => undefined).forSource({
        kind: 'file',
        path: install2,
      });
      assert.ok(edited);
      assert.notEqual(edited.light, first.light);
      assert.match(await fs.readFile(edited.light, 'utf8'), /M1 1/);
    } finally {
      await fs.rm(src, { recursive: true, force: true });
    }
  });

  test('prune keeps referenced, session-used and recent files and removes the rest (#192)', async () => {
    const local = path.join(dir, '..', `${path.basename(dir)}-fallback.svg`);
    await fs.writeFile(local, SVG.replace('M0 0', 'M2 2'));
    try {
      const fetch = fakeFetch(SVG);
      const earlier = new HarnessIconCache(dir, () => undefined, fetch);
      const kept = await earlier.forSource({ kind: 'url', url: 'https://x/kept.svg' });
      const dropped = await earlier.forSource({ kind: 'url', url: 'https://x/dropped.svg' });
      const fallback = await earlier.forSource({ kind: 'file', path: local });
      const png = path.join(dir, '..', `${path.basename(dir)}-icon.png`);
      await fs.writeFile(png, PNG);
      const pngFiles = await earlier.forSource({ kind: 'file', path: png });
      await fs.rm(png);
      const stray = path.join(dir, 'abc.svg.123.tmp');
      await fs.writeFile(stray, 'x');
      assert.ok(kept && dropped && fallback && pngFiles);

      // A new session: nothing used yet, so only the sources passed in count.
      const cache = new HarnessIconCache(dir, () => undefined, fakeFetch('', 500));
      const sources = [
        { kind: 'url', url: 'https://x/kept.svg' } as const,
        { kind: 'file', path: local } as const,
        { kind: 'file', path: path.join(dir, 'missing.svg') } as const,
      ];
      assert.equal(await cache.prune(sources), 0, 'all files are recent');
      assert.equal(await cache.prune(sources, -1), 4);
      const left = await fs.readdir(dir);
      assert.deepEqual(
        left.sort(),
        [kept.light, kept.dark, fallback.light, fallback.dark].map((f) => path.basename(f)).sort(),
      );

      // Icons handed out in this session stay even when no source names them.
      const used = await cache.forSource({ kind: 'url', url: 'https://x/kept.svg' });
      assert.deepEqual(used, kept);
      assert.equal(await cache.prune([], -1), 2, 'only the fallback goes');
      assert.deepEqual(
        (await fs.readdir(dir)).sort(),
        [kept.dark, kept.light].map((f) => path.basename(f)).sort(),
      );
      assert.equal(
        await new HarnessIconCache(path.join(dir, 'none'), () => undefined).prune([]),
        0,
      );
    } finally {
      await fs.rm(local, { force: true });
    }
  });

  test('a download removed by another window is fetched again; keepAlive marks shown icons used (#192 review)', async () => {
    const fetch = fakeFetch(SVG);
    const cache = new HarnessIconCache(dir, () => undefined, fetch);
    const source = { kind: 'url', url: 'https://x/a.svg' } as const;
    const files = await cache.forSource(source);
    assert.ok(files);
    assert.deepEqual(await cache.forSource(source), files);
    assert.equal(fetch.calls.length, 1, 'on disk: not fetched again');

    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(files.light, old, old);
    await cache.keepAlive();
    assert.ok((await fs.stat(files.light)).mtimeMs > Date.now() - 60_000);

    await fs.rm(files.light);
    await fs.rm(files.dark);
    assert.deepEqual(await cache.forSource(source), files);
    assert.equal(fetch.calls.length, 2);
    assert.match(await fs.readFile(files.light, 'utf8'), /#424242/);
  });

  test('two local files with the same content are stored at once without a clash (#192 review)', async () => {
    const src = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-icon-src-'));
    try {
      const a = path.join(src, 'a.svg');
      const b = path.join(src, 'b.svg');
      await fs.writeFile(a, SVG);
      await fs.writeFile(b, SVG);
      const warnings: string[] = [];
      const cache = new HarnessIconCache(dir, (m) => warnings.push(m));
      const [fa, fb] = await Promise.all([
        cache.forSource({ kind: 'file', path: a }),
        cache.forSource({ kind: 'file', path: b }),
      ]);
      assert.deepEqual(warnings, []);
      assert.ok(fa);
      assert.deepEqual(fb, fa);
      assert.deepEqual(
        (await fs.readdir(dir)).sort(),
        [fa.dark, fa.light].map((f) => path.basename(f)).sort(),
      );
    } finally {
      await fs.rm(src, { recursive: true, force: true });
    }
  });
});

suite('LatestRequest', () => {
  test('only the newest request per key applies, whatever order the answers arrive in', async () => {
    const latest = new LatestRequest<object>();
    const tab = {};
    const other = {};
    let icon = 'none';
    const answer = (value: string, delayMs: number, current: () => boolean) =>
      new Promise<void>((resolve) =>
        setTimeout(() => {
          if (current()) icon = value;
          resolve();
        }, delayMs),
      );
    // Before the registry loads: the default icon, answered slowly; after: the harness icon, answered fast.
    const early = answer('default', 20, latest.begin(tab));
    const late = answer('claude', 1, latest.begin(tab));
    const otherTab = latest.begin(other);
    await Promise.all([early, late]);
    assert.equal(icon, 'claude');
    assert.equal(otherTab(), true, 'keys are independent');
  });
});
