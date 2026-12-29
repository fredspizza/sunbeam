/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { chatItemIdOf, chatItems } from '../../src/chat/chatPresentation';
import { clearedFrom } from '../../src/model/commands';
import { type InternalEvent } from '../../src/model/events';
import { RecordPersistence, RECORDS_KEY } from '../../src/model/persistence';
import { SessionStore } from '../../src/model/SessionStore';
import {
  findTarget,
  matchesAll,
  queryWords,
  searchNode,
  searchSessions,
  snippet,
  targetOf,
} from '../../src/model/transcriptSearch';
import { type SessionRecord, type TranscriptItem } from '../../src/model/types';
import { recentCwds } from '../../src/views/newSessionPresentation';
import {
  escapeIcons,
  nodePath,
  searchEmptyItem,
  searchPickItems,
} from '../../src/views/sessionSearch';
import { MemoryLogger } from '../support/fakes';

const logger = new MemoryLogger();

function record(id: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    harnessId: 'codex',
    cwd: `/work/${id}`,
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

const msg = (role: 'user' | 'agent' | 'thought', text: string, messageId?: string) =>
  ({
    type: 'MessageUpsert',
    role,
    messageId: messageId ?? `${role}-${text}`,
    text,
  }) as InternalEvent;

const titleOf = (store: SessionStore) => (id: string) => {
  const n = store.get(id);
  if (!n) return id;
  return n.kind === 'session' ? (n.record.titleOverride ?? id) : (n.title ?? id);
};

function newStore(): SessionStore {
  return new SessionStore({ logger, debounceMs: 1 });
}

suite('Session search (#77): matching', () => {
  test('query words: trimmed, lower-cased, at least two characters', () => {
    assert.deepEqual(queryWords('  Auth   Login '), ['auth', 'login']);
    assert.deepEqual(queryWords('a'), []);
    assert.deepEqual(queryWords('  '), []);
    assert.deepEqual(queryWords('ab'), ['ab']);
  });

  test('every word must occur, in any order, case-insensitive', () => {
    assert.equal(matchesAll('Fixed the LOGIN flow in auth.ts', ['auth', 'login']), true);
    assert.equal(matchesAll('Fixed the login flow', ['auth', 'login']), false);
    assert.equal(matchesAll('anything', []), false);
  });

  test('snippet: one line around the first match, cut with ellipses', () => {
    assert.equal(snippet('short\ntext  here', ['text']), 'short text here');
    const long = `${'x'.repeat(100)} needle ${'y'.repeat(200)}`;
    const s = snippet(long, ['needle']);
    assert.ok(s.startsWith('…') && s.endsWith('…'), s);
    assert.ok(s.includes('needle'));
    assert.ok(s.length <= 122, `length ${s.length}`);
    assert.ok(!snippet(`needle ${'y'.repeat(200)}`, ['needle']).startsWith('…'));
  });

  test('clearedFrom: index of the last /clear prompt, else 0', () => {
    const items: TranscriptItem[] = [
      { kind: 'message', role: 'user', text: 'a' },
      { kind: 'message', role: 'user', text: '/clear' },
      { kind: 'message', role: 'agent', text: '/clear' },
      { kind: 'message', role: 'user', text: 'b' },
    ];
    assert.equal(clearedFrom(items), 1);
    assert.equal(clearedFrom(items.slice(2)), 0);
  });
});

suite('Session search (#77): sessions', () => {
  test('finds every kind of text, newest first; skips what is before /clear', () => {
    const store = newStore();
    store.addSession(record('s1'), { connected: true, protocolVersion: 1 });
    store.apply('s1', [
      msg('user', 'auth before clear'),
      msg('user', '/clear'),
      msg('user', 'Please fix the auth bug'),
      msg('thought', 'The auth code lives in login.ts'),
      {
        type: 'ToolCallUpsert',
        toolCallId: 't1',
        patch: { title: 'Edit file', locations: [{ path: '/work/s1/src/auth/login.ts' }] },
        replace: true,
      },
      msg('agent', 'I changed the AUTH check.'),
      { type: 'Notice', severity: 'info', title: 'Auth refreshed', description: 'token' },
      { type: 'SessionMessage', messageId: 'm1', text: 'sub says auth' } as InternalEvent,
      { type: 'Compaction', compactionId: 'c1', status: 'completed' },
      { type: 'CompactionSummaryChunk', compactionId: 'c1', text: 'summary about auth' },
    ]);
    const hits = searchNode(store.get('s1')!, queryWords('auth'));
    assert.deepEqual(
      hits.map((h) => h.kind),
      ['compaction', 'sessionMessage', 'notice', 'agent', 'tool', 'thought', 'user'],
    );
    assert.ok(hits.every((h) => !h.snippet.includes('before clear')));
    assert.equal(
      hits.find((h) => h.kind === 'tool')?.snippet,
      'Edit file /work/s1/src/auth/login.ts',
    );
  });

  test('titles, archived and cached sessions, subagents; latest activity first; limit', () => {
    const store = newStore();
    store.addSession(record('old', { titleOverride: 'Auth refactor', archived: true }), {
      connected: false,
    });
    store.hydrate('old', {
      items: [{ kind: 'message', role: 'agent', text: 'cached auth reply' }],
      toolCalls: [],
      plans: [],
      interactions: [],
    });
    store.addSession(record('new', { lastSeenAt: '2026-06-01T00:00:00.000Z' }), {
      connected: true,
      protocolVersion: 1,
    });
    store.apply('new', [
      msg('user', 'auth please'),
      { type: 'SubagentUpsert', childId: 'child', patch: { title: 'Explorer' } },
    ]);
    store.apply('child', [msg('agent', 'found the auth module')]);

    const hits = searchSessions(store, 'auth', { titleOf: titleOf(store) });
    assert.deepEqual(
      hits.map((h) => `${h.nodeId}:${h.kind}`),
      ['new:user', 'child:agent', 'old:title', 'old:agent'],
    );
    assert.equal(hits[2]?.item, undefined);
    assert.equal(searchSessions(store, 'auth', { titleOf: titleOf(store), limit: 2 }).length, 2);
    assert.deepEqual(searchSessions(store, 'a', { titleOf: titleOf(store) }), []);
    assert.deepEqual(searchSessions(store, 'nothing here', { titleOf: titleOf(store) }), []);

    const items = searchPickItems(
      { store, titleOf: titleOf(store), harnessName: () => 'Codex' },
      hits,
    );
    assert.deepEqual(items[1], {
      label: '$(hubot)',
      description: 'found the auth module',
      detail: 'new › Explorer · reply · Codex',
      value: '1',
    });
    assert.equal(items[2]!.description, 'Auth refactor');
    assert.equal(items[2]!.detail, 'Auth refactor · title · Codex · archived');
    // #110: VS Code re-sorts rows by label matches only; icon-only labels never match, so this order is shown.
    assert.deepEqual(
      items.map((i) => i.value),
      ['0', '1', '2', '3'],
    );
    for (const item of items) assert.match(item.label, /^\$\([a-z-]+\)$/, item.label);
    assert.equal(nodePath(store, 'child', titleOf(store)), 'new › Explorer');
  });

  test('empty QuickPick row: too short or no match', () => {
    assert.match(searchEmptyItem('a', 2).label, /at least 2 characters/);
    assert.equal(searchEmptyItem(' xyz ', 2).label, 'No session or chat matches "xyz"');
  });
});

suite('Session search (#77): chat item of a hit', () => {
  const ctx = (store: SessionStore) => ({ store, harnessDisplayName: () => 'Codex' });

  test('the same object, or the equal entry after a replay', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [msg('user', 'hello auth', 'u1'), msg('agent', 'reply', 'a1')]);
    const node = store.get('s')!;
    const target = targetOf(node.transcript, searchNode(node, ['auth'])[0]!.item!);
    const id = chatItemIdOf(node, target);
    assert.ok(id);
    assert.equal(chatItems(ctx(store), node).find((i) => i.id === id)?.kind, 'user');

    // A replay rebuilds the transcript with new objects: found by messageId (or role and text).
    node.transcript = node.transcript.map((t) => ({ ...t }));
    const again = chatItemIdOf(node, target);
    assert.ok(again);
    assert.notEqual(again, id);
    const item = chatItems(ctx(store), node).find((i) => i.id === again);
    assert.equal(item?.kind === 'user' ? item.text : undefined, 'hello auth');

    // Not shown (yet): undefined.
    node.transcript = [];
    assert.equal(chatItemIdOf(node, target), undefined);
  });

  test('a tool call is found by its toolCallId', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 't1',
        patch: { title: 'Read auth.ts', locations: [] },
        replace: true,
      },
    ]);
    const node = store.get('s')!;
    const target = targetOf(node.transcript, searchNode(node, ['auth'])[0]!.item!);
    node.transcript = node.transcript.map((t) => ({ ...t }));
    const id = chatItemIdOf(node, target);
    assert.equal(chatItems(ctx(store), node).find((i) => i.id === id)?.kind, 'tool');
  });
});

suite('Session search (#77): finding the picked entry again after a replay', () => {
  /** A replay: new objects, with the message IDs `ids` gives (undefined drops them). */
  const replay = (items: TranscriptItem[], ids: (t: TranscriptItem) => string | undefined) =>
    items.map((t) => (t.kind === 'message' ? { ...t, messageId: ids(t) } : { ...t }));
  const yes = (n: number): TranscriptItem => ({
    kind: 'message',
    role: 'user',
    text: 'yes',
    messageId: `u${n}`,
  });
  const reply = (n: number): TranscriptItem => ({
    kind: 'message',
    role: 'agent',
    text: `reply ${n}`,
  });

  test('a repeated prompt: the same copy, counted from the end', () => {
    const transcript = [yes(1), reply(1), yes(2), reply(2), yes(3), reply(3)];
    const target = targetOf(transcript, transcript[2]!); // the second "yes"
    assert.equal(target.fromEnd, 1);
    // Without IDs, and with new IDs on replay: the second "yes" again, not the latest.
    for (const ids of [() => undefined, (t: TranscriptItem) => `new-${JSON.stringify(t)}`]) {
      const replayed = replay(transcript, ids);
      assert.equal(findTarget(replayed, target), replayed[2]);
    }
    // The same IDs: found by ID.
    const sameIds = replay(transcript, (t) => (t.kind === 'message' ? t.messageId : undefined));
    assert.equal(findTarget(sameIds, target), sameIds[2]);
  });

  test('the cache held only the last items: counting from the end still finds it', () => {
    const full = [yes(1), reply(1), yes(2), reply(2), yes(3), reply(3)];
    const cached = full.slice(2); // the cache kept the last four items
    const target = targetOf(cached, cached[0]!); // the first "yes" the cache has: the second overall
    const replayed = replay(full, () => undefined);
    assert.equal(findTarget(replayed, target), replayed[2]);
  });

  test('a repeated notice; fewer copies than counted fall back to the earliest; none: undefined', () => {
    const notice = (): TranscriptItem => ({
      kind: 'notice',
      severity: 'info',
      title: 'Rate limited',
    });
    const transcript = [notice(), reply(1), notice(), reply(2), notice()];
    const target = targetOf(transcript, transcript[0]!);
    assert.equal(target.fromEnd, 2);
    const replayed = replay(transcript, () => undefined);
    assert.equal(findTarget(replayed, target), replayed[0]);
    const shorter = replay(transcript.slice(2), () => undefined);
    assert.equal(findTarget(shorter, target), shorter[0]);
    assert.equal(findTarget([reply(1)], target), undefined);
  });

  test('only the visible part counts: entries before the last /clear are ignored', () => {
    const clear: TranscriptItem = { kind: 'message', role: 'user', text: '/clear' };
    const transcript = [yes(1), clear, yes(2), reply(2)];
    const target = targetOf(transcript, transcript[2]!);
    assert.equal(target.fromEnd, 0);
    const replayed = replay(transcript, () => undefined);
    assert.equal(findTarget(replayed, target), replayed[2]);
  });
});

suite('Session search (#77): stored records without lastSeenAt', () => {
  test('load with createdAt (or empty) as their time; search and recent folders sort them', () => {
    const { lastSeenAt: _a, ...noTime } = record('old', { titleOverride: 'auth old' });
    const {
      lastSeenAt: _b,
      createdAt: _c,
      ...noTimes
    } = record('bare', { titleOverride: 'auth bare' });
    const persistence = new RecordPersistence({
      get: (k) =>
        k === RECORDS_KEY
          ? [
              noTime,
              noTimes,
              record('new', { titleOverride: 'auth new', lastSeenAt: '2026-06-01T00:00:00.000Z' }),
            ]
          : undefined,
      update: () => Promise.resolve(),
    });
    const records = persistence.load();
    assert.equal(records.find((r) => r.id === 'old')?.lastSeenAt, '2026-01-01T00:00:00.000Z');
    assert.equal(records.find((r) => r.id === 'bare')?.lastSeenAt, '');

    const store = newStore();
    for (const r of records) store.addSession(r, { connected: false });
    assert.deepEqual(
      searchSessions(store, 'auth', { titleOf: titleOf(store) }).map((h) => h.nodeId),
      ['new', 'old', 'bare'],
    );
    assert.deepEqual(recentCwds(records), ['/work/new', '/work/old', '/work/bare']);
  });
});

suite('Session search (#77): icon syntax in rows', () => {
  /** VS Code's label renderer (1.106 and 1.150): `$(name)` → an icon, `\$(name)` → the text `$(name)`. */
  const rendered = (label: string) =>
    label.replace(
      /(\\)?\$\(([A-Za-z0-9-]+(?:~[A-Za-z]+)?)\)/g,
      (_m, escaped: string | undefined, name: string) =>
        escaped ? `$(${name})` : `<icon:${name}>`,
    );

  test('escapeIcons: only icon-shaped $(…) is escaped', () => {
    assert.equal(escapeIcons('echo $(date) now'), 'echo \\$(date) now');
    assert.equal(escapeIcons('$(sync~spin) and $(a-b)'), '\\$(sync~spin) and \\$(a-b)');
    assert.equal(escapeIcons('$(npm bin) $() $ (x) plain'), '$(npm bin) $() $ (x) plain');
    assert.equal(rendered(escapeIcons('echo $(date)')), 'echo $(date)');
    assert.equal(rendered(escapeIcons('an escaped \\$(x)')), 'an escaped \\$(x)');
  });

  test('rows show transcript text, titles and harness names as text; only the kind icon is an icon', () => {
    const store = newStore();
    store.addSession(record('s', { titleOverride: 'Fix $(home) paths' }), {
      connected: true,
      protocolVersion: 1,
    });
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 't1',
        patch: { title: 'Run echo $(date) for auth', locations: [] },
        replace: true,
      },
    ]);
    const hits = searchSessions(store, 'auth', { titleOf: titleOf(store) });
    const [row] = searchPickItems(
      { store, titleOf: titleOf(store), harnessName: () => 'Mock $(beaker)' },
      hits,
    );
    assert.equal(rendered(row!.label), '<icon:tools>');
    assert.equal(rendered(row!.description!), 'Run echo $(date) for auth');
    assert.equal(rendered(row!.detail!), 'Fix $(home) paths · tool call · Mock $(beaker)');
    assert.equal(
      rendered(searchEmptyItem('$(x) nothing', 2).label),
      'No session or chat matches "$(x) nothing"',
    );
  });
});
