/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Per-turn walkthrough (#73): what a turn did, derived from what the session already records — the turn's tool
 * calls (changed files, commands and their exit status), the plan steps it completed, the subagents it started
 * and the usage at its start and end. Nothing is asked of the agent. Pure: no VS Code API.
 */
import { isRecord, str } from './adapters/common';
import { ModifiedFilesTracker } from './ModifiedFilesTracker';
import {
  type CommandOutcome,
  type ModifiedFile,
  type Plan,
  type TerminalState,
  type ToolCall,
  type TranscriptItem,
  type TurnCommand,
  type TurnStart,
  type TurnSummary,
  type Usage,
} from './types';

const EXECUTE = 'execute';

function stepKey(planId: string, content: string): string {
  return `${planId}\u0000${content}`;
}

/** The completed entries of every checklist (`items`) plan, as keys. */
function completedStepKeys(plans: ReadonlyMap<string, Plan>): string[] {
  const keys: string[] = [];
  for (const plan of plans.values()) {
    if (plan.type !== 'items' || !('entries' in plan)) continue;
    for (const e of plan.entries)
      if (e.status === 'completed') keys.push(stepKey(plan.planId, e.content));
  }
  return keys;
}

/** A snapshot to take when a turn starts. */
export function turnStart(plans: ReadonlyMap<string, Plan>, usage: Usage | undefined): TurnStart {
  return {
    ...(usage ? { usage: copyUsage(usage) } : {}),
    completed: completedStepKeys(plans),
    fsWrites: [],
  };
}

function copyUsage(u: Usage): Usage {
  return { used: u.used, size: u.size, ...(u.cost ? { cost: { ...u.cost } } : {}) };
}

/**
 * The items of the turn that is ending: everything after the previous turn end, or after a divider (cached
 * history, reconnect), whichever is later.
 */
export function currentTurnItems(transcript: readonly TranscriptItem[]): TranscriptItem[] {
  let start = transcript.length;
  while (start > 0) {
    const t = transcript[start - 1];
    if (t?.kind === 'turnEnd' || t?.kind === 'divider') break;
    start--;
  }
  return transcript.slice(start);
}

/** The command an `execute` tool call ran: its terminal's command, `rawInput.command`, else the title. */
export function commandText(tc: ToolCall, terminals: ReadonlyMap<string, TerminalState>): string {
  const terminal = commandTerminal(tc, terminals);
  if (terminal?.command) return terminal.command;
  if (isRecord(tc.rawInput)) {
    const cmd = tc.rawInput['command'];
    if (typeof cmd === 'string' && cmd.trim()) return cmd;
    if (Array.isArray(cmd) && cmd.every((c) => typeof c === 'string') && cmd.length)
      return cmd.join(' ');
  }
  return tc.title ?? tc.name ?? 'command';
}

function commandTerminal(
  tc: ToolCall,
  terminals: ReadonlyMap<string, TerminalState>,
): TerminalState | undefined {
  let last: TerminalState | undefined;
  for (const item of tc.content) {
    if (!isRecord(item) || item['type'] !== 'terminal') continue;
    const id = str(item['terminalId']);
    const t = id === undefined ? undefined : terminals.get(id);
    if (t) last = t;
  }
  return last;
}

/** Exit status from the terminal, else the tool call's status. */
export function commandOutcome(
  tc: ToolCall,
  terminals: ReadonlyMap<string, TerminalState>,
): Pick<TurnCommand, 'outcome' | 'exitCode' | 'signal'> {
  const exit = commandTerminal(tc, terminals)?.exitStatus;
  if (exit) {
    const failed = !!exit.signal || (typeof exit.exitCode === 'number' && exit.exitCode !== 0);
    const known = typeof exit.exitCode === 'number' || !!exit.signal;
    return {
      outcome: failed ? 'failed' : known ? 'ok' : outcomeOfStatus(tc.status),
      ...(exit.exitCode !== undefined ? { exitCode: exit.exitCode } : {}),
      ...(exit.signal ? { signal: exit.signal } : {}),
    };
  }
  return { outcome: outcomeOfStatus(tc.status) };
}

function outcomeOfStatus(status: string | undefined): CommandOutcome {
  if (status === 'completed') return 'ok';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'unknown';
}

export interface TurnSummaryInput {
  /** The node's transcript before the turn-end item is added. */
  transcript: readonly TranscriptItem[];
  toolCalls: ReadonlyMap<string, ToolCall>;
  terminals: ReadonlyMap<string, TerminalState>;
  plans: ReadonlyMap<string, Plan>;
  /** Undefined when the start of the turn was not seen: no completed steps, unknown usage before. */
  start: TurnStart | undefined;
  usage: Usage | undefined;
  /** Resolves relative paths. */
  cwd: string | undefined;
}

export function buildTurnSummary(input: TurnSummaryInput): TurnSummary {
  const items = currentTurnItems(input.transcript);
  const files = new Map<string, ModifiedFile>();
  const tracker = new ModifiedFilesTracker(files, () => input.cwd);
  const commands: TurnCommand[] = [];
  const subagents: string[] = [];
  const seenCalls = new Set<string>();
  for (const t of items) {
    if (t.kind === 'subagent') {
      if (!subagents.includes(t.childId)) subagents.push(t.childId);
      continue;
    }
    if (t.kind !== 'toolCall' || seenCalls.has(t.toolCallId)) continue;
    seenCalls.add(t.toolCallId);
    const tc = input.toolCalls.get(t.toolCallId);
    if (!tc) continue;
    tracker.onToolCall(tc);
    if (tc.shellChanges) tracker.onShellChanges(tc.toolCallId, tc.shellChanges.files);
    if (tc.kind === EXECUTE)
      commands.push({
        toolCallId: tc.toolCallId,
        command: commandText(tc, input.terminals),
        ...commandOutcome(tc, input.terminals),
      });
  }
  input.start?.fsWrites.forEach((p, i) => tracker.onFsWrite(p, i));
  const completedBefore = new Set(input.start?.completed ?? []);
  const completedSteps = input.start
    ? completedStepKeys(input.plans)
        .filter((k) => !completedBefore.has(k))
        .map((k) => k.slice(k.indexOf('\u0000') + 1))
    : [];
  return {
    files: [...files.values()].map((f) => ({ path: f.path, ...(f.kind ? { kind: f.kind } : {}) })),
    commands,
    completedSteps,
    subagents,
    ...(input.start?.usage ? { usageBefore: input.start.usage } : {}),
    ...(input.usage ? { usageAfter: copyUsage(input.usage) } : {}),
  };
}

/**
 * A turn did work when it changed files, ran commands or completed plan steps (user decision on #73); chat-only
 * turns get no walkthrough. Subagents alone do not count: their own turns get their own walkthroughs.
 */
export function turnDidWork(s: TurnSummary): boolean {
  return s.files.length > 0 || s.commands.length > 0 || s.completedSteps.length > 0;
}
