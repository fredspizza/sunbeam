/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type Logger } from '../util/logger';
import { isRecord } from './adapters/common';
import { withoutImageData } from './images';
import {
  type CachedHistory,
  elicitationAnswers,
  type Interaction,
  type Plan,
  type SessionData,
  type SessionRecord,
  type TerminalExitStatus,
  type TerminalState,
  type ToolCall,
  type TranscriptItem,
} from './types';

/** `vscode.Memento`-compatible key/value store (workspaceState). */
export interface KeyValueStore {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export const RECORDS_KEY = 'sunbeam.sessionRecords';

/** Top-level session records in `workspaceState`. Writes are debounced; subagents are never persisted. */
export class RecordPersistence {
  private records = new Map<string, SessionRecord>();
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly kv: KeyValueStore,
    private readonly debounceMs = 300,
  ) {
    // Stored data is untrusted (older versions, manual edits): keep entries that have an id.
    const stored = kv.get(RECORDS_KEY);
    for (const r of Array.isArray(stored) ? (stored as unknown[]) : []) {
      if (r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string') {
        const raw = r as Record<string, unknown>;
        const record = r as SessionRecord;
        // Sorted by recency (Search Sessions, recent folders): a missing time sorts last instead of throwing.
        if (typeof raw['lastSeenAt'] !== 'string')
          record.lastSeenAt = typeof raw['createdAt'] === 'string' ? raw['createdAt'] : '';
        this.records.set(record.id, record);
      }
    }
  }

  load(): SessionRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  get(id: string): SessionRecord | undefined {
    const r = this.records.get(id);
    return r ? { ...r } : undefined;
  }

  upsert(record: SessionRecord): void {
    this.records.set(record.id, { ...record });
    this.schedule();
  }

  remove(id: string): void {
    if (this.records.delete(id)) this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.debounceMs);
    this.timer.unref();
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const snapshot = [...this.records.values()];
    this.writing = this.writing.then(() => this.kv.update(RECORDS_KEY, snapshot));
    await this.writing;
  }
}

export const DEFAULT_TRANSCRIPT_CACHE_ITEMS = 500;

interface CacheFile {
  version: 2;
  sessionId: string;
  savedAt: string;
  items: TranscriptItem[];
  toolCalls: ToolCall[];
  plans: Plan[];
  interactions: Interaction[];
  terminals?: TerminalState[] | undefined;
}

/**
 * The part of a node's history the cache keeps: the last `limit` transcript items and the tool calls, plans and
 * request cards they refer to, and the headers of the terminals those tool calls show. Divider lines are not cached,
 * and raw tool output and terminal output are dropped (they can be huge).
 */
export function cacheSnapshot(node: SessionData, limit: number): CachedHistory {
  const items = node.transcript
    .filter((t) => t.kind !== 'divider')
    .slice(-limit)
    .map((t) =>
      t.kind === 'message' && t.attachments
        ? { ...t, attachments: withoutImageData(t.attachments) }
        : // Sent files and browser screenshots (inline image blocks) lose their data too (#265 review).
          t.kind === 'files'
          ? { ...t, files: withoutImageData(t.files) }
          : t,
    );
  const toolCalls: ToolCall[] = [];
  const plans: Plan[] = [];
  const interactions: Interaction[] = [];
  const terminals = new Map<string, TerminalState>();
  const seenPlans = new Set<string>();
  for (const t of items) {
    if (t.kind === 'toolCall') {
      const tc = node.toolCalls.get(t.toolCallId);
      if (tc) {
        const { rawOutput: _drop, ...rest } = tc;
        toolCalls.push({ ...rest, content: withoutImageData(rest.content) });
        for (const c of tc.content) {
          const id = isRecord(c) && c['type'] === 'terminal' ? c['terminalId'] : undefined;
          const t = typeof id === 'string' ? node.terminals.get(id) : undefined;
          if (t && !terminals.has(t.terminalId))
            terminals.set(t.terminalId, {
              terminalId: t.terminalId,
              output: '',
              command: t.command,
              cwd: t.cwd,
              exitStatus: t.exitStatus,
              // Already moved aside: hydrating does not move it again (#352).
              ...(t.earlier ? { earlier: true } : {}),
              ...(t.label !== undefined ? { label: t.label } : {}),
            });
        }
      }
    } else if (t.kind === 'plan' && !seenPlans.has(t.planId)) {
      seenPlans.add(t.planId);
      const plan = node.plans.get(t.planId);
      if (plan) plans.push(plan);
    } else if (t.kind === 'interaction') {
      const i = node.interactions.get(t.key);
      if (i) interactions.push(i);
    }
  }
  return { items, toolCalls, plans, interactions, terminals: [...terminals.values()] };
}

const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** A cached terminal header (#115 review), or undefined when malformed. */
function cachedTerminal(v: unknown): TerminalState | undefined {
  if (!isRecord(v) || typeof v['terminalId'] !== 'string') return undefined;
  const exit = v['exitStatus'];
  const exitStatus: TerminalExitStatus | undefined = isRecord(exit)
    ? {
        exitCode: typeof exit['exitCode'] === 'number' ? exit['exitCode'] : null,
        signal: optStr(exit['signal']) ?? null,
      }
    : undefined;
  return {
    terminalId: v['terminalId'],
    output: '',
    command: optStr(v['command']),
    cwd: optStr(v['cwd']),
    exitStatus,
    ...(v['earlier'] === true ? { earlier: true } : {}),
    ...(typeof v['label'] === 'string' ? { label: v['label'] } : {}),
  };
}

const arrayOr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/**
 * Bounded transcript cache per session (setting `sunbeam.transcript.cacheItems`, default 500 items) as
 * JSON files in the workspace `storageUri`, written debounced. Shown when the agent cannot replay history
 * (phase 8). Version 1 files (items only) are still read.
 */
export class TranscriptCache {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly latest = new Map<string, () => CachedHistory>();
  /**
   * The tail of each session's write chain: writes run one at a time (they share the `.tmp` file), and `remove`
   * and `flush` wait for all of them, so a forgotten session's file is not written back.
   */
  private readonly writing = new Map<string, Promise<void>>();

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
    private readonly debounceMs = 1000,
  ) {}

  private file(sessionId: string): string {
    return path.join(this.dir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  }

  /** Writes the snapshot `snapshot()` returns at the end of the debounce window. */
  schedule(sessionId: string, snapshot: () => CachedHistory): void {
    this.latest.set(sessionId, snapshot);
    if (this.timers.has(sessionId)) return;
    const t = setTimeout(() => void this.track(sessionId), this.debounceMs);
    t.unref();
    this.timers.set(sessionId, t);
  }

  /**
   * Writes the snapshot now instead of at the end of the debounce window (after a write already running), and
   * drops the scheduled one: used when a request is answered, so a crash right after keeps the outcome (#317).
   */
  writeNow(sessionId: string, snapshot: () => CachedHistory): Promise<void> {
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.latest.set(sessionId, snapshot);
    return this.track(sessionId);
  }

  /** Drops a scheduled write (e.g. a replay that failed half-way must not overwrite the cache). */
  cancel(sessionId: string): void {
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.timers.delete(sessionId);
    this.latest.delete(sessionId);
  }

  private track(sessionId: string): Promise<void> {
    // A new schedule starts a new debounce window while this write waits for the previous one.
    this.timers.delete(sessionId);
    const previous = this.writing.get(sessionId) ?? Promise.resolve();
    const done = previous
      .then(() => this.write(sessionId))
      .finally(() => {
        if (this.writing.get(sessionId) === done) this.writing.delete(sessionId);
      });
    this.writing.set(sessionId, done);
    return done;
  }

  private async write(sessionId: string): Promise<void> {
    const snapshot = this.latest.get(sessionId);
    this.latest.delete(sessionId);
    if (!snapshot) return;
    try {
      const data: CacheFile = {
        version: 2,
        sessionId,
        savedAt: new Date().toISOString(),
        ...snapshot(),
      };
      await fs.mkdir(this.dir, { recursive: true });
      const target = this.file(sessionId);
      await fs.writeFile(`${target}.tmp`, JSON.stringify(data), 'utf8');
      await fs.rename(`${target}.tmp`, target);
    } catch (err) {
      this.logger.warn(
        `Could not write transcript cache for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** The cached history, or undefined when there is none or the file is unreadable. */
  async load(sessionId: string): Promise<(CachedHistory & { savedAt: string }) | undefined> {
    try {
      const data = JSON.parse(await fs.readFile(this.file(sessionId), 'utf8')) as Record<
        string,
        unknown
      > | null;
      if (!data || (data['version'] !== 1 && data['version'] !== 2)) return undefined;
      if (typeof data['savedAt'] !== 'string' || !Array.isArray(data['items'])) return undefined;
      return {
        savedAt: data['savedAt'],
        items: arrayOr<TranscriptItem>(data['items']).filter(
          (t) => typeof t === 'object' && typeof (t as { kind?: unknown }).kind === 'string',
        ),
        toolCalls: arrayOr<ToolCall>(data['toolCalls']).filter(
          (t) => typeof (t as { toolCallId?: unknown } | null)?.toolCallId === 'string',
        ),
        plans: arrayOr<Plan>(data['plans']).filter(
          (p) => typeof (p as { planId?: unknown } | null)?.planId === 'string',
        ),
        interactions: arrayOr<Interaction>(data['interactions'])
          .filter((i) => typeof (i as { key?: unknown } | null)?.key === 'string')
          .map(({ answers, ...i }) => {
            const valid = answers === undefined ? undefined : elicitationAnswers(answers);
            return valid ? { ...i, answers: valid } : i;
          }),
        terminals: arrayOr<unknown>(data['terminals'])
          .map(cachedTerminal)
          .filter((t) => t !== undefined),
      };
    } catch {
      return undefined;
    }
  }

  async remove(sessionId: string): Promise<void> {
    this.cancel(sessionId);
    await this.writing.get(sessionId);
    await fs.rm(this.file(sessionId), { force: true });
  }

  /** Writes every pending cache file now and waits for writes already running. */
  async flush(): Promise<void> {
    const ids = [...this.timers.keys()];
    for (const id of ids) clearTimeout(this.timers.get(id));
    for (const id of ids) void this.track(id);
    await Promise.all(this.writing.values());
  }
}
