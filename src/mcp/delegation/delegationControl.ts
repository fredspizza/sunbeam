/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `delegation` tool group of the built-in Sunbeam MCP server (#29): what the tools need from Sunbeam (the
 * harnesses, the caller's delegates and their turns), as a port without VS Code API so the tool rules can be unit
 * tested. `VscodeDelegation` implements it on `DelegateSessions`.
 */
import { type DelegateTurnResult } from '../../model/DelegateSessions';
import { type DelegateTurnState } from '../../model/types';
import { type LaunchTracker } from './launches';

/** A harness a session can delegate to. */
export interface AgentChoice {
  id: string;
  name: string;
  presets: { id: string; label: string }[];
  /**
   * The harness's agent cannot resume or load a session, so its delegates stay alive between turns; undefined
   * until a session of it has connected in this window.
   */
  keepsDelegateAlive: boolean | undefined;
}

/** One of the caller's delegates. */
export interface DelegateSummary {
  id: string;
  title: string;
  harnessId: string;
  harness: string;
  cwd: string;
  /** The last turn's state (persisted: `interrupted` after a window reload), undefined before the first. */
  turnState: DelegateTurnState | undefined;
  /** The agent process runs (between turns only with the `caller` lifetime or a harness that cannot resume). */
  connected: boolean;
  /** A turn runs in this window (also while the delegate reconnects for it). */
  turnRunning: boolean;
  /** A worktree created for the delegate (`worktree: true`). */
  worktree?: { path: string; branch: string } | undefined;
}

export interface DelegateRequest {
  harnessId: string;
  presetId?: string | undefined;
  prompt: string;
  title?: string | undefined;
  /** Runs in a new worktree and branch off the caller's branch instead of the caller's folder. */
  worktree: boolean;
}

export interface DelegationPort {
  agents(): AgentChoice[];
  /** Whether `id` is a delegate (a delegate cannot delegate further: depth 1). */
  isDelegate(id: string): boolean;
  /** The caller's delegates, oldest first. */
  delegates(callerId: string): DelegateSummary[];
  /** Turns running for the caller's delegates. */
  runningFor(callerId: string): number;
  /** The id a delegate has now (a delegate started fresh on reconnect gets a new one). */
  currentId(delegateId: string): string;
  /** `sunbeam.delegation.maxRunning` (0: no limit). */
  maxRunning(): number;
  /**
   * #248: whether the caller's running turn has a cap allowance (the Review Branch Committee) that covers a delegate
   * of `harnessId`/`presetId`: such a delegate is not held to `maxRunning`.
   */
  capExempt(callerId: string, harnessId: string, presetId: string | undefined): boolean;
  /**
   * Starts a delegate and its first turn; rejects when it cannot start or the caller is at `maxRunning` (checked
   * and reserved before anything is awaited, so parallel calls cannot exceed it). A delegate covered by a cap
   * allowance uses it up instead.
   */
  start(
    callerId: string,
    request: DelegateRequest,
  ): Promise<{ delegateId: string; done: Promise<DelegateTurnResult> }>;
  /** A follow-up turn; rejects when the delegate is unknown or a turn runs. */
  continue(delegateId: string, prompt: string): Promise<DelegateTurnResult>;
  /** The running turn's result, if one runs. */
  running(delegateId: string): Promise<DelegateTurnResult> | undefined;
  /** The last finished turn in this window. */
  lastResult(delegateId: string): DelegateTurnResult | undefined;
  /** Cancels a running turn and stops the delegate's process; the delegate (and its chat) stays. */
  end(delegateId: string): Promise<void>;
}

/** The port bound to one session. */
export interface DelegationBinding {
  port: DelegationPort;
  /** The calling top-level session, or undefined while it is being created. */
  caller: () => string | undefined;
  /**
   * How long `delegate`, `continue` and `get_delegate_result` may take in all, launch included
   * (`sunbeam.delegation.waitSeconds`).
   */
  waitMs: () => number;
  /** This session's delegate launches still in progress. */
  launches: LaunchTracker;
}
