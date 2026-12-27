/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { ConsistentMemento, type MementoStore } from '../../src/util/consistentMemento';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * VS Code's extension `globalState` as of 1.150: `update` changes the local copy and flushes it later. The main
 * process stores the whole copy and sends it back (the echo replaces the local copy) before the update resolves.
 * Delays are spread out so the timers fire in a fixed order.
 */
class EchoingMemento implements MementoStore {
  local: Record<string, unknown> = {};
  main: Record<string, unknown> = {};
  private waiting: (() => void)[] = [];
  private scheduled = false;

  keys(): readonly string[] {
    return Object.keys(this.local).filter((k) => this.local[k] !== undefined);
  }
  get(key: string): unknown {
    return this.local[key];
  }
  update(key: string, value: unknown): Promise<void> {
    this.local[key] = value === undefined ? undefined : clone(value);
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      if (this.scheduled) return;
      this.scheduled = true;
      setTimeout(() => {
        this.flush();
      }, 5);
    });
  }
  private flush(): void {
    this.scheduled = false;
    const waiting = this.waiting;
    this.waiting = [];
    const sent = clone(this.local);
    setTimeout(() => {
      this.main = sent;
      this.local = clone(sent); // The echo.
      for (const resolve of waiting) resolve();
    }, 3);
  }
}

/** A store whose next `lose` writes are overwritten with the previous value right after they are stored. */
class LosingStore implements MementoStore {
  data = new Map<string, unknown>();
  updates: { key: string; value: unknown }[] = [];
  lose = 0;
  keys(): readonly string[] {
    return [...this.data.keys()];
  }
  get(key: string): unknown {
    return this.data.get(key);
  }
  async update(key: string, value: unknown): Promise<void> {
    this.updates.push({ key, value });
    const before = this.data.get(key);
    this.data.set(key, value);
    await delay(1);
    if (this.lose > 0) {
      this.lose--;
      this.data.set(key, before);
    }
  }
}

suite('ConsistentMemento (#184)', () => {
  test('the VS Code model loses a write that overlaps the echo of an earlier one', async () => {
    const store = new EchoingMemento();
    const first = store.update('a', 1);
    await delay(6); // After the flush of `a`, before its echo.
    const second = store.update('b', 2);
    await Promise.all([first, second]);
    await delay(10);
    assert.deepEqual(store.main, { a: 1 }, 'the model reproduces the lost write');
  });

  test('through the wrapper the same writes are all kept', async () => {
    const store = new EchoingMemento();
    const memento = new ConsistentMemento(store);
    const first = memento.update('a', 1);
    await delay(6);
    const second = memento.update('b', 2);
    assert.equal(memento.get('b'), 2, 'reads its own pending write');
    await Promise.all([first, second]);
    assert.deepEqual(store.main, { a: 1, b: 2 });
    assert.deepEqual([memento.get('a'), memento.get('b')], [1, 2]);
  });

  test('a delete overlapping another write stays deleted (the Prompt Library case)', async () => {
    const store = new EchoingMemento();
    const memento = new ConsistentMemento(store);
    await memento.update('library', { prompts: ['victim'] });
    const save = memento.update('library', { prompts: ['victim', 'other'] });
    await delay(6);
    const del = memento.update('library', { prompts: ['other'] });
    await Promise.all([save, del]);
    assert.deepEqual(store.main, { library: { prompts: ['other'] } });
  });

  test('a lost write is written again, and reported', async () => {
    const store = new LosingStore();
    const lost: [string, number][] = [];
    const memento = new ConsistentMemento(store, (key, attempt) => lost.push([key, attempt]));
    store.lose = 2;
    await memento.update('k', { v: 1 });
    assert.deepEqual(store.get('k'), { v: 1 });
    assert.equal(store.updates.length, 3);
    assert.deepEqual(lost, [
      ['k', 1],
      ['k', 2],
    ]);
  });

  test('gives up after three attempts; later writes still run', async () => {
    const store = new LosingStore();
    const memento = new ConsistentMemento(store);
    store.lose = 3;
    await assert.rejects(memento.update('k', 1), /overwritten 3 times/);
    assert.equal(memento.get('k'), undefined, 'the failed value is not read back');
    await memento.update('k', 2);
    assert.equal(memento.get('k'), 2);
  });

  test('writes run one at a time, in order', async () => {
    const store = new LosingStore();
    const memento = new ConsistentMemento(store);
    let inFlight = 0;
    let most = 0;
    const update = store.update.bind(store);
    store.update = async (key, value) => {
      most = Math.max(most, ++inFlight);
      await update(key, value);
      inFlight--;
    };
    await Promise.all([memento.update('a', 1), memento.update('b', 2), memento.update('a', 3)]);
    assert.equal(most, 1);
    assert.deepEqual(
      store.updates.map((u) => [u.key, u.value]),
      [
        ['a', 1],
        ['b', 2],
        ['a', 3],
      ],
    );
    assert.equal(memento.get('a'), 3);
  });

  test('values are copied; undefined deletes; keys and defaults include pending writes', async () => {
    const store = new LosingStore();
    const memento = new ConsistentMemento(store);
    await memento.update('gone', 1);
    const value = { list: [1] };
    const pending = Promise.all([memento.update('obj', value), memento.update('gone', undefined)]);
    value.list.push(2);
    assert.deepEqual(memento.get('obj'), { list: [1] });
    assert.equal(memento.get('gone', 'default'), 'default');
    assert.deepEqual([...memento.keys()].sort(), ['obj']);
    await pending;
    assert.deepEqual(store.get('obj'), { list: [1] });
    assert.equal(store.get('gone'), undefined);
  });
});
