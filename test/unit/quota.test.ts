/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { toQuotaSnapshot } from '../../src/acp/protocol/driver';
import { SessionStore } from '../../src/model/SessionStore';
import { type QuotaSnapshot, type SessionRecord } from '../../src/model/types';
import {
  formatCountdown,
  meterTags,
  remainingPercent,
  usedPercentOf,
  windowTag,
} from '../../src/chat/webview/quotaFormat';
import { QuotaTracker } from '../../src/model/QuotaTracker';
import {
  formatQuotaWindow,
  harnessCodicon,
  meterSeverity,
  quotaHarnessListed,
  quotaHarnessView,
  quotaStatusEntries,
} from '../../src/views/quotaPresentation';
import { fieldRows } from '../../src/views/sessionPresentation';
import { MemoryLogger } from '../support/fakes';

const NOW = Date.parse('2026-12-08T12:00:00Z');

function snapshot(pools: QuotaSnapshot['pools']): QuotaSnapshot {
  return { pools, receivedAt: NOW };
}

function record(id: string, harnessId = 'mock'): SessionRecord {
  return {
    id,
    harnessId,
    cwd: `/work/${id}`,
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  };
}

suite('Account quota (#51, #183)', () => {
  test('toQuotaSnapshot: drops entries without ids, reads wrong types as unreported, never throws', () => {
    const logger = new MemoryLogger();
    const q = toQuotaSnapshot(
      {
        pools: [
          {
            poolId: 'plan',
            label: 'Plan',
            state: '_paused',
            meters: [
              { meterId: 'a', usedPercent: '42', used: 3, unit: 7, status: '_soft' },
              { label: 'no id' },
              null,
            ],
          },
          { label: 'pool without id', meters: [] },
          { poolId: 'bare' },
        ],
      },
      logger,
      NOW,
    );
    assert.deepEqual(q, {
      receivedAt: NOW,
      pools: [
        {
          poolId: 'plan',
          label: 'Plan',
          description: undefined,
          state: '_paused',
          meters: [
            {
              meterId: 'a',
              label: undefined,
              usedPercent: undefined,
              used: 3,
              limit: undefined,
              remaining: undefined,
              unit: undefined,
              window: undefined,
              resetsAt: undefined,
              status: '_soft',
            },
          ],
        },
        { poolId: 'bare', label: undefined, description: undefined, state: undefined, meters: [] },
      ],
    });
    assert.equal(logger.lines.filter((l) => l.includes('without a')).length, 3);
    // #183 review: no pools list, or no valid pool, is malformed; an explicit empty list is not.
    assert.deepEqual(toQuotaSnapshot(undefined, logger, NOW), {
      pools: [],
      receivedAt: NOW,
      malformed: true,
    });
    assert.equal(toQuotaSnapshot({ pools: 'x' }, logger, NOW).malformed, true);
    assert.equal(toQuotaSnapshot({ pools: [{ label: 'no id' }] }, logger, NOW).malformed, true);
    assert.deepEqual(toQuotaSnapshot({ pools: [] }, logger, NOW), { pools: [], receivedAt: NOW });
  });

  test('meterSeverity: reported status wins, unknown status is neutral, else derived from usedPercent', () => {
    const ok = { poolId: 'p', state: 'available', meters: [] };
    assert.equal(meterSeverity(ok, { meterId: 'm', status: 'exceeded' }), 2);
    assert.equal(meterSeverity(ok, { meterId: 'm', status: 'warning' }), 1);
    assert.equal(meterSeverity(ok, { meterId: 'm', status: 'ok', usedPercent: 99 }), 0);
    assert.equal(meterSeverity(ok, { meterId: 'm', status: '_soft', usedPercent: 120 }), 0);
    assert.equal(meterSeverity(ok, { meterId: 'm', usedPercent: 79 }), 0);
    assert.equal(meterSeverity(ok, { meterId: 'm', usedPercent: 80 }), 1);
    assert.equal(meterSeverity(ok, { meterId: 'm', usedPercent: 100 }), 2);
    assert.equal(meterSeverity(ok, { meterId: 'm' }), 0);
    // #183: a percent worked out from the limit counts too.
    assert.equal(meterSeverity(ok, { meterId: 'm', used: 45, limit: 50 }), 1);
    // Pool state: exhausted, unavailable and unknown values (treated as unavailable) are severe.
    for (const state of ['exhausted', 'unavailable', '_paused'])
      assert.equal(
        meterSeverity({ poolId: 'p', state, meters: [] }, { meterId: 'm', status: 'ok' }),
        2,
      );
    assert.equal(meterSeverity({ poolId: 'p', meters: [] }), 0, 'unknown state: not judged');
  });

  test('#183 usedPercentOf: reported, else from the limit; never invented without one', () => {
    assert.equal(usedPercentOf({ meterId: 'm', usedPercent: 42, used: 1, limit: 2 }), 42);
    assert.equal(usedPercentOf({ meterId: 'm', used: 12.5, limit: 50 }), 25);
    assert.equal(usedPercentOf({ meterId: 'm', remaining: 30, limit: 40 }), 25);
    assert.equal(usedPercentOf({ meterId: 'm', remaining: 120 }), undefined, 'a balance');
    assert.equal(usedPercentOf({ meterId: 'm', used: 3, limit: 0 }), undefined);
    assert.equal(usedPercentOf({ meterId: 'm' }), undefined);
    assert.equal(remainingPercent(37.4), 62);
    assert.equal(remainingPercent(0), 100);
    assert.equal(remainingPercent(120), 0, 'over the limit');
  });

  test('#183 formatCountdown and windowTag: compact days, hours, minutes', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    const M = 60_000;
    assert.equal(formatCountdown(at(2 * 1440 * M + 4 * 60 * M + 5 * M), NOW), '2d 4h');
    assert.equal(formatCountdown(at(3 * 1440 * M), NOW), '3d');
    assert.equal(formatCountdown(at(3 * 60 * M + 12 * M + 30_000), NOW), '3h 12m');
    assert.equal(formatCountdown(at(5 * 60 * M), NOW), '5h');
    assert.equal(formatCountdown(at(45 * M), NOW), '45m');
    assert.equal(formatCountdown(at(20_000), NOW), '<1m');
    assert.equal(formatCountdown(at(-1), NOW), 'now');
    assert.equal(formatCountdown('nope', NOW), undefined);
    assert.equal(formatCountdown(undefined, NOW), undefined);
    assert.equal(windowTag('PT5H'), '5h');
    assert.equal(windowTag('P7D'), '7d');
    assert.equal(windowTag('P1M'), '1mo');
    assert.equal(windowTag('P1DT2H'), undefined);
    assert.equal(formatQuotaWindow('PT5H'), '5 hours');
    assert.equal(formatQuotaWindow('P1DT2H'), 'P1DT2H');
    assert.equal(harnessCodicon('sparkle'), 'sparkle');
    assert.equal(harnessCodicon('https://x/icon.svg'), 'hubot');
    assert.equal(harnessCodicon(undefined), 'hubot');
  });

  test('#183 meterTags: window tags, pool prefix after the first pool, labels when they would repeat', () => {
    const tags = meterTags([
      {
        poolId: 'plan',
        label: 'Plan usage',
        meters: [
          { meterId: 'five_hour', label: '5-hour limit', window: 'PT5H' },
          { meterId: 'seven_day', label: 'Weekly limit', window: 'P7D' },
          { meterId: 'seven_day_oi', label: 'Weekly (overage)', window: 'P7D' },
        ],
      },
      { poolId: 'seven_day_opus', label: 'Opus weekly', meters: [{ meterId: 'w', window: 'P7D' }] },
      { poolId: 'credits', label: 'Credits', meters: [{ meterId: 'balance' }] },
    ]);
    assert.deepEqual(Object.fromEntries(tags), {
      'plan/five_hour': '5h',
      'plan/seven_day': 'Weekly limit',
      'plan/seven_day_oi': 'Weekly (overage)',
      'seven_day_opus/w': 'Opus 7d',
      'credits/balance': 'Credits balance',
    });
  });

  test('#183 panel view and status bar entries: remaining %, calculated %, no balances (#186), greyed when disconnected', () => {
    const entry = {
      harnessId: 'codex',
      connected: true,
      snapshot: snapshot([
        {
          poolId: 'codex',
          meters: [
            {
              meterId: 'primary',
              usedPercent: 38,
              window: 'PT5H',
              resetsAt: '2026-12-08T15:12:00Z',
            },
          ],
        },
        {
          poolId: 'credits',
          label: 'Credits',
          state: 'available',
          meters: [
            { meterId: 'balance', remaining: 120, unit: 'credits' },
            {
              meterId: 'spend_cap',
              label: 'Monthly spend limit',
              window: 'P1M',
              used: 45,
              limit: 50,
              unit: 'USD',
            },
          ],
        },
      ]),
    };
    const harness = { name: 'Codex', codicon: 'hubot' };
    const view = quotaHarnessView(entry, harness, 'en-US');
    assert.equal(view.connected, true);
    assert.deepEqual(
      view.pools.map((p) => [p.label, p.meters.map((m) => [m.label, m.usedPercent])]),
      [
        ['codex', [['5 hours', 38]]],
        ['Credits', [['Monthly spend limit', 90]]],
      ],
      'the balance (no percent) is left out (#186)',
    );
    assert.match(view.pools[1]?.meters[0]?.tooltip ?? '', /Left: 10% \(from the limit\)/);
    const status = quotaStatusEntries(entry, harness, NOW, 'en-US');
    assert.deepEqual(
      status.map((e) => [e.id, e.text, e.severity]),
      [
        ['codex/codex/primary', '$(hubot) 5h 62%', 0],
        ['codex/credits/spend_cap', '$(hubot) Credits 1mo 10%', 1],
      ],
    );
    assert.match(status[0]?.tooltip ?? '', /^Codex\n/);
    assert.match(status[0]?.tooltip ?? '', /Resets in 3h 12m/);
    assert.deepEqual(
      quotaStatusEntries({ ...entry, connected: false }, harness, NOW),
      [],
      'no status bar items while disconnected',
    );
    // #183 review: past its reset time a meter shows as reset and is judged neutral.
    const later = Date.parse('2026-12-08T16:00:00Z');
    const stale = quotaStatusEntries(entry, harness, later, 'en-US')[0]!;
    assert.equal(stale.text, '$(hubot) 5h reset');
    assert.equal(stale.severity, 0);
    assert.match(stale.tooltip, /Reset; waiting for new data/);
  });

  test('#186: meters without a percent and the pools they empty are left out; agent labels never render as icons', () => {
    const entry = {
      harnessId: 'x',
      connected: true,
      snapshot: snapshot([
        {
          poolId: 'p',
          label: 'Plan',
          meters: [{ meterId: 'm', label: 'Spend $(alert) cap', used: 3, limit: 4, unit: 'USD' }],
        },
        { poolId: 'spent', meters: [{ meterId: 'u', used: 3, unit: 'USD' }] },
        { poolId: 'credits', meters: [{ meterId: 'balance', remaining: 120 }] },
        { poolId: 'paused', state: 'exhausted', meters: [] },
      ]),
    };
    const harness = { name: 'X', codicon: 'hubot' };
    const view = quotaHarnessView(entry, harness, 'en-US');
    assert.deepEqual(
      view.pools.map((p) => [p.poolId, p.meters.length]),
      [
        ['p', 1],
        ['paused', 0],
      ],
      'a used amount without a limit and a balance are dropped with their pools; a pool without meters stays',
    );
    assert.deepEqual(
      quotaStatusEntries(entry, harness, NOW, 'en-US').map((e) => e.text),
      ['$(hubot) Spend \\$(alert) cap 25%'],
    );
  });

  test('#278: unavailable pools and pools in an unknown state are left out; the harness stays listed', () => {
    const harness = { name: 'X', codicon: 'hubot' };
    const entry = {
      harnessId: 'x',
      connected: true,
      snapshot: snapshot([
        {
          poolId: 'org',
          label: 'Org pool',
          state: 'unavailable',
          description: 'Disabled by your organization',
          meters: [{ meterId: '5h', window: 'PT5H', usedPercent: 10 }],
        },
        {
          poolId: 'plan',
          label: 'Plan',
          state: 'available',
          meters: [{ meterId: '5h', window: 'PT5H', usedPercent: 40 }],
        },
        { poolId: 'paused', state: '_paused', meters: [{ meterId: 'm', usedPercent: 5 }] },
        { poolId: 'none', state: 'unavailable', meters: [] },
        { poolId: 'used-up', state: 'exhausted', meters: [] },
      ]),
    };
    const view = quotaHarnessView(entry, harness, 'en-US');
    assert.deepEqual(
      view.pools.map((p) => [p.poolId, p.note]),
      [
        ['plan', undefined],
        ['used-up', 'exhausted'],
      ],
    );
    assert.equal(quotaHarnessListed(entry, view), true);
    assert.deepEqual(
      quotaStatusEntries(entry, harness, NOW, 'en-US').map((e) => e.text),
      ['$(hubot) 5h 60%'],
      'tags count only the shown pools: the first shown one gets no prefix',
    );

    // Every pool left out: the harness is still listed, with no pools (the panel shows "No quota data").
    const allHidden = {
      ...entry,
      snapshot: snapshot([entry.snapshot.pools[0]!, entry.snapshot.pools[2]!]),
    };
    const hiddenView = quotaHarnessView(allHidden, harness, 'en-US');
    assert.deepEqual(hiddenView.pools, []);
    assert.equal(quotaHarnessListed(allHidden, hiddenView), true);
    assert.deepEqual(quotaStatusEntries(allHidden, harness, NOW, 'en-US'), []);

    // #186 unchanged: a harness with only meters without a percent is not listed.
    const balances = {
      ...entry,
      snapshot: snapshot([{ poolId: 'credits', meters: [{ meterId: 'balance', remaining: 120 }] }]),
    };
    assert.equal(quotaHarnessListed(balances, quotaHarnessView(balances, harness)), false);
    // Every pool left out, one as unavailable and one for a balance: listed with "No quota data" (#278 review).
    const mixed = {
      ...entry,
      snapshot: snapshot([balances.snapshot.pools[0]!, entry.snapshot.pools[3]!]),
    };
    const mixedView = quotaHarnessView(mixed, harness);
    assert.deepEqual(mixedView.pools, []);
    assert.equal(quotaHarnessListed(mixed, mixedView), true);

    // #278 review: status bar tags count only shown meters; a balance pool or a pool without meters first does not
    // give the first shown pool a prefix.
    const tagged = {
      ...entry,
      snapshot: snapshot([
        { poolId: 'credits', label: 'Credits', meters: [{ meterId: 'balance', remaining: 120 }] },
        { poolId: 'used-up', label: 'Used', state: 'exhausted', meters: [] },
        {
          poolId: 'plan',
          label: 'Plan',
          meters: [{ meterId: '5h', window: 'PT5H', usedPercent: 40 }],
        },
        {
          poolId: 'opus',
          label: 'Opus only',
          meters: [{ meterId: '7d', window: 'P7D', usedPercent: 10 }],
        },
      ]),
    };
    assert.deepEqual(
      quotaStatusEntries(tagged, harness, NOW, 'en-US').map((e) => e.text),
      ['$(hubot) 5h 60%', '$(hubot) Opus 7d 90%'],
    );
  });

  test('#183 QuotaTracker: newest snapshot per harness, kept after disconnect, empty ones ignored, disabled dropped', async () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 0 });
    const enabled = new Set(['claude', 'codex']);
    const tracker = new QuotaTracker(store, (id) => enabled.has(id));
    let changes = 0;
    tracker.onDidChange(() => changes++);
    const a = store.addSession(record('a', 'claude'), { connected: true });
    store.addSession(record('b', 'claude'), { connected: true });
    store.addSession(record('c', 'codex'), { connected: true });
    a.capabilities = { close: true, delete: false, quota: true };
    const plan = (used: number, at: number): QuotaSnapshot => ({
      receivedAt: at,
      pools: [{ poolId: 'plan', meters: [{ meterId: '5h', usedPercent: used }] }],
    });

    store.setQuota('a', { pools: [], receivedAt: NOW });
    store.flush();
    assert.deepEqual(tracker.entries(), [], 'an empty snapshot shows nothing');
    store.setQuota('a', plan(10, NOW));
    store.setQuota('b', plan(20, NOW + 1));
    store.setQuota('a', plan(5, NOW - 1));
    store.flush();
    assert.deepEqual(
      tracker
        .entries()
        .map((e) => [e.harnessId, e.snapshot.pools[0]?.meters[0]?.usedPercent, e.connected]),
      [['claude', 20, true]],
      'one entry per harness, the newest snapshot',
    );
    assert.equal(tracker.connectedSession('claude'), 'a', 'only sessions that advertise quota');
    await Promise.resolve();
    assert.ok(changes > 0);

    store.setConnected('a', false);
    store.setQuota('a', undefined);
    store.flush();
    assert.deepEqual(
      tracker.entries().map((e) => [e.harnessId, e.connected]),
      [['claude', false]],
      'kept, greyed out, after the disconnect',
    );

    // #183 review: an empty snapshot after a non-empty one from the same connection means the limits are gone
    // (account change, windows reset); the first one of a new connection does not.
    store.setConnected('a', true);
    store.setQuota('a', plan(30, NOW + 5));
    store.flush();
    assert.equal(tracker.entries()[0]?.snapshot.pools[0]?.meters[0]?.usedPercent, 30);
    store.setQuota('a', { pools: [], receivedAt: NOW + 6 });
    store.flush();
    assert.deepEqual(tracker.entries(), [], 'emptied by the session that reported it');
    store.setQuota('b', plan(40, NOW + 7));
    store.flush();
    store.setConnected('b', false);
    store.setQuota('b', undefined);
    store.flush();
    store.setConnected('b', true);
    store.setQuota('b', { pools: [], receivedAt: NOW + 8 });
    store.flush();
    assert.equal(
      tracker.entries()[0]?.snapshot.pools[0]?.meters[0]?.usedPercent,
      40,
      "a new connection's first empty snapshot is ignored",
    );

    enabled.delete('claude');
    tracker.harnessesChanged();
    assert.deepEqual(tracker.entries(), [], 'a disabled harness is dropped');
    tracker.dispose();
  });

  test('#183 review: QuotaTracker sees every change in order, within one store batch too', async () => {
    // A long debounce: nothing is flushed during the test, as when all of it happens within one batch.
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 60_000 });
    const enabled = new Set(['claude', 'codex']);
    const tracker = new QuotaTracker(store, (id) => enabled.has(id));
    let changes = 0;
    tracker.onDidChange(() => changes++);
    const quotaCapable = (id: string, harness: string) => {
      const s = store.addSession(record(id, harness), { connected: true });
      s.capabilities = { close: true, delete: false, quota: true };
      return s;
    };
    const plan = (used: number, at: number): QuotaSnapshot => ({
      receivedAt: at,
      pools: [{ poolId: 'plan', meters: [{ meterId: '5h', usedPercent: used }] }],
    });
    const used = () => tracker.entries()[0]?.snapshot.pools[0]?.meters[0]?.usedPercent;

    // The first snapshot, then the disconnect that clears it, in one batch: the snapshot is kept, greyed out.
    quotaCapable('a', 'claude');
    store.setQuota('a', plan(10, NOW));
    store.setConnected('a', false);
    store.setQuota('a', undefined);
    assert.deepEqual(
      tracker.entries().map((e) => [e.harnessId, e.connected]),
      [['claude', false]],
    );
    await Promise.resolve();
    assert.equal(changes, 1, 'listeners hear once per task');

    // A populated snapshot, then an empty one from the same connection, in one batch: cleared.
    store.setConnected('a', true);
    store.setQuota('a', plan(20, NOW + 1));
    store.setQuota('a', { pools: [], receivedAt: NOW + 2 });
    assert.deepEqual(tracker.entries(), []);

    // Malformed data after a valid report changes nothing.
    store.setQuota('a', plan(30, NOW + 3));
    store.setQuota('a', { pools: [], receivedAt: NOW + 4, malformed: true });
    assert.equal(used(), 30, 'a malformed snapshot keeps what was shown');

    // Removing the last connected session (delete, forget) greys the harness out and is heard.
    await Promise.resolve();
    changes = 0;
    store.removeSession('a');
    assert.deepEqual(
      tracker.entries().map((e) => [e.harnessId, e.connected]),
      [['claude', false]],
    );
    await Promise.resolve();
    assert.equal(changes, 1, 'the removal is published');

    // Refresh reaches every connected, quota-capable, enabled harness, with or without a snapshot.
    quotaCapable('b', 'codex');
    quotaCapable('c', 'codex');
    store.addSession(record('d', 'claude'), { connected: true });
    assert.deepEqual(
      tracker.refreshTargets(),
      ['b'],
      'one per harness; d does not advertise quota',
    );
    enabled.delete('codex');
    assert.deepEqual(tracker.refreshTargets(), [], 'not for a disabled harness');
    tracker.dispose();
    store.dispose();
  });

  test('#183 the Account Limits row is gone from the session fields', () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 0 });
    const root = store.addSession(record('root'), { connected: true });
    store.setQuota(
      'root',
      snapshot([{ poolId: 'plan', meters: [{ meterId: '5h', usedPercent: 42 }] }]),
    );
    assert.ok(!fieldRows(root, 'en-US').some((r) => r.name === 'Account Limits'));
  });
});
