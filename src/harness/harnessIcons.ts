/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type FetchLike } from './registryCache';
import { type HarnessDefinition } from './types';

const FETCH_TIMEOUT_MS = 15_000;
const MAX_ICON_BYTES = 512 * 1024;
/**
 * `prune` keeps files used this recently: windows share the cache folder, and another window's workspace may
 * configure harnesses this one does not know (#192).
 */
const PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;
/** How often a window marks the icons it shows as used, well within `PRUNE_GRACE_MS`. */
export const ICON_KEEP_ALIVE_MS = 6 * 60 * 60 * 1000;
/** VS Code's default icon foregrounds, for SVGs drawn in `currentColor` (the ACP Registry's icons are). */
const LIGHT_FOREGROUND = '#424242';
const DARK_FOREGROUND = '#C5C5C5';
/** Opacity of the harness icon behind the diagonal slash on archived chat tabs (#200). */
const ARCHIVED_ICON_OPACITY = 0.55;
/** Diagonal slash matching `src/chat/webview/customIcons.ts`, masked out of the icon underneath. */
const ARCHIVED_SLASH = { x1: 2, y1: 2, x2: 14, y2: 14, width: 1.4, gap: 3.6 } as const;

/** Options for retrieving a harness icon variant. */
export interface IconOptions {
  /** Return a dimmed, diagonally crossed-out variant for archived chat tabs (#200). */
  archived?: boolean | undefined;
}

/** Where a harness icon comes from: a URL (downloaded once) or a local file. */
export type IconSource = { kind: 'url'; url: string } | { kind: 'file'; path: string };

/** Icon files for light and dark themes (the same file when the icon has no `currentColor`). */
export interface ThemedIconFiles {
  light: string;
  dark: string;
}

/**
 * The icon file or URL of a harness, if it has one: `icon` from the settings when it is an http(s) URL or an
 * absolute (or `~/`) path, else the ACP Registry's `iconUrl`. Codicon IDs give nothing: a chat tab icon must
 * be a file (`WebviewPanel.iconPath`).
 */
export function iconSource(
  def: Pick<HarnessDefinition, 'icon' | 'registry'> | undefined,
  home = os.homedir(),
): IconSource | undefined {
  const icon = def?.icon?.trim();
  if (icon) {
    if (/^https?:\/\//i.test(icon)) return { kind: 'url', url: icon };
    if (icon.startsWith('~/')) return { kind: 'file', path: path.join(home, icon.slice(2)) };
    if (path.isAbsolute(icon)) return { kind: 'file', path: icon };
  }
  const url = def?.registry?.iconUrl;
  return url && /^https?:\/\//i.test(url) ? { kind: 'url', url } : undefined;
}

type IconFormat = 'svg' | 'png';

/** The image format of icon bytes, or undefined for anything that is not an SVG or PNG. */
export function iconFormat(bytes: Uint8Array): IconFormat | undefined {
  if (
    bytes.length > 8 &&
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)
  )
    return 'png';
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart();
  return /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head) ? 'svg' : undefined;
}

/** Light and dark variants of an SVG: `currentColor` has no color in an image, so it is replaced. */
export function themedSvg(svg: string): { light: string; dark: string } | undefined {
  if (!/currentColor/i.test(svg)) return undefined;
  return {
    light: svg.replace(/currentColor/gi, LIGHT_FOREGROUND),
    dark: svg.replace(/currentColor/gi, DARK_FOREGROUND),
  };
}

/**
 * Light and dark archived variants of an SVG icon: the icon is dimmed and crossed out with a diagonal slash
 * masked out of the drawing underneath (matching `customIcons.ts`, #200).
 */
export function archivedSvgFromSvg(svg: string): { light: string; dark: string } {
  const themed = themedSvg(svg);
  return {
    light: wrapArchivedIcon(normalizeNestedSvg(themed ? themed.light : svg), LIGHT_FOREGROUND),
    dark: wrapArchivedIcon(normalizeNestedSvg(themed ? themed.dark : svg), DARK_FOREGROUND),
  };
}

/** Light and dark archived variants of a PNG icon, embedded as a data URI in a 16×16 SVG (#200). */
export function archivedSvgFromPng(png: Uint8Array): { light: string; dark: string } {
  const href = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
  const img = `<image href="${href}" x="0" y="0" width="16" height="16" preserveAspectRatio="xMidYMid meet"/>`;
  return {
    light: wrapArchivedIcon(img, LIGHT_FOREGROUND),
    dark: wrapArchivedIcon(img, DARK_FOREGROUND),
  };
}

function wrapArchivedIcon(content: string, slashColor: string): string {
  const { x1, y1, x2, y2, width, gap } = ARCHIVED_SLASH;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">',
    '<defs>',
    '<mask id="sunbeam-archived-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">',
    '<rect width="16" height="16" style="fill:#fff;stroke:none"/>',
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" style="fill:none;stroke:#000;stroke-width:${gap};stroke-linecap:round"/>`,
    '</mask>',
    '</defs>',
    `<g mask="url(#sunbeam-archived-mask)" style="opacity:${ARCHIVED_ICON_OPACITY}">${content}</g>`,
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" style="fill:none;stroke:${slashColor};stroke-width:${width};stroke-linecap:round"/>`,
    '</svg>',
  ].join('');
}

/** The index after the first `>` at or after `from` that is outside quotes (and, for a doctype, outside `[…]`). */
function tagEnd(text: string, from: number, brackets = false): number | undefined {
  let quote = '';
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (brackets && c === '[') depth++;
    else if (brackets && c === ']') depth--;
    else if (c === '>' && depth <= 0) return i + 1;
  }
  return undefined;
}

/**
 * The root `<svg>` start tag of a document: the prolog (XML declaration, comments, processing instructions, doctype)
 * is skipped, so an `<svg>` inside a leading comment is not taken for the root, and quoted attribute values may hold
 * `>` (#200 review). Undefined when the first element is not `<svg>` or the markup is cut off.
 */
function svgRootTag(
  svg: string,
): { start: number; end: number; attrs: string; selfClosing: boolean } | undefined {
  let i = 0;
  for (;;) {
    const lt = svg.indexOf('<', i);
    if (lt < 0) return undefined;
    let next: number | undefined;
    if (svg.startsWith('<!--', lt)) {
      const close = svg.indexOf('-->', lt + 4);
      next = close < 0 ? undefined : close + 3;
    } else if (svg.startsWith('<?', lt)) {
      const close = svg.indexOf('?>', lt + 2);
      next = close < 0 ? undefined : close + 2;
    } else if (/^<!doctype\b/i.test(svg.slice(lt, lt + 10))) {
      next = tagEnd(svg, lt + 9, true);
    } else if (/^<svg[\s/>]/i.test(svg.slice(lt, lt + 5))) {
      const end = tagEnd(svg, lt + 4);
      if (end === undefined) return undefined;
      const inner = svg.slice(lt + 4, end - 1);
      const selfClosing = /\/\s*$/.test(inner);
      return {
        start: lt,
        end,
        attrs: selfClosing ? inner.replace(/\/\s*$/, '') : inner,
        selfClosing,
      };
    } else {
      return undefined;
    }
    if (next === undefined) return undefined;
    i = next;
  }
}

/** Prepares an SVG document to sit inside a 16×16 parent `<svg>`, synthesizing a `viewBox` when needed. */
function normalizeNestedSvg(svg: string): string {
  const root = svgRootTag(svg);
  if (!root) return svg;
  const rawAttrs = root.attrs;
  const selfClosing = root.selfClosing ? '/' : '';
  const rest = svg.slice(root.end);
  let viewBox = '';
  if (!/\bviewBox\s*=/i.test(rawAttrs)) {
    const w = positiveSvgPx(readSvgAttr(rawAttrs, 'width'));
    const h = positiveSvgPx(readSvgAttr(rawAttrs, 'height'));
    if (w !== undefined && h !== undefined) viewBox = ` viewBox="0 0 ${w} ${h}"`;
  }
  const cleaned = rawAttrs.replace(/(?:^|\s)(?:x|y|width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  return `<svg${cleaned}${viewBox} x="0" y="0" width="16" height="16"${selfClosing}>${rest}`;
}

function readSvgAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrs);
  return m?.[1] ?? m?.[2];
}

function positiveSvgPx(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/i.exec(value);
  return m?.[1] && Number(m[1]) > 0 ? m[1] : undefined;
}

/**
 * Harness icons as local files for chat tabs (#24, overview §6.3 "icon = harness icon"). Downloaded icons are
 * cached in the extension's global storage by URL, so they work offline once fetched; local files are
 * re-read on each use and cached by content, so identical files (the bundled fallback after a reinstall, #192)
 * share one entry. `prune` removes the files no harness uses any more. Never throws: a failure means "no icon".
 */
export class HarnessIconCache {
  private readonly inFlight = new Map<string, Promise<ThemedIconFiles | undefined>>();
  private readonly warned = new Set<string>();
  /** Keys handed out in this session: `prune` keeps them, since a caller may still show their files. */
  private readonly used = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly warn: (message: string) => void,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  forHarness(
    def: Pick<HarnessDefinition, 'icon' | 'registry'> | undefined,
    options?: IconOptions,
  ): Promise<ThemedIconFiles | undefined> {
    const source = iconSource(def);
    return source ? this.forSource(source, options) : Promise.resolve(undefined);
  }

  forSource(source: IconSource, options?: IconOptions): Promise<ThemedIconFiles | undefined> {
    const archived = options?.archived === true;
    const id = source.kind === 'url' ? source.url : `file:${source.path}`;
    const flightKey = archived ? `archived:${id}` : id;
    let pending = this.inFlight.get(flightKey);
    if (!pending) {
      pending = this.load(source, archived).catch((err: unknown) => {
        if (!this.warned.has(id)) {
          this.warned.add(id);
          this.warn(
            `Harness icon ${source.kind === 'url' ? source.url : source.path} not used: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return undefined;
      });
      this.inFlight.set(flightKey, pending);
      // Each later call checks the disk again: a local file may change, and another window's `prune` may have removed
      // a cached download (#192 review), which is then fetched again. A download already on disk is not.
      void pending.then(() => {
        this.inFlight.delete(flightKey);
      });
    }
    return pending;
  }

  /**
   * Deletes every cache file that is not the icon of one of `sources`, handed out in this session or used
   * within `graceMs` (by any window), including temporary files left by a crash (#192). Call it once the
   * harness list is complete. Returns the number of files removed. Never throws.
   */
  async prune(sources: readonly IconSource[], graceMs = PRUNE_GRACE_MS): Promise<number> {
    const keep = new Set(this.used);
    for (const source of sources) {
      const key = await this.keyOf(source).catch(() => undefined);
      if (key) keep.add(key);
    }
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return 0;
    }
    const cutoff = Date.now() - graceMs;
    let removed = 0;
    for (const name of names) {
      const key = /^([0-9a-f]{24})(?:(?:(?:-archived)?-(?:light|dark))?\.svg|\.png)$/.exec(
        name,
      )?.[1];
      if (key && keep.has(key)) continue;
      const file = path.join(this.dir, name);
      try {
        // Also spares a write in progress (its temporary file is new).
        if ((await fs.stat(file)).mtimeMs > cutoff) continue;
        await fs.rm(file, { force: true, recursive: true });
        removed++;
      } catch (err) {
        this.warn(
          `Harness icon cache: ${name} not removed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return removed;
  }

  /**
   * Marks the files of every icon handed out in this session as used now, so other windows' `prune` keeps them while
   * this window may still show them (#192 review). Call it every `ICON_KEEP_ALIVE_MS`. Never throws.
   */
  async keepAlive(): Promise<void> {
    await Promise.all(
      [...this.used].flatMap((key) =>
        [
          `${key}-light.svg`,
          `${key}-dark.svg`,
          `${key}-archived-light.svg`,
          `${key}-archived-dark.svg`,
          `${key}.svg`,
          `${key}.png`,
        ].map((name) => touch(path.join(this.dir, name))),
      ),
    );
  }

  private async load(source: IconSource, archived: boolean): Promise<ThemedIconFiles> {
    let key: string;
    let loadBytes: () => Promise<Uint8Array>;
    if (source.kind === 'url') {
      key = hash(source.url);
      loadBytes = () => this.download(source.url);
    } else {
      const bytes = await readLocalIcon(source.path);
      key = hash(bytes);
      loadBytes = () => Promise.resolve(bytes);
    }
    this.used.add(key);
    if (archived) {
      const hit = await this.existingArchived(key);
      if (hit) return hit;
      const base = (await this.existing(key)) ?? (await this.store(key, await loadBytes()));
      return this.storeArchived(key, base);
    }
    return (await this.existing(key)) ?? this.store(key, await loadBytes());
  }

  /** The cache key of a source: its URL, or the content of a local file (#192). */
  private async keyOf(source: IconSource): Promise<string> {
    return hash(source.kind === 'url' ? source.url : await readLocalIcon(source.path));
  }

  private async download(url: string): Promise<Uint8Array> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, FETCH_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > MAX_ICON_BYTES) throw new Error('larger than 512 KiB');
      return bytes;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Files written earlier for `key` (either a themed pair or a single file). */
  private async existing(key: string): Promise<ThemedIconFiles | undefined> {
    const at = (name: string) => path.join(this.dir, name);
    const has = (name: string) =>
      fs.access(at(name)).then(
        () => true,
        () => false,
      );
    let files: ThemedIconFiles | undefined;
    if ((await has(`${key}-light.svg`)) && (await has(`${key}-dark.svg`)))
      files = { light: at(`${key}-light.svg`), dark: at(`${key}-dark.svg`) };
    else
      for (const ext of ['svg', 'png'])
        if (!files && (await has(`${key}.${ext}`)))
          files = { light: at(`${key}.${ext}`), dark: at(`${key}.${ext}`) };
    // Marks the files as used for `prune` in other windows.
    if (files) await Promise.all([...new Set([files.light, files.dark])].map((f) => touch(f)));
    return files;
  }

  /** Archived variant files written earlier for `key` (#200). */
  private async existingArchived(key: string): Promise<ThemedIconFiles | undefined> {
    const light = path.join(this.dir, `${key}-archived-light.svg`);
    const dark = path.join(this.dir, `${key}-archived-dark.svg`);
    const has = (file: string) =>
      fs.access(file).then(
        () => true,
        () => false,
      );
    if (!((await has(light)) && (await has(dark)))) return undefined;
    await Promise.all([touch(light), touch(dark)]);
    return { light, dark };
  }

  private async storeArchived(key: string, base: ThemedIconFiles): Promise<ThemedIconFiles> {
    await fs.mkdir(this.dir, { recursive: true });
    let svgs: { light: string; dark: string };
    if (base.light.endsWith('.png')) {
      svgs = archivedSvgFromPng(await fs.readFile(base.light));
    } else if (base.light !== base.dark) {
      const [lightSvg, darkSvg] = await Promise.all([
        fs.readFile(base.light, 'utf8'),
        fs.readFile(base.dark, 'utf8'),
      ]);
      svgs = {
        light: wrapArchivedIcon(normalizeNestedSvg(lightSvg), LIGHT_FOREGROUND),
        dark: wrapArchivedIcon(normalizeNestedSvg(darkSvg), DARK_FOREGROUND),
      };
    } else {
      svgs = archivedSvgFromSvg(await fs.readFile(base.light, 'utf8'));
    }
    const files = {
      light: path.join(this.dir, `${key}-archived-light.svg`),
      dark: path.join(this.dir, `${key}-archived-dark.svg`),
    };
    await Promise.all([writeAtomic(files.light, svgs.light), writeAtomic(files.dark, svgs.dark)]);
    return files;
  }

  private async store(key: string, bytes: Uint8Array): Promise<ThemedIconFiles> {
    const format = iconFormat(bytes);
    if (!format) throw new Error('not an SVG or PNG image');
    await fs.mkdir(this.dir, { recursive: true });
    const themed = format === 'svg' ? themedSvg(new TextDecoder().decode(bytes)) : undefined;
    if (themed) {
      const files = {
        light: path.join(this.dir, `${key}-light.svg`),
        dark: path.join(this.dir, `${key}-dark.svg`),
      };
      await Promise.all([
        writeAtomic(files.light, themed.light),
        writeAtomic(files.dark, themed.dark),
      ]);
      return files;
    }
    const file = path.join(this.dir, `${key}.${format}`);
    await writeAtomic(file, bytes);
    return { light: file, dark: file };
  }
}

function hash(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 24);
}

async function touch(file: string): Promise<void> {
  const now = new Date();
  await fs.utimes(file, now, now).catch(() => undefined);
}

async function readLocalIcon(file: string): Promise<Uint8Array> {
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw new Error('not a file');
  if (stat.size > MAX_ICON_BYTES) throw new Error('larger than 512 KiB');
  return fs.readFile(file);
}

let tmpCounter = 0;

/**
 * Writes via a temporary file, so a crash never leaves a half-written icon under its final name. The temporary name
 * is unique per write: two local files with the same content share a key and may be stored at once (#192 review).
 */
async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}
