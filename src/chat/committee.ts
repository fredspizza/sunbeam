/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The Review Branch Committee in VS Code (#248): the available review presets, whether a session can run the
 * committee now (and why not), and the cap allowance its turn carries.
 */
import * as vscode from 'vscode';
import { type PresetDesignations } from '../harness/presetDesignations';
import { type CapAllowances } from '../mcp/delegation/capAllowances';
import { type SessionStore } from '../model/SessionStore';
import { delegateOf, temporaryOf, type TurnScope } from '../model/types';
import {
  type CommitteeBlock,
  committeeBlocked,
  type CommitteeHarness,
  committeeReviewers,
  formatReviewPresets,
  type Reviewer,
} from '../prompts/committee';

export interface CommitteeDeps {
  store: SessionStore;
  /** The enabled harnesses with their presets. */
  harnesses(): CommitteeHarness[];
  designations(): PresetDesignations;
  allowances: CapAllowances;
  /** Workspace trust; default `vscode.workspace.isTrusted`. */
  trusted?(): boolean;
  /** `sunbeam.mcp.delegation`; default the setting. */
  delegationSetting?(): boolean;
}

export class Committee {
  /** The reviewers until the review presets or the harnesses change (#248 review: read on every chat render). */
  private cached: Reviewer[] | undefined;

  constructor(private readonly deps: CommitteeDeps) {}

  /** The available review presets, in the order set. */
  reviewers(): Reviewer[] {
    this.cached ??= committeeReviewers(this.deps.designations(), this.deps.harnesses());
    return this.cached;
  }

  /** Forgets the cached reviewers: `sunbeam.reviewPresets` or the harnesses changed. */
  invalidate(): void {
    this.cached = undefined;
  }

  /** Why `sessionId` cannot run the committee now; undefined when it can. */
  blocked(sessionId: string): CommitteeBlock | undefined {
    const session = this.deps.store.getSession(sessionId);
    if (!session) return { reason: 'Select a session first.' };
    const trusted = this.deps.trusted?.() ?? vscode.workspace.isTrusted;
    const delegationSetting =
      this.deps.delegationSetting?.() ??
      vscode.workspace.getConfiguration('sunbeam').get<boolean>('mcp.delegation', true);
    return committeeBlocked(
      {
        trusted,
        delegationSetting,
        connected: session.connected,
        delegateOrTemporary:
          delegateOf(session.record) !== undefined || temporaryOf(session.record) !== undefined,
        sunbeamMcp: session.connected ? (session.capabilities?.sunbeamMcp ?? false) : undefined,
      },
      this.reviewers(),
    );
  }

  /** Shows why the committee cannot run, with Manage Presets when that would fix it. */
  explain(block: CommitteeBlock, what = 'Review Branch Committee'): void {
    const action = block.managePresets ? 'Manage Presets' : undefined;
    void vscode.window
      .showInformationMessage(`${what}: ${block.reason}`, ...(action ? [action] : []))
      .then((choice) => {
        if (action !== undefined && choice === action)
          void vscode.commands.executeCommand('sunbeam.managePresets');
      });
  }

  /** The cap allowance (#248) the committee prompt's turn carries: one delegate per available review preset. */
  turn(): TurnScope {
    return this.deps.allowances.scope(this.reviewers());
  }

  /**
   * The cap allowance for a prompt the user sends in `sessionId` (#248 review): when its text lists the review presets
   * as `{{reviewPresets}}` does now — however it got there (`//` with Enter or Tab, the slash-command fallback) — and
   * the session can run the committee. The allowance only ever covers the review presets.
   */
  turnFor(sessionId: string, text: string): TurnScope | undefined {
    const reviewers = this.reviewers();
    if (!reviewers.length || !text.includes(formatReviewPresets(reviewers))) return undefined;
    return this.blocked(sessionId) ? undefined : this.turn();
  }
}
