import assert from 'node:assert/strict';
import { formProblems } from '../../src/mcp/mcpServerCatalog';
import {
  marketplaceUrlProblem,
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
      sse!.variables.map((v) => [v.name, v.secret]),
      [
        ['TENANT', false],
        ['API_TOKEN', true],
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
      pypi!.variables.map((v) => [v.name, v.written ?? '-']),
      [
        ['LEVEL', 'info'],
        ['REGION', '${env:REGION}'],
        ['EXTRA', '-'],
        ['ROOT', '-'],
        ['WORKDIR', '${env:WORKDIR}'],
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
});
