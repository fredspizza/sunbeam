/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { SessionStore } from '../../src/model/SessionStore';
import { type SessionRecord } from '../../src/model/types';
import { MemoryLogger } from '../support/fakes';

const record: SessionRecord = {
  id: 's',
  harnessId: 'mock',
  cwd: '/w',
  additionalDirectories: [],
  archived: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
};

/**
 * A chat in one line each: `> text` is a user prompt (`>id> text` with a message ID the agent keeps), `[id]` a run
 * card, anything else an agent message.
 */
class Chat {
  readonly logger = new MemoryLogger();
  readonly store: SessionStore;
  private readonly session;
  private ids = 0;

  constructor(lines: string[], maxTranscript?: number) {
    this.store = new SessionStore({ logger: this.logger, maxTranscript });
    this.session = this.store.addSession(record, { connected: true });
    this.add(lines);
  }

  add(lines: string[]): void {
    for (const line of lines) {
      if (line.startsWith('['))
        this.store.addDelegation('s', {
          runId: line.slice(1, -1),
          harness: 'Mock',
          promptName: 'Review',
          purpose: 'review',
          state: 'done',
        });
      else {
        const [, id, text] = /^>(?:(\w+)>)? (.*)$/.exec(line) ?? [];
        this.store.apply('s', [
          {
            type: 'MessageUpsert',
            role: text === undefined ? 'agent' : 'user',
            messageId: id ?? `m${this.ids++}`,
            text: text ?? line,
          },
        ]);
      }
    }
  }

  reload(replayed: string[]): string[] {
    this.store.beginReconnect('s', 'replay');
    this.add(replayed);
    this.store.endReplay('s', true);
    return this.lines();
  }

  lines(): string[] {
    return this.session.transcript.map((t) => {
      if (t.kind === 'delegation') return `[${t.runId}]`;
      return t.kind === 'message' ? `${t.role === 'user' ? '> ' : ''}${t.text}` : t.kind;
    });
  }
}

const withoutCards = (lines: string[]) => lines.filter((l) => !l.startsWith('['));

suite('Run cards across a history replay (#136)', () => {
  test('cards before, between and after prompts keep their place and order over two reloads', () => {
    const lines = ['[r0]', '> a', 'one', '[r1]', '[r2]', '> b', 'two', '> c', 'three', '[r3]'];
    const chat = new Chat(lines);
    assert.deepEqual(chat.reload(withoutCards(lines)), lines);
    assert.deepEqual(chat.reload(withoutCards(lines)), lines);
    assert.deepEqual(chat.logger.lines, []);
  });

  test('a card added mid-turn moves to the end of its turn', () => {
    const chat = new Chat(['> a', 'one', '[r1]', 'two', '> b']);
    assert.deepEqual(chat.reload(['> a', 'one', 'two', '> b']), [
      '> a',
      'one',
      'two',
      '[r1]',
      '> b',
    ]);
  });

  test('repeated prompt texts', () => {
    const lines = ['> go', 'one', '[r1]', '> go', 'two', '[r2]', '> go', 'three'];
    assert.deepEqual(new Chat(lines).reload(withoutCards(lines)), lines);
  });

  test('a prompt missing from the replay leaves its card between its neighbors', () => {
    assert.deepEqual(new Chat(['> a', '> local', '[r1]', '> b', '[r2]']).reload(['> a', '> b']), [
      '> a',
      '[r1]',
      '> b',
      '[r2]',
    ]);
    assert.deepEqual(new Chat(['> local', '[r1]', '> a']).reload(['> a']), ['[r1]', '> a']);
  });

  test('a prompt replayed with another text is matched by position', () => {
    assert.deepEqual(new Chat(['> a', '> b', '[r1]', '> c']).reload(['> a', '> B!', '> c']), [
      '> a',
      '> B!',
      '[r1]',
      '> c',
    ]);
  });

  test('the older history may be missing on either side', () => {
    const recent = ['> go', '[r1]', '> b', '[r2]'];
    assert.deepEqual(new Chat(recent).reload(['> old', '> go', '> b']), ['> old', ...recent]);
    assert.deepEqual(new Chat(['> old', ...recent]).reload(['> go', '> b']), recent);
  });

  test('cards after /clear stay below it, where the chat shows them', () => {
    assert.deepEqual(
      new Chat(['> a', '> /clear', '[r1]', '> b']).reload(['> a', '> /clear', '> b']),
      ['> a', '> /clear', '[r1]', '> b'],
    );
    assert.deepEqual(new Chat(['[r1]', '> b']).reload(['> /clear', '> b']), [
      '> /clear',
      '[r1]',
      '> b',
    ]);
  });

  test('a run started during the replay goes to the end, also when the replay starts over', () => {
    const chat = new Chat(['> a', '[r1]', '> b']);
    chat.store.beginReconnect('s', 'replay');
    chat.add(['> a', '[r2]']);
    assert.deepEqual(chat.reload(['> a', '> b']), ['> a', '[r1]', '> b', '[r2]']);
  });

  test('a missing prompt with a repeated text is told apart by the message IDs the agent keeps', () => {
    const chat = new Chat(['>u1> go', '[r1]', '>u2> go', '[r2]', '>u3> next']);
    assert.deepEqual(chat.reload(['>u2> go', '>u3> next']), ['[r1]', '> go', '[r2]', '> next']);
    // Two equal texts do not outweigh the two IDs.
    assert.deepEqual(
      new Chat(['>u2> yes', '>u3> yes', '>u4> yes', '[r]', '>u5> go']).reload([
        '>u0> yes',
        '>u1> go',
        '>u2> yes',
        '>u4> yes',
      ]),
      ['> yes', '> go', '> yes', '> yes', '[r]'],
    );
  });

  test('a card whose own prompt fell out of the cache stays right before the next one', () => {
    const chat = new Chat(['[r1]', '> c', 'three'], 5);
    assert.deepEqual(chat.reload(['> a', 'one', '> b', 'two', '> c', 'three']), [
      '> b',
      'two',
      '[r1]',
      '> c',
      'three',
    ]);
  });

  test('a replay without prompts: cards of a turn go to the end, logged; others stay at the start', () => {
    const chat = new Chat(['[r0]', '> a', '[r1]']);
    assert.deepEqual(chat.reload(['summary']), ['[r0]', 'summary', '[r1]']);
    assert.equal(chat.logger.lines.length, 1);
  });

  test('the transcript limit counts the cards', () => {
    const chat = new Chat(['> a', '[r1]', '> b'], 3);
    assert.deepEqual(chat.reload(['> a', 'one', '> b']), ['one', '[r1]', '> b']);
  });
});
