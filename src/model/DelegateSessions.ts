/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Delegate sessions (#29): a session (the caller) hands a task to another configured harness. The delegate is a
 * session of its own, shown nested under its caller; only the caller sends it prompts (the user watches, answers
 * its requests and can cancel). Each caller prompt is one turn, whose outcome (answer, stop reason, changed files,
 * cost, duration) goes back to the caller.
 *
 * Lifetime (decisions on #29): with `turn` (default) the agent process ends after each turn and the next turn
 * resumes the session; a harness that cannot resume or load keeps its delegate alive instead. With `caller` a
 * delegate stays alive between turns. Either way a live delegate ends when its caller is closed, archived or
 * deleted (a running turn is cancelled), and a deleted caller's delegates are forgotten.
 *
 * Archiving (#236): archiving a caller archives its delegates, and unarchiving it restores the ones archived with it.
 * Once the window has restored its sessions, a delegate whose caller is archived is archived too, and one whose
 * caller is missing is forgotten. VS Code-free.
 */
import path from 'node:path';
import { errorMessage, type Logger } from '../util/logger';
import { leavesBase } from '../util/roots';
import { type Disposable } from '../util/emitter';
import { type ReconnectOutcome, type SessionService } from './SessionService';
import { type SessionStore } from './SessionStore';
import { lastReply } from './TemporarySessions';
import { type SessionOrigin } from './replaceSession';
import {
  type Cost,
  type DelegateInfo,
  type DelegateTurnState,
  delegateOf,
  type SessionLive,
  type SessionRecord,
} from './types';

/** `turn`: the agent process ends after each turn (resumed for the next); `caller`: it stays alive. */
export type DelegateLifetime = 'turn' | 'caller';

export interface DelegateStart {
  callerId: string;
  harnessId: string;
  presetId?: string | undefined;
  /** The delegate's folders: the caller's, or a worktree created for it. */
  cwd: string;
  additionalDirectories: string[];
  /** Base ref and, for a worktree created for the delegate, what cleanup may remove. */
  origin?: SessionOrigin | undefined;
  title: string;
  prompt: string;
  /**
   * Whether the caller was connected when the request came in. Preparation before `start` (a worktree) can take a
   * while; a caller that ended meanwhile must not get a delegate. Default: its state when `start` is called.
   */
  callerConnected?: boolean | undefined;
}

/** The outcome of one delegate turn, as the caller gets it. */
export interface DelegateTurnResult {
  delegateId: string;
  state: DelegateTurnState;
  /** The delegate's answer (its messages after the prompt). */
  reply?: string | undefined;
  stopReason?: string | undefined;
  error?: string | undefined;
  /** Files the delegate changed in this turn, relative to its working directory (absolute when outside it). */
  changedFiles: string[];
  /** The turn's cost, when the agent reports one. */
  cost?: Cost | undefined;
  durationMs: number;
}

/** The parts of `SessionService` delegates use (tests fake them). */
type DelegateHost = Pick<
  SessionService,
  | 'startSession'
  | 'runStartup'
  | 'prompt'
  | 'cancel'
  | 'close'
  | 'reconnect'
  | 'forget'
  | 'onDidRequestStop'
  | 'onDidReplaceSession'
>;

export interface DelegateSessionsOptions {
  store: SessionStore;
  sessions: DelegateHost;
  logger: Logger;
  /** `sunbeam.delegation.lifetime` (default `turn`). */
  lifetime?: (() => DelegateLifetime) | undefined;
  /** `sunbeam.delegation.turnTimeoutMinutes` in milliseconds; 0 = no timeout (default). */
  turnTimeoutMs?: (() => number) | undefined;
  /** How long a stopped turn may take to honour `session/cancel` before its process is shut down (default 10 s). */
  cancelGraceMs?: (() => number) | undefined;
  now?: (() => Date) | undefined;
}

interface Turn {
  /** Changes when a never-prompted delegate is started fresh on reconnect (#152). */
  delegateId: string;
  callerId: string;
  cancelled: boolean;
  timedOut: boolean;
  /** The caller was connected when the turn started: its closing later cancels the turn. */
  callerConnected: boolean;
  done: Promise<DelegateTurnResult>;
  /** Settles the turn at once (its process was shut down): the pending prompt is abandoned. */
  abort: (reason: Error) => void;
  aborted: Promise<never>;
  /** Set while `stop` shuts the process down: the turn reports only after it. */
  stopping?: Promise<void> | undefined;
}

const DEFAULT_CANCEL_GRACE_MS = 10_000;

/** Read through a call: the flag changes while a turn awaits, which narrowing does not see. */
const isCancelled = (turn: Turn) => turn.cancelled;

const RESUMED: readonly ReconnectOutcome[] = ['resumed', 'loaded'];

/** The delegates of a caller (top-level sessions with `delegate.callerId`). */
export function delegatesOf(store: SessionStore, callerId: string): SessionLive[] {
  return store.topLevel().filter((s) => delegateOf(s.record)?.callerId === callerId);
}

export class DelegateSessions {
  /** Running turns by delegate id. */
  private readonly turns = new Map<string, Turn>();
  /** The last finished turn per delegate (in memory; a reload reports the persisted state only). */
  private readonly results = new Map<string, DelegateTurnResult>();
  private readonly disposables: Disposable[] = [];
  private readonly now: () => Date;
  /** Delegates whose process is being stopped because their caller ended. */
  private readonly closing = new Set<string>();
  /** Delegates being forgotten because their caller is gone. */
  private readonly forgetting = new Set<string>();
  /**
   * Callers seen in the store. A delegate is forgotten only when a caller seen before is gone: while a window
   * restores, a delegate can arrive before its caller.
   */
  private readonly seenCallers = new Set<string>();
  /** Sessions started fresh in place of a delegate on reconnect (#152): old id → new id. */
  private readonly replaced = new Map<string, string>();
  /** #236: the window has restored its sessions (`restored`): a missing caller is gone, not still loading. */
  private restoredAll = false;
  /** #236: whether each session was archived when last seen, to notice a caller being archived or unarchived. */
  private readonly archivedSeen = new Map<string, boolean>();

  constructor(private readonly options: DelegateSessionsOptions) {
    this.now = options.now ?? (() => new Date());
    this.disposables.push(
      // Cancel or Close from anywhere (panel, chat, tools) ends the running turn as cancelled.
      options.sessions.onDidRequestStop((id) => {
        const turn = this.turns.get(id);
        if (turn) turn.cancelled = true;
      }),
      options.sessions.onDidReplaceSession(({ oldId, newId }) => {
        this.replaced.set(oldId, newId);
      }),
      options.store.onDidChangeTree(() => {
        void this.checkCallers();
      }),
      options.store.onDidChangeRecord((record) => {
        this.onRecord(record);
      }),
    );
  }

  /**
   * #236: call once the window has restored its persisted sessions. Delegates of archived callers are archived
   * (except ones the user unarchived), and delegates whose caller is missing are forgotten.
   */
  restored(): void {
    const { store } = this.options;
    for (const s of store.topLevel())
      if (!this.archivedSeen.has(s.id)) this.archivedSeen.set(s.id, s.record.archived);
    this.restoredAll = true;
    for (const s of store.topLevel()) {
      const info = delegateOf(s.record);
      if (!info || s.record.archived || info.archivedWithCaller === false) continue;
      if (store.getSession(info.callerId)?.record.archived) this.archiveWithCaller(s, info);
    }
    void this.checkCallers();
  }

  /** #236: a session's archived flag changed. A caller takes its delegates along; a delegate notes the user's choice. */
  private onRecord(record: SessionRecord): void {
    const { archived } = record;
    const before = this.archivedSeen.get(record.id);
    this.archivedSeen.set(record.id, archived);
    // Until the window has restored, the first sight only learns the state (`restored` checks the rest).
    if (before === undefined && !this.restoredAll) return;
    if ((before ?? false) === archived) return;
    const { store } = this.options;
    const info = delegateOf(record);
    if (info) {
      // Archived while its turn runs (also while it still reconnects, not connected yet): the turn ends as cancelled
      // instead of going on out of sight.
      const turn = this.turns.get(record.id);
      if (archived && turn && !turn.cancelled) this.endQuietly(record.id);
      // Unarchived while its caller stays archived or is gone: the user wants it shown (neither a window load nor the
      // caller checks archive it again). Archived on its own: unarchiving the caller leaves it archived.
      const caller = store.getSession(info.callerId);
      const callerHidden = !caller || caller.record.archived;
      const withCaller = info.archivedWithCaller === true ? true : undefined;
      const mark = archived ? withCaller : callerHidden ? false : undefined;
      if (mark !== info.archivedWithCaller)
        store.updateRecord(record.id, { delegate: { ...info, archivedWithCaller: mark } });
      return;
    }
    for (const d of delegatesOf(store, record.id)) {
      const dInfo = delegateOf(d.record);
      if (!dInfo) continue;
      if (archived && !d.record.archived) this.archiveWithCaller(d, dInfo);
      else if (!archived && d.record.archived && dInfo.archivedWithCaller)
        store.updateRecord(d.id, {
          archived: false,
          delegate: { ...dInfo, archivedWithCaller: undefined },
        });
      else if (!archived && dInfo.archivedWithCaller === false)
        store.updateRecord(d.id, { delegate: { ...dInfo, archivedWithCaller: undefined } });
    }
  }

  /** Archives a delegate along with its caller; its process is ended by `checkCallers` (the caller is closed). */
  private archiveWithCaller(delegate: SessionLive, info: DelegateInfo): void {
    this.options.store.updateRecord(delegate.id, {
      archived: true,
      delegate: { ...info, archivedWithCaller: true },
    });
  }

  /** Whether a delegate has a turn running in this window. */
  isRunning(delegateId: string): boolean {
    return this.turns.has(delegateId);
  }

  /** Turns running for a caller's delegates. */
  runningFor(callerId: string): number {
    return [...this.turns.values()].filter((t) => t.callerId === callerId).length;
  }

  /**
   * The id a delegate has now: a delegate started fresh on reconnect (#152) has a new id, and a caller may still
   * hold the old one.
   */
  currentId(delegateId: string): string {
    let id = delegateId;
    for (const seen = new Set<string>(); this.replaced.has(id) && !seen.has(id);) {
      seen.add(id);
      id = this.replaced.get(id) ?? id;
    }
    return id;
  }

  /** The running turn's result promise, if one runs. */
  running(delegateId: string): Promise<DelegateTurnResult> | undefined {
    return this.turns.get(delegateId)?.done;
  }

  /** The last finished turn of a delegate in this window. */
  lastResult(delegateId: string): DelegateTurnResult | undefined {
    return this.results.get(delegateId);
  }

  /**
   * Starts a delegate session and its first turn (after the preset's startup commands). Rejects when the session
   * cannot start; `done` never rejects (failures are a `failed` result).
   */
  async start(
    request: DelegateStart,
  ): Promise<{ delegateId: string; done: Promise<DelegateTurnResult> }> {
    const { store, sessions } = this.options;
    const caller = store.getSession(request.callerId);
    if (!caller) throw new Error(`Unknown caller session ${request.callerId}`);
    const delegate: DelegateInfo = { callerId: request.callerId };
    // Seen now: a caller deleted while the delegate launches still takes it along (`checkCallers`).
    this.seenCallers.add(caller.id);
    const callerConnected = request.callerConnected ?? caller.connected;
    if (callerConnected && !caller.connected)
      throw new Error('The caller session was closed; the delegate was not started.');
    const session = await sessions.startSession(
      request.harnessId,
      request.cwd,
      [...request.additionalDirectories],
      request.origin ?? { baseRef: caller.record.baseRef, startCommit: caller.record.startCommit },
      { presetId: request.presetId, title: request.title, delegate },
    );
    // The caller may have ended while the agent set up: nothing is sent to a delegate nobody waits for.
    const now = store.getSession(request.callerId);
    const callerArchived = now?.record.archived === true;
    if (!now || callerArchived || (callerConnected && !now.connected)) {
      // #236: a caller archived meanwhile takes the new delegate along, as if it had been there already.
      const node = store.getSession(session.id);
      const info = node && delegateOf(node.record);
      if (callerArchived && node && info && !node.record.archived)
        this.archiveWithCaller(node, info);
      await this.retire(session.id, !now);
      const ended = !now ? 'is gone' : callerArchived ? 'was archived' : 'was closed';
      throw new Error(
        `The caller session ${ended}; the delegate was ${now ? 'closed' : 'removed'}.`,
      );
    }
    const done = this.begin(session.id, request.callerId, request.prompt, true);
    return { delegateId: session.id, done };
  }

  /** A new delegate whose caller ended during its launch: closed (caller closed) or forgotten (caller gone). */
  private async retire(id: string, forget: boolean): Promise<void> {
    const { store, sessions, logger } = this.options;
    const pending = forget ? this.forgetting : this.closing;
    if (pending.has(id)) return;
    pending.add(id);
    try {
      if (forget) {
        if (store.getSession(id)) await sessions.forget(id);
      } else if (store.getSession(id)?.connected) await sessions.close(id);
    } catch (err) {
      logger.warn(`Delegate ${id} did not end cleanly: ${errorMessage(err)}`);
    } finally {
      pending.delete(id);
    }
  }

  /**
   * A follow-up turn on an existing delegate: resumes it first when its process ended. Throws when the delegate
   * is unknown, a turn already runs, or it is archived (#236: its turn would run out of sight).
   */
  continue(delegateId: string, prompt: string): Promise<DelegateTurnResult> {
    const node = this.options.store.getSession(delegateId);
    const info = node && delegateOf(node.record);
    if (!node || !info) throw new Error(`Unknown delegate ${delegateId}`);
    if (this.turns.has(delegateId)) throw new Error('A turn of this delegate is still running.');
    if (node.record.archived)
      throw new Error(
        'The user archived this delegate, so it takes no further turns. Start a new one with delegate.',
      );
    return this.begin(delegateId, info.callerId, prompt, false);
  }

  private begin(
    delegateId: string,
    callerId: string,
    prompt: string,
    first: boolean,
  ): Promise<DelegateTurnResult> {
    const turn = {
      delegateId,
      callerId,
      cancelled: false,
      timedOut: false,
      callerConnected: this.options.store.getSession(callerId)?.connected === true,
    } as Turn;
    turn.aborted = new Promise<never>((_, reject) => {
      turn.abort = reject;
    });
    // Nobody may be racing it yet: an unobserved rejection is not an error here.
    turn.aborted.catch(() => undefined);
    turn.done = this.execute(turn, prompt, first).then(
      (result) => {
        this.turns.delete(turn.delegateId);
        this.results.set(turn.delegateId, result);
        return result;
      },
      (err: unknown) => {
        this.turns.delete(turn.delegateId);
        const result: DelegateTurnResult = {
          delegateId: turn.delegateId,
          state: 'failed',
          error: errorMessage(err),
          changedFiles: [],
          durationMs: 0,
        };
        this.results.set(turn.delegateId, result);
        return result;
      },
    );
    this.turns.set(delegateId, turn);
    return turn.done;
  }

  private setTurnState(id: string, state: DelegateTurnState, startedAt: string): void {
    const node = this.options.store.getSession(id);
    const info = node && delegateOf(node.record);
    if (!info) return;
    this.options.store.updateRecord(id, {
      delegate: {
        ...info,
        turn: {
          state,
          startedAt,
          ...(state === 'running' ? {} : { finishedAt: this.now().toISOString() }),
        },
      },
    });
  }

  private async execute(turn: Turn, prompt: string, first: boolean): Promise<DelegateTurnResult> {
    const { store, sessions } = this.options;
    let id = turn.delegateId;
    let startup = first;
    // Resumed: the startup commands marked `rerunOnReconnect` restore state the old process held.
    let rerun = false;
    const started = this.now();
    const startedAt = started.toISOString();
    this.setTurnState(id, 'running', startedAt);
    const result = (
      r: Omit<DelegateTurnResult, 'delegateId' | 'durationMs' | 'changedFiles'> & {
        changedFiles?: string[];
      },
    ): DelegateTurnResult => {
      this.setTurnState(id, r.state, startedAt);
      return {
        delegateId: id,
        changedFiles: [],
        ...r,
        durationMs: Math.max(0, this.now().getTime() - started.getTime()),
      };
    };

    if (!store.getSession(id)?.connected) {
      const outcome = await sessions.reconnect(id, { deferStartup: true });
      const fresh = outcome === 'startedFresh' ? this.replaced.get(id) : undefined;
      if (fresh) {
        // Nothing to resume (it never ran a prompt): a new session took its place; its startup runs here.
        this.turns.delete(id);
        this.turns.set(fresh, turn);
        turn.delegateId = id = fresh;
        startup = true;
      } else if (outcome === 'archived' || isCancelled(turn))
        // #302: archived (or cancelled) while it reconnected: nothing runs, whatever the reconnect's outcome.
        return this.finish(turn, result({ state: 'cancelled' }));
      else if (!RESUMED.includes(outcome))
        return result({
          state: 'failed',
          error: `The delegate could not be resumed (${outcome}).`,
        });
      else rerun = true;
    }
    // Cancelled while it reconnected: the process that just started ends again (`turn` lifetime).
    if (isCancelled(turn)) return this.finish(turn, result({ state: 'cancelled' }));
    const before = store.getSession(id);
    if (!before) return result({ state: 'failed', error: 'The delegate session is gone.' });
    const editsBefore = new Map([...before.modifiedFiles].map(([p, f]) => [p, f.editCount]));
    const costBefore = before.usage?.cost;

    const timeoutMs = this.options.turnTimeoutMs?.() ?? 0;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            turn.timedOut = true;
            void this.stop(turn);
          }, timeoutMs)
        : undefined;
    let stopReason: string;
    try {
      // Awaited, so the caller's prompt never overlaps a startup command on the same session.
      if (startup || rerun)
        await Promise.race([
          sessions.runStartup(id, {
            reconnect: !startup,
            shouldContinue: () => !isCancelled(turn),
          }),
          turn.aborted,
        ]);
      if (isCancelled(turn)) return await this.finish(turn, result({ state: 'cancelled' }));
      stopReason =
        (await Promise.race([sessions.prompt(id, prompt), turn.aborted])).stopReason ?? 'end_turn';
    } catch (err) {
      await turn.stopping;
      return await this.finish(
        turn,
        result({
          state: isCancelled(turn) ? 'cancelled' : 'failed',
          error: turn.timedOut ? timeoutError(timeoutMs) : errorMessage(err),
        }),
      );
    } finally {
      if (timer) clearTimeout(timer);
    }

    const after = store.getSession(id) ?? before;
    const changedFiles = [...after.modifiedFiles]
      .filter(([p, f]) => f.editCount > (editsBefore.get(p) ?? 0))
      .map(([p]) => {
        const rel = path.relative(after.record.cwd, p);
        return rel && !leavesBase(rel) ? rel : p;
      });
    const cost = turnCost(costBefore, after.usage?.cost, startup);
    const reply = lastReply(after) || undefined;
    const common = { reply, stopReason, changedFiles, ...(cost ? { cost } : {}) };
    if (turn.timedOut)
      return this.finish(
        turn,
        result({
          ...common,
          state: 'cancelled',
          error: timeoutError(timeoutMs),
        }),
      );
    if (isCancelled(turn) || stopReason === 'cancelled')
      return this.finish(turn, result({ ...common, state: 'cancelled' }));
    if (stopReason !== 'end_turn')
      return this.finish(
        turn,
        result({
          ...common,
          state: 'failed',
          error: `The agent stopped: ${stopReason.replace(/_/g, ' ')}.`,
        }),
      );
    return this.finish(turn, result({ ...common, state: 'done' }));
  }

  /** After a turn: with the `turn` lifetime, ends the agent process of a delegate that can be resumed. */
  private async finish(turn: Turn, outcome: DelegateTurnResult): Promise<DelegateTurnResult> {
    const node = this.options.store.getSession(turn.delegateId);
    const lifetime = this.options.lifetime?.() ?? 'turn';
    if (node?.connected && lifetime === 'turn' && node.capabilities?.resume) {
      try {
        await this.options.sessions.close(node.id);
      } catch (err) {
        this.options.logger.warn(`Delegate ${node.id} did not end cleanly: ${errorMessage(err)}`);
      }
    }
    return outcome;
  }

  /** Cancels a delegate's running turn. */
  async cancel(delegateId: string): Promise<void> {
    const turn = this.turns.get(delegateId);
    if (turn) turn.cancelled = true;
    if (!this.options.store.getSession(delegateId)?.connected) return;
    try {
      await this.options.sessions.cancel(delegateId);
    } catch (err) {
      this.options.logger.warn(`Cancelling delegate ${delegateId}: ${errorMessage(err)}`);
    }
  }

  /**
   * Cancels a running turn and waits for it to settle. An agent that does not finish within the grace period has
   * its process shut down and the turn settles as cancelled.
   */
  private async stop(turn: Turn): Promise<void> {
    await this.cancel(turn.delegateId);
    const graceMs = this.options.cancelGraceMs?.() ?? DEFAULT_CANCEL_GRACE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      turn.done.then(() => true),
      new Promise<false>((r) => {
        timer = setTimeout(() => {
          r(false);
        }, graceMs);
      }),
    ]);
    clearTimeout(timer);
    if (settled) return;
    const id = turn.delegateId;
    this.options.logger.warn(
      `Delegate ${id} did not stop within ${graceMs} ms of the cancel; shutting down its process`,
    );
    turn.stopping = this.options.store.getSession(id)?.connected
      ? this.options.sessions.close(id).catch((err: unknown) => {
          this.options.logger.warn(`Delegate ${id} did not end cleanly: ${errorMessage(err)}`);
        })
      : undefined;
    turn.abort(new Error('The agent did not stop after the cancel; its process was shut down.'));
    await turn.done;
  }

  /** Ends a delegate (`end_delegate`, the user's Close): cancels its turn and stops its process; the record stays. */
  async end(delegateId: string): Promise<void> {
    const turn = this.turns.get(delegateId);
    if (turn) await this.stop(turn);
    else await this.cancel(delegateId);
    if (this.options.store.getSession(delegateId)?.connected)
      await this.options.sessions.close(delegateId);
  }

  /** `end` in the background; a failure is logged. */
  private endQuietly(delegateId: string): void {
    this.end(delegateId).catch((err: unknown) => {
      this.options.logger.warn(`Delegate ${delegateId} did not end cleanly: ${errorMessage(err)}`);
    });
  }

  /**
   * A caller that was closed, archived or disconnected ends its live delegates (running turns cancelled); a caller
   * that is gone (deleted, forgotten) takes its delegates with it. A delegate that owns a worktree Sunbeam created is
   * archived instead (#236): its record is the only proof of that ownership, which Worktree Cleanup needs.
   */
  private async checkCallers(): Promise<void> {
    const { store, sessions, logger } = this.options;
    for (const s of store.topLevel()) {
      const info = delegateOf(s.record);
      if (!info) continue;
      const caller = store.getSession(info.callerId);
      const turn = this.turns.get(s.id);
      if (caller) this.seenCallers.add(caller.id);
      else if (!this.restoredAll && !this.seenCallers.has(info.callerId)) continue;
      if (!caller) {
        const keep = s.record.createdWorktree !== undefined;
        // Archived once; one the user unarchived since (`archivedWithCaller: false`) stays shown.
        const settled = s.record.archived || info.archivedWithCaller === false;
        if (keep && settled && !turn && !s.connected) continue;
        try {
          if (this.forgetting.has(s.id)) continue;
          this.forgetting.add(s.id);
          // The turn settles first: its end (closing the process, recording the state) must not follow the forget.
          if (turn) {
            await this.stop(turn);
          }
          const left = store.getSession(s.id);
          if (left && keep) {
            if (left.connected) await sessions.close(s.id);
            const now = store.getSession(s.id);
            const shown = now && delegateOf(now.record)?.archivedWithCaller === false;
            if (now && !now.record.archived && !shown) store.updateRecord(s.id, { archived: true });
          } else if (left) await sessions.forget(s.id);
        } catch (err) {
          logger.warn(`Could not remove delegate ${s.id}: ${errorMessage(err)}`);
        } finally {
          this.forgetting.delete(s.id);
        }
        continue;
      }
      if (caller.connected) continue;
      if (turn && turn.callerConnected && !turn.cancelled) this.endQuietly(s.id);
      else if (!turn && s.connected && !this.closing.has(s.id)) {
        this.closing.add(s.id);
        void sessions
          .close(s.id)
          .catch((err: unknown) => {
            logger.warn(`Delegate ${s.id} did not end cleanly: ${errorMessage(err)}`);
          })
          .finally(() => this.closing.delete(s.id));
      }
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

/** The cost of one turn: the difference of the agent's cumulative cost reports (the whole cost for the first). */
function timeoutError(timeoutMs: number): string {
  return `The turn was cancelled after ${Math.round(timeoutMs / 60_000)} minute(s) (sunbeam.delegation.turnTimeoutMinutes).`;
}

function turnCost(
  before: Cost | undefined,
  after: Cost | undefined,
  first: boolean,
): Cost | undefined {
  if (!after) return undefined;
  if (!before) return first ? after : undefined;
  if (before.currency !== after.currency || after.amount < before.amount) return undefined;
  return { amount: after.amount - before.amount, currency: after.currency };
}
