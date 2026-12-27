/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import {
  chatItems,
  reviewFinding,
  reviewFindings,
  type ChatContext,
} from '../../src/chat/chatPresentation';
import { isReviewPrompt } from '../../src/chat/reviewCommands';
import {
  findingFingerprint,
  fixFindingsPrompt,
  fixFindingsTitle,
  fixPrompt,
  parseReview,
  requestedFindings,
  type ReviewFinding,
} from '../../src/chat/reviewFindings';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { SessionStore } from '../../src/model/SessionStore';
import { expandVariables } from '../../src/prompts/variables';
import { MemoryLogger } from '../support/fakes';

suite('Review commands (#82, #131)', () => {
  test('review prompts are recognized, other prompts are not', () => {
    for (const t of [
      '/review',
      '/review-branch main',
      '/code-review low',
      '/security-review',
      ' /review-commit x',
    ])
      assert.ok(isReviewPrompt(t), t);
    // A prompt that used {{findings}} (#131).
    assert.ok(isReviewPrompt(expandVariables('Check this.\n\n{{findings}}', {})));
    for (const t of ['/reviewer', 'please review this', '/compact', 'review the code'])
      assert.ok(!isReviewPrompt(t), t);
  });
});

suite('Review findings (#82)', () => {
  test('Codex output, as captured from codex-acp 2.13.0', () => {
    const text = [
      'The new loop reads past the end of the array, causing ordinary calls to `avg` to return `NaN`.',
      '',
      'Review comment:',
      '',
      '- [P1] Stop the average loop before the end of the array — /tmp/repo/math.ts:3-3',
      '  For a non-empty array such as `[2, 4]`, the `<=` condition lets the loop reach `xs.length`.',
      '  Stop the loop at `i < xs.length`.',
      '- [P3] Name the accumulator — /tmp/repo/math.ts:2-4',
      '  `s` is terse.',
    ].join('\n');
    const segments = parseReview(text);
    assert.ok(segments);
    assert.deepEqual(
      segments.map((s) => s.kind),
      ['text', 'finding', 'finding'],
    );
    const findings = segments.flatMap((s) => (s.kind === 'finding' ? [s.finding] : []));
    assert.deepEqual(findings[0], {
      severity: 'P1',
      level: 'high',
      title: 'Stop the average loop before the end of the array',
      body:
        'For a non-empty array such as `[2, 4]`, the `<=` condition lets the loop reach `xs.length`.\n' +
        'Stop the loop at `i < xs.length`.',
      path: '/tmp/repo/math.ts',
      line: 3,
    });
    assert.deepEqual(
      findings.map((f) => [f.level, f.endLine]),
      [
        ['high', undefined],
        ['low', 4],
      ],
    );
  });

  test('Claude /code-review output, as captured from claude-agent-acp 0.116.0', () => {
    const text =
      'math.ts:3 — important — The loop condition `i <= xs.length` is off by one. On the last pass it reads ' +
      '`xs[xs.length]`, so `avg` returns `NaN`. Fix: change the condition to `i < xs.length`.\n\n' +
      'src/a.ts:10 — nit — Unused import.';
    const segments = parseReview(text);
    assert.ok(segments);
    const findings = segments.flatMap((s) => (s.kind === 'finding' ? [s.finding] : []));
    assert.deepEqual(
      findings.map((f) => [f.severity, f.level, f.title, f.path]),
      [
        ['Important', 'high', 'The loop condition `i <= xs.length` is off by one.', 'math.ts'],
        ['Nit', 'low', 'Unused import.', 'src/a.ts'],
      ],
    );
    assert.ok(findings.at(0)?.body.startsWith('On the last pass'));
  });

  test('text after a finding stays Markdown', () => {
    const segments = parseReview(
      '- [P2] Risky cast — a.ts:1\n  Explain.\n\nOverall: looks fine otherwise.',
    );
    assert.deepEqual(
      segments?.map((s) => (s.kind === 'text' ? s.text.trim() : s.finding.title)),
      ['Risky cast', 'Overall: looks fine otherwise.'],
    );
  });

  test('no findings, or findings only inside a code fence → undefined', () => {
    assert.equal(parseReview('No issues found.'), undefined);
    assert.equal(parseReview('```\n- [P1] Example — a.ts:1\n```'), undefined);
    assert.equal(parseReview('See a.ts:3 — this line — is fine'), undefined);
  });

  test('fix prompt names the finding', () => {
    const f: ReviewFinding = {
      severity: 'P1',
      level: 'high',
      title: 'Off by one',
      body: 'Use <.',
      path: 'math.ts',
      line: 3,
      endLine: 4,
    };
    assert.equal(fixPrompt(f), 'Fix this review finding:\n\n[P1] Off by one — math.ts:3-4\nUse <.');
    assert.equal(
      fixPrompt({ ...f, body: '', endLine: undefined }),
      'Fix this review finding:\n\n[P1] Off by one — math.ts:3',
    );
  });

  test('Fix All / Fix Selected prompt: one finding as the fix prompt, several numbered (#164)', () => {
    const a: ReviewFinding = {
      severity: 'P1',
      level: 'high',
      title: 'Off by one',
      body: 'Use <.\n\nNot <=.',
      path: 'math.ts',
      line: 3,
      endLine: 4,
    };
    const b: ReviewFinding = {
      ...a,
      severity: 'Nit',
      level: 'low',
      title: 'Rename s',
      body: '',
      line: 2,
      endLine: undefined,
    };
    assert.equal(fixFindingsPrompt([a]), fixPrompt(a));
    assert.equal(
      fixFindingsPrompt([a, b]),
      'Fix these 2 review findings:\n\n' +
        '1. [P1] Off by one — math.ts:3-4\n   Use <.\n   Not <=.\n\n' +
        '2. [Nit] Rename s — math.ts:2',
    );
    // Shown collapsed under a name (#231).
    assert.equal(fixFindingsTitle(1), 'Fix review finding');
    assert.equal(fixFindingsTitle(3), 'Fix 3 review findings');
  });

  test('a fix request names findings by index and the fingerprint the webview rendered (#164)', () => {
    const a: ReviewFinding = {
      severity: 'P1',
      level: 'high',
      title: 'Off by one',
      body: 'Use <.',
      path: 'math.ts',
      line: 3,
    };
    const b: ReviewFinding = { ...a, severity: 'P3', title: 'Rename s', line: 2 };
    const [ka, kb] = [findingFingerprint(a), findingFingerprint(b)];
    assert.match(ka, /^[\w-]{16}$/);
    assert.notEqual(ka, kb);
    // The body is part of it: a body still streaming is a changed finding.
    assert.notEqual(findingFingerprint({ ...a, body: 'Use <. Not <=.' }), ka);
    assert.equal(findingFingerprint({ ...a }), ka, 'content only');

    // Fix All: every finding, with every fingerprint in card order.
    assert.deepEqual(requestedFindings([a, b], undefined, [ka, kb]), [a, b]);
    assert.equal(requestedFindings([a, b], undefined, [ka]), undefined, 'a finding came in since');
    assert.equal(requestedFindings([a, b], undefined, [kb, ka]), undefined, 'findings moved');
    assert.equal(requestedFindings([], undefined, []), undefined);
    // Fix Selected: card order, each once.
    assert.deepEqual(requestedFindings([a, b], [1, 0, 1], [kb, ka, kb]), [a, b]);
    assert.deepEqual(requestedFindings([a, b], [1], [kb]), [b]);
    // A valid index whose finding changed (or another finding's fingerprint) refuses the whole request.
    assert.equal(requestedFindings([a, b], [0], [kb]), undefined);
    assert.equal(requestedFindings([a, b], [0, 1], [ka, ka]), undefined);
    assert.equal(requestedFindings([a, b], [0, 2], [ka, kb]), undefined, 'unknown index');
    assert.equal(
      requestedFindings([a, b], [1, 1], [kb, ka]),
      undefined,
      'one index, two fingerprints',
    );
    assert.equal(requestedFindings([a, b], [0], []), undefined);
  });
});

suite('Review findings in the chat (#82)', () => {
  const ROOT = path.resolve('/repo');
  const FINDING = '- [P1] Off by one — math.ts:3\n  Use <.';

  test('only the answer to a review prompt becomes cards; the host resolves a finding by item and index', () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    store.addSession(
      {
        id: 's',
        harnessId: 'mock',
        cwd: ROOT,
        additionalDirectories: [],
        archived: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
      { connected: true },
    );
    store.apply('s', [
      { type: 'MessageUpsert', role: 'user', messageId: 'u1', text: 'explain this' },
      { type: 'MessageChunk', role: 'agent', messageId: 'a1', text: FINDING },
      { type: 'MessageUpsert', role: 'user', messageId: 'u2', text: '/review' },
      { type: 'MessageChunk', role: 'agent', messageId: 'a2', text: `Summary.\n\n${FINDING}` },
    ]);
    const existing = path.join(ROOT, 'math.ts');
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      fileExists: (p) => p === existing,
    };
    const agents = chatItems(ctx, store.get('s')!).filter((i) => i.kind === 'agent');
    assert.equal(agents.length, 2);
    const [plain, review] = agents;
    assert.ok(plain?.kind === 'agent' && review?.kind === 'agent');
    assert.equal(plain.review, undefined, 'not a review turn');
    assert.deepEqual(review.review, [
      { kind: 'text', text: 'Summary.\n' },
      {
        kind: 'finding',
        index: 0,
        key: findingFingerprint({
          severity: 'P1',
          level: 'high',
          title: 'Off by one',
          body: 'Use <.',
          path: 'math.ts',
          line: 3,
        }),
        severity: 'P1',
        level: 'high',
        title: 'Off by one',
        body: 'Use <.',
        location: 'math.ts:3',
        link: true,
        fixable: true,
      },
    ]);
    assert.deepEqual(reviewFinding(ctx, store.get('s')!, review.id, 0)?.path, existing);
    assert.equal(reviewFinding(ctx, store.get('s')!, plain.id, 0), undefined, 'not a review turn');
    assert.equal(reviewFinding(ctx, store.get('s')!, review.id, 1), undefined, 'no such finding');
    assert.equal(reviewFindings(store.get('s')!, review.id)?.length, 1);
    assert.equal(reviewFindings(store.get('s')!, plain.id), undefined, 'not a review turn');
  });

  test('openFinding / fixFinding / review messages are checked', () => {
    assert.deepEqual(
      parseWebviewMessage({ type: 'fixFinding', itemId: 'i1', index: 0, key: 'k' }),
      {
        type: 'fixFinding',
        itemId: 'i1',
        index: 0,
        key: 'k',
      },
    );
    // #164: the rendered fingerprint is required, and short.
    assert.equal(parseWebviewMessage({ type: 'fixFinding', itemId: 'i1', index: 0 }), undefined);
    assert.equal(
      parseWebviewMessage({ type: 'fixFinding', itemId: 'i1', index: 0, key: 'k'.repeat(65) }),
      undefined,
    );
    assert.deepEqual(parseWebviewMessage({ type: 'openFinding', itemId: 'i1', index: 0 }), {
      type: 'openFinding',
      itemId: 'i1',
      index: 0,
    });
    assert.equal(parseWebviewMessage({ type: 'openFinding', itemId: 'i1', index: 0.5 }), undefined);
    assert.equal(parseWebviewMessage({ type: 'openFinding', index: 0 }), undefined);
    assert.deepEqual(parseWebviewMessage({ type: 'review' }), { type: 'review' });
    // #164: Fix All (no indices, a fingerprint per finding) and Fix Selected (a fingerprint per index).
    assert.deepEqual(parseWebviewMessage({ type: 'fixFindings', itemId: 'i1', keys: ['a', 'b'] }), {
      type: 'fixFindings',
      itemId: 'i1',
      keys: ['a', 'b'],
    });
    assert.deepEqual(
      parseWebviewMessage({ type: 'fixFindings', itemId: 'i1', indices: [2, 0], keys: ['c', 'a'] }),
      { type: 'fixFindings', itemId: 'i1', indices: [2, 0], keys: ['c', 'a'] },
    );
    for (const indices of [[], [-1], [0.5], ['0'], 3, [0, 1, 2]])
      assert.equal(
        parseWebviewMessage({ type: 'fixFindings', itemId: 'i1', indices, keys: ['a', 'b'] }),
        undefined,
        JSON.stringify(indices),
      );
    const badKeys = [undefined, [], [''], [1], ['k'.repeat(65)], Array(1001).fill('a')];
    for (const [n, keys] of badKeys.entries())
      assert.equal(
        parseWebviewMessage({ type: 'fixFindings', itemId: 'i1', keys }),
        undefined,
        `bad keys #${n}`,
      );
    assert.equal(parseWebviewMessage({ type: 'fixFindings', keys: ['a'] }), undefined);
  });
});
