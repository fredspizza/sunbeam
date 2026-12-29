/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Temporary sessions (#134): a Prompt Library prompt run once on a (possibly other) harness in a short-lived
 * session in the original session's folders, its outcome brought back to the original session as a card in its
 * chat. One turn each: the session ends as soon as its turn does. VS Code-free.
 */
import { randomUUID } from 'node:crypto';
import { extractResult, RESULT_INSTRUCTION } from '../prompts/variables';
import { type Disposable } from '../util/emitter';
import { errorMessage, type Logger } from '../util/logger';
import { textWithFileLinks } from './adapters/common';
import { type SessionService } from './SessionService';
import { type SessionStore } from './SessionStore';
import {
  type DelegationCard,
  type SessionLive,
  type TemporaryInfo,
  type TemporaryPurpose,
  type TemporaryState,
  temporaryOf,
} from './types';

/** How long `sunbeam.temporarySessions.keep` must stay unchanged before a lowered cap forgets sessions (#139). */
const PRUNE_SETTLE_MS = 2000;

/** The largest `sunbeam.temporarySessions.keep` (its `maximum` in `package.json`). */
const MAX_TEMPORARY_KEEP = 100;

/** Whether a `sunbeam.temporarySessions.keep` value (untrusted: settings are user JSON) can be used (#139). */
export function isValidTemporaryKeep(keep: unknown): keep is number {
  return (
    typeof keep === 'number' && Number.isInteger(keep) && keep >= 0 && keep <= MAX_TEMPORARY_KEEP
  );
}

/** Closed temporary sessions kept by default (setting `sunbeam.temporarySessions.keep`). */
export const DEFAULT_TEMPORARY_KEEP = 10;

export interface TemporaryRunRequest {
  originId: string;
  harnessId: string;
  /** The harness's display name, for titles and cards. */
  harnessName: string;
  presetId?: string | undefined;
  presetLabel?: string | undefined;
  promptName: string;
  purpose: TemporaryPurpose;
  /** The prompt's text, variables filled. Transforms get the `<result>` instruction appended. */
  text: string;
}

export interface TemporaryRunResult {
  runId: string;
  tempId?: string | undefined;
  state: TemporaryState;
  /** The agent's answer. */
  reply?: string | undefined;
  /** Transforms: the text inside `<result>…</result>`. */
  result?: string | undefined;
  error?: string | undefined;
}

/** The parts of `SessionService` a run uses (tests fake them). */
type TemporaryHost = Pick<
  SessionService,
  'startSession' | 'runStartup' | 'prompt' | 'cancel' | 'endTemporary' | 'forget'
>;

export interface TemporarySessionsOptions {
  store: SessionStore;
  sessions: TemporaryHost;
  logger: Logger;
  /** Closed temporary sessions to keep (older ones are forgotten); untrusted, see `isValidTemporaryKeep`. */
  keep?: (() => unknown) | undefined;
  now?: (() => Date) | undefined;
}

interface Run {
  runId: string;
  originId: string;
  purpose: TemporaryPurpose;
  tempId?: string | undefined;
  cancelled: boolean;
  /** The original session was connected when the run started: closing it later cancels the run. */
  originConnected: boolean;
}

/** Read through a call: the flag changes while a run awaits, which narrowing does not see. */
function cancelled(run: Run): boolean {
  return run.cancelled;
}

/** `"Review branch · Codex"`. */
function temporaryTitle(promptName: string, harnessName: string): string {
  return `${promptName} · ${harnessName}`;
}

/** The agent's answer to the last prompt: its messages after the last user message. */
export function lastReply(session: SessionLive): string {
  const t = session.transcript;
  let start = t.length;
  while (start > 0) {
    const item = t[start - 1];
    if (item?.kind === 'message' && item.role === 'user') break;
    start--;
  }
  return t
    .slice(start)
    .flatMap((i) => {
      if (i.kind !== 'message' || i.role !== 'agent') return [];
      // Files the agent linked or embedded stay in the reply (#187).
      const text = textWithFileLinks(i.text, i.attachments);
      return text.trim() ? [text] : [];
    })
    .join('\n\n')
    .trim();
}

/**
 * The temporary sessions to forget so that only the newest `keep` closed ones stay (#134). Running ones are never
 * forgotten and do not count. Newest = latest `finishedAt`, else `createdAt`.
 */
export function temporaryToForget(sessions: readonly SessionLive[], keep: number): string[] {
  const closed = sessions
    .flatMap((s) => {
      const info = temporaryOf(s.record);
      return info && info.state !== 'running'
        ? [{ id: s.id, at: info.finishedAt ?? s.record.createdAt }]
        : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  return closed.slice(Math.max(0, keep)).map((c) => c.id);
}

export class TemporarySessions {
  private readonly runs = new Map<string, Run>();
  private readonly disposables: Disposable[] = [];
  private pruning: Promise<void> = Promise.resolve();
  private pruneTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => Date;

  constructor(private readonly options: TemporarySessionsOptions) {
    this.now = options.now ?? (() => new Date());
    const { store } = options;
    this.disposables.push(
      store.onDidChangeSession((c) => {
        // The card shows the temporary session's state and pending requests: re-render it.
        if (!c.keys.some((k) => k === 'state' || k === 'pending')) return;
        const run = this.runOf(c.sessionId);
        if (run) store.updateDelegation(run.originId, run.runId, {});
      }),
      store.onDidChangeTree(() => {
        this.checkOrigins();
      }),
    );
  }

  /** The run of a running temporary session. */
  private runOf(tempId: string): Run | undefined {
    for (const run of this.runs.values()) if (run.tempId === tempId) return run;
    return undefined;
  }

  /** Whether a temporary session's run is still going on in this window. */
  isRunning(tempId: string): boolean {
    return this.runOf(tempId) !== undefined;
  }

  /** Runs that started for `originId` and have not ended. */
  runningFor(originId: string): number {
    return [...this.runs.values()].filter((r) => r.originId === originId).length;
  }

  /** The original session was closed or deleted: its runs are cancelled (#134). */
  private checkOrigins(): void {
    for (const run of this.runs.values()) {
      if (run.cancelled) continue;
      const origin = this.options.store.getSession(run.originId);
      if (!origin || (run.originConnected && !origin.connected)) void this.cancelRun(run);
    }
  }

  /**
   * Starts a run: adds its card to the original session's chat, starts the temporary session, sends the prompt,
   * and ends the session when the turn ends. `done` never rejects: failures are a `failed` result (and card).
   */
  start(request: TemporaryRunRequest): { runId: string; done: Promise<TemporaryRunResult> } {
    const runId = randomUUID();
    const origin = this.options.store.getSession(request.originId);
    const run: Run = {
      runId,
      originId: request.originId,
      purpose: request.purpose,
      cancelled: false,
      originConnected: origin?.connected === true,
    };
    this.runs.set(runId, run);
    this.options.store.addDelegation(request.originId, {
      runId,
      harness: request.harnessName,
      promptName: request.promptName,
      purpose: request.purpose,
      state: 'running',
    });
    const done = this.execute(run, request).finally(() => {
      this.runs.delete(runId);
    });
    return { runId, done };
  }

  private async execute(run: Run, request: TemporaryRunRequest): Promise<TemporaryRunResult> {
    const { store, sessions, logger } = this.options;
    const origin = store.getSession(request.originId);
    if (!origin) return this.finish(run, { state: 'cancelled' });
    const info: TemporaryInfo = {
      originId: request.originId,
      promptName: request.promptName,
      purpose: request.purpose,
      ...(request.presetLabel ? { presetLabel: request.presetLabel } : {}),
      state: 'running',
    };
    let temp: SessionLive;
    try {
      temp = await sessions.startSession(
        request.harnessId,
        origin.record.cwd,
        [...origin.record.additionalDirectories],
        { baseRef: origin.record.baseRef, startCommit: origin.record.startCommit },
        {
          presetId: request.presetId,
          title: temporaryTitle(request.promptName, request.harnessName),
          temporary: info,
        },
      );
    } catch (err) {
      logger.warn(`Temporary session for ${request.originId} did not start: ${errorMessage(err)}`);
      return this.finish(run, { state: 'failed', error: errorMessage(err) });
    }
    run.tempId = temp.id;
    store.updateDelegation(run.originId, run.runId, { tempId: temp.id });
    if (cancelled(run)) return this.finish(run, { state: 'cancelled' });
    const text =
      request.purpose === 'transform' ? `${request.text}\n\n${RESULT_INSTRUCTION}` : request.text;
    let stopReason: string;
    try {
      // The preset's startup commands (#28) first, as for any new session.
      await sessions.runStartup(temp.id);
      if (cancelled(run)) return await this.finish(run, { state: 'cancelled' });
      stopReason = (await sessions.prompt(temp.id, text)).stopReason ?? 'end_turn';
    } catch (err) {
      return this.finish(run, {
        state: cancelled(run) ? 'cancelled' : 'failed',
        error: errorMessage(err),
      });
    }
    const reply = lastReply(store.getSession(temp.id) ?? temp);
    if (cancelled(run) || stopReason === 'cancelled')
      return this.finish(run, { state: 'cancelled', reply });
    if (stopReason !== 'end_turn')
      return this.finish(run, {
        state: 'failed',
        reply,
        error: `The agent stopped: ${stopReason.replace(/_/g, ' ')}.`,
      });
    if (request.purpose === 'transform') {
      const result = extractResult(reply);
      if (result === undefined)
        return this.finish(run, {
          state: 'failed',
          reply,
          error: 'The answer has no <result>…</result> marker, so the text was left unchanged.',
        });
      return this.finish(run, { state: 'done', reply, result });
    }
    return this.finish(run, { state: 'done', reply });
  }

  /** Ends the temporary session (if it started), records the outcome on it and on the card, and prunes. */
  private async finish(
    run: Run,
    outcome: Omit<TemporaryRunResult, 'runId' | 'tempId'>,
  ): Promise<TemporaryRunResult> {
    const { store, sessions, logger } = this.options;
    const temp = run.tempId ? store.getSession(run.tempId) : undefined;
    if (temp) {
      try {
        await sessions.endTemporary(temp.id);
      } catch (err) {
        logger.warn(`Temporary session ${temp.id} did not end cleanly: ${errorMessage(err)}`);
      }
      const info = temporaryOf(temp.record);
      if (info)
        store.updateRecord(temp.id, {
          temporary: {
            ...info,
            state: outcome.state,
            result: this.resultText(run, outcome),
            finishedAt: this.now().toISOString(),
            ...(temp.usage?.cost ? { cost: temp.usage.cost } : {}),
          },
        });
    }
    const card: Partial<DelegationCard> = { state: outcome.state };
    if (outcome.reply) card.reply = outcome.reply;
    if (outcome.error) card.error = outcome.error;
    store.updateDelegation(run.originId, run.runId, card);
    await this.prune();
    return { runId: run.runId, tempId: run.tempId, ...outcome };
  }

  /** The tooltip's result line. */
  private resultText(run: Run, outcome: Omit<TemporaryRunResult, 'runId' | 'tempId'>): string {
    switch (outcome.state) {
      case 'done':
        return run.purpose === 'transform' ? 'Result received' : 'Review received';
      case 'cancelled':
        return 'Cancelled';
      case 'running':
      case 'failed':
      case 'interrupted':
        return outcome.error ?? 'Failed';
    }
  }

  /**
   * Records what became of the result on the temporary session and the card (#134): "4 findings", "Prompt
   * replaced", "Prompt editor closed; text not replaced".
   */
  setOutcome(result: TemporaryRunResult, text: string): void {
    const { store } = this.options;
    const temp = result.tempId ? store.getSession(result.tempId) : undefined;
    const info = temp && temporaryOf(temp.record);
    if (temp && info) store.updateRecord(temp.id, { temporary: { ...info, result: text } });
    const origin = info?.originId;
    if (origin) store.updateDelegation(origin, result.runId, { outcome: text });
  }

  private async cancelRun(run: Run): Promise<void> {
    run.cancelled = true;
    const temp = run.tempId ? this.options.store.getSession(run.tempId) : undefined;
    if (!temp?.connected) return;
    try {
      await this.options.sessions.cancel(temp.id);
    } catch (err) {
      this.options.logger.warn(`Cancelling temporary session ${temp.id}: ${errorMessage(err)}`);
    }
  }

  /** Cancels a run, by run id or by its temporary session's id. */
  async cancel(id: string): Promise<void> {
    const run = this.runs.get(id) ?? this.runOf(id);
    if (run) await this.cancelRun(run);
  }

  /** Forgets a temporary session (Delete), cancelling its run first when it runs. */
  async delete(tempId: string): Promise<void> {
    const run = this.runOf(tempId);
    if (run) {
      await this.cancelRun(run);
      this.runs.delete(run.runId);
    }
    if (this.options.store.getSession(tempId)) await this.options.sessions.forget(tempId);
  }

  /**
   * Forgets the closed temporary sessions beyond the cap: when a run ends, at startup and when the cap changes
   * (#139). Calls run one after the other, so overlapping ones don't forget the same session twice.
   */
  prune(): Promise<void> {
    // The cap is still changing (#139): the pending `pruneSoon` prunes with the settled value. A run that ends now
    // must not read a value the user only passed through while typing.
    if (this.pruneTimer) return this.pruning;
    this.pruning = this.pruning
      .then(() => this.pruneNow())
      .catch((err: unknown) => {
        // A failure must not stop later prunes (the chain stays resolved).
        this.options.logger.warn(`Could not prune temporary sessions: ${errorMessage(err)}`);
      });
    return this.pruning;
  }

  /**
   * Prunes once the cap has stopped changing for `delayMs` (#139): the Settings editor saves a number while it is
   * typed, so going from 10 to 15 passes through 1, and forgetting can't be undone.
   */
  pruneSoon(delayMs = PRUNE_SETTLE_MS): void {
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = undefined;
      void this.prune();
    }, delayMs);
  }

  private async pruneNow(): Promise<void> {
    const keep = this.options.keep?.() ?? DEFAULT_TEMPORARY_KEEP;
    // Forgetting can't be undone: a malformed cap (a string, NaN, out of range) forgets nothing (#139).
    if (!isValidTemporaryKeep(keep)) {
      this.options.logger.warn(
        `Ignoring sunbeam.temporarySessions.keep = ${JSON.stringify(keep)}: expected an integer from 0 to ${MAX_TEMPORARY_KEEP}; nothing pruned.`,
      );
      return;
    }
    for (const id of temporaryToForget(this.options.store.topLevel(), keep)) {
      try {
        await this.options.sessions.forget(id);
      } catch (err) {
        this.options.logger.warn(`Could not remove temporary session ${id}: ${errorMessage(err)}`);
      }
    }
  }

  /**
   * After a window reload (#134): cards of runs that were still going on show as interrupted. Call after the
   * sessions were restored (their cached transcripts loaded).
   */
  markInterrupted(): void {
    const { store } = this.options;
    for (const session of store.topLevel())
      for (const t of session.transcript)
        if (t.kind === 'delegation' && t.state === 'running' && !this.runs.has(t.runId))
          store.updateDelegation(session.id, t.runId, {
            state: 'interrupted',
            error: 'Interrupted by a window reload.',
          });
  }

  dispose(): void {
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = undefined;
    for (const d of this.disposables) d.dispose();
  }
}
