/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { REDACTED, redact, redactSecrets, redactText } from '../../src/acp/redact';
import { formatPayload, normalizeLevel, summarize } from '../../src/acp/trafficFormat';
import { SessionLogSinks } from '../../src/acp/SessionLogSinks';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { type TrafficLevel } from '../../src/acp/trafficFormat';
import { MemorySink } from '../support/fakes';
import { errorMessage } from '../../src/util/logger';

suite('redaction', () => {
  test('secret-looking keys and every env value are redacted, without mutating input', () => {
    const input = {
      params: {
        sessionId: 's1',
        apiKey: 'k',
        authToken: 'tok',
        nested: { password: 'p', Authorization: 'Bearer x', ok: 'visible' },
        env: { HOME: '/home/u', PATH: '/bin' },
        mcpServers: [
          {
            name: 'm',
            env: [{ name: 'A', value: 'secret' }],
            headers: [{ name: 'X', value: 'h' }],
          },
        ],
        idempotencyKey: 'not-a-secret',
        clientSecret: null,
      },
    };
    const copy: unknown = JSON.parse(JSON.stringify(input));
    const out = redact(input) as typeof input;
    assert.deepEqual(input, copy, 'input untouched');
    assert.equal(out.params.sessionId, 's1');
    assert.equal(out.params.apiKey, REDACTED);
    assert.equal(out.params.authToken, REDACTED);
    assert.equal(out.params.nested.password, REDACTED);
    assert.equal(out.params.nested.Authorization, REDACTED);
    assert.equal(out.params.nested.ok, 'visible');
    assert.deepEqual(out.params.env, { HOME: REDACTED, PATH: REDACTED });
    assert.deepEqual(out.params.mcpServers[0]!.env, [{ name: 'A', value: REDACTED }]);
    assert.deepEqual(out.params.mcpServers[0]!.headers, [{ name: 'X', value: REDACTED }]);
    assert.equal(out.params.idempotencyKey, 'not-a-secret');
    assert.equal(out.params.clientSecret, null);
  });

  test('free text (stderr) secrets are redacted', () => {
    assert.equal(redactText('using API_KEY=abc123 now'), `using API_KEY=${REDACTED} now`);
    assert.equal(redactText('authorization: Bearer xyz'), `authorization: ${REDACTED}`);
    assert.equal(redactText('{"access_token": "t0k"}'), `{"access_token": "${REDACTED}"}`);
    assert.equal(redactText('plain line'), 'plain line');
  });

  test('quoted secret assignments are redacted, quotes kept (review finding on #163)', () => {
    const R = REDACTED;
    assert.equal(redactText('export TOKEN="sample-secret-value"'), `export TOKEN="${R}"`);
    assert.equal(redactText("API_KEY='a b c' next"), `API_KEY='${R}' next`);
    assert.equal(redactText('password: "x y z"'), `password: "${R}"`);
    assert.equal(redactText('TOKEN="a\\"b" rest'), `TOKEN="${R}" rest`, 'escaped quote inside');
    assert.equal(redactText('TOKEN="cut off by trunc'), `TOKEN="${R}"`, 'unterminated');
    assert.equal(redactText('TOKEN="" x'), `TOKEN="${R}" x`);
    const json = JSON.stringify({ commandLine: 'GITHUB_TOKEN="ghs-value-1" npm test' });
    assert.doesNotMatch(redactText(json), /ghs-value-1/, 'JSON-escaped quotes (protocol log)');
    assert.equal(
      redactText(json),
      JSON.stringify({ commandLine: `GITHUB_TOKEN="${R}" npm test` }),
      'only the value: the rest of the line stays',
    );
  });

  test('cut-off private key blocks are redacted', () => {
    const body = `${'A'.repeat(64)}\n${'B'.repeat(64)}\n`;
    const noBegin = redactSecrets(`tail of output\n${body}-----END RSA PRIVATE KEY-----\nafter`);
    assert.doesNotMatch(noBegin, /AAAA|BBBB/);
    assert.match(noBegin, /^tail of output\n/);
    assert.match(noBegin, /after$/);
    const noEnd = redactSecrets(`before\n-----BEGIN PRIVATE KEY-----\n${body}`);
    assert.doesNotMatch(noEnd, /AAAA|BBBB/);
    assert.match(noEnd, /^before\n/);
  });
});

suite('traffic formatting', () => {
  test('summaries name direction, id, method, update kind and session', () => {
    assert.equal(
      summarize('out', {
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: 'abcdef123456' },
      }),
      '→ #3 session/prompt (sess abcdef12)',
    );
    assert.equal(
      summarize('in', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'abcdef123456', update: { sessionUpdate: 'plan' } },
      }),
      '← session/update plan (sess abcdef12)',
    );
    assert.equal(
      summarize('in', { jsonrpc: '2.0', id: 3, result: {} }, 'session/prompt'),
      '← #3 session/prompt ok',
    );
    assert.equal(
      summarize('in', { jsonrpc: '2.0', id: 4, error: { code: -32000, message: 'Auth required' } }),
      '← #4 error -32000 Auth required',
    );
  });

  test('error responses add the reason from data, redacted (#152)', () => {
    assert.equal(
      summarize(
        'in',
        {
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: -32603,
            message: 'Internal error',
            data: { details: 'no rollout found for thread id 01a262a4' },
          },
        },
        'session/resume',
      ),
      '← #1 session/resume error -32603 Internal error (no rollout found for thread id 01a262a4)',
    );
    assert.equal(
      summarize('in', {
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32000, message: 'Failed', data: 'bad token=abc123' },
      }),
      `← #2 error -32000 Failed (bad token=${REDACTED})`,
    );
    assert.equal(
      summarize('in', { jsonrpc: '2.0', id: 3, error: { code: 1, message: 'x', data: { n: 1 } } }),
      '← #3 error 1 x',
    );
  });

  test('errorMessage appends the data reason once (#152)', () => {
    const err = Object.assign(new Error('Internal error'), {
      data: { details: 'no rollout found' },
    });
    assert.equal(errorMessage(err), 'Internal error: no rollout found');
    assert.equal(
      errorMessage({ message: 'Oops: no rollout found', data: { message: 'no rollout found' } }),
      'Oops: no rollout found',
    );
    assert.equal(errorMessage(new Error('plain')), 'plain');
    assert.equal(errorMessage('text'), 'text');
  });

  test('payloads are pretty-printed, redacted and truncated past 8 KB', () => {
    const small = formatPayload({ token: 'x', a: 1 });
    assert.equal(small, `{\n  "token": "${REDACTED}",\n  "a": 1\n}`);
    const big = formatPayload({ text: 'é'.repeat(10_000) });
    assert.ok(Buffer.byteLength(big) < 8 * 1024 + 100);
    assert.match(big, /… \[truncated \d+ of \d+ bytes\]$/);
  });

  test('unknown levels fall back to info', () => {
    assert.equal(normalizeLevel('trace'), 'trace');
    assert.equal(normalizeLevel('off'), 'off');
    assert.equal(normalizeLevel('verbose'), 'info');
  });
});

suite('TrafficLog', () => {
  test('buffers until a session is bound, then opens a channel named after it', () => {
    const sinks: { name: string; sink: MemorySink }[] = [];
    const log = new TrafficLog(
      'Claude Agent',
      7,
      (name) => {
        const sink = new MemorySink();
        sinks.push({ name, sink });
        return sink;
      },
      () => 'info',
    );
    log.message('out', { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
    log.message('in', { jsonrpc: '2.0', id: 0, result: {} });
    assert.equal(sinks.length, 0);
    log.bindSession('0123456789abcdef');
    assert.equal(sinks[0]!.name, 'ACP: Claude Agent (01234567)');
    assert.deepEqual(sinks[0]!.sink.lines, ['info → #0 initialize', 'info ← #0 initialize ok']);
    log.dispose();
    assert.equal(sinks[0]!.sink.disposed, true);
  });

  test('falls back to a sequence suffix when no session is bound; errors open the channel', () => {
    let name = '';
    const sink = new MemorySink();
    const log = new TrafficLog(
      'Codex',
      3,
      (n) => ((name = n), sink),
      () => 'info',
    );
    log.note('spawn failed', 'error');
    assert.equal(name, 'ACP: Codex (#3)');
    assert.deepEqual(sink.lines, ['error spawn failed']);
    log.dispose();
  });

  test('responses are labelled with the request method in both directions; level is read live', () => {
    const sink = new MemorySink();
    let level: TrafficLevel = 'info';
    const log = new TrafficLog(
      'X',
      1,
      () => sink,
      () => level,
    );
    log.flush();
    log.message('in', {
      jsonrpc: '2.0',
      id: 9,
      method: 'fs/read_text_file',
      params: { sessionId: 's', path: '/a' },
    });
    log.message('out', { jsonrpc: '2.0', id: 9, result: { content: 'x' } });
    assert.deepEqual(sink.lines, [
      'info ← #9 fs/read_text_file (sess s)',
      'info → #9 fs/read_text_file ok',
    ]);
    level = 'trace';
    log.message('out', { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } });
    assert.match(sink.lines[2]!, /^info → session\/cancel \(sess s\)\n\{\n {2}"jsonrpc"/);
    level = 'off';
    log.message('out', { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } });
    log.stderr('ignored');
    assert.equal(sink.lines.length, 3);
    log.dispose();
  });

  test('a log created for a known session is named after it before binding', () => {
    let name = '';
    const log = new TrafficLog(
      'Codex',
      4,
      (n) => ((name = n), new MemorySink()),
      () => 'info',
      'abcdef0123456789',
    );
    log.note('spawn failed', 'error');
    assert.equal(name, 'ACP: Codex (abcdef01)');
    log.dispose();
  });
});

suite('SessionLogSinks', () => {
  const rig = () => {
    const created: { name: string; sink: MemorySink }[] = [];
    const sinks = new SessionLogSinks(() => (name) => {
      const sink = new MemorySink();
      created.push({ name, sink });
      return sink;
    });
    const log = (seq: number, session?: string) =>
      new TrafficLog('Mock', seq, sinks.factory, () => 'info', session);
    return { created, sinks, log };
  };

  test('logs of one session share a channel, with a separator per later process', () => {
    const { created, log } = rig();
    const first = log(1);
    first.note('process 1');
    first.bindSession('sess-0001-aaaa');
    const second = log(2, 'sess-0001-aaaa');
    second.note('process 2');
    second.flush();
    const third = log(3);
    third.note('process 3');
    third.bindSession('sess-0001-aaaa');
    assert.deepEqual(
      created.map((c) => c.name),
      ['ACP: Mock (sess-000)'],
    );
    assert.deepEqual(created[0]!.sink.lines, [
      'info process 1',
      'info ──── Agent process 2 (reconnected) ────',
      'info process 2',
      'info ──── Agent process 3 (reconnected) ────',
      'info process 3',
    ]);
    first.dispose();
    second.dispose();
    assert.equal(created[0]!.sink.disposed, false, 'still used by the third log');
    second.dispose();
    assert.equal(
      created[0]!.sink.disposed,
      false,
      'a second dispose of one log does not count twice',
    );
    third.dispose();
    assert.equal(created[0]!.sink.disposed, true);
  });

  test('different sessions and unbound logs get channels of their own; a fresh pool starts at process 1', () => {
    const { created, sinks, log } = rig();
    log(1, 'aaaaaaaa-1').flush();
    log(2, 'bbbbbbbb-2').flush();
    log(3).flush();
    log(4).flush();
    assert.deepEqual(
      created.map((c) => c.name),
      ['ACP: Mock (aaaaaaaa)', 'ACP: Mock (bbbbbbbb)', 'ACP: Mock (#3)', 'ACP: Mock (#4)'],
    );
    sinks.reset();
    log(5, 'aaaaaaaa-1').flush();
    assert.equal(created.length, 5);
    assert.deepEqual(created[4]!.sink.lines, []);
  });
});
