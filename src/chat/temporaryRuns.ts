/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Starts Prompt Library prompts on temporary sessions from the UI (#134): Run With… (harness + start preset), a
 * review whose findings come back to the original chat, and a transform of the prompt editor's text.
 */
import * as vscode from 'vscode';
import { type PresetDesignations, reviewTargets } from '../harness/presetDesignations';
import { type SessionStore } from '../model/SessionStore';
import { type TemporaryRunResult, type TemporarySessions } from '../model/TemporarySessions';
import { type LibraryPrompt } from '../prompts/types';
import { type Prompter } from '../views/Prompter';
import {
  type RunTarget,
  type RunTargetHarness,
  runTargetItems,
  runTargetOf,
} from '../views/temporaryPresentation';
import { findingCount, nodeTitle } from './chatPresentation';
import { type PromptRunner, type PromptUseContext } from './promptRunner';

export interface TemporaryRunsDeps {
  store: SessionStore;
  temps: TemporarySessions;
  runner: PromptRunner;
  prompter(): Prompter;
  /** The configured harnesses with their start presets. */
  harnesses(): RunTargetHarness[];
  /** #237: the preset designations (the review presets). */
  designations?(): PresetDesignations;
  openChat(sessionId: string): void;
}

const EMPTY_DESIGNATIONS: PresetDesignations = { harnessDefaults: {}, review: [] };

export class TemporaryRuns {
  constructor(private readonly deps: TemporaryRunsDeps) {}

  /**
   * Run With…: a QuickPick of harness + start preset pairs. `review` (#237): the review presets come first, and a
   * single one is used without asking.
   */
  async pickTarget(
    sessionId: string,
    what: string,
    options: { review?: boolean } = {},
  ): Promise<RunTarget | undefined> {
    const harnesses = this.deps.harnesses();
    const current = this.deps.store.getSession(sessionId)?.record.harnessId;
    const preferred = options.review
      ? reviewTargets(
          this.deps.designations?.() ?? EMPTY_DESIGNATIONS,
          harnesses.map((h) => ({ id: h.id, presets: h.presets })),
        )
      : [];
    const only = preferred.length === 1 ? preferred[0] : undefined;
    if (only) return runTargetOf(harnesses, runTargetItems(harnesses, current, [only])[0]?.value);
    const picked = await this.deps.prompter().pick(runTargetItems(harnesses, current, preferred), {
      title: `Run With… — ${what}`,
      placeholder: 'Run it on a temporary session of which harness and start preset?',
    });
    return picked ? runTargetOf(harnesses, picked.value) : undefined;
  }

  /** The session's own harness with its defaults (Improve's default target). */
  defaultTarget(sessionId: string): RunTarget | undefined {
    const harnessId = this.deps.store.getSession(sessionId)?.record.harnessId;
    const harness = this.deps.harnesses().find((h) => h.id === harnessId);
    return harness && { harnessId: harness.id, harnessName: harness.name };
  }

  /**
   * Runs a review prompt for `sessionId` on a temporary session of `target`: the body for the target harness, the
   * variables from the original session. Shows the original chat, where the card follows the run. Returns when
   * the run ended (undefined when the prompt's text could not be had).
   */
  async review(
    sessionId: string,
    prompt: LibraryPrompt,
    target: RunTarget,
    ctx: PromptUseContext = {},
  ): Promise<TemporaryRunResult | undefined> {
    const text = await this.deps.runner.resolve(sessionId, prompt, {
      ...ctx,
      harnessId: target.harnessId,
      temporary: true,
    });
    if (text === undefined) return undefined;
    const { done } = this.deps.temps.start({
      originId: sessionId,
      ...target,
      promptName: prompt.name,
      purpose: 'review',
      text,
    });
    this.deps.openChat(sessionId);
    const result = await done;
    if (result.state === 'done') {
      const n = findingCount(result.reply ?? '');
      this.deps.temps.setOutcome(
        result,
        n ? `${n} finding${n === 1 ? '' : 's'}` : 'No findings recognized',
      );
    }
    return result;
  }

  /**
   * Runs a transform prompt (`{{input}}` = `input`) for `sessionId` on a temporary session. Resolves when the run
   * ended; `result` holds the new text when it worked. Undefined when the prompt's text could not be had.
   */
  async transform(
    sessionId: string,
    prompt: LibraryPrompt,
    input: string,
    target: RunTarget,
    onStarted?: (runId: string) => void,
  ): Promise<TemporaryRunResult | undefined> {
    const text = await this.deps.runner.resolve(sessionId, prompt, {
      input,
      harnessId: target.harnessId,
      temporary: true,
    });
    if (text === undefined) return undefined;
    const { runId, done } = this.deps.temps.start({
      originId: sessionId,
      ...target,
      promptName: prompt.name,
      purpose: 'transform',
      text,
    });
    onStarted?.(runId);
    const result = await done;
    if (result.state === 'failed' && result.error)
      void vscode.window
        .showWarningMessage(
          `"${prompt.name}" for "${nodeTitle(this.deps.store, sessionId)}" failed: ${result.error}`,
          'Open Chat',
        )
        .then((choice) => {
          if (choice) this.deps.openChat(sessionId);
        });
    return result;
  }

  /** Records what became of a transform's result ("Prompt replaced"). */
  setOutcome(result: TemporaryRunResult, text: string): void {
    this.deps.temps.setOutcome(result, text);
  }

  cancel(runId: string): Promise<void> {
    return this.deps.temps.cancel(runId);
  }
}
