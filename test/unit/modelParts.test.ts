/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfigOptions } from '../../src/model/adapters/common';
import {
  currentLabel,
  getConfig,
  getOtherConfig,
  LEGACY_MODE_OPTION_ID,
  modelLabel,
} from '../../src/model/config';
import { ModifiedFilesTracker } from '../../src/model/ModifiedFilesTracker';
import {
  cacheSnapshot,
  RECORDS_KEY,
  RecordPersistence,
  TranscriptCache,
} from '../../src/model/persistence';
import {
  emptySessionData,
  type ModifiedFile,
  type SessionNode,
  type SessionRecord,
  type ToolCall,
} from '../../src/model/types';
import { MemoryLogger } from '../support/fakes';

function node(extra: Partial<SessionNode> = {}): SessionNode {
  return {
    ...emptySessionData('s'),
    kind: 'subagent',
    parentId: 'p',
    canCancel: false,
    isWorktree: false,
    ...extra,
  } as SessionNode;
}

suite('config accessors', () => {
  const logger = new MemoryLogger();
  const options = normalizeConfigOptions(
    [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'opus',
        options: [
          { group: 'anthropic', name: 'Anthropic', options: [{ value: 'opus', name: 'Opus 5.5' }] },
          { group: 'other', name: 'Other', options: [{ value: 'x', name: 'X' }] },
        ],
      },
      {
        id: 'thinking',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'high', name: 'High' }],
      },
      { id: 'fast', name: 'Fast mode', category: 'speed', type: 'boolean', currentValue: true },
      { id: 'sandbox', name: 'Sandbox', category: 'other', type: 'boolean', currentValue: false },
      {
        id: 'collab',
        name: 'Collaboration',
        category: 'collaboration_mode',
        type: 'select',
        currentValue: 'pair',
        options: [{ value: 'pair', name: 'Pair' }],
      },
      { id: 'mystery', name: 'Mystery', type: 'select', currentValue: 'gone', options: [] },
    ],
    logger,
  );

  test('labels: grouped selects, booleans, missing values', () => {
    const n = node({ configOptions: options });
    assert.equal(getConfig(n, 'model')?.currentLabel, 'Opus 5.5 (Anthropic)');
    assert.equal(modelLabel(n), 'Opus 5.5 (Anthropic)');
    assert.equal(getConfig(n, 'thought_level')?.currentLabel, 'High');
    assert.equal(getConfig(n, 'speed')?.currentLabel, 'On');
    assert.equal(getConfig(n, 'model_config'), undefined, 'not exposed → no row');
    assert.equal(
      currentLabel(options[5]!),
      'gone',
      'value without a matching choice shows the raw value',
    );
  });

  test('"other" lists other-category, unknown-category and uncategorized options (#10)', () => {
    const other = getOtherConfig(node({ configOptions: options }));
    assert.deepEqual(
      other.map((o) => [o.option.id, o.currentLabel, o.option.rawCategory]),
      [
        ['sandbox', 'Off', undefined],
        ['collab', 'Pair', 'collaboration_mode'],
        ['mystery', 'gone', undefined],
      ],
    );
  });

  test('legacy modes populate "Mode" only when there is no mode config option', () => {
    const modes = {
      current: 'plan',
      available: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan mode' },
      ],
    };
    const legacy = getConfig(node({ modes }), 'mode');
    assert.equal(legacy?.legacyMode, true);
    assert.equal(legacy.option.id, LEGACY_MODE_OPTION_ID);
    assert.equal(legacy.currentLabel, 'Plan mode');
    const modeOption = normalizeConfigOptions(
      [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'auto',
          options: [{ value: 'auto', name: 'Auto' }],
        },
      ],
      logger,
    );
    const both = getConfig(node({ modes, configOptions: modeOption }), 'mode');
    assert.equal(both?.legacyMode, false);
    assert.equal(both.currentLabel, 'Auto');
  });
});

suite('ModifiedFilesTracker', () => {
  const tc = (extra: Partial<ToolCall>): ToolCall => ({
    toolCallId: 't1',
    content: [],
    locations: [],
    ...extra,
  });
  const make = () => {
    const files = new Map<string, ModifiedFile>();
    return { files, tracker: new ModifiedFilesTracker(files, () => '/repo') };
  };

  test('v1 diff content: added vs modified, last old/new text, no double counting', () => {
    const { files, tracker } = make();
    const newFile = { type: 'diff', path: '/repo/new.ts', newText: 'x' };
    const edit = { type: 'diff', path: '/repo/a.ts', oldText: 'a', newText: 'b' };
    assert.equal(tracker.onToolCall(tc({ content: [newFile, edit] })), true);
    assert.equal(
      tracker.onToolCall(tc({ content: [newFile, edit], status: 'completed' })),
      false,
      'same evidence again',
    );
    assert.equal(files.get('/repo/new.ts')?.kind, 'added');
    assert.deepEqual(files.get('/repo/a.ts'), {
      path: '/repo/a.ts',
      editCount: 1,
      firstToolCallId: 't1',
      lastToolCallId: 't1',
      kind: 'modified',
      sources: ['diff'],
      lastOldText: 'a',
      lastNewText: 'b',
    });
    tracker.onToolCall(
      tc({
        toolCallId: 't2',
        content: [{ type: 'diff', path: '/repo/new.ts', oldText: 'x', newText: 'y' }],
      }),
    );
    assert.equal(files.get('/repo/new.ts')?.kind, 'added', 'added then modified stays added');
    assert.equal(files.get('/repo/new.ts')?.editCount, 2);
    assert.equal(files.get('/repo/new.ts')?.lastToolCallId, 't2');
  });

  test('v2 diff content: operations per path and the git patch (#11)', () => {
    const { files, tracker } = make();
    tracker.onToolCall(
      tc({
        content: [
          {
            type: 'diff',
            changes: [
              { operation: 'modify', path: '/repo/a.ts' },
              { operation: 'add', path: '/repo/b.ts' },
              { operation: 'delete', path: '/repo/c.ts' },
              { operation: 'move', oldPath: '/repo/old.ts', path: '/repo/moved.ts' },
            ],
            patch: { format: 'git_patch', text: 'diff --git …' },
          },
        ],
      }),
    );
    assert.deepEqual(
      [...files.values()].map((f) => [f.path, f.kind]),
      [
        ['/repo/a.ts', 'modified'],
        ['/repo/b.ts', 'added'],
        ['/repo/c.ts', 'deleted'],
        ['/repo/moved.ts', 'added'],
        ['/repo/old.ts', 'deleted'],
      ],
    );
    assert.equal(files.get('/repo/a.ts')?.lastPatch, 'diff --git …');
  });

  test('locations count only for completed edit/delete/move tool calls; relative paths resolve against cwd', () => {
    const { files, tracker } = make();
    tracker.onToolCall(
      tc({ kind: 'edit', status: 'in_progress', locations: [{ path: 'src/x.ts' }] }),
    );
    tracker.onToolCall(
      tc({
        toolCallId: 'r',
        kind: 'read',
        status: 'completed',
        locations: [{ path: '/repo/read.ts' }],
      }),
    );
    assert.equal(files.size, 0);
    tracker.onToolCall(
      tc({ kind: 'edit', status: 'completed', locations: [{ path: 'src/x.ts' }] }),
    );
    tracker.onToolCall(
      tc({
        toolCallId: 'd',
        kind: 'delete',
        status: 'completed',
        locations: [{ path: '/repo/gone.ts' }],
      }),
    );
    assert.equal(files.get('/repo/src/x.ts')?.kind, 'modified');
    assert.deepEqual(files.get('/repo/src/x.ts')?.sources, ['location']);
    assert.equal(files.get('/repo/gone.ts')?.kind, 'deleted');
  });

  test('diff evidence keeps its kind over location evidence; fs writes count per write', () => {
    const { files, tracker } = make();
    tracker.onToolCall(
      tc({
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/repo/n.ts', newText: 'x' }],
        locations: [{ path: '/repo/n.ts' }],
      }),
    );
    assert.equal(files.get('/repo/n.ts')?.kind, 'added');
    assert.deepEqual(files.get('/repo/n.ts')?.sources, ['diff', 'location']);
    assert.equal(
      files.get('/repo/n.ts')?.editCount,
      1,
      'diff + location of one tool call = one edit',
    );
    tracker.onFsWrite('/repo/w.txt', 1);
    tracker.onFsWrite('/repo/w.txt', 2);
    assert.equal(files.get('/repo/w.txt')?.editCount, 2);
    assert.deepEqual(files.get('/repo/w.txt')?.sources, ['fs_write']);
  });
});

suite('persistence', () => {
  const rec = (id: string): SessionRecord => ({
    id,
    harnessId: 'h',
    cwd: '/r',
    additionalDirectories: [],
    archived: false,
    createdAt: 't',
    lastSeenAt: 't',
  });

  test('records: load, upsert, remove, debounced write', async () => {
    const data = new Map<string, unknown>([[RECORDS_KEY, [rec('a')]]]);
    let writes = 0;
    const kv = {
      get: (k: string) => data.get(k),
      update: (k: string, v: unknown) => {
        writes++;
        data.set(k, v);
        return Promise.resolve();
      },
    };
    const p = new RecordPersistence(kv, 10);
    assert.deepEqual(
      p.load().map((r) => r.id),
      ['a'],
    );
    p.upsert({ ...rec('b'), group: 'A' });
    p.upsert({ ...rec('b'), group: 'A', archived: true });
    p.remove('a');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(writes, 1, 'coalesced');
    assert.deepEqual(data.get(RECORDS_KEY), [{ ...rec('b'), group: 'A', archived: true }]);
  });

  test('records stored before #102 with `pinned: true` still load and survive a write', async () => {
    const legacy = { ...rec('a'), pinned: true };
    const data = new Map<string, unknown>([[RECORDS_KEY, [legacy]]]);
    const kv = {
      get: (k: string) => data.get(k),
      update: (k: string, v: unknown) => {
        data.set(k, v);
        return Promise.resolve();
      },
    };
    const p = new RecordPersistence(kv, 10);
    assert.deepEqual(
      p.load(),
      [legacy],
      'loaded as stored; the old field is ignored, not rejected',
    );
    p.upsert(rec('b'));
    await p.flush();
    assert.deepEqual(
      (data.get(RECORDS_KEY) as SessionRecord[]).map((r) => r.id),
      ['a', 'b'],
      'the old record is kept when the records are written again',
    );
  });

  test('transcript cache keeps the last N items per session', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-tc-'));
    const cache = new TranscriptCache(dir, new MemoryLogger(), 10);
    const node = emptySessionData('s/1');
    node.transcript = Array.from({ length: 5 }, (_, i) => ({
      kind: 'message' as const,
      role: 'agent' as const,
      text: `m${i}`,
    }));
    cache.schedule('s/1', () => cacheSnapshot(node, 3));
    await cache.flush();
    const loaded = await cache.load('s/1');
    assert.deepEqual(
      loaded?.items.map((i) => (i.kind === 'message' ? i.text : '')),
      ['m2', 'm3', 'm4'],
    );
    await cache.remove('s/1');
    assert.equal(await cache.load('s/1'), undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('transcript cache writes one at a time per session; remove waits for all of them', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-tc-'));
    const logger = new MemoryLogger();
    const cache = new TranscriptCache(dir, logger, 10);
    const node = emptySessionData('s');
    const file = path.join(dir, 's.json');
    /** Schedules a write; resolves once it has started (taken its snapshot), with its flush still running. */
    const started = async (snapshot = () => cacheSnapshot(node, 3)) => {
      let taken!: () => void;
      const was = new Promise<void>((r) => (taken = r));
      cache.schedule('s', () => {
        taken();
        return snapshot();
      });
      const flushed = cache.flush();
      await was;
      return { flushed };
    };
    const { flushed: first } = await started();
    let firstDone: boolean | undefined;
    cache.schedule('s', () => {
      // Runs when the second write starts: the first one has finished (renamed into place).
      firstDone = fsSync.existsSync(file) && !fsSync.existsSync(`${file}.tmp`);
      return cacheSnapshot(node, 3);
    });
    await Promise.all([first, cache.flush()]);
    assert.equal(firstDone, true, 'the second write waited for the first');

    // Two writes in flight, then remove: neither may put the file back.
    cache.schedule('s', () => cacheSnapshot(node, 3));
    const { flushed: third } = await started();
    cache.schedule('s', () => cacheSnapshot(node, 3));
    const fourth = cache.flush();
    await cache.remove('s');
    await Promise.all([third, fourth]);
    assert.equal(fsSync.existsSync(file), false, 'no write recreated the file after remove');
    assert.deepEqual(logger.lines, []);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('transcript cache flush waits for a write its debounce timer already started (#35)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-tc-'));
    const logger = new MemoryLogger();
    const cache = new TranscriptCache(dir, logger, 1);
    const node = emptySessionData('s');
    let taken!: () => void;
    const started = new Promise<void>((r) => (taken = r));
    cache.schedule('s', () => {
      taken();
      return cacheSnapshot(node, 3);
    });
    // The timer, not flush, starts this write; it is still on its way to disk when flush is called.
    await started;
    await cache.flush();
    // A window reload reads the cache right after flush (phase 8 "replay vs cache" saw no file here).
    assert.ok(await cache.load('s'), 'the in-flight write finished before flush returned');
    assert.deepEqual(logger.lines, []);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
