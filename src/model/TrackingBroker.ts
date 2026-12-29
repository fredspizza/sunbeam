/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { randomUUID } from 'node:crypto';
import { whenAborted, type InteractionBroker } from '../acp/InteractionBroker';
import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from '../acp/types';
import { type SessionStore } from './SessionStore';
import {
  elicitationAnswers,
  type ElicitationAnswers,
  type ElicitationSchema,
  type InteractionDetail,
} from './types';

interface Waiting {
  sessionId: string;
  request:
    | { kind: 'permission'; value: PermissionRequest }
    | { kind: 'elicitation'; value: ElicitationRequest };
  resolve(answer: PermissionOutcome | ElicitationResult): void;
  /** Fallback QuickPicks showing this request; closed once it is answered elsewhere. */
  readonly prompts: Set<AbortController>;
}

function permissionDetail(r: PermissionRequest): InteractionDetail {
  return {
    kind: 'permission',
    title: r.title,
    ...(r.description ? { description: r.description } : {}),
    ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}),
    options: r.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
  };
}

function elicitationDetail(r: ElicitationRequest): InteractionDetail {
  const s = r.requestedSchema;
  const schema: ElicitationSchema | undefined = s
    ? {
        ...(s.title ? { title: s.title } : {}),
        ...(s.description ? { description: s.description } : {}),
        properties: s.properties ?? {},
        required: s.required ?? [],
      }
    : undefined;
  return {
    kind: 'elicitation',
    mode: r.mode,
    message: r.message,
    ...(schema ? { schema } : {}),
    ...(r.url ? { url: r.url } : {}),
    ...(r.elicitationId ? { elicitationId: r.elicitationId } : {}),
  };
}

function permissionLabel(request: PermissionRequest, outcome: PermissionOutcome): string {
  if (outcome.outcome === 'cancelled') return 'Cancelled';
  return request.options.find((o) => o.optionId === outcome.optionId)?.name ?? outcome.optionId;
}

function elicitationLabel(result: ElicitationResult): string {
  return result.action === 'accept'
    ? 'Accepted'
    : result.action === 'decline'
      ? 'Declined'
      : 'Cancelled';
}

/**
 * Agent → user requests (overview §3.4, phase 6 §5). Every request of a known session is recorded in the
 * store (→ `requires_action`, a card in that session's transcript) and waits until the chat card, the
 * "Respond to Pending Request…" QuickPick or turn cancellation answers it. Permissions are never answered
 * automatically. Requests without a session (v2 `requestId` elicitations) go to the fallback broker.
 * Tests replace the user-facing side with `setInner` (a scripted broker); pending requests are still tracked.
 */
export class TrackingBroker implements InteractionBroker {
  private inner: InteractionBroker | undefined;
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly store: SessionStore,
    /** Asks the user without a chat card (QuickPick); used for session-less requests and the fallback command. */
    private readonly fallback: InteractionBroker,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Tests: answer through `broker` instead of the chat. `undefined` restores chat answering. */
  setInner(broker: InteractionBroker | undefined): void {
    this.inner = broker;
  }

  /** Keys of the requests waiting for an answer, oldest first. */
  get pendingKeys(): string[] {
    return [...this.waiting.keys()];
  }

  sessionOf(key: string): string | undefined {
    return this.waiting.get(key)?.sessionId;
  }

  /** Answers a permission request with one of its options. False when not pending or not an option. */
  answerPermission(key: string, optionId: string): boolean {
    const w = this.waiting.get(key);
    if (w?.request.kind !== 'permission') return false;
    if (!w.request.value.options.some((o) => o.optionId === optionId)) return false;
    w.resolve({ outcome: 'selected', optionId });
    return true;
  }

  /** Answers an elicitation. False when not pending. */
  answerElicitation(key: string, result: ElicitationResult): boolean {
    const w = this.waiting.get(key);
    if (w?.request.kind !== 'elicitation') return false;
    w.resolve(result);
    return true;
  }

  /**
   * Asks through the fallback broker (QuickPick; keyboard users, overview §6.3) and applies the answer.
   * The QuickPick closes if the card or a cancellation answers first. Dismissing it leaves the request
   * pending. False when the request is not pending or was not answered here.
   */
  async answerWithFallback(key: string): Promise<boolean> {
    const w = this.waiting.get(key);
    if (!w) return false;
    const controller = new AbortController();
    w.prompts.add(controller);
    try {
      if (w.request.kind === 'permission') {
        const outcome = await this.fallback.requestPermission(w.request.value, controller.signal);
        return outcome.outcome === 'selected' && this.answerPermission(key, outcome.optionId);
      }
      const result = await this.fallback.elicit(w.request.value, controller.signal);
      return result.action !== 'cancel' && this.answerElicitation(key, result);
    } finally {
      w.prompts.delete(controller);
    }
  }

  private async track<T extends PermissionOutcome | ElicitationResult>(
    sessionId: string,
    request: Waiting['request'],
    title: string,
    detail: InteractionDetail,
    signal: AbortSignal,
    ask: (inner: InteractionBroker) => Promise<T>,
    cancelled: T,
    label: (answer: T) => string,
    answers?: (answer: T) => ElicitationAnswers | undefined,
  ): Promise<T> {
    // Cached cards keep their keys across restarts, so a key must never be used twice (#315).
    const key = `${request.kind}-${randomUUID()}`;
    // Async questions (#84) do not block the turn: the session stays running while they are open.
    const async = request.kind === 'elicitation' && request.value.async === true;
    this.store.addPending(
      {
        key,
        sessionId,
        kind: request.kind,
        title,
        createdAt: this.now().toISOString(),
        ...(async ? { async } : {}),
      },
      detail,
    );
    let answer: T = cancelled;
    try {
      answer = await new Promise<T>((resolve) => {
        let settled = false;
        const prompts = new Set<AbortController>();
        const settle = (value: T) => {
          if (settled) return;
          settled = true;
          this.waiting.delete(key);
          for (const p of prompts) p.abort();
          resolve(value);
        };
        this.waiting.set(key, {
          sessionId,
          request,
          prompts,
          resolve: (a) => {
            settle(a as T);
          },
        });
        void whenAborted(signal).then(() => {
          settle(cancelled);
        });
        if (this.inner) {
          void ask(this.inner).then(settle, () => {
            settle(cancelled);
          });
        }
      });
      return answer;
    } finally {
      this.waiting.delete(key);
      this.store.removePending(key, label(answer), answers?.(answer));
    }
  }

  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> {
    if (!this.store.get(request.sessionId))
      return (this.inner ?? this.fallback).requestPermission(request, signal);
    return this.track<PermissionOutcome>(
      request.sessionId,
      { kind: 'permission', value: request },
      request.title,
      permissionDetail(request),
      signal,
      (inner) => inner.requestPermission(request, signal),
      { outcome: 'cancelled' },
      (o) => permissionLabel(request, o),
    );
  }

  elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult> {
    const sessionId = request.sessionId;
    if (!sessionId || !this.store.get(sessionId))
      return (this.inner ?? this.fallback).elicit(request, signal);
    return this.track<ElicitationResult>(
      sessionId,
      { kind: 'elicitation', value: request },
      request.message,
      elicitationDetail(request),
      signal,
      (inner) => inner.elicit(request, signal),
      { action: 'cancel' },
      elicitationLabel,
      (r) => (r.action === 'accept' ? elicitationAnswers(r.content ?? {}) : undefined),
    );
  }

  elicitationComplete(elicitationId: string): void {
    this.store.completeElicitation(elicitationId);
    this.inner?.elicitationComplete?.(elicitationId);
    this.fallback.elicitationComplete?.(elicitationId);
  }
}
