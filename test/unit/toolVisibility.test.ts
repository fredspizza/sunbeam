/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  foldedIds,
  groupKeyAction,
  groupState,
  groupSummary,
  hiddenWithToolCalls,
  toolGroups,
  type ToolRow,
} from '../../src/chat/webview/toolVisibility';

const t = (id: string, status: string, title = id): ToolRow => ({
  id,
  kind: 'tool',
  status,
  title,
});
const other = (id: string, kind = 'agent'): ToolRow => ({ id, kind });
const perm = (id: string, status: 'pending' | 'answered', title = id): ToolRow => ({
  id,
  kind: 'permission',
  status,
  title,
});

suite('tool call lines (#81, #118, #233)', () => {
  test('consecutive tool calls form a run; any other item ends it', () => {
    const groups = toolGroups([
      other('u', 'user'),
      t('a', 'completed'),
      t('b', 'completed'),
      other('m'),
      t('c', 'completed'),
      other('e', 'elicitation'),
      t('d', 'failed'),
    ]);
    assert.deepEqual(
      groups.map((g) => g.ids),
      [['a', 'b'], ['c'], ['d']],
    );
    assert.deepEqual(toolGroups([other('u'), other('m')]), []);
  });

  test('the running line shows the newest tool in progress, else the newest pending one', () => {
    assert.equal(
      toolGroups([t('a', 'completed'), t('b', 'in_progress', 'Run b'), t('c', 'pending', 'C')])[0]
        ?.running,
      'Run b',
    );
    assert.equal(
      toolGroups([t('a', 'completed'), t('b', 'pending', 'Wait b')])[0]?.running,
      'Wait b',
    );
    assert.equal(toolGroups([t('a', 'completed'), t('b', 'failed')])[0]?.running, undefined);
    assert.equal(toolGroups([t('a', 'in_progress', '')])[0]?.running, 'Tool call', 'no title');
  });

  test('the count includes failures and says how many failed', () => {
    const [g] = toolGroups([
      t('a', 'completed'),
      t('b', 'failed'),
      t('c', 'completed'),
      t('d', 'cancelled'),
      t('e', 'completed'),
    ]);
    assert.ok(g);
    assert.equal(groupSummary(g), '5 tool calls, 1 failure');
    assert.equal(groupSummary({ total: 1, permissions: 0, failed: 0 }), '1 tool call');
    assert.equal(groupSummary({ total: 3, permissions: 0, failed: 0 }), '3 tool calls');
    assert.equal(groupSummary({ total: 3, permissions: 0, failed: 2 }), '3 tool calls, 2 failures');
  });

  test('permission requests join the run and are counted separately (#162)', () => {
    const [g, ...rest] = toolGroups([
      t('a', 'completed'),
      perm('p', 'answered'),
      t('b', 'failed'),
      perm('q', 'answered'),
      t('c', 'completed'),
    ]);
    assert.equal(rest.length, 0, 'a permission does not split the run');
    assert.ok(g);
    assert.deepEqual(g.ids, ['a', 'p', 'b', 'q', 'c']);
    assert.equal(groupSummary(g), '3 tool calls, 2 permissions, 1 failure');
    assert.equal(
      groupSummary({ total: 1, permissions: 1, failed: 0 }),
      '1 tool call, 1 permission',
    );
    const [only] = toolGroups([other('u', 'user'), perm('p', 'answered')]);
    assert.ok(only);
    assert.equal(groupSummary(only), '1 permission', 'zero parts are left out');
  });

  test('a pending permission keeps its card; answered ones fold (#162)', () => {
    const rows = [t('a', 'pending'), perm('p', 'pending'), perm('q', 'answered'), t('b', 'failed')];
    const folded = foldedIds(toolGroups(rows), new Map(rows.map((r) => [r.id, r])), () => false);
    assert.deepEqual([...folded], ['a', 'q', 'b']);
  });

  test('the running line names a pending permission when no tool call is under way (#162)', () => {
    assert.equal(
      toolGroups([t('a', 'pending', 'Edit x'), perm('p', 'pending', 'Allow edit?')])[0]?.running,
      'Edit x',
      'the tool waiting for permission wins',
    );
    assert.equal(
      toolGroups([t('a', 'pending', 'Edit x'), perm('p', 'pending')])[0]?.waiting,
      false,
      'a tool call is under way',
    );
    const [asking] = toolGroups([t('a', 'completed'), perm('p', 'pending', 'Allow edit?')]);
    assert.ok(asking);
    assert.equal(asking.running, 'Allow edit?');
    assert.equal(asking.waiting, true, 'waiting for the user: no spinner');
    assert.equal(toolGroups([perm('p', 'answered')])[0]?.running, undefined);
  });

  test('a group is foldable only when it has a card that hides behind the line (#162 review)', () => {
    assert.equal(toolGroups([perm('p', 'pending')])[0]?.foldable, false, 'pending permission only');
    assert.equal(
      toolGroups([t('a', 'failed')])[0]?.foldable,
      true,
      'a failed tool folds too (#233)',
    );
    assert.equal(toolGroups([perm('p', 'answered')])[0]?.foldable, true, 'answered permission');
    assert.equal(
      toolGroups([t('a', 'completed'), perm('p', 'pending')])[0]?.foldable,
      true,
      'has a foldable tool call',
    );
  });

  test('every tool call folds, failed ones included (#233)', () => {
    const rows = ['completed', 'in_progress', 'pending', 'cancelled', 'failed'].map((st) =>
      t(st, st),
    );
    const folded = foldedIds(toolGroups(rows), new Map(rows.map((r) => [r.id, r])), () => false);
    assert.deepEqual([...folded], ['completed', 'in_progress', 'pending', 'cancelled', 'failed']);
  });

  test('an expanded group (#118) shows all of its cards; other groups stay folded', () => {
    const rows: ToolRow[] = [
      t('a', 'completed'),
      t('b', 'failed'),
      { id: 'm', kind: 'agent' },
      t('c', 'in_progress'),
      t('d', 'completed'),
    ];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const groups = toolGroups(rows);
    assert.deepEqual([...foldedIds(groups, byId, (first) => first === 'a')], ['c', 'd']);
    assert.deepEqual([...foldedIds(groups, byId, (first) => first === 'c')], ['a', 'b']);
  });

  test("a group's open state: the first tool call's, else any other's, open winning (#118)", () => {
    const states = new Map<string, boolean>();
    const of = (id: string) => states.get(id);
    assert.equal(groupState(['a', 'b'], of), undefined, 'never toggled');
    states.set('a', true).set('b', true);
    assert.equal(groupState(['a', 'b'], of), true);
    // The oldest items were trimmed: the run starts at b, which kept the state.
    assert.equal(groupState(['b', 'c'], of), true);
    // A new toggle (stored on the first tool call) wins over the copies.
    states.set('b', false);
    assert.equal(groupState(['b', 'c'], of), false);
    // Runs merged: an open one keeps the merged run open.
    states.set('c', false).set('d', true);
    assert.equal(groupState(['x', 'c', 'd'], of), true);
    assert.equal(groupState(['x', 'c'], of), false);
  });

  test('keys on a group line toggle once, like a native button (#118)', () => {
    assert.equal(groupKeyAction('keydown', 'Enter', false), 'toggle');
    assert.equal(groupKeyAction('keydown', 'Enter', true), 'consume', 'held Enter: no repeats');
    assert.equal(groupKeyAction('keyup', 'Enter', false), 'consume');
    assert.equal(groupKeyAction('keydown', ' ', false), 'consume', 'Space waits for keyup');
    assert.equal(groupKeyAction('keydown', ' ', true), 'consume', 'held Space: no repeats');
    assert.equal(groupKeyAction('keyup', ' ', false), 'toggle');
    assert.equal(groupKeyAction('keydown', 'a', false), 'ignore');
  });

  test('hidden (#231): every tool call and answered permission hides; a pending permission stays', () => {
    for (const status of ['pending', 'in_progress', 'completed', 'failed', undefined])
      assert.equal(hiddenWithToolCalls({ id: 't', kind: 'tool', status }), true, String(status));
    assert.equal(hiddenWithToolCalls(perm('p', 'pending')), false);
    assert.equal(hiddenWithToolCalls(perm('p', 'answered')), true);
    for (const kind of ['user', 'agent', 'plan', 'walkthrough'])
      assert.equal(hiddenWithToolCalls(other('x', kind)), false, kind);
    assert.equal(hiddenWithToolCalls(undefined), false);
  });
});
