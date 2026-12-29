/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { REDACTED } from '../../src/acp/redact';
import { formatPayload } from '../../src/acp/trafficFormat';
import {
  argsProblems,
  mapProblems,
  presetJsonProblems,
  textProblems,
} from '../../src/mcp/config/configSecrets';

suite('configuration tools (#158): no secrets written by agents', () => {
  test('env and headers: secret-named entries must come from ${env:NAME}', () => {
    assert.deepEqual(
      mapProblems('headers', {
        Authorization: 'Bearer ${env:GITHUB_TOKEN}',
        'X-Api-Key': '${env:API_KEY}',
        Accept: 'application/json',
      }),
      [],
    );
    assert.deepEqual(mapProblems('env', { GITHUB_TOKEN: '${env:GITHUB_TOKEN}', DEBUG: '1' }), []);
    const bad = mapProblems('headers', {
      Authorization: 'Bearer abc123',
      'X-Api-Key': 'plain',
      Cookie: 'Bearer ${env:X} extra',
    });
    assert.equal(bad.length, 3, bad.join('\n'));
    assert.match(bad[0] ?? '', /headers\.Authorization looks like a secret.*\$\{env:NAME\}/);
  });

  test('a secret-looking literal under any name is refused', () => {
    assert.equal(mapProblems('env', { NOTE: 'sk-abcdefghijklmnopqrstuv' }).length, 1);
    assert.equal(mapProblems('env', { NOTE: 'ghp_abcdefghijklmnopqrstuv' }).length, 1);
    assert.deepEqual(mapProblems('env', { NOTE: 'just text' }), []);
  });

  test('command lines: inline secrets and the value after a --token style flag', () => {
    assert.deepEqual(argsProblems('args', ['npx', '-y', '@x/server', '--port', '3000']), []);
    assert.deepEqual(argsProblems('args', ['--api-key', '${env:API_KEY}']), []);
    assert.deepEqual(argsProblems('args', ['--api-key=${env:API_KEY}']), []);
    assert.equal(argsProblems('args', ['--api-key', 'hunter2']).length, 1);
    assert.equal(argsProblems('args', ['--password=hunter2']).length, 1);
    assert.equal(argsProblems('args', ['serve', 'sk-abcdefghijklmnopqrstuv']).length, 1);
    assert.match(argsProblems('args', ['--token', 'x'])[0] ?? '', /^args\[1\] looks like a secret/);
  });

  test('URLs, startup commands and _meta', () => {
    assert.deepEqual(textProblems('url', 'https://api.example.com/mcp'), []);
    assert.equal(textProblems('url', 'https://api.example.com/mcp?api_key=abc123').length, 1);
    assert.deepEqual(textProblems('url', 'https://api.example.com/mcp?api_key=${env:K}'), []);
    assert.deepEqual(
      presetJsonProblems('meta', { claudeCode: { options: { model: 'opus' } } }),
      [],
    );
    assert.equal(presetJsonProblems('meta', { auth: { token: 'abc' } }).length, 1);
    // Presets are sent as stored: a template would reach the agent as text (review finding P1).
    assert.match(
      presetJsonProblems('meta', { auth: { token: '${env:T}' } })[0] ?? '',
      /do not expand .*set_harness/,
    );
    assert.equal(
      presetJsonProblems('meta', { list: ['ok', 'ghp_abcdefghijklmnopqrstuv'] }).length,
      1,
    );
  });

  test('protocol log payloads redact secret text inside strings too', () => {
    const text = formatPayload({
      jsonrpc: '2.0',
      method: 'mcp/message',
      params: {
        method: 'tools/call',
        params: {
          name: 'set_mcp_server',
          arguments: {
            name: 'gh',
            args: [
              '--token=ghp_abcdefghijklmnopqrstuv',
              'sk-abcdefghijklmnopqrstuv',
              '--api-key',
              'plain-secret-1',
            ],
            url: 'https://x.test/mcp?api_key=abc123',
            env: { GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuv' },
            headers: { Authorization: 'Bearer abc' },
          },
        },
      },
    });
    // Review P2: the value after a `--api-key` style flag has no token shape but is redacted too.
    assert.doesNotMatch(text, /ghp_|sk-abc|abc123|Bearer abc|plain-secret/);
    assert.ok(text.includes(REDACTED));
    assert.match(text, /"name": "set_mcp_server"/, 'the rest stays readable');
  });

  test('review P3: per-string redaction keeps protocol identifiers', () => {
    const text = formatPayload({ params: { idempotencyKey: 'not-a-secret', note: 'token=abc' } });
    assert.match(text, /"idempotencyKey": "not-a-secret"/);
    assert.match(text, /token=«redacted»/);
  });

  test('review P0: only values carried forward unchanged are exempt', () => {
    assert.deepEqual(mapProblems('env', { API_KEY: 'old' }, { API_KEY: 'old' }), []);
    assert.equal(mapProblems('env', { API_KEY: 'new' }, { API_KEY: 'old' }).length, 1);
    assert.deepEqual(argsProblems('cl', ['x', '--token', 'old'], ['x', '--token', 'old']), []);
    assert.equal(argsProblems('cl', ['x', '--token', 'new'], ['x', '--token', 'old']).length, 1);
    assert.equal(
      argsProblems('cl', ['--token', 'old'], ['x', '--token', 'old']).length,
      1,
      'moved',
    );
    assert.deepEqual(textProblems('url', 'https://a/?token=old', 'https://a/?token=old'), []);
    assert.equal(textProblems('url', 'https://a/?token=new', 'https://a/?token=old').length, 1);
    assert.deepEqual(
      presetJsonProblems('meta', { a: { apiKey: 'old' } }, { a: { apiKey: 'old' } }),
      [],
    );
    assert.equal(
      presetJsonProblems('meta', { a: { apiKey: 'new' } }, { a: { apiKey: 'old' } }).length,
      1,
    );
    assert.equal(
      presetJsonProblems('meta', { list: ['token=new'] }, { list: ['token=old'] }).length,
      1,
    );
  });

  test('review P1: presets take neither secrets nor templates; MCP fields still take templates', () => {
    assert.match(
      textProblems('startupCommands[0]', '/login ${env:TOKEN}', undefined, false)[0] ?? '',
      /presets do not expand/,
    );
    assert.deepEqual(textProblems('startupCommands[0]', '/clear', undefined, false), []);
    assert.match(
      presetJsonProblems('configOptions', { apiKey: 'abc' })[0] ?? '',
      /looks like a secret .*cannot hold secrets/,
    );
    assert.deepEqual(presetJsonProblems('configOptions', { model: 'opus', fast: 'true' }), []);
    assert.deepEqual(textProblems('url', 'https://a/?key=${env:K}'), [], 'MCP urls are expanded');
    assert.deepEqual(mapProblems('env', { API_KEY: '${env:K}' }), []);
  });
});
