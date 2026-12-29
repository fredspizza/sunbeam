/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type RegistryAgent, type RegistryDocument } from './types';

export const REGISTRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

interface CacheMeta {
  url: string;
  fetchedAt: number;
}

export interface RegistryResult {
  doc?: RegistryDocument | undefined;
  fetchedAt?: number | undefined;
  /** True when the returned document came from the on-disk cache. */
  fromCache: boolean;
  /** Set when fetching failed (the cached copy, if any, is still returned). */
  error?: string | undefined;
}

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const optString = (v: unknown) => (typeof v === 'string' ? v : undefined);
const stringArray = (v: unknown) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined;
const stringRecord = (v: unknown) =>
  isRecord(v) && Object.values(v).every((x) => typeof x === 'string')
    ? (v as Record<string, string>)
    : undefined;

/** An `npx`/`uvx` distribution with a package name, else undefined. */
function packageDistribution(v: unknown) {
  if (!isRecord(v) || typeof v['package'] !== 'string' || !v['package']) return undefined;
  return { package: v['package'], args: stringArray(v['args']), env: stringRecord(v['env']) };
}

/** The `binary` targets with an archive and a command; others are left out. */
function binaryDistribution(v: unknown) {
  if (!isRecord(v)) return undefined;
  const targets = Object.entries(v).flatMap(([platform, t]) =>
    isRecord(t) && typeof t['archive'] === 'string' && typeof t['cmd'] === 'string'
      ? [
          [
            platform,
            {
              archive: t['archive'],
              cmd: t['cmd'],
              sha256: optString(t['sha256']),
              args: stringArray(t['args']),
              env: stringRecord(t['env']),
            },
          ] as const,
        ]
      : [],
  );
  return targets.length ? Object.fromEntries(targets) : undefined;
}

/**
 * One registry record, or undefined when it lacks a string id or name (#160 review: the catalog sorts by name).
 * Fields we use are checked; a malformed distribution kind is dropped (the agent then reports it has none), and
 * unknown kinds are kept as they are for the "unsupported distribution" message.
 */
function parseAgent(raw: unknown): RegistryAgent | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, name } = raw;
  if (typeof id !== 'string' || !id.trim() || typeof name !== 'string') return undefined;
  const dist = isRecord(raw['distribution']) ? raw['distribution'] : {};
  const distribution: NonNullable<RegistryAgent['distribution']> = {};
  for (const [kind, value] of Object.entries(dist)) {
    if (kind === 'npx' || kind === 'uvx') {
      const parsed = packageDistribution(value);
      if (parsed) distribution[kind] = parsed;
    } else if (kind === 'binary') {
      const parsed = binaryDistribution(value);
      if (parsed) distribution.binary = parsed;
    } else distribution[kind] = value;
  }
  return {
    id,
    name,
    version: optString(raw['version']),
    description: optString(raw['description']),
    icon: optString(raw['icon']),
    distribution,
  };
}

/**
 * Validates the shape we rely on; extra fields are ignored. Records without a string id or name are left out and
 * counted in `skipped`.
 */
export function parseRegistryDocument(text: string): RegistryDocument {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || !Array.isArray(raw['agents'])) {
    throw new Error('Registry JSON has no "agents" array');
  }
  const agents: RegistryAgent[] = [];
  let skipped = 0;
  for (const a of raw['agents']) {
    const agent = parseAgent(a);
    if (agent) agents.push(agent);
    else skipped++;
  }
  return { version: optString(raw['version']), agents, ...(skipped ? { skipped } : {}) };
}

/**
 * ACP Registry JSON cached in the extension's global storage. Refreshed at most once a day (unless forced);
 * works offline from the cache.
 */
export class RegistryCache {
  private memory?: { doc: RegistryDocument; meta: CacheMeta } | undefined;

  constructor(
    private readonly dir: string,
    private readonly fetchFn: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private get docPath(): string {
    return path.join(this.dir, 'registry.json');
  }
  private get metaPath(): string {
    return path.join(this.dir, 'registry.meta.json');
  }

  private async readCache(): Promise<{ doc: RegistryDocument; meta: CacheMeta } | undefined> {
    if (this.memory) return this.memory;
    try {
      const [text, metaText] = await Promise.all([
        fs.readFile(this.docPath, 'utf8'),
        fs.readFile(this.metaPath, 'utf8'),
      ]);
      this.memory = { doc: parseRegistryDocument(text), meta: JSON.parse(metaText) as CacheMeta };
      return this.memory;
    } catch {
      return undefined;
    }
  }

  /**
   * Reads the on-disk cached registry if its URL matches `url`, even when stale (#182). Never hits the network.
   */
  async readCached(url: string): Promise<RegistryResult | undefined> {
    const cached = await this.readCache();
    if (cached?.meta.url !== url) return undefined;
    return { doc: cached.doc, fetchedAt: cached.meta.fetchedAt, fromCache: true };
  }

  /** Drops the in-memory copy so the next read comes from disk (tests simulating a reload). */
  clearMemory(): void {
    this.memory = undefined;
  }

  async get(url: string, options: { force?: boolean } = {}): Promise<RegistryResult> {
    const cached = await this.readCache();
    const matching = cached?.meta.url === url ? cached : undefined;
    const fresh =
      matching !== undefined && this.now() - matching.meta.fetchedAt < REGISTRY_MAX_AGE_MS;
    if (matching && fresh && !options.force) {
      return { doc: matching.doc, fetchedAt: matching.meta.fetchedAt, fromCache: true };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, FETCH_TIMEOUT_MS);
      let text: string;
      try {
        const res = await this.fetchFn(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        text = await res.text();
      } finally {
        clearTimeout(timer);
      }
      const doc = parseRegistryDocument(text);
      const meta: CacheMeta = { url, fetchedAt: this.now() };
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(this.docPath, text, 'utf8');
      await fs.writeFile(this.metaPath, JSON.stringify(meta), 'utf8');
      this.memory = { doc, meta };
      return { doc, fetchedAt: meta.fetchedAt, fromCache: false };
    } catch (err) {
      const error = `Could not fetch the ACP Registry: ${err instanceof Error ? err.message : String(err)}`;
      return {
        doc: matching?.doc,
        fetchedAt: matching?.meta.fetchedAt,
        fromCache: !!matching,
        error,
      };
    }
  }
}

/** Races `promise` against a `timeoutMs` bound, clearing the timer as soon as `promise` settles. */
export function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    void promise.then(finish, finish);
  });
}

/**
 * Coordinates callers waiting for the ACP Registry's first load (#182): when a newer load supersedes an older
 * one (e.g. `sunbeam.registryUrl` changed), waiters advance to the new load within the same deadline; `clear`
 * releases all waiters immediately.
 */
export class RegistryLoadGate {
  private current?: Promise<void> | undefined;
  private settleCurrent?: (() => void) | undefined;

  /** Starts a new load generation, waking any waiters on a superseded one so they advance to this load. */
  begin(): () => void {
    const prevSettle = this.settleCurrent;
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.current = promise;
    this.settleCurrent = settle;
    prevSettle?.();
    return () => {
      if (this.current === promise) {
        this.current = undefined;
        this.settleCurrent = undefined;
      }
      settle();
    };
  }

  /** Clears the active load and releases every waiter (used on test pin or disposal). */
  clear(): void {
    const settle = this.settleCurrent;
    this.current = undefined;
    this.settleCurrent = undefined;
    settle?.();
  }

  /**
   * Waits up to `timeoutMs` while a load is active and `stillNeeded()` remains true. If the active load is
   * superseded while waiting, continues waiting on the new load within the same total deadline.
   */
  async wait(
    timeoutMs: number,
    stillNeeded: () => boolean,
    now: () => number = Date.now,
  ): Promise<void> {
    const deadline = now() + timeoutMs;
    while (this.current) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      const load = this.current;
      await waitWithTimeout(load, remaining);
      if (!stillNeeded()) return;
      // Timed out on the same in-flight load; stop waiting while the background fetch continues.
      if (this.current === load) break;
    }
  }
}
