/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Delegate sessions in the Sessions panel (#29): a delegate is a session of its own, shown as a direct child of the
 * row of the session that started it (its caller), after its subagent rows (#215). A delegate whose caller is no
 * longer in the store, or whose caller's row is hidden, shows at the root like any session. VS Code-free.
 */
import { type SessionStore } from '../model/SessionStore';
import { delegateOf, type DelegateTurnState, type SessionLive } from '../model/types';

/**
 * A delegate nested under its caller: its caller is still in the store and, with `callerShown`, its row is shown
 * (not hidden by the archived toggle or the filter). Otherwise the delegate shows at the root.
 */
export function nestedDelegate(
  store: SessionStore,
  session: SessionLive,
  callerShown: (caller: SessionLive) => boolean = () => true,
): boolean {
  const info = delegateOf(session.record);
  const caller = info && store.getSession(info.callerId);
  return caller !== undefined && callerShown(caller);
}

/** The delegates of a caller, oldest first (the order they were started in). */
export function delegatesUnder(store: SessionStore, callerId: string): SessionLive[] {
  return store
    .topLevel()
    .filter((s) => delegateOf(s.record)?.callerId === callerId)
    .sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt));
}

/**
 * `active` while a turn runs, so the menus offer Cancel Turn: from the delegate's turn state too, which is
 * `running` while the delegate still reconnects (no live ACP state yet). `connected`/`disconnected` for Close.
 * `archived`/`unarchived` and `deletable` (#236) like other sessions, so a delegate shown at the root can be removed.
 */
export function delegateContextValue(session: SessionLive): string {
  const tokens = ['sunbeam.delegateSession'];
  const working = delegateOf(session.record)?.turn?.state === 'running';
  if (working || session.state === 'running' || session.state === 'requires_action')
    tokens.push('active');
  tokens.push(session.record.archived ? 'archived' : 'unarchived');
  tokens.push(session.connected ? 'connected' : 'disconnected');
  if (session.connected && session.capabilities?.delete) tokens.push('deletable');
  return tokens.join(' ');
}

const TURN_LABELS: Record<DelegateTurnState, string> = {
  running: 'working',
  done: 'finished',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted by a reload',
};

/** How the delegate's last turn went, for the row and the chat banner. */
export function delegateTurnLabel(session: SessionLive): string {
  const state = delegateOf(session.record)?.turn?.state;
  return state ? TURN_LABELS[state] : 'starting';
}
