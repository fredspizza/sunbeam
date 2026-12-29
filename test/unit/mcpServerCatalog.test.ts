/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { ManagedMcpServers } from '../../src/mcp/ManagedMcpServers';
import {
  configuredServers,
  EMPTY_SERVER_FORM,
  entryFromForm,
  formFromEntry,
  formProblems,
  mcpJsonServers,
  readOnlyServers,
  renameInPresets,
  unsupportedBy,
  urlProblems,
  winningScope,
  type McpServerForm,
} from '../../src/mcp/mcpServerCatalog';
import { McpJsonApprovals } from '../../src/mcp/mcpJsonApprovals';

function memento() {
  const kv = new Map<string, unknown>();
  return {
    get: (k: string) => kv.get(k),
    update: (k: string, v: unknown) => {
      kv.set(k, v);
      return Promise.resolve();
    },
  };
}

const form = (over: Partial<McpServerForm>): McpServerForm => ({ ...EMPTY_SERVER_FORM, ...over });
const check = (over: Partial<Parameters<typeof formProblems>[1]> = {}) => ({
  scope: 'managed' as const,
  taken: new Set<string>(),
  ...over,
});

suite('Manage MCP Servers (#159 PR B): forms and rows', () => {
  test('a form round-trips through the stored entry shape', () => {
    const stdio = form({
      name: 'docs',
      command: ' npx ',
      args: ['-y', 'docs'],
      env: [{ name: 'KEY', value: '${env:KEY}' }],
      inDefault: false,
    });
    const entry = entryFromForm(stdio);
    assert.deepEqual(entry, {
      command: 'npx',
      args: ['-y', 'docs'],
      env: { KEY: '${env:KEY}' },
      default: false,
    });
    assert.deepEqual(formFromEntry('docs', entry), { ...stdio, command: 'npx' });
    const remote = form({ name: 'gh', transport: 'sse', url: 'https://gh.test/sse' });
    assert.deepEqual(entryFromForm(remote), { type: 'sse', url: 'https://gh.test/sse' });
    assert.equal(formFromEntry('x', { url: 'https://x' }).transport, 'http');
    assert.equal(formFromEntry('x', 'nonsense').name, 'x', 'invalid entries still open');
  });

  test('checks: name, reserved name, taken name, required fields, pair names, URL', () => {
    assert.match(formProblems(form({}), check()).join(), /needs a name/);
    assert.match(formProblems(form({ name: 'Sunbeam', command: 'x' }), check()).join(), /built-in/);
    assert.match(
      formProblems(form({ name: 'a', command: 'x' }), check({ taken: new Set(['a']) })).join(),
      /already exists/,
    );
    assert.match(formProblems(form({ name: 'a' }), check()).join(), /needs a command/);
    assert.match(
      formProblems(
        form({
          name: 'a',
          command: 'x',
          env: [
            { name: '1BAD', value: '' },
            { name: '', value: '' },
          ],
        }),
        check(),
      ).join('\n'),
      /not a valid name[\s\S]*name is empty/,
    );
    assert.match(
      formProblems(form({ name: 'a', transport: 'http', url: 'ftp://x' }), check()).join(),
      /http or https/,
    );
    assert.deepEqual(formProblems(form({ name: 'a', command: 'npx' }), check()), []);
  });

  test('secret literals are refused in every scope; templates and unchanged values are not', () => {
    for (const scope of ['user', 'workspace', 'managed'] as const) {
      assert.match(
        formProblems(
          form({ name: 'a', command: 'x', env: [{ name: 'API_KEY', value: 'plain' }] }),
          check({ scope }),
        ).join(),
        /looks like a secret/,
      );
      assert.match(
        formProblems(
          form({
            name: 'a',
            transport: 'http',
            url: 'https://x',
            headers: [{ name: 'Authorization', value: 'Bearer abc' }],
          }),
          check({ scope }),
        ).join(),
        /looks like a secret/,
      );
    }
    assert.deepEqual(
      formProblems(
        form({ name: 'a', command: 'x', env: [{ name: 'API_KEY', value: '${env:API_KEY}' }] }),
        check(),
      ),
      [],
    );
    // A literal already in the user's settings and kept as is: the user's own (#158).
    assert.deepEqual(
      formProblems(
        form({ name: 'a', command: 'y', env: [{ name: 'API_KEY', value: 'old' }] }),
        check({ scope: 'user', before: { command: 'x', env: { API_KEY: 'old' } } }),
      ),
      [],
    );
  });

  test('which scope wins a name: managed, then workspace, then user', () => {
    const user = { a: { command: 'u' }, b: { command: 'u' } };
    const workspace = { a: { command: 'w' }, c: null };
    const managed = { a: { command: 'm' }, bad: { args: [] } };
    assert.equal(winningScope('a', user, workspace, managed), 'managed');
    assert.equal(winningScope('a', user, workspace, {}), 'workspace');
    assert.equal(winningScope('b', user, workspace, managed), 'user');
    assert.equal(
      winningScope('c', user, workspace, managed),
      'workspace',
      'a null entry still wins',
    );
    assert.equal(winningScope('bad', user, workspace, managed), undefined, 'invalid managed loses');
    assert.equal(winningScope('b', user, 'oops', managed), 'workspace');
  });

  test('rows: every scope, replaced names, removals, invalid entries with their problem', () => {
    const rows = configuredServers(
      {
        a: { command: 'npx', args: ['--token', 'secret-value'], env: { K: 'v' } },
        gone: { command: 'g' },
      },
      { a: { url: 'https://w.test' }, gone: null },
      {
        m: { type: 'sse', url: 'https://m.test', headers: { H: 'x' }, default: false },
        broken: { args: [] },
      },
    );
    const by = (scope: string, name: string) =>
      rows.find((r) => r.scope === scope && r.name === name);
    assert.deepEqual(
      rows.map((r) => `${r.scope}:${r.name}`),
      ['managed:m', 'managed:broken', 'workspace:a', 'workspace:gone', 'user:a', 'user:gone'],
    );
    assert.equal(by('user', 'a')?.replacedBy, 'workspace');
    assert.equal(by('user', 'gone')?.replacedBy, 'workspace');
    assert.equal(by('workspace', 'gone')?.removes, true);
    assert.equal(by('managed', 'm')?.inDefault, false);
    assert.equal(by('managed', 'm')?.summary, 'https://m.test · headers: H');
    assert.match(by('managed', 'broken')?.problems.join() ?? '', /needs a "command"/);
    assert.doesNotMatch(JSON.stringify(by('user', 'a')?.summary), /secret-value/);
  });

  test('a rename updates every preset that lists the server, without duplicates', () => {
    const harnesses = [
      {
        id: 'claude',
        presets: [
          { id: 'p', mcpServers: ['old', 'x'] },
          { id: 'q', mcpServers: ['old', 'new'] },
        ],
      },
      { id: 'codex', presets: [{ id: 'r', mcpServers: 'default' }] },
      'junk',
    ];
    assert.deepEqual(renameInPresets(harnesses, 'old', 'new'), [
      {
        id: 'claude',
        presets: [
          { id: 'p', mcpServers: ['new', 'x'] },
          { id: 'q', mcpServers: ['new'] },
        ],
      },
      { id: 'codex', presets: [{ id: 'r', mcpServers: 'default' }] },
      'junk',
    ]);
    assert.equal(renameInPresets(harnesses, 'none', 'new'), undefined);
    assert.equal(renameInPresets(undefined, 'old', 'new'), undefined);
  });

  test('read-only rows, .mcp.json text, transport hints', () => {
    assert.deepEqual(readOnlyServers({ a: { command: 'a' }, b: null, c: { url: 5 } }), [
      { name: 'a', transport: 'stdio', summary: 'a' },
      { name: 'b', summary: '', removes: true },
      { name: 'c', summary: '"url" must be a non-empty string; ignored.' },
    ]);
    assert.deepEqual(mcpJsonServers('{"mcpServers":{"a":{}}}'), { servers: { a: {} } });
    assert.deepEqual(mcpJsonServers('{'), { error: 'Not valid JSON.' });
    const harnesses = [
      { name: 'A', mcp: { stdio: true, http: true, sse: false, acp: false } },
      { name: 'B' },
    ];
    assert.deepEqual(unsupportedBy('sse', harnesses), ['A'], 'unknown support is not reported');
    assert.deepEqual(unsupportedBy('stdio', harnesses), []);
  });

  test('managed replace renames in place; refuses a taken name or a gone server', async () => {
    const managed = new ManagedMcpServers(memento());
    await managed.set('a', { command: 'a' });
    await managed.set('b', { command: 'b' });
    assert.equal(await managed.replace('a', 'c', { command: 'c' }), true);
    assert.deepEqual(Object.keys(managed.all()), ['c', 'b']);
    assert.equal(await managed.replace('c', 'b', { command: 'x' }), false, 'b is taken');
    assert.equal(await managed.replace('gone', 'z', { command: 'x' }), false);
    await assert.rejects(
      managed.replace('c', 'c', { command: 'x', env: { TOKEN: 'abc' } }),
      /secret/,
    );
  });

  test('.mcp.json decisions are read without asking', async () => {
    const approvals = new McpJsonApprovals(memento(), () => Promise.resolve(true));
    assert.equal(approvals.decision('/w/.mcp.json', 'h1'), 'undecided');
    await approvals.approve({ file: '/w/.mcp.json', hash: 'h1', servers: [] });
    assert.equal(approvals.decision('/w/.mcp.json', 'h1'), 'approved');
    assert.equal(approvals.decision('/w/.mcp.json', 'h2'), 'undecided', 'changed content');
  });

  test('review: URL credentials refused and hidden; templated URLs pass; url wins over command; raw keys', () => {
    assert.match(
      urlProblems('https://demo:hunter@example.test/mcp')[0] ?? '',
      /user name or password/,
    );
    assert.match(urlProblems('https://token@example.test/mcp')[0] ?? '', /user name or password/);
    assert.deepEqual(urlProblems('https://${env:U}:${env:P}@example.test/mcp'), []);
    assert.deepEqual(urlProblems('https://localhost:${env:PORT}/mcp'), []);
    assert.deepEqual(urlProblems('https://${env:HOST}/mcp'), []);
    assert.deepEqual(urlProblems('${env:MCP_URL}'), []);
    assert.deepEqual(urlProblems('ftp://example.test'), [
      'The URL must be a complete http or https URL.',
    ]);
    assert.deepEqual(
      formProblems(form({ name: 'x', transport: 'http', url: 'https://a:b@x.test/' }), check())
        .length,
      1,
    );
    const rows = configuredServers(
      { ' docs ': { url: 'https://demo:hunter@example.test/mcp' }, docs: { command: 'npx' } },
      undefined,
      undefined,
    );
    assert.deepEqual(
      rows.map((r) => [r.key, r.name]),
      [
        [' docs ', 'docs'],
        ['docs', 'docs'],
      ],
    );
    assert.doesNotMatch(rows[0]!.summary, /hunter/);
    assert.equal(rows[0]!.summary, 'https://•••@example.test/mcp');
    // Both `url` and `command`, no `type`: http, as the parser decides.
    assert.equal(formFromEntry('x', { url: 'https://x.test/', command: 'npx' }).transport, 'http');
  });
});
