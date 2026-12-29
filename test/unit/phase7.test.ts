/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  badgeOf,
  NotificationGate,
  parsePolicy,
  shouldNotify,
  statusBarText,
  summarize,
  TransitionTracker,
} from '../../src/attention/attentionModel';
import { type WorktreeStatus } from '../../src/git/WorktreeService';
import {
  branchNameProblem,
  countStatusLines,
  defaultBranchName,
  parseAheadBehind,
  parseWorktreeList,
  worktreePath,
} from '../../src/git/worktrees';
import { SessionStore } from '../../src/model/SessionStore';
import { type SessionRecord } from '../../src/model/types';
import {
  cleanupItems,
  defaultSelected,
  isDirty,
  ownerState,
  removalSummary,
} from '../../src/views/cleanupPresentation';
import {
  BROWSE_VALUE,
  folderItems,
  harnessItems,
  isolationItems,
  pushRecent,
  recentCwds,
  sourceItems,
} from '../../src/views/newSessionPresentation';
import {
  containingFolder,
  customGroups,
  filterDescription,
  groupSessions,
  isFilterActive,
  matchesFilter,
  parseViewState,
  type SessionFilter,
} from '../../src/views/sessionFilters';
import { MemoryLogger } from '../support/fakes';

const logger = new MemoryLogger();

function record(id: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    harnessId: 'codex',
    cwd: `/work/${id}`,
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

function storeOf(...records: SessionRecord[]): SessionStore {
  const store = new SessionStore({ logger, debounceMs: 1 });
  for (const r of records) store.addSession(r, { connected: true, protocolVersion: 1 });
  return store;
}

const pending = (key: string, sessionId: string, title: string, createdAt: string) => ({
  key,
  sessionId,
  kind: 'permission' as const,
  title,
  createdAt,
});

suite('Worktree helpers', () => {
  test('default branch name: agent/<harness>-<yyyyMMdd-HHmm>', () => {
    assert.equal(
      defaultBranchName('claude-agent', new Date(2026, 11, 8, 9, 5)),
      'agent/claude-agent-20261208-0905',
    );
    assert.equal(
      defaultBranchName('My Harness!', new Date(2026, 0, 2, 13, 0)),
      'agent/my-harness-20260102-1300',
    );
  });

  test('branch name validation', () => {
    assert.equal(branchNameProblem('agent/codex-1'), undefined);
    for (const bad of [
      '',
      ' x',
      'a b',
      'a..b',
      'a~1',
      'a^',
      'a:b',
      'a?',
      'a*',
      'a[',
      'a\\b',
      '-x',
      '/x',
      'x/',
      'a//b',
      'x.',
      'a/.hidden',
      'x.lock',
      '@',
      'a@{1}',
      'a\u0001b',
    ]) {
      assert.ok(branchNameProblem(bad), `rejects ${JSON.stringify(bad)}`);
    }
  });

  test('worktree path from the location template', () => {
    assert.equal(
      worktreePath('${repoParent}/${repoName}.worktrees', '/src/app', 'agent/codex-1', '/home/u'),
      '/src/app.worktrees/agent-codex-1',
    );
    assert.equal(
      worktreePath('', '/src/app', 'b', '/home/u'),
      '/src/app.worktrees/b',
      'empty = default',
    );
    assert.equal(worktreePath('${userHome}/wt', '/src/app', 'b', '/home/u'), '/home/u/wt/b');
    assert.equal(
      worktreePath('.worktrees', '/src/app', 'b', '/home/u'),
      '/src/app/.worktrees/b',
      'relative to repo',
    );
  });

  test('parses git worktree list --porcelain', () => {
    const out = [
      'worktree /src/app',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /src/app.worktrees/feature',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/agent/feature',
      '',
      'worktree /tmp/detached',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n');
    const entries = parseWorktreeList(out);
    assert.equal(entries.length, 3);
    assert.deepEqual(entries[1], {
      path: '/src/app.worktrees/feature',
      head: '2222222222222222222222222222222222222222',
      branch: 'agent/feature',
      bare: false,
      detached: false,
      prunable: false,
    });
    assert.equal(entries[2]?.detached, true);
    assert.equal(entries[2].prunable, true);
    assert.equal(entries[2].branch, undefined);
  });

  test('status line count and ahead/behind', () => {
    assert.equal(countStatusLines(' M a.txt\n?? b.txt\n'), 2);
    assert.equal(countStatusLines(''), 0);
    assert.deepEqual(parseAheadBehind('1\t3\n'), { behind: 1, ahead: 3 });
    assert.equal(parseAheadBehind('garbage'), undefined);
  });
});

suite('New Session items', () => {
  const harnesses = [
    { id: 'claude-agent', displayName: 'Claude Agent' },
    { id: 'codex', displayName: 'Codex', launchError: 'no binary' },
    { id: 'antigravity', displayName: 'Antigravity' },
  ];

  test('harnesses: last used first, launch errors shown', () => {
    const items = harnessItems(harnesses, ['antigravity', 'codex']);
    assert.deepEqual(
      items.map((i) => i.value),
      ['antigravity', 'codex', 'claude-agent'],
    );
    assert.equal(items[0]?.picked, true);
    assert.match(items[0].description ?? '', /last used/);
    assert.match(items[1]?.description ?? '', /no binary/);
    assert.deepEqual(
      harnessItems(harnesses, []).map((i) => i.value),
      ['claude-agent', 'codex', 'antigravity'],
      'registry order without history',
    );
    assert.deepEqual(pushRecent(['a', 'b', 'c'], 'c', 2), ['c', 'a']);
  });

  test('folders: workspace folders, recent cwds (not duplicated), Browse…', () => {
    const items = folderItems(
      [{ name: 'app', path: '/src/app' }],
      ['/src/app', '/src/app.worktrees/x'],
    );
    const values = items.filter((i) => !i.separator).map((i) => i.value);
    assert.deepEqual(values, ['/src/app', '/src/app.worktrees/x', BROWSE_VALUE]);
    assert.equal(items[0]?.picked, true);
    const recent = recentCwds([
      record('a', { cwd: '/x', lastSeenAt: '2026-01-01' }),
      record('b', { cwd: '/y', lastSeenAt: '2026-03-01' }),
      record('c', { cwd: '/x', lastSeenAt: '2026-02-01' }),
    ]);
    assert.deepEqual(recent, ['/y', '/x']);
  });

  test('isolation and source branch steps', () => {
    assert.deepEqual(
      isolationItems('main', 'abc').map((i) => i.value),
      ['current', 'worktree'],
    );
    assert.match(
      isolationItems(undefined, 'abcdef123').at(0)?.description ?? '',
      /detached at abcdef1/,
    );
    const src = sourceItems(['feature', 'main'], 'main', 'abc', undefined);
    assert.deepEqual(
      src.map((i) => i.value),
      ['main', 'feature'],
      'current branch first',
    );
    assert.equal(src.find((i) => i.picked)?.value, 'main');
    assert.equal(
      sourceItems(['main'], undefined, 'abc', undefined)[0]?.value,
      'abc',
      'detached HEAD',
    );
    assert.equal(
      sourceItems(['feature', 'main'], 'main', 'abc', 'feature').find((i) => i.picked)?.value,
      'feature',
    );
  });
});

suite('Sessions view: filters and groups', () => {
  const filter = (f: Partial<SessionFilter>): SessionFilter => ({
    states: [],
    harnesses: [],
    needsAttention: false,
    text: '',
    ...f,
  });

  test('view state is validated and defaults safely', () => {
    assert.deepEqual(parseViewState(undefined), {
      groupBy: 'none',
      filter: { states: [], harnesses: [], needsAttention: false, text: '' },
    });
    assert.deepEqual(
      parseViewState({
        groupBy: 'harness',
        filter: {
          states: ['running', 'bogus'],
          harnesses: ['codex', 3],
          needsAttention: true,
          text: 'x',
        },
      }),
      {
        groupBy: 'harness',
        filter: { states: ['running'], harnesses: ['codex'], needsAttention: true, text: 'x' },
      },
    );
    assert.equal(parseViewState({ groupBy: 'nope' }).groupBy, 'none');
  });

  test('filters by state, harness, needs attention and text', () => {
    const store = storeOf(
      record('a', { harnessId: 'codex', titleOverride: 'Fix auth' }),
      record('b', { harnessId: 'claude-agent', cwd: '/repo/payments' }),
    );
    const a = store.getSession('a')!;
    const b = store.getSession('b')!;
    store.addPending(pending('k', 'a', 'Run tests', '2026-01-01T00:00:01Z'));
    store.setPromptInFlight('b', true);
    store.setBranch('b', 'feature/ledger');
    assert.ok(matchesFilter(store, a, filter({ needsAttention: true })));
    assert.ok(!matchesFilter(store, b, filter({ needsAttention: true })));
    assert.ok(matchesFilter(store, b, filter({ states: ['running'] })));
    assert.ok(!matchesFilter(store, a, filter({ states: ['running', 'idle'] })));
    assert.ok(matchesFilter(store, a, filter({ harnesses: ['codex'] })));
    assert.ok(!matchesFilter(store, b, filter({ harnesses: ['codex'] })));
    assert.ok(matchesFilter(store, a, filter({ text: 'AUTH' })), 'title');
    assert.ok(matchesFilter(store, b, filter({ text: 'payments' })), 'cwd');
    assert.ok(matchesFilter(store, b, filter({ text: 'ledger' })), 'branch');
    assert.ok(!matchesFilter(store, b, filter({ text: 'auth' })));
    store.setConnected('b', false);
    assert.ok(matchesFilter(store, b, filter({ states: ['disconnected'] })));
    assert.equal(isFilterActive(filter({})), false);
    assert.equal(
      filterDescription(
        filter({ needsAttention: true, harnesses: ['codex'], text: 'auth' }),
        (id) => (id === 'codex' ? 'Codex' : id),
      ),
      'Filtered: needs attention · Codex · "auth"',
    );
    assert.equal(
      filterDescription(filter({}), (id) => id),
      undefined,
    );
  });

  test('groups by folder, harness, state and custom group with counts and order', () => {
    const store = storeOf(
      record('a', { harnessId: 'codex', cwd: '/ws/app/sub', group: 'Backlog' }),
      record('b', { harnessId: 'claude-agent', cwd: '/elsewhere' }),
      record('c', {
        harnessId: 'codex',
        cwd: '/ws/app.worktrees/x',
        worktreeRepo: '/ws/app',
        group: 'Alpha',
      }),
    );
    store.addPending(pending('k', 'b', 'Edit', '2026-01-01T00:00:00Z'));
    const sessions = store.topLevel();
    const folders = [{ name: 'app', path: '/ws/app' }];
    const ctx = {
      folderOf: (p: string) => containingFolder(folders, p),
      harnessName: (id: string) => (id === 'codex' ? 'Codex' : 'Claude Agent'),
    };
    const summary = (groupBy: 'folder' | 'harness' | 'state' | 'custom') =>
      groupSessions(store, sessions, groupBy, ctx).map((g) => [
        g.label,
        g.sessions.map((s) => s.id).join(','),
      ]);
    assert.deepEqual(summary('folder'), [
      ['app', 'a,c'],
      ['Outside the workspace', 'b'],
    ]);
    assert.deepEqual(summary('harness'), [
      ['Claude Agent', 'b'],
      ['Codex', 'a,c'],
    ]);
    assert.deepEqual(summary('state'), [
      ['Needs you', 'b'],
      ['Idle', 'a,c'],
    ]);
    assert.deepEqual(summary('custom'), [
      ['Alpha', 'c'],
      ['Backlog', 'a'],
      ['Ungrouped', 'b'],
    ]);
    assert.deepEqual(customGroups(sessions), ['Alpha', 'Backlog']);
    assert.equal(
      containingFolder(
        [
          { name: 'a', path: '/w' },
          { name: 'b', path: '/w/b' },
        ],
        '/w/b/c',
      ),
      'b',
    );
  });
});

suite('Worktree cleanup rules', () => {
  const status = (extra: Partial<WorktreeStatus>): WorktreeStatus => ({
    sessionId: 's',
    path: '/wt/s',
    branch: 'agent/s',
    baseRef: 'main',
    exists: true,
    registered: true,
    uncommitted: 0,
    ...extra,
  });

  test('default selection: closed or archived AND clean', () => {
    assert.equal(ownerState({ archived: true }, true), 'archived');
    assert.equal(ownerState({ archived: false }, true), 'active');
    assert.equal(ownerState({ archived: false }, false), 'closed');
    assert.equal(defaultSelected(status({}), 'closed'), true);
    assert.equal(defaultSelected(status({}), 'archived'), true);
    assert.equal(defaultSelected(status({}), 'active'), false, 'active session');
    assert.equal(defaultSelected(status({ uncommitted: 2 }), 'archived'), false, 'dirty');
    assert.equal(
      defaultSelected(status({ uncommitted: undefined }), 'archived'),
      false,
      'unknown = dirty',
    );
    assert.equal(
      isDirty(status({ exists: false, uncommitted: undefined })),
      false,
      'missing folder',
    );
  });

  test('items and removal summary', () => {
    const items = cleanupItems([
      { status: status({ uncommitted: 3, ahead: 2, behind: 1 }), owner: 'closed', title: 'Fix' },
    ]);
    assert.equal(items[0]?.label, '$(git-branch) agent/s');
    assert.equal(items[0].picked, false);
    assert.equal(items[0].detail, 'session "Fix" closed · 3 uncommitted changes · ↑2 ↓1 vs main');
    assert.equal(
      removalSummary([
        { status: status({ uncommitted: 1 }), owner: 'active', title: 'x' },
        { status: status({ path: '/wt/gone', exists: false }), owner: 'closed', title: 'y' },
      ]),
      '• /wt/s (uncommitted changes, session will be closed)\n• /wt/gone (folder already gone)',
    );
  });
});

suite('Attention signals', () => {
  test('badge, status bar text and needs-you order count sessions and subagents', () => {
    const store = storeOf(record('a'), record('b'), record('z', { archived: true }));
    const titles = (id: string) => id.toUpperCase();
    assert.equal(statusBarText(summarize(store, titles)), '$(hubot) 2 idle');
    assert.equal(badgeOf(summarize(store, titles)), undefined, 'cleared at 0');
    store.setPromptInFlight('a', true);
    store.apply('a', [
      { type: 'SubagentUpsert', childId: 'a1', patch: { state: { state: 'running' } } },
    ]);
    store.apply('b', [{ type: 'SubagentUpsert', childId: 'b1', patch: { title: 'Child' } }]);
    store.addPending(pending('k2', 'b1', 'Write file', '2026-01-01T00:00:02Z'));
    store.addPending(pending('k1', 'b', 'Run tests', '2026-01-01T00:00:01Z'));
    const summary = summarize(store, titles);
    assert.equal(summary.running, 2, 'session a and its subagent');
    assert.deepEqual(
      summary.needsYou.map((n) => [n.id, n.request, n.requestKey]),
      [
        ['b', 'Run tests', 'k1'],
        ['b1', 'Write file', 'k2'],
      ],
      'oldest request first; the parent is not counted for its child',
    );
    assert.equal(statusBarText(summary), '$(hubot) 2 running · 2 needs you');
    assert.deepEqual(badgeOf(summary), {
      value: 2,
      tooltip: '2 need your input\nB: Run tests\nB1: Write file',
    });
    assert.equal(statusBarText(summarize(new SessionStore({ logger }), titles)), undefined);
  });

  test('notification policy with fake window focus and chat visibility', () => {
    assert.equal(parsePolicy('bogus'), 'whenUnfocused');
    assert.equal(shouldNotify('never', false, false), false);
    assert.equal(shouldNotify('always', true, true), true);
    assert.equal(shouldNotify('whenUnfocused', true, true), false, 'focused and chat visible');
    assert.equal(shouldNotify('whenUnfocused', false, true), true, 'window not focused');
    assert.equal(shouldNotify('whenUnfocused', true, false), true, 'chat not visible');
  });

  test('bursts are coalesced: one notification per node per 10 s', () => {
    let now = 0;
    const gate = new NotificationGate(() => now);
    assert.equal(gate.allow('a'), true);
    now = 9_999;
    assert.equal(gate.allow('a'), false);
    assert.equal(gate.allow('b'), true, 'per node');
    now = 10_000;
    assert.equal(gate.allow('a'), true);
  });

  test('transitions: into requires_action (session or subagent) and turn end', () => {
    const store = storeOf(record('a'));
    const tracker = new TransitionTracker();
    store.addPending(pending('k0', 'a', 'Before', ''));
    assert.deepEqual(tracker.update(store), [], 'the first look is a baseline');
    store.removePending('k0');
    assert.deepEqual(tracker.update(store), []);
    store.addPending(pending('k1', 'a', 'Edit', ''));
    assert.deepEqual(tracker.update(store), [{ kind: 'needsYou', id: 'a' }]);
    assert.deepEqual(tracker.update(store), [], 'no repeat while still waiting');
    store.removePending('k1');
    store.apply('a', [
      { type: 'SubagentUpsert', childId: 'a1', patch: { state: { state: 'running' } } },
    ]);
    tracker.update(store);
    store.addPending(pending('k2', 'a1', 'Edit', ''));
    assert.deepEqual(tracker.update(store), [{ kind: 'needsYou', id: 'a1' }]);
    store.removePending('k2');
    store.recordTurnEnd('a', 'end_turn');
    assert.deepEqual(tracker.update(store), [{ kind: 'turnEnd', id: 'a', stopReason: 'end_turn' }]);
  });
});
