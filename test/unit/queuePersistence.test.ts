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
  restoreNotices,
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
  test('saved oldest first: handed and restored drafts, prompt being sent, queue; no image data, title or turn', () => {
    const turn = { start: () => undefined, end: () => undefined };
    const node = session({
      handedDraft: { id: 'h', text: 'handed', attachments: [] },
      restoredDraft: { id: 'r', text: 'draft', attachments: [], droppedImages: ['old.png'] },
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
      { text: 'handed', attachments: [] },
      { text: 'draft', attachments: [], droppedImages: ['old.png'] },
      { text: 'sending', attachments: [], droppedImages: ['a.png'], maybeSent: true },
      {
        text: 'queued',
        attachments: [{ uri: 'file:///w/a.ts', name: 'a.ts:1-2', text: 'code' }],
        droppedImages: ['b.png', 'c.png'],
      },
    ]);
  });

  test('notices name the left-out images (and count the rest) and say when a prompt may have been sent', () => {
    assert.equal(
      imagesNotSavedNotice(['a.png']),
      'a.png was not kept when the window closed: attach it again.',
    );
    assert.equal(
      imagesNotSavedNotice(['a.png', 'b.png']),
      'a.png and b.png were not kept when the window closed: attach them again.',
    );
    assert.equal(
      imagesNotSavedNotice(['a.png', 'b.png', 'c.png', 'd.png', 'e.png']),
      'a.png, b.png, c.png and 2 more were not kept when the window closed: attach them again.',
    );
    assert.deepEqual(
      restoreNotices({ text: 'x', attachments: [], droppedImages: ['a.png'], maybeSent: true }),
      [MAYBE_SENT_NOTICE, imagesNotSavedNotice(['a.png'])],
    );
    assert.deepEqual(restoreNotices({ text: 'x', attachments: [] }), []);
  });

  test('a failed write is logged without the prompts and does not break later writes', async () => {
    const warnings: string[] = [];
    let fail = true;
    const kv = new Map<string, unknown>();
    const queues = new QueuePersistence(
      {
        get: (k) => kv.get(k),
        update: (k, v) => {
          if (fail) return Promise.reject(new Error('disk full'));
          kv.set(k, v);
          return Promise.resolve();
        },
      },
      {
        info: () => undefined,
        debug: () => undefined,
        error: () => undefined,
        warn: (m) => warnings.push(m),
      },
    );
    queues.save(session({ queuedPrompts: [{ id: 'q', text: 'secret', attachments: [] }] }));
    await queues.flush();
    assert.deepEqual(warnings, ['Could not save queued prompts: disk full']);
    fail = false;
    queues.save(session({ queuedPrompts: [{ id: 'q', text: 'later', attachments: [] }] }));
    await queues.flush();
    assert.deepEqual(kv.get(QUEUED_PROMPTS_KEY), { s: [{ text: 'later', attachments: [] }] });
  });

  test('stored data is untrusted: malformed entries and fields are dropped', () => {
    const parsed = parseSavedQueues({
      good: [
        {
          text: 'keep',
          attachments: [{ uri: 'file:///x', name: 'x' }, { uri: 1 }, 'junk'],
          droppedImages: ['n.png', 2],
          maybeSent: 'yes',
        },
        { text: '', attachments: [], droppedImages: ['only.png'], maybeSent: true },
        { text: 5 },
        { text: '   ', attachments: [] },
        null,
      ],
      notArray: { text: 'x' },
      empty: [],
    });
    assert.deepEqual([...parsed.keys()], ['good']);
    assert.deepEqual(parsed.get('good'), [
      { text: 'keep', attachments: [{ uri: 'file:///x', name: 'x' }], droppedImages: ['n.png'] },
      { text: '', attachments: [], droppedImages: ['only.png'], maybeSent: true },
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
