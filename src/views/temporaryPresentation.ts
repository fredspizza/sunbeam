/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Temporary sessions in the Sessions panel (#134): the Temporary group and its rows. Pure (no VS Code API). */
import { type SessionStore } from '../model/SessionStore';
import { type SessionLive, temporaryOf, type TemporaryInfo } from '../model/types';
import {
  formatCost,
  type PickItem,
  sessionTitle,
  statusOf,
  type StatusPresentation,
} from './sessionPresentation';

/** The temporary sessions, newest first. */
export function temporarySessions(store: SessionStore): SessionLive[] {
  return store
    .topLevel()
    .filter((s) => temporaryOf(s.record))
    .sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
}

/** Whether a session is one of the temporary ones. */
export function isTemporary(session: SessionLive): boolean {
  return temporaryOf(session.record) !== undefined;
}

/** `Temporary`, or `Temporary (1 running)`. */
export function temporaryGroupLabel(sessions: readonly SessionLive[]): string {
  const running = sessions.filter((s) => temporaryOf(s.record)?.state === 'running').length;
  return running ? `Temporary (${running} running)` : 'Temporary';
}

/** `45s`, `2m`, `1h 5m`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * The run's state as a status icon (§6.4 shapes): live while it runs, else how it ended. A run that ended without
 * an error shows the disconnected icon (#156): a green check reads as a connected session's "new result".
 */
export function temporaryStatus(store: SessionStore, session: SessionLive): StatusPresentation {
  const info = temporaryOf(session.record);
  switch (info?.state) {
    case undefined:
    case 'running':
      return statusOf(store, session);
    case 'done':
      return {
        icon: 'debug-disconnect',
        color: 'disabledForeground',
        label: 'Disconnected — done',
      };
    case 'cancelled':
      return {
        icon: 'debug-disconnect',
        color: 'disabledForeground',
        label: 'Disconnected — cancelled',
      };
    case 'failed':
      return { icon: 'error', color: 'errorForeground', label: 'Failed' };
    case 'interrupted':
      return { icon: 'error', color: 'errorForeground', label: 'Interrupted' };
  }
}

function originTitle(store: SessionStore, info: TemporaryInfo): string {
  const origin = store.getSession(info.originId);
  return origin ? sessionTitle(origin) : 'a removed session';
}

function cost(session: SessionLive, info: TemporaryInfo, locale?: string): string {
  const c = info.cost ?? session.usage?.cost;
  return c ? formatCost(c, locale) : '—';
}

/**
 * `for Fix login · 2m · $0.04` (`running` instead of the time while it runs, since the row isn't refreshed as the
 * time passes (#139); `—` when the cost is unknown).
 */
export function temporaryDescription(
  store: SessionStore,
  session: SessionLive,
  now: Date,
  locale?: string,
): string {
  const info = temporaryOf(session.record);
  if (!info) return '';
  const end = info.finishedAt ? Date.parse(info.finishedAt) : now.getTime();
  const duration =
    info.state === 'running'
      ? 'running'
      : formatDuration(end - Date.parse(session.record.createdAt));
  return `for ${originTitle(store, info)} · ${duration} · ${cost(session, info, locale)}`;
}

/** Tooltip lines: the prompt, the original session, the preset and the result (the state in words). */
export function temporaryTooltipLines(
  store: SessionStore,
  session: SessionLive,
  harness: string,
  locale?: string,
): [string, string][] {
  const info = temporaryOf(session.record);
  if (!info) return [];
  const lines: [string, string][] = [
    ['Temporary session', info.promptName],
    ['For', originTitle(store, info)],
    ['Harness', harness],
    ['Preset', info.presetLabel ?? 'Default'],
    ['State', temporaryStatus(store, session).label],
  ];
  if (info.result) lines.push(['Result', info.result]);
  lines.push(['Cost', cost(session, info, locale)], ['Session ID', session.id]);
  return lines;
}

/** `sunbeam.temporarySession` plus `running` while its run goes on in this window (Cancel). */
export function temporaryContextValue(running: boolean): string {
  return running ? 'sunbeam.temporarySession running' : 'sunbeam.temporarySession';
}

/** A harness as Run With… lists it (#134). */
export interface RunTargetHarness {
  id: string;
  name: string;
  presets: readonly { id: string; label: string; description?: string | undefined }[];
  /** Why it cannot start (not installed, …); listed anyway, the run then fails with this message. */
  launchError?: string | undefined;
}

/** A Run With… choice: a harness and, optionally, one of its start presets. */
export interface RunTarget {
  harnessId: string;
  harnessName: string;
  presetId?: string | undefined;
  presetLabel?: string | undefined;
}

const TARGET_SEPARATOR = '\u0000';

/**
 * Run With… (#134): one row per harness (its defaults) and one per start preset, harness by harness; the original
 * session's harness first. #237: `preferred` targets (the review presets) come first, in their order.
 */
export function runTargetItems(
  harnesses: readonly RunTargetHarness[],
  currentHarnessId: string | undefined,
  preferred: readonly { harness: string; preset?: string | undefined }[] = [],
): PickItem[] {
  const first: PickItem[] = preferred.flatMap((ref) => {
    const h = harnesses.find((x) => x.id === ref.harness);
    const p = ref.preset === undefined ? undefined : h?.presets.find((x) => x.id === ref.preset);
    if (!h || (ref.preset !== undefined && !p)) return [];
    return [
      {
        label: `$(checklist) ${h.name} · ${p ? p.label : 'defaults'}`,
        description: 'review preset',
        ...(h.launchError ? { detail: `⚠ ${h.launchError}` } : {}),
        value: p ? `${h.id}${TARGET_SEPARATOR}${p.id}` : h.id,
      },
    ];
  });
  const sorted = [...harnesses].sort(
    (a, b) =>
      Number(b.id === currentHarnessId) - Number(a.id === currentHarnessId) ||
      a.name.localeCompare(b.name),
  );
  const items: PickItem[] = [...first];
  for (const h of sorted) {
    if (items.length) items.push({ label: '', separator: true });
    items.push({
      label: `$(hubot) ${h.name}`,
      description: h.id === currentHarnessId ? 'this session’s harness · defaults' : 'defaults',
      ...(h.launchError ? { detail: `⚠ ${h.launchError}` } : {}),
      value: h.id,
    });
    for (const p of h.presets)
      items.push({
        label: `$(blank) ${h.name} · ${p.label}`,
        ...(p.description ? { description: p.description } : {}),
        value: `${h.id}${TARGET_SEPARATOR}${p.id}`,
      });
  }
  return items;
}

/** The target a picked Run With… row stands for. */
export function runTargetOf(
  harnesses: readonly RunTargetHarness[],
  value: unknown,
): RunTarget | undefined {
  if (typeof value !== 'string') return undefined;
  const [harnessId, presetId] = value.split(TARGET_SEPARATOR);
  const h = harnesses.find((x) => x.id === harnessId);
  if (!h) return undefined;
  const preset = presetId === undefined ? undefined : h.presets.find((p) => p.id === presetId);
  return {
    harnessId: h.id,
    harnessName: h.name,
    ...(preset ? { presetId: preset.id, presetLabel: preset.label } : {}),
  };
}
