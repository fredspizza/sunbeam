/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { errorMessage } from '../util/logger';
import { ErrorThrottle } from './attentionModel';

const SHOW_LOG = 'Show Protocol Log';

export interface ErrorNotifierDeps {
  log: vscode.LogOutputChannel;
  /** Display title of a session or subagent. */
  title(sessionId: string): string;
  showProtocolLog(sessionId: string): void;
  now?: (() => number) | undefined;
  /** Tests: record toasts instead of showing them. */
  show?: ((message: string) => void) | undefined;
}

/**
 * Protocol errors and agent crashes as toasts: once per session per minute, with a button to the session's
 * protocol log, which has the full details (phase 8). Everything is also written to the extension log.
 */
export class ErrorNotifier {
  private readonly throttle: ErrorThrottle;

  constructor(private readonly deps: ErrorNotifierDeps) {
    this.throttle = new ErrorThrottle(deps.now ?? (() => Date.now()));
  }

  /** Tests: capture toasts. */
  setShow(show: ((message: string) => void) | undefined): void {
    this.deps.show = show;
  }

  report(sessionId: string | undefined, err: unknown, what?: string): void {
    const title = sessionId ? this.deps.title(sessionId) : undefined;
    const message = `${title ? `${title}: ` : ''}${what ? `${what} failed: ` : ''}${errorMessage(err)}`;
    this.deps.log.error(message);
    if (!this.throttle.allow(sessionId ?? '')) return;
    if (this.deps.show) {
      this.deps.show(message);
      return;
    }
    void vscode.window
      .showErrorMessage(message, ...(sessionId ? [SHOW_LOG] : []))
      .then((choice) => {
        if (choice === SHOW_LOG && sessionId) this.deps.showProtocolLog(sessionId);
      });
  }
}
