/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  AUTH_METHODS_KEY,
  mementoAuthStore,
  rememberedOnlyAuthHandler,
  rememberingAuthHandler,
  type AuthUi,
} from '../../src/acp/authMemory';
import { type AuthMethodInfo } from '../../src/acp/types';

const agent = (id: string): AuthMethodInfo => ({ id, name: id, type: 'agent' });
const terminal = (id: string): AuthMethodInfo => ({ id, name: id, type: 'terminal' });

class FakeMemento {
  data = new Map<string, unknown>();
  get(key: string): unknown {
    return this.data.get(key);
  }
  update(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
    return Promise.resolve();
  }
}

class FakeConnection {
  readonly calls: string[] = [];
  constructor(
    readonly harnessId: string,
    private readonly rejects: ReadonlySet<string> = new Set(),
  ) {}
  authenticate(methodId: string): Promise<void> {
    this.calls.push(methodId);
    return this.rejects.has(methodId) ? Promise.reject(new Error('bad')) : Promise.resolve();
  }
}

/** A UI that answers picks from a script; `run` authenticates agent methods like the real one. */
function scriptedUi(answers: (string | undefined)[], delayMs = 0) {
  const picks: string[] = [];
  const ui: AuthUi<FakeConnection> = {
    pick: async (connection, methods) => {
      picks.push(connection.harnessId);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const id = answers.shift();
      return methods.find((m) => m.id === id);
    },
    run: async (connection, method) => {
      if (method.type !== 'agent') return true;
      try {
        await connection.authenticate(method.id);
        return true;
      } catch {
        return false;
      }
    },
  };
  return { ui, picks };
}

suite('remembered sign-in methods (#13)', () => {
  test('the first sign-in asks and remembers; the next one uses the remembered method silently', async () => {
    const memento = new FakeMemento();
    const store = mementoAuthStore(memento);
    const { ui, picks } = scriptedUi(['oauth']);
    const handler = rememberingAuthHandler(store, ui);
    const methods = [agent('api-key'), agent('oauth')];

    const first = new FakeConnection('anti');
    assert.equal(await handler(first, methods), true);
    assert.deepEqual(picks, ['anti']);
    assert.deepEqual(memento.get(AUTH_METHODS_KEY), { anti: 'oauth' });

    const second = new FakeConnection('anti');
    assert.equal(await handler(second, methods), true);
    assert.deepEqual(picks, ['anti'], 'no second picker');
    assert.deepEqual(second.calls, ['oauth']);
  });

  test('a failing or withdrawn remembered method is forgotten and the user is asked', async () => {
    const memento = new FakeMemento();
    const store = mementoAuthStore(memento);
    await store.set('anti', 'oauth');
    await store.set('other', 'x');
    const { ui, picks } = scriptedUi(['api-key', 'api-key']);
    const handler = rememberingAuthHandler(store, ui);

    const failing = new FakeConnection('anti', new Set(['oauth']));
    assert.equal(await handler(failing, [agent('oauth'), agent('api-key')]), true);
    assert.deepEqual(failing.calls, ['oauth', 'api-key'], 'tried, then asked');
    assert.equal(store.get('anti'), 'api-key');

    await store.set('anti', 'gone');
    const conn = new FakeConnection('anti');
    assert.equal(await handler(conn, [agent('api-key')]), true);
    assert.deepEqual(conn.calls, ['api-key'], 'withdrawn method not tried');
    assert.equal(picks.length, 2);
    assert.equal(store.get('other'), 'x', 'other harnesses untouched');
  });

  test('terminal methods and failed sign-ins are not remembered', async () => {
    const store = mementoAuthStore(new FakeMemento());
    const { ui } = scriptedUi(['login', 'key']);
    const handler = rememberingAuthHandler(store, ui);
    assert.equal(await handler(new FakeConnection('claude'), [terminal('login')]), true);
    assert.equal(store.get('claude'), undefined);
    const bad = new FakeConnection('codex', new Set(['key']));
    assert.equal(await handler(bad, [agent('key')]), false);
    assert.equal(store.get('codex'), undefined);
  });

  test('concurrent requests per harness: one picker, the rest reuse its answer', async () => {
    const store = mementoAuthStore(new FakeMemento());
    const { ui, picks } = scriptedUi(['oauth'], 20);
    const handler = rememberingAuthHandler(store, ui);
    const conns = [1, 2, 3].map(() => new FakeConnection('anti'));
    const results = await Promise.all(conns.map((c) => handler(c, [agent('oauth')])));
    assert.deepEqual(results, [true, true, true]);
    assert.equal(picks.length, 1);
    assert.deepEqual(
      conns.map((c) => c.calls),
      [['oauth'], ['oauth'], ['oauth']],
    );
  });

  test('cancelling the picker cancels the requests queued behind it, not later ones', async () => {
    const store = mementoAuthStore(new FakeMemento());
    const { ui, picks } = scriptedUi([undefined, 'oauth'], 20);
    const handler = rememberingAuthHandler(store, ui);
    const results = await Promise.all(
      [1, 2, 3].map(() => handler(new FakeConnection('anti'), [agent('oauth')])),
    );
    assert.deepEqual(results, [false, false, false]);
    assert.equal(picks.length, 1, 'one picker for the whole batch');
    assert.equal(
      await handler(new FakeConnection('anti'), [agent('oauth')]),
      true,
      'asks again later',
    );
    assert.equal(picks.length, 2);
  });

  test('other harnesses are not queued behind a harness waiting for the user', async () => {
    const store = mementoAuthStore(new FakeMemento());
    await store.set('codex', 'key');
    const { ui } = scriptedUi(['oauth'], 200);
    const handler = rememberingAuthHandler(store, ui);
    const slow = handler(new FakeConnection('anti'), [agent('oauth')]);
    const started = Date.now();
    assert.equal(await handler(new FakeConnection('codex'), [agent('key')]), true);
    assert.ok(Date.now() - started < 150, 'codex did not wait for the anti picker');
    await slow;
  });

  test('probes (#212): the remembered method only; never asks, never forgets', async () => {
    const memento = new FakeMemento();
    const store = mementoAuthStore(memento);
    const handler = rememberedOnlyAuthHandler(store);
    const conn = new FakeConnection('agy', new Set(['bad']));
    assert.equal(await handler(conn, [agent('oauth')]), false, 'nothing remembered: fails');
    assert.deepEqual(conn.calls, []);
    await store.set('agy', 'oauth');
    assert.equal(await handler(conn, [agent('oauth')]), true, 'remembered: signs in');
    assert.deepEqual(conn.calls, ['oauth']);
    assert.equal(await handler(conn, [terminal('oauth')]), false, 'not an agent method');
    await store.set('agy', 'bad');
    assert.equal(await handler(conn, [agent('bad')]), false, 'failed sign-in');
    assert.equal(store.get('agy'), 'bad', 'a failing probe keeps the remembered method');
  });

  test('stored data is validated', () => {
    const memento = new FakeMemento();
    memento.data.set(AUTH_METHODS_KEY, { a: 'x', b: 3, c: null });
    assert.deepEqual(mementoAuthStore(memento).all(), { a: 'x' });
    memento.data.set(AUTH_METHODS_KEY, ['x']);
    assert.deepEqual(mementoAuthStore(memento).all(), {});
  });
});
