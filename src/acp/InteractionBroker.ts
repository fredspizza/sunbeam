/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from './types';

/**
 * Answers agent → user interactions. Phase 1 uses QuickPicks/InputBoxes (`QuickPickInteractionBroker`);
 * phase 6 replaces it with chat cards. Implementations must resolve (never reject) when `signal` aborts:
 * permission → `cancelled`, elicitation → `cancel`. Permissions are never auto-approved.
 */
export interface InteractionBroker {
  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome>;
  elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult>;
  /** Notification that a URL-mode elicitation finished on the agent side. */
  elicitationComplete?(elicitationId: string): void;
}

/** Resolves when `signal` aborts (or immediately if already aborted). */
export function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
  });
}
