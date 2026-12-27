/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { moveSessions, orderSessions, parseOrder } from '../../src/views/sessionOrder';

const session = (id: string, createdAt: string) => ({ id, record: { createdAt } });

suite('session order (#98)', () => {
  test('parseOrder keeps unique string ids and ignores anything else', () => {
    assert.deepEqual(parseOrder(['a', 'b', 'a', 3, null]), ['a', 'b']);
    assert.deepEqual(parseOrder(undefined), []);
    assert.deepEqual(parseOrder({ a: 1 }), []);
  });

  test('orderSessions: stored order first, sessions not in it after in creation order', () => {
    const sessions = [
      session('new', '2026-03-01'),
      session('b', '2026-01-02'),
      session('a', '2026-01-01'),
      session('older', '2026-02-01'),
    ];
    assert.deepEqual(
      orderSessions(sessions, ['b', 'gone', 'a']).map((s) => s.id),
      ['b', 'a', 'older', 'new'],
      'unknown ids are skipped; a new session goes last',
    );
    assert.deepEqual(
      orderSessions(sessions, []).map((s) => s.id),
      ['a', 'b', 'older', 'new'],
    );
  });

  test('moveSessions: down after the target, up before it, no target to the end', () => {
    const order = ['a', 'b', 'c', 'd'];
    assert.deepEqual(moveSessions(order, ['a'], 'c'), ['b', 'c', 'a', 'd'], 'downward');
    assert.deepEqual(moveSessions(order, ['d'], 'b'), ['a', 'd', 'b', 'c'], 'upward');
    assert.deepEqual(moveSessions(order, ['b'], undefined), ['a', 'c', 'd', 'b'], 'to the end');
    assert.deepEqual(moveSessions(order, ['a', 'b'], 'd'), ['c', 'd', 'a', 'b'], 'several');
    assert.deepEqual(moveSessions(order, ['b'], 'b'), order, 'onto itself');
    assert.deepEqual(moveSessions(order, ['x'], 'a'), order, 'unknown session');
    assert.deepEqual(moveSessions(order, ['a'], 'x'), ['b', 'c', 'd', 'a'], 'unknown target: end');
  });
});
