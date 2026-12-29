/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  imagesNotSavedNotice,
  MAYBE_SENT_NOTICE,
  parseSavedQueues,
  QUEUED_PROMPTS_KEY,
  QueuePersistence,
  savedPrompts,
} from '../../src/model/queuePersistence';
import { emptySessionData, type SessionLive } from '../../src/model/types';

function session(extra: Partial<SessionLive> = {}): SessionLive {
  return {
    ...emptySessionData('s'),
    kind: 'session',
    record: {
      id: 's',
      harnessId: 'h',
      cwd: '/w',
      additionalDirectories: [],
      archived: false,
      createdAt: '2026-12-29T00:00:00Z',
      lastSeenAt: '2026-12-29T00:00:00Z',
    },
    connected: true,
    promptInFlight: false,
    queuedPrompts: [],
    ...extra,
  };
}

const image = (name: string) => ({
  uri: '',
  name,
  image: { data: 'aGk=', mimeType: 'image/png' },
});

suite('Queued prompts saved across reloads (#316)', () => {
  test('saved oldest first: restored draft, prompt being sent, queue; no images, title or turn', () => {
    const turn = { start: () => undefined, end: () => undefined };
    const node = session({
      restoredDraft: { id: 'r', text: 'draft', attachments: [], notices: ['older note'] },
      sendingPrompt: { id: 'q1', text: 'sending', attachments: [image('a.png')] },
      queuedPrompts: [
        {
          id: 'q2',
          text: 'queued',
          title: 'Generated',
          turn,
          attachments: [
            { uri: 'file:///w/a.ts', name: 'a.ts:1-2', text: 'code' },
            image('b.png'),
            image('c.png'),
          ],
        },
      ],
    });
    assert.deepEqual(savedPrompts(node), [
      { text: 'draft', attachments: [], notices: ['older note'] },
      {
        text: 'sending',
        attachments: [],
        notices: [imagesNotSavedNotice(['a.png']), MAYBE_SENT_NOTICE],
      },
      {
        text: 'queued',
        attachments: [{ uri: 'file:///w/a.ts', name: 'a.ts:1-2', text: 'code' }],
        notices: ['2 images were not kept when the window closed: attach them again.'],
      },
    ]);
  });

  test('stored data is untrusted: malformed entries and fields are dropped', () => {
    const parsed = parseSavedQueues({
      good: [
        {
          text: 'keep',
          attachments: [{ uri: 'file:///x', name: 'x' }, { uri: 1 }, 'junk'],
          notices: ['n', 2],
        },
        { text: 5 },
        { text: '   ', attachments: [] },
        null,
      ],
      notArray: { text: 'x' },
      empty: [],
    });
    assert.deepEqual([...parsed.keys()], ['good']);
    assert.deepEqual(parsed.get('good'), [
      { text: 'keep', attachments: [{ uri: 'file:///x', name: 'x' }], notices: ['n'] },
    ]);
    assert.equal(parseSavedQueues(undefined).size, 0);
    assert.equal(parseSavedQueues([1, 2]).size, 0);
  });

  test('writes at once, removes empty entries and prunes sessions without a record', async () => {
    const kv = new Map<string, unknown>([
      [QUEUED_PROMPTS_KEY, { old: [{ text: 'orphan', attachments: [] }] }],
    ]);
    const writes: unknown[] = [];
    const queues = new QueuePersistence({
      get: (k) => kv.get(k),
      update: (k, v) => {
        kv.set(k, v);
        writes.push(v);
        return Promise.resolve();
      },
    });
    queues.save(session());
    assert.equal(writes.length, 0, 'nothing saved, nothing to remove');
    queues.save(session({ queuedPrompts: [{ id: 'q', text: 'one', attachments: [] }] }));
    await queues.flush();
    assert.deepEqual(kv.get(QUEUED_PROMPTS_KEY), {
      old: [{ text: 'orphan', attachments: [] }],
      s: [{ text: 'one', attachments: [] }],
    });
    queues.prune((id) => id === 's');
    queues.save(session());
    await queues.flush();
    assert.deepEqual(kv.get(QUEUED_PROMPTS_KEY), {});
    queues.remove('s');
    await queues.flush();
    assert.equal(writes.length, 3, 'removing what is not saved writes nothing');
  });
});
