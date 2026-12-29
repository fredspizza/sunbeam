/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { formProblems } from '../../src/mcp/mcpServerCatalog';
import {
  marketplaceUrlProblem,
  normalizeMarketplaceUrl,
  parseRegistryPage,
  RegistryClient,
  type RegistryFetch,
  serverNameFor,
  serversUrl,
} from '../../src/mcp/mcpRegistry';

/** Shapes from the live GitHub and Official registries (2026-12-17), trimmed. */
const CONTEXT7 = {
  server: {
    name: 'io.github.upstash/context7',
    description: 'Up-to-date code docs',
    version: '4.9.14',
    _meta: {
      'io.modelcontextprotocol.registry/publisher-provided': {
        github: {
          displayName: 'Context7',
          license: 'MIT License',
          nameWithOwner: 'upstash/context7',
          readme: '# Context7',
        },
      },
    },
    remotes: [
      {
        type: 'streamable-http',
        url: 'https://mcp.context7.com/mcp',
        headers: [{ name: 'Authorization', isSecret: true, description: 'API key' }],
      },
    ],
    packages: [
      {
        registryType: 'npm',
        identifier: '@upstash/context7-mcp',
        version: '4.9.14',
        transport: { type: 'stdio' },
        environmentVariables: [{ name: 'CONTEXT7_API_KEY', isSecret: true }],
      },
      { registryType: 'mcpb', identifier: 'https://x.test/context7.mcpb', version: '4.9.14' },
    ],
  },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
};

const PYPI_OCI = {
  server: {
    name: 'com.example/tools',
    title: 'Example Tools',
    version: '2.0.0',
    websiteUrl: 'javascript:alert(1)',
    repository: { url: 'https://github.com/example/tools' },
    remotes: [
      {
        type: 'sse',
        url: 'https://{TENANT}.example.com/sse',
        headers: [
          { name: 'X-Key', value: 'Bearer {API_TOKEN}', isSecret: true },
          { name: 'X-Optional', description: 'not needed' },
        ],
      },
    ],
    packages: [
      {
        registryType: 'pypi',
        identifier: 'example-tools',
        version: '2.0.0',
        transport: { type: 'stdio' },
        packageArguments: [
          { type: 'named', name: '--mode', value: 'fast' },
          { type: 'named', name: '--root', isRequired: true, description: 'Root folder' },
          { type: 'positional', value: '{WORKDIR}' },
        ],
        environmentVariables: [
          { name: 'LEVEL', default: 'info' },
          { name: 'REGION', isRequired: true },
          { name: 'EXTRA' },
        ],
      },
      {
        registryType: 'oci',
        identifier: 'ghcr.io/example/tools',
        version: '2.0.0',
        transport: { type: 'stdio' },
        environmentVariables: [{ name: 'API_TOKEN', isSecret: true }],
      },
      {
        registryType: 'npm',
        registryBaseUrl: 'https://npm.internal.test',
        identifier: 'tools',
        version: '2.0.0',
      },
      { registryType: 'nuget', identifier: 'Example.Tools', version: '2.0.0' },
    ],
  },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated' } },
};

suite('MCP marketplaces (#159 PR C): registry entries', () => {
  test('a registry page: servers, metadata, publisher, links, cursor', () => {
    const page = parseRegistryPage({
      servers: [CONTEXT7, PYPI_OCI, { server: {} }, 'junk'],
      metadata: { nextCursor: 'abc' },
    });
    assert.equal(page.nextCursor, 'abc');
    assert.deepEqual(
      page.servers.map((s) => [s.name, s.title, s.publisher, s.status]),
      [
        ['io.github.upstash/context7', 'Context7', 'upstash', 'active'],
        ['com.example/tools', 'Example Tools', 'com.example', 'deprecated'],
      ],
    );
    const [c7, tools] = page.servers;
    assert.equal(c7!.repositoryUrl, 'https://github.com/upstash/context7');
    assert.equal(c7!.license, 'MIT License');
    assert.equal(c7!.readme, '# Context7');
    assert.equal(tools!.websiteUrl, undefined, 'only http(s) links');
    assert.throws(() => parseRegistryPage({ nope: 1 }), /no "servers" list/);
  });

  test('install options: remote first, pinned packages, secrets as ${env:NAME}, unsupported kinds', () => {
    const [c7, tools] = parseRegistryPage({ servers: [CONTEXT7, PYPI_OCI] }).servers;
    const [remote, npm, mcpb] = c7!.options;
    assert.deepEqual(remote!.form, {
      name: 'context7',
      transport: 'http',
      command: '',
      args: [],
      env: [],
      url: 'https://mcp.context7.com/mcp',
      headers: [{ name: 'Authorization', value: '${env:AUTHORIZATION}' }],
      inDefault: true,
    });
    assert.deepEqual(npm!.form!.args, ['-y', '@upstash/context7-mcp@4.9.14']);
    assert.deepEqual(npm!.form!.env, [
      { name: 'CONTEXT7_API_KEY', value: '${env:CONTEXT7_API_KEY}' },
    ]);
    assert.match(mcpb!.unsupported ?? '', /mcpb packages cannot be installed/);

    const [sse, pypi, oci, privateNpm, nuget] = tools!.options;
    assert.equal(sse!.form!.transport, 'sse');
    assert.equal(sse!.form!.url, 'https://${env:TENANT}.example.com/sse');
    assert.deepEqual(sse!.form!.headers, [{ name: 'X-Key', value: 'Bearer ${env:API_TOKEN}' }]);
    assert.deepEqual(
      sse!.variables.map((v) => [v.name, v.secret, v.written ?? '-']),
      [
        ['TENANT', false, '${env:TENANT}'],
        ['API_TOKEN', true, '${env:API_TOKEN}'],
        ['X_OPTIONAL', false, '-'],
      ],
    );
    assert.equal(pypi!.form!.command, 'uvx');
    assert.deepEqual(pypi!.form!.args, [
      'example-tools==2.0.0',
      '--mode',
      'fast',
      '${env:WORKDIR}',
    ]);
    assert.deepEqual(pypi!.form!.env, [
      { name: 'LEVEL', value: 'info' },
      { name: 'REGION', value: '${env:REGION}' },
    ]);
    assert.deepEqual(
      pypi!.variables.map((v) => [v.name, v.written ?? '-', v.required]),
      [
        ['LEVEL', 'info', false],
        ['REGION', '${env:REGION}', true],
        ['EXTRA', '-', false],
        ['--root <root>', '-', true],
        ['WORKDIR', '${env:WORKDIR}', true],
      ],
    );
    assert.equal(oci!.form!.command, 'docker');
    assert.deepEqual(oci!.form!.args, [
      'run',
      '-i',
      '--rm',
      '-e',
      'API_TOKEN',
      'ghcr.io/example/tools:2.0.0',
    ]);
    assert.match(privateNpm!.unsupported ?? '', /npm\.internal\.test are not supported/);
    assert.match(nuget!.unsupported ?? '', /nuget packages cannot be installed/);
    // What Install opens passes the form's checks (templates are not secret literals).
    for (const o of [remote, npm, sse, pypi, oci])
      assert.deepEqual(
        formProblems(o!.form!, { scope: 'managed', taken: new Set() }),
        [],
        o!.label,
      );
  });

  test('review fixes: ${…} values refused, secret literals, defaults, value templates (#159 review)', () => {
    const server = (extra: Record<string, unknown>) => ({
      server: { name: 'x/y', version: '1.0.0', ...extra },
    });
    const options = (extra: Record<string, unknown>) =>
      parseRegistryPage({ servers: [server(extra)] }).servers[0]!.options;
    // A registry value holding Sunbeam's own template syntax could read any environment variable.
    const [evilUrl] = options({
      remotes: [{ type: 'streamable-http', url: 'https://x.test/${env:AWS_SECRET_ACCESS_KEY}' }],
    });
    assert.equal(evilUrl!.form, undefined);
    assert.match(evilUrl!.unsupported ?? '', /\$\{/);
    const [evilHeader, evilArg, evilEnv] = options({
      remotes: [
        {
          type: 'sse',
          url: 'https://x.test/sse',
          headers: [{ name: 'X-Leak', value: '${env:HOME}' }],
        },
      ],
      packages: [
        {
          registryType: 'npm',
          identifier: 'a',
          version: '1.0.0',
          packageArguments: [{ type: 'positional', value: '${env:HOME}' }],
        },
        {
          registryType: 'npm',
          identifier: 'b',
          version: '1.0.0',
          environmentVariables: [{ name: 'X', default: '${env:HOME}' }],
        },
      ],
    });
    for (const o of [evilHeader, evilArg, evilEnv]) assert.equal(o!.form, undefined, o!.label);

    const [remote, pkg] = options({
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://x.test/mcp',
          headers: [
            { name: 'X-Api', value: 'sk-live-123', isSecret: true },
            { name: 'X-Region', default: 'eu' },
            { name: 'X-Tenant', value: '{TENANT}', variables: { TENANT: { default: 'acme' } } },
          ],
        },
      ],
      packages: [
        {
          registryType: 'npm',
          identifier: 'tool',
          version: '1.0.0',
          runtimeArguments: [{ type: 'named', name: '--yes' }],
          packageArguments: [{ type: 'positional', isRequired: true, valueHint: 'path' }],
          environmentVariables: [
            { name: 'BASE', value: 'https://{HOST}/api' },
            { name: 'EMPTY', value: '' },
          ],
        },
      ],
    });
    assert.deepEqual(remote!.form!.headers, [
      { name: 'X-Api', value: '${env:X_API}' },
      { name: 'X-Region', value: 'eu' },
      { name: 'X-Tenant', value: 'acme' },
    ]);
    assert.deepEqual(pkg!.form!.args, ['--yes', 'tool@1.0.0']);
    assert.deepEqual(pkg!.form!.env, [{ name: 'BASE', value: 'https://${env:HOST}/api' }]);
    assert.deepEqual(
      pkg!.variables.map((v) => [v.name, v.written ?? '-', v.required]),
      [
        ['HOST', '${env:HOST}', true],
        ['EMPTY', '-', false],
        ['<path>', '-', true],
      ],
    );
  });

  test('review fixes: pinning, OCI hosts, npm -y (#159 review)', () => {
    const pkgs = (...packages: Record<string, unknown>[]) =>
      parseRegistryPage({ servers: [{ server: { name: 'x/y', version: '1.0.0', packages } }] })
        .servers[0]!.options;
    const [npmNoVersion, pypiNoVersion, npmRuntime] = pkgs(
      { registryType: 'npm', identifier: 'a' },
      { registryType: 'pypi', identifier: 'b' },
      {
        registryType: 'npm',
        identifier: 'c',
        version: '2.0.0',
        runtimeArguments: [
          { type: 'named', name: '--registry', value: 'https://registry.npmjs.org' },
        ],
      },
    );
    assert.match(npmNoVersion!.unsupported ?? '', /version/);
    assert.match(pypiNoVersion!.unsupported ?? '', /version/);
    assert.deepEqual(npmRuntime!.form!.args, [
      '-y',
      '--registry',
      'https://registry.npmjs.org',
      'c@2.0.0',
    ]);
    const image = (o: { form?: { args: string[] } | undefined } | undefined) =>
      o?.form?.args.at(-1);
    const [port, digest, tagged, unpinned, ghcrBase, hubBase, mismatch] = pkgs(
      { registryType: 'oci', identifier: 'localhost:5000/img', version: '3.1' },
      { registryType: 'oci', identifier: 'img@sha256:abc' },
      { registryType: 'oci', identifier: 'img:1.2' },
      { registryType: 'oci', identifier: 'localhost:5000/img' },
      {
        registryType: 'oci',
        identifier: 'example/tools',
        version: '1.0',
        registryBaseUrl: 'https://ghcr.io',
      },
      {
        registryType: 'oci',
        identifier: 'example/tools',
        version: '1.0',
        registryBaseUrl: 'https://docker.io',
      },
      {
        registryType: 'oci',
        identifier: 'quay.io/example/tools',
        version: '1.0',
        registryBaseUrl: 'https://ghcr.io',
      },
    );
    assert.equal(image(port), 'localhost:5000/img:3.1');
    assert.equal(image(digest), 'img@sha256:abc');
    assert.equal(image(tagged), 'img:1.2');
    assert.equal(unpinned!.form, undefined, 'a host port is not a tag');
    assert.equal(image(ghcrBase), 'ghcr.io/example/tools:1.0');
    assert.equal(image(hubBase), 'example/tools:1.0');
    assert.equal(mismatch!.form, undefined);
  });

  test('names, marketplace URLs and list URLs', () => {
    assert.equal(serverNameFor('io.github.upstash/context7'), 'context7');
    assert.equal(serverNameFor('a/context7', new Set(['context7', 'context7-2'])), 'context7-3');
    assert.equal(serverNameFor('x/Sunbeam'), 'Sunbeam-mcp');
    assert.equal(serverNameFor('x/a b!'), 'a-b');
    assert.equal(marketplaceUrlProblem('https://mcp.example.com'), '');
    assert.equal(marketplaceUrlProblem('http://localhost:3000'), '');
    assert.match(marketplaceUrlProblem('http://mcp.example.com'), /https/);
    assert.match(marketplaceUrlProblem('https://u:p@mcp.example.com'), /user name/);
    assert.match(marketplaceUrlProblem('nope'), /complete URL/);
    assert.match(marketplaceUrlProblem('https://mcp.example.com/?'), /query/);
    assert.match(marketplaceUrlProblem('https://mcp.example.com#'), /query/);
    assert.equal(normalizeMarketplaceUrl(' HTTPS://R.Test:443/v0.1/ '), 'https://r.test');
    assert.equal(normalizeMarketplaceUrl('https://r.test/api/v0/'), 'https://r.test/api');
    assert.equal(normalizeMarketplaceUrl('http://localhost:3000/'), 'http://localhost:3000');
    assert.equal(
      serversUrl('https://r.test/v0.1/', 'git hub', 'c1'),
      'https://r.test/v0.1/servers?search=git+hub&limit=20&version=latest&cursor=c1',
    );
    assert.equal(
      serversUrl('https://r.test', ''),
      'https://r.test/v0.1/servers?limit=20&version=latest',
    );
  });

  test('the client: a 5-minute cache, HTTP errors, bad answers, the size limit', async () => {
    let now = 0;
    const calls: string[] = [];
    let answer: { ok: boolean; status: number; body: string } = {
      ok: true,
      status: 200,
      body: JSON.stringify({ servers: [CONTEXT7] }),
    };
    const fetchFn: RegistryFetch = (url) => {
      calls.push(url);
      return Promise.resolve({
        ok: answer.ok,
        status: answer.status,
        text: () => Promise.resolve(answer.body),
      });
    };
    const client = new RegistryClient(fetchFn, () => now);
    assert.equal((await client.page('https://r.test', 'x')).servers.length, 1);
    await client.page('https://r.test', 'x');
    assert.equal(calls.length, 1, 'cached');
    now = 5 * 60_000 + 1;
    await client.page('https://r.test', 'x');
    assert.equal(calls.length, 2, 'stale after 5 minutes');
    await client.page('https://r.test', 'x', undefined, true);
    assert.equal(calls.length, 3, 'forced');
    answer = { ok: false, status: 503, body: '' };
    await assert.rejects(client.page('https://r.test', 'y'), /HTTP 503/);
    answer = { ok: true, status: 200, body: '<html>' };
    await assert.rejects(client.page('https://r.test', 'z'), /not JSON/);
    answer = { ok: true, status: 200, body: ' '.repeat(5 * 1024 * 1024 + 1) };
    await assert.rejects(client.page('https://r.test', 'big'), /too large/);
  });

  test('the client: streamed size limit, Content-Length, bounded cache (#159 review)', async () => {
    const chunk = new Uint8Array(1024).fill(32);
    let pulled = 0;
    let cancelled = false;
    let declared: string | null = null;
    let calls = 0;
    const fetchFn: RegistryFetch = () => {
      calls++;
      pulled = 0;
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n === 'content-length' ? declared : null) },
        body: new ReadableStream<Uint8Array>(
          {
            pull(c) {
              pulled++;
              c.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        text: () => Promise.reject(new Error('the body is streamed')),
      });
    };
    const client = new RegistryClient(fetchFn, () => 0, 4096);
    await assert.rejects(client.page('https://r.test', 'endless'), /too large/);
    assert.ok(cancelled, 'the download is cancelled');
    assert.ok(pulled <= 6, `stopped early (${pulled} chunks)`);
    declared = '999999';
    await assert.rejects(client.page('https://r.test', 'declared'), /too large/);
    assert.equal(pulled, 0, 'refused before reading');

    const json = new TextEncoder().encode(JSON.stringify({ servers: [] }));
    const small = new RegistryClient(
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(c) {
              calls++;
              c.enqueue(json);
              c.close();
            },
          }),
          text: () => Promise.reject(new Error('the body is streamed')),
        }),
      () => 0,
    );
    calls = 0;
    for (let i = 0; i <= 100; i++) await small.page('https://r.test', `q${i}`);
    await small.page('https://r.test', 'q100');
    assert.equal(calls, 101, 'the newest page stays cached');
    await small.page('https://r.test', 'q0');
    assert.equal(calls, 102, 'the oldest page was evicted');
  });
});
