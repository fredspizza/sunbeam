/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { selectionCandidates, selectionChatTarget } from '../../src/chat/selectionTarget';
import { promptHistory } from '../../src/chat/chatPresentation';
import {
  filterHistory,
  onFirstLine,
  onLastLine,
  PromptHistory,
} from '../../src/chat/webview/promptHistory';
import { nextMode } from '../../src/model/config';
import { SessionStore } from '../../src/model/SessionStore';
import { type InternalEvent as SessionEvent } from '../../src/model/events';
import { type TranscriptItem } from '../../src/model/types';
import { MemoryLogger } from '../support/fakes';

function session(events: SessionEvent[]) {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(
    {
      id: 's',
      harnessId: 'claude-agent',
      cwd: '/work/s',
      additionalDirectories: [],
      archived: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    },
    { connected: true, protocolVersion: 1 },
  );
  store.apply('s', events);
  store.flush();
  return store.getSession('s')!;
}

const modeOption = (currentValue: string, values: string[]): SessionEvent => ({
  type: 'ConfigOptionsReplaced',
  options: [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue,
      choices: values.map((value) => ({ value, name: value.toUpperCase() })),
      grouped: false,
    },
  ],
});

suite('keyboard shortcuts (#62)', () => {
  suite('prompt history', () => {
    test('ArrowUp walks back, ArrowDown forward, past the newest the draft comes back', () => {
      const h = new PromptHistory();
      h.setEntries(['one', 'two', 'three']);
      assert.equal(h.previous('my draft'), 'three');
      assert.equal(h.previous('three'), 'two');
      assert.equal(h.previous('two'), 'one');
      assert.equal(h.previous('one'), undefined, 'no older prompt: the caret moves as usual');
      assert.equal(h.next(), 'two');
      assert.equal(h.next(), 'three');
      assert.equal(h.next(), 'my draft');
      assert.equal(h.next(), undefined, 'not browsing: ArrowDown moves the caret');
      assert.equal(h.browsing, false);
    });

    test('no history: nothing to recall', () => {
      const h = new PromptHistory();
      h.setEntries([]);
      assert.equal(h.previous('x'), undefined);
      assert.equal(h.next(), undefined);
    });

    test('reset after sending starts again from the newest prompt, without the old draft', () => {
      const h = new PromptHistory();
      h.setEntries(['one', 'two']);
      h.previous('draft');
      h.reset();
      h.setEntries(['one', 'two', 'sent']);
      assert.equal(h.previous(''), 'sent');
      assert.equal(h.next(), '');
    });

    test('a new prompt arriving while browsing keeps the entry shown', () => {
      const h = new PromptHistory();
      h.setEntries(['one', 'two']);
      assert.equal(h.previous(''), 'two');
      h.setEntries(['one', 'two', 'queued one sent']);
      assert.equal(h.previous('two'), 'one');
    });

    test('first and last line of the caret', () => {
      assert.ok(onFirstLine('abc', 3));
      assert.ok(onFirstLine('ab\ncd', 2));
      assert.ok(!onFirstLine('ab\ncd', 3));
      assert.ok(onLastLine('ab\ncd', 3));
      assert.ok(!onLastLine('ab\ncd', 2));
      assert.ok(onFirstLine('', 0) && onLastLine('', 0));
    });

    test('entries come from the user messages, blank ones and repeats in a row dropped', () => {
      const msg = (role: 'user' | 'agent', text: string): TranscriptItem => ({
        kind: 'message',
        role,
        text,
      });
      const transcript = [
        msg('user', 'fix the bug'),
        msg('agent', 'done'),
        msg('user', 'fix the bug'),
        msg('user', '  '),
        msg('user', '/clear'),
        msg('user', 'next'),
        msg('user', 'next'),
        { kind: 'toolCall' as const, toolCallId: 't' },
      ];
      assert.deepEqual(promptHistory(transcript, 10), ['fix the bug', '/clear', 'next']);
      assert.deepEqual(promptHistory(transcript, 2), ['/clear', 'next']);
    });
  });

  suite('history list', () => {
    const entries = ['Fix the bug', 'add tests', 'fix lint\nand format'];

    test('newest first; an empty filter lists everything', () => {
      assert.deepEqual(
        filterHistory(entries, '').map((m) => m.text),
        ['fix lint\nand format', 'add tests', 'Fix the bug'],
      );
    });

    test('the input filters by substring, any case, and the match is highlighted', () => {
      const matches = filterHistory(entries, 'fix');
      assert.deepEqual(
        matches.map((m) => m.text),
        ['fix lint\nand format', 'Fix the bug'],
      );
      assert.deepEqual(matches[1]?.ranges, [[0, 3]]);
      assert.deepEqual(filterHistory(entries, 'format')[0]?.ranges, [[13, 19]]);
      assert.deepEqual(filterHistory(entries, 'nothing'), []);
    });
  });

  suite('mode cycling', () => {
    test('the next choice of the mode option, wrapping around', () => {
      assert.deepEqual(nextMode(session([modeOption('ask', ['ask', 'plan', 'auto'])])), {
        optionId: 'mode',
        value: 'plan',
      });
      assert.deepEqual(nextMode(session([modeOption('auto', ['ask', 'plan', 'auto'])])), {
        optionId: 'mode',
        value: 'ask',
      });
    });

    test('an unknown current value starts at the first choice', () => {
      assert.equal(nextMode(session([modeOption('gone', ['ask', 'plan'])]))?.value, 'ask');
    });

    test('legacy modes stand in for a mode option', () => {
      const s = session([
        {
          type: 'ModesReplaced',
          modes: {
            current: 'plan',
            available: [
              { id: 'default', name: 'Ask' },
              { id: 'plan', name: 'Plan' },
            ],
          },
        },
      ]);
      assert.deepEqual(nextMode(s), { optionId: '__legacy_mode', value: 'default' });
    });

    test('no mode, or only one choice: nothing to cycle', () => {
      assert.equal(nextMode(session([])), undefined);
      assert.equal(nextMode(session([modeOption('ask', ['ask'])])), undefined);
    });
  });

  test('Add Selection tries the selected session when the last active chat is disconnected', () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    try {
      for (const id of ['A', 'B', 'C']) {
        store.addSession(
          {
            id,
            harnessId: 'claude-agent',
            cwd: `/work/${id}`,
            additionalDirectories: [],
            archived: false,
            lastSeenAt: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          { connected: id !== 'B', protocolVersion: 1 },
        );
      }
      store.apply('A', [{ type: 'SubagentUpsert', childId: 'child', patch: { title: 'child' } }]);
      const candidates = store.topLevel().filter((s) => s.connected);
      assert.equal(selectionChatTarget(store, candidates, 'B', 'A'), 'A');
      assert.equal(selectionChatTarget(store, candidates, 'B', 'child'), 'A');
      assert.equal(selectionChatTarget(store, candidates, 'C', 'A'), 'C');
      assert.equal(selectionChatTarget(store, candidates, 'B', undefined), undefined);
    } finally {
      store.dispose();
    }
  });

  test('Add Selection prefers the connected sessions whose folders contain the file (#314)', () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    try {
      const add = (
        id: string,
        cwd: string,
        additionalDirectories: string[] = [],
        connected = true,
        callerId?: string,
      ) =>
        store.addSession(
          {
            id,
            harnessId: 'claude-agent',
            cwd,
            additionalDirectories,
            archived: false,
            lastSeenAt: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            ...(callerId ? { delegate: { callerId } } : {}),
          },
          { connected, protocolVersion: 1 },
        );
      add('main', '/work/repo');
      add('nested', '/work/repo/.worktrees/x');
      add('sibling', '/work/sibling');
      add('sibling2', '/other', ['/work/sibling/']);
      add('gone', '/work/gone', [], false);
      add('delegate', '/work/repo/.worktrees/d', [], true, 'main');
      const ids = (file?: string) => selectionCandidates(store, file).map((s) => s.id);
      const connected = ['main', 'nested', 'sibling', 'sibling2', 'delegate'];
      assert.deepEqual(ids('/work/repo/a.ts'), ['main']);
      assert.deepEqual(ids('/work/repo/.worktrees/x/a.ts'), ['nested'], 'the deepest folder');
      assert.deepEqual(
        ids('/work/sibling/a.ts'),
        ['sibling', 'sibling2'],
        'only the matching ones',
      );
      assert.deepEqual(ids('/work/repo/.worktrees/d/a.ts'), ['main'], 'a delegate has no composer');
      assert.deepEqual(ids('/elsewhere/a.ts'), connected, 'outside every session');
      assert.deepEqual(ids('/work/gone/a.ts'), connected, 'a disconnected session does not count');
      assert.deepEqual(ids(), connected, 'untitled or virtual');
      const target = (file: string, last?: string, selected?: string) =>
        selectionChatTarget(store, selectionCandidates(store, file), last, selected);
      assert.equal(target('/work/sibling/a.ts', 'main', 'sibling2'), 'sibling2');
      assert.equal(target('/work/sibling/a.ts', 'main', 'nested'), undefined, 'asks among the two');
      assert.equal(target('/elsewhere/a.ts', 'nested', 'main'), 'nested', 'the last active chat');
    } finally {
      store.dispose();
    }
  });
});
