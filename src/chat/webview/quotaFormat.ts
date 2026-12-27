/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Quota formatting shared by the Quota panel webview and the host's status bar items (#183). Pure: no DOM, no
 * `vscode`, no Node.js.
 */

/** The meter fields the percent and tag rules read (a subset of the model's `QuotaMeterInfo`). */
export interface MeterValues {
  meterId: string;
  label?: string | undefined;
  usedPercent?: number | undefined;
  used?: number | undefined;
  limit?: number | undefined;
  remaining?: number | undefined;
  window?: string | undefined;
}

/**
 * The used percent of a meter (#183): the agent's `usedPercent`, else worked out from the limit (`used / limit`, or
 * `1 − remaining / limit`) when the limit is above 0. Undefined when there is no limit to measure against (a credit
 * balance): no percent is invented.
 */
export function usedPercentOf(meter: MeterValues): number | undefined {
  if (meter.usedPercent !== undefined && Number.isFinite(meter.usedPercent))
    return meter.usedPercent;
  const { limit, used, remaining } = meter;
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return undefined;
  if (used !== undefined && Number.isFinite(used)) return (used / limit) * 100;
  if (remaining !== undefined && Number.isFinite(remaining)) return (1 - remaining / limit) * 100;
  return undefined;
}

/** What is left, 0–100 (usage over the limit shows 0), rounded down so "100% left" means nothing was used. */
export function remainingPercent(usedPercent: number): number {
  return Math.max(0, Math.min(100, Math.floor(100 - usedPercent)));
}

/**
 * Time until `resetsAt` in a compact form: `2d 4h`, `3h 12m`, `45m`, `<1m`. Undefined for an unknown time; `now`
 * once it has passed (the agent reports the next window when it is used again).
 */
export function formatCountdown(resetsAt: string | undefined, now: number): string | undefined {
  if (!resetsAt) return undefined;
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return undefined;
  const ms = at - now;
  if (ms <= 0) return 'now';
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return '<1m';
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/**
 * Whether a meter's reset time has passed (#183 review): its usage is from the window that ended, so it is shown as
 * reset (waiting for new data) and judged neutral, not as what is left.
 */
export function resetPassed(resetsAt: string | undefined, now: number): boolean {
  if (!resetsAt) return false;
  const at = Date.parse(resetsAt);
  return !Number.isNaN(at) && at <= now;
}

/** An ISO 8601 window as a short tag: `PT5H` → `5h`, `P7D` → `7d`, `P1M` → `1mo`; undefined for others. */
export function windowTag(window: string | undefined): string | undefined {
  if (!window) return undefined;
  const m = /^P(?:(\d+)([YMWD]))?(?:T(\d+)([HMS]))?$/.exec(window);
  if (!m) return undefined;
  const [, dn, du, tn, tu] = m;
  if (dn && du && !tn) return `${dn}${{ Y: 'y', M: 'mo', W: 'w', D: 'd' }[du] ?? du}`;
  if (tn && tu && !dn) return `${tn}${{ H: 'h', M: 'm', S: 's' }[tu] ?? tu}`;
  return undefined;
}

/** The pools of one harness, as far as the tags need them. */
export interface TagPool {
  poolId: string;
  label?: string | undefined;
  meters: readonly MeterValues[];
}

/**
 * A short tag per meter for the status bar (#183), keyed `<poolId>/<meterId>`: the window (`5h`, `7d`), prefixed by
 * the pool's first word for every pool after the first (`Opus 7d`, `Credits 1mo`). A meter without a window uses its
 * label (or id). Tags that would repeat in a harness use the meter's label instead.
 */
export function meterTags(pools: readonly TagPool[]): Map<string, string> {
  const tags = new Map<string, string>();
  const nameOf = (m: MeterValues) => m.label ?? m.meterId;
  pools.forEach((pool, index) => {
    const prefix =
      index === 0 ? '' : ((pool.label ?? pool.poolId).trim().split(/\s+/)[0] ?? pool.poolId);
    for (const meter of pool.meters) {
      const base = windowTag(meter.window) ?? nameOf(meter);
      tags.set(`${pool.poolId}/${meter.meterId}`, prefix ? `${prefix} ${base}` : base);
    }
  });
  const counts = new Map<string, number>();
  for (const tag of tags.values()) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  for (const pool of pools)
    for (const meter of pool.meters) {
      const key = `${pool.poolId}/${meter.meterId}`;
      const tag = tags.get(key);
      if (tag && (counts.get(tag) ?? 0) > 1) tags.set(key, nameOf(meter));
    }
  return tags;
}
