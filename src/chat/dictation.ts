/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { errorMessage, type Logger } from '../util/logger';
import {
  failureMessage,
  osStarter,
  type DictationFailure,
  type DictationStarter,
} from './osDictation';

/**
 * Voice dictation for the composer and the prompt editor (#89, #128): the mic button starts the operating system's
 * dictation (see `osDictation.ts`), which types into the input the webview has focused. When that fails, a message
 * says how to start it by hand.
 */
export class Dictation {
  /** Test seam: the OS dictation is not available to integration tests. */
  starter: DictationStarter;
  /** Why the last start failed (tests). */
  lastFailure: DictationFailure | undefined;
  /** The start under way: a second mic click while macOS waits for consent joins it (#130 review). */
  private pending: Promise<void> | undefined;

  constructor(private readonly log: Logger) {
    this.starter = osStarter(log);
  }

  /**
   * The mic button: the webview has focused the draft's input; the OS dictation types into it. While a start is under
   * way, another click (chat or prompt editor) waits for it instead of starting a second run, which would find the
   * menu item already turned into Stop Dictation and report `noMenuItem`.
   */
  start(): Promise<void> {
    this.pending ??= this.startOnce().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async startOnce(): Promise<void> {
    this.lastFailure = undefined;
    let failure: DictationFailure | undefined;
    try {
      failure = await this.starter();
    } catch (err) {
      this.log.warn(`Starting dictation failed: ${errorMessage(err)}`);
      failure = 'failed';
    }
    if (!failure) return;
    this.lastFailure = failure;
    const { text, action } = failureMessage(failure);
    // Not awaited: the mic button is done; the message stays until the user closes it.
    void vscode.window
      .showInformationMessage(text, ...(action ? [action.label] : []))
      .then(async (picked) => {
        if (action && picked === action.label)
          await vscode.env.openExternal(vscode.Uri.parse(action.url));
      });
  }
}
