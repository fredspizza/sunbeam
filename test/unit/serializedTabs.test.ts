/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  matchesWebviewType,
  parsePersistedTabs,
  SerializedTabTracker,
  type TabSnapshot,
} from '../../src/chat/serializedTabs';

interface FakeTab {
  readonly id: string;
}

function snap(tab: FakeTab, viewColumn: number, isActive = false): TabSnapshot<FakeTab> {
  return { tab, viewColumn, isActive };
}

suite('serialized webview tabs (#281)', () => {
  test('parsePersistedTabs validates untrusted workspaceState input', () => {
    assert.deepEqual(parsePersistedTabs(undefined), { groups: [] });
    assert.deepEqual(parsePersistedTabs('bad'), { groups: [] });
    assert.deepEqual(parsePersistedTabs({ groups: 'bad' }), { groups: [] });
    assert.deepEqual(
      parsePersistedTabs({
        groups: [
          { viewColumn: 1, sessionIds: ['s1', '', null, 42, 's2'] },
          { viewColumn: 1.5, sessionIds: ['ignored'] },
          { viewColumn: '2', sessionIds: ['ignored'] },
          null,
          { viewColumn: 2, sessionIds: ['s3'] },
        ],
      }),
      {
        groups: [
          { viewColumn: 1, sessionIds: ['s1', null, null, null, 's2'] },
          { viewColumn: 2, sessionIds: ['s3'] },
        ],
      },
    );
  });

  test('matchesWebviewType accepts exact and mainThreadWebview-prefixed view types', () => {
    assert.equal(matchesWebviewType('sunbeam.chat', 'sunbeam.chat'), true);
    assert.equal(matchesWebviewType('mainThreadWebview-sunbeam.chat', 'sunbeam.chat'), true);
    assert.equal(
      matchesWebviewType('mainThreadWebview-sunbeam.promptEditor', 'sunbeam.chat'),
      false,
    );
    assert.equal(matchesWebviewType('other-sunbeam.chat', 'sunbeam.chat'), false);
  });

  test('tracks created live tabs across editor groups and persists their order', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const t1: FakeTab = { id: 't1' };
    const t2: FakeTab = { id: 't2' };
    const t3: FakeTab = { id: 't3' };

    tracker.registerCreated('s1', 1, [snap(t1, 1, true)], new Set());
    tracker.registerCreated('s2', 1, [snap(t1, 1), snap(t2, 1, true)], new Set([t1]));
    tracker.registerCreated(
      's3',
      2,
      [snap(t1, 1), snap(t2, 1), snap(t3, 2, true)],
      new Set([t1, t2]),
    );

    const current = [snap(t1, 1), snap(t2, 1), snap(t3, 2, true)];
    assert.deepEqual(tracker.snapshot(current), {
      groups: [
        { viewColumn: 1, sessionIds: ['s1', 's2'] },
        { viewColumn: 2, sessionIds: ['s3'] },
      ],
    });
  });

  test('hydrates un-deserialized tabs after reload and takes them with their current viewColumn', () => {
    const before = new SerializedTabTracker<FakeTab>();
    const old1: FakeTab = { id: 'old1' };
    const old2: FakeTab = { id: 'old2' };
    const old3: FakeTab = { id: 'old3' };
    before.registerCreated('s1', 1, [snap(old1, 1, true)], new Set());
    before.registerCreated('s2', 1, [snap(old1, 1), snap(old2, 1, true)], new Set([old1]));
    before.registerCreated(
      's3',
      2,
      [snap(old1, 1), snap(old2, 1), snap(old3, 2, true)],
      new Set([old1, old2]),
    );
    const persisted = before.snapshot([snap(old1, 1), snap(old2, 1), snap(old3, 2, true)]);

    // After reload: new Tab object identities in the same groups and order.
    const after = new SerializedTabTracker<FakeTab>();
    const r1: FakeTab = { id: 'r1' };
    const r2: FakeTab = { id: 'r2' };
    const r3: FakeTab = { id: 'r3' };
    const reloaded = [snap(r1, 1, true), snap(r2, 1, false), snap(r3, 2, false)];
    after.hydrate(persisted, reloaded);

    // Active tab r1 deserializes immediately via WebviewPanelSerializer.
    after.registerRestored('s1', 1, true, reloaded);
    assert.equal(after.hasPending('s1', reloaded), false);
    assert.equal(after.hasPending('s2', reloaded), true);
    assert.equal(after.hasPending('s3', reloaded), true);
    assert.equal(after.pendingColumn('s3', reloaded), 2);

    // Opening s3 takes its pending tab (in column 2) and excludes it from snapshots while closing.
    const taken = after.takePending('s3', reloaded);
    assert.deepEqual(taken, { tabs: [r3], viewColumn: 2 });
    assert.equal(after.hasPending('s3', reloaded), false);

    // Creating the live replacement in column 2 while r3 is still closing produces a clean snapshot.
    const live3: FakeTab = { id: 'live3' };
    const whileClosing = [snap(r1, 1), snap(r2, 1), snap(r3, 2), snap(live3, 2, true)];
    after.registerCreated('s3', 2, whileClosing, new Set([r1, r2, r3]));
    assert.deepEqual(after.snapshot(whileClosing), {
      groups: [
        { viewColumn: 1, sessionIds: ['s1', 's2'] },
        { viewColumn: 2, sessionIds: ['s3'] },
      ],
    });
    after.finishClosing([r3]);
    assert.deepEqual(after.snapshot([snap(r1, 1), snap(r2, 1), snap(live3, 2, true)]), {
      groups: [
        { viewColumn: 1, sessionIds: ['s1', 's2'] },
        { viewColumn: 2, sessionIds: ['s3'] },
      ],
    });
  });

  test('does not mis-map a group when tab count differs from persisted state', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const t1: FakeTab = { id: 't1' };
    const t2: FakeTab = { id: 't2' };
    const stored = {
      groups: [
        { viewColumn: 1, sessionIds: ['s1', 's2'] },
        { viewColumn: 2, sessionIds: ['s3'] },
      ],
    };
    // Group 1 only has 1 tab (mismatch -> skip), group 2 matches (1 tab -> map s3).
    const current = [snap(t1, 1, true), snap(t2, 2, false)];
    tracker.hydrate(stored, current);

    assert.equal(tracker.hasPending('s1', current), false);
    assert.equal(tracker.hasPending('s2', current), false);
    assert.equal(tracker.hasPending('s3', current), true);
  });

  test('syncTabs binds delayed opened tabs and prunes closed pending tabs', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const p1: FakeTab = { id: 'p1' };
    tracker.hydrate({ groups: [{ viewColumn: 1, sessionIds: ['s1'] }] }, [snap(p1, 1)]);
    assert.equal(tracker.hasPending('s1', [snap(p1, 1)]), true);

    // User closes the un-deserialized tab p1.
    tracker.syncTabs([]);
    assert.equal(tracker.hasPending('s1', []), false);

    // createWebviewPanel runs before tabGroups.all reflects the new tab; onDidChangeTabs binds it.
    tracker.registerCreated('s2', 1, [], new Set());
    const t2: FakeTab = { id: 't2' };
    tracker.syncTabs([snap(t2, 1, true)], [t2]);
    assert.deepEqual(tracker.snapshot([snap(t2, 1, true)]), {
      groups: [{ viewColumn: 1, sessionIds: ['s2'] }],
    });
  });

  test('onPanelVisible re-binds a live tab moved to another editor group', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const t1: FakeTab = { id: 't1' };
    tracker.registerCreated('s1', 1, [snap(t1, 1, true)], new Set());

    // Moving across groups replaces t1 with t1Moved in column 2.
    const t1Moved: FakeTab = { id: 't1-moved' };
    tracker.syncTabs([snap(t1Moved, 2, true)]);
    tracker.onPanelVisible('s1', 2, [snap(t1Moved, 2, true)]);
    assert.deepEqual(tracker.snapshot([snap(t1Moved, 2, true)]), {
      groups: [{ viewColumn: 2, sessionIds: ['s1'] }],
    });

    tracker.unregisterLive('s1');
    assert.deepEqual(tracker.snapshot([]), { groups: [] });
  });

  test('registerRestored checks visible tab before stale pending order and invalidates contradicted column', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const t1: FakeTab = { id: 't1' };
    const t2: FakeTab = { id: 't2' };
    // Persisted order was [A, B], but actual order after reload is [B (active), A (inactive)].
    const current = [snap(t1, 1, true), snap(t2, 1, false)];
    tracker.hydrate({ groups: [{ viewColumn: 1, sessionIds: ['A', 'B'] }] }, current);

    tracker.registerRestored('B', 1, true, current);
    // B must bind to t1 (the active tab), not t2, and A's contradicted pending mapping in column 1 must be dropped.
    assert.equal(tracker.hasPending('B', current), false);
    assert.equal(tracker.hasPending('A', current), false);
    assert.deepEqual(tracker.snapshot(current), {
      groups: [{ viewColumn: 1, sessionIds: ['B', null] }],
    });
  });

  test('registerRestored does not guess among multiple unbound hidden tabs', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const t1: FakeTab = { id: 't1' };
    const t2: FakeTab = { id: 't2' };
    const current = [snap(t1, 1, false), snap(t2, 1, false)];

    tracker.registerRestored('B', 1, false, current);
    assert.equal(tracker.hasUnmatchedLive(), true);
    assert.deepEqual(tracker.snapshot(current), {
      groups: [{ viewColumn: 1, sessionIds: [null, null] }],
    });
  });

  test('syncTabs reconciles wholesale Tab object rebuilds in same and shifted columns', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const a1: FakeTab = { id: 'a1' };
    const a2: FakeTab = { id: 'a2' };
    const b1: FakeTab = { id: 'b1' };
    const initial = [snap(a1, 1, true), snap(a2, 1, false), snap(b1, 2, false)];
    tracker.hydrate(
      {
        groups: [
          { viewColumn: 1, sessionIds: ['s1', 's2'] },
          { viewColumn: 2, sessionIds: ['s3'] },
        ],
      },
      initial,
    );
    tracker.registerRestored('s1', 1, true, initial);

    // Same-column rebuild: VS Code replaces every Tab object in columns 1 and 2.
    const a1New: FakeTab = { id: 'a1-new' };
    const a2New: FakeTab = { id: 'a2-new' };
    const b1New: FakeTab = { id: 'b1-new' };
    const rebuilt = [snap(a1New, 1, true), snap(a2New, 1, false), snap(b1New, 2, false)];
    tracker.syncTabs(rebuilt, []);
    assert.equal(tracker.hasPending('s2', rebuilt), true);
    assert.equal(tracker.hasPending('s3', rebuilt), true);
    assert.deepEqual(tracker.snapshot(rebuilt), {
      groups: [
        { viewColumn: 1, sessionIds: ['s1', 's2'] },
        { viewColumn: 2, sessionIds: ['s3'] },
      ],
    });

    // Shifted-column rebuild: column 1 closes and column 2 shifts to column 1 with new Tab object.
    tracker.unregisterLive('s1');
    const b1Shifted: FakeTab = { id: 'b1-shifted' };
    const shifted = [snap(b1Shifted, 1, false)];
    tracker.syncTabs(shifted, []);
    assert.equal(tracker.hasPending('s2', shifted), false);
    assert.equal(tracker.hasPending('s3', shifted), true);
    assert.equal(tracker.pendingColumn('s3', shifted), 1);
  });

  test('syncTabs with empty opened does not mis-bind unmatchedLive to pre-existing unmapped tabs', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    const unmapped: FakeTab = { id: 'unmapped' };
    // Session s1 is created in column 2 before its tab appears in tabGroups.all.
    tracker.registerCreated('s1', 2, [snap(unmapped, 1, true)], new Set([unmapped]));
    assert.equal(tracker.hasUnmatchedLive(), true);

    // onDidChangeTabGroups fires with opened = []: must NOT bind s1 to the unmapped tab in column 1.
    tracker.syncTabs([snap(unmapped, 1, true)], []);
    assert.equal(tracker.hasUnmatchedLive(), true);
    assert.deepEqual(tracker.snapshot([snap(unmapped, 1, true)]), {
      groups: [{ viewColumn: 1, sessionIds: [null] }],
    });

    // When the real tab opens in column 2, s1 binds to it.
    const real: FakeTab = { id: 'real' };
    tracker.syncTabs([snap(unmapped, 1, true), snap(real, 2, false)], [real]);
    assert.equal(tracker.hasUnmatchedLive(), false);
    assert.deepEqual(tracker.snapshot([snap(unmapped, 1, true), snap(real, 2, false)]), {
      groups: [
        { viewColumn: 1, sessionIds: [null] },
        { viewColumn: 2, sessionIds: ['s1'] },
      ],
    });
  });

  test('concurrent panel creations bind cleanly in order when onDidChangeTabs arrives', () => {
    const tracker = new SerializedTabTracker<FakeTab>();
    tracker.registerCreated('s1', 1, [], new Set());
    tracker.registerCreated('s2', 1, [], new Set());
    assert.equal(tracker.hasUnmatchedLive(), true);

    const t1: FakeTab = { id: 't1' };
    const t2: FakeTab = { id: 't2' };
    const current = [snap(t1, 1, false), snap(t2, 1, true)];
    tracker.syncTabs(current, [t1, t2]);
    assert.equal(tracker.hasUnmatchedLive(), false);
    assert.deepEqual(tracker.snapshot(current), {
      groups: [{ viewColumn: 1, sessionIds: ['s1', 's2'] }],
    });
  });
});
