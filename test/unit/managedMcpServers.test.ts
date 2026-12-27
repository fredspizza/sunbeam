/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { parseStartPresets, resolveStartOptions } from '../../src/harness/startOptions';
import { ManagedMcpServers, managedServerProblems } from '../../src/mcp/ManagedMcpServers';
import { recordStartMcpServers } from '../../src/model/config';
import type { SessionRecord } from '../../src/model/types';

function memento() {
  const kv = new Map<string, unknown>();
  return {
    kv,
    store: {
      get: (k: string) => kv.get(k),
      update: (k: string, v: unknown) => {
        kv.set(k, v);
        return Promise.resolve();
      },
    },
  };
}

suite('Managed MCP servers (#159)', () => {
  test('kept in the store, never anywhere else; add, take out of the default set, remove', async () => {
    const { kv, store } = memento();
    const managed = new ManagedMcpServers(store);
    let changes = 0;
    managed.onDidChange(() => changes++);
    await managed.set('github', {
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ${env:GITHUB_TOKEN}' },
    });
    assert.deepEqual(Object.keys(managed.all()), ['github']);
    assert.deepEqual([...kv.keys()], ['sunbeam.managedMcpServers']);
    assert.equal(await managed.setDefault('github', false), true);
    assert.equal((managed.all()['github'] as { default?: boolean }).default, false);
    assert.equal(await managed.setDefault('github', true), true);
    assert.equal('default' in (managed.all()['github'] as object), false);
    assert.equal(await managed.setDefault('nope', true), false);
    assert.equal(await managed.remove('github'), true);
    assert.equal(await managed.remove('github'), false);
    assert.deepEqual(managed.all(), {});
    assert.equal(changes, 4);
  });

  test('secret literals are refused; ${env:NAME} templates are accepted', async () => {
    const managed = new ManagedMcpServers(memento().store);
    await assert.rejects(
      managed.set('gh', {
        url: 'https://h',
        headers: { Authorization: 'Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789' },
      }),
      /looks like a secret|secret-looking/,
    );
    await assert.rejects(
      managed.set('s', { command: 'srv', env: { API_KEY: 'plain' } }),
      /looks like a secret/,
    );
    await assert.rejects(
      managed.set('t', { command: 'srv', args: ['--token', 'abc'] }),
      /looks like a secret/,
    );
    await managed.set('ok', { command: 'srv', env: { API_KEY: '${env:API_KEY}' } });
    assert.deepEqual(Object.keys(managed.all()), ['ok']);
  });

  test('only parsed fields are stored, so no unchecked field holds a secret (review finding)', async () => {
    const managed = new ManagedMcpServers(memento().store);
    await managed.set(' h ', {
      url: 'https://h',
      env: { API_KEY: 'plain' },
      extra: 'x',
      default: false,
    });
    await managed.set('s', { command: 'srv', headers: { Authorization: 'Bearer abc' } });
    assert.deepEqual(managed.all(), {
      h: { type: 'http', url: 'https://h', headers: {}, default: false },
      s: { type: 'stdio', command: 'srv', args: [], env: {} },
    });
  });

  test('names are trimmed; built-in object keys are not servers; changes are serialized', async () => {
    const managed = new ManagedMcpServers(memento().store);
    await managed.set('a', { command: 'a' });
    assert.equal(await managed.setDefault('__proto__', false), false);
    assert.equal(await managed.remove('toString'), false);
    assert.equal(await managed.setDefault(' a ', false), true);
    await Promise.all([
      managed.set('b', { command: 'b' }),
      managed.set('c', { command: 'c' }),
      managed.remove(' a '),
    ]);
    assert.deepEqual(Object.keys(managed.all()).sort(), ['b', 'c']);
  });

  test('invalid entries and the reserved name are refused', () => {
    assert.match(managedServerProblems('x', { args: [] }).join(), /needs a "command"/);
    assert.match(managedServerProblems('sunbeam', { command: 'x' }).join(), /reserved/);
    assert.match(managedServerProblems(' ', { command: 'x' }).join(), /empty/);
    assert.match(managedServerProblems('x', null).join(), /expected a server entry/);
  });
});

suite('MCP selection of presets and sessions (#159)', () => {
  test('a preset: an array of names is its Custom list; absent or "default" is Default', () => {
    const warnings: string[] = [];
    const presets = parseStartPresets(
      [
        { id: 'custom', mcpServers: ['a', ' b ', 'a', ''] },
        { id: 'none', mcpServers: [] },
        { id: 'default', mcpServers: 'default' },
        { id: 'absent' },
        { id: 'bad', mcpServers: { a: {} } },
      ],
      'presets',
      (m) => warnings.push(m),
    );
    assert.deepEqual(
      presets.map((p) => [p.id, p.mcpServers]),
      [
        ['custom', ['a', 'b']],
        ['none', []],
        ['default', undefined],
        ['absent', undefined],
        ['bad', undefined],
      ],
    );
    assert.match(warnings.join('\n'), /presets\[4\]\.mcpServers: expected "default" or an array/);
    assert.deepEqual(resolveStartOptions({ startPresets: presets }, 'custom').mcpServers, [
      'a',
      'b',
    ]);
    assert.equal(resolveStartOptions({ startPresets: presets }, 'absent').mcpServers, undefined);
  });

  test("a record's selection: its Custom list, else Default (records come from storage)", () => {
    const record = (startMcpServers: unknown) => ({ startMcpServers }) as unknown as SessionRecord;
    assert.deepEqual(recordStartMcpServers(record(['a', 3, 'b'])), ['a', 'b']);
    assert.deepEqual(recordStartMcpServers(record([])), []);
    assert.equal(recordStartMcpServers(record(undefined)), 'default');
    assert.equal(recordStartMcpServers(record('x')), 'default');
  });
});
