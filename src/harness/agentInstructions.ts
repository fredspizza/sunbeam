/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Agent instructions (#55): text Sunbeam appends to every session's system prompt (ACP `systemPrompt`, `append`
 * mode), so agents keep a checklist (plan steps) without each user adding their own rule. Setting
 * `sunbeam.agentInstructions`, overridden per harness by `sunbeam.harnesses[].agentInstructions`; an empty text
 * turns it off. Pure: no VS Code API.
 */

/** Default of `sunbeam.agentInstructions` (keep in sync with `package.json`). */
export const DEFAULT_AGENT_INSTRUCTIONS =
  'IMPORTANT: The user follows your progress through your checklist. Before you start any task that ' +
  'takes 3 or more steps (reading or searching several files counts), your FIRST action must be to ' +
  'create a checklist of the steps with your task/todo tool (if it is deferred, load it first, e.g. ' +
  'with ToolSearch). Keep exactly one item in progress, and mark each item completed as soon as it is ' +
  'done, not in a batch at the end.';

/**
 * The text a session of a harness gets: the harness's own value if it has one (even empty), else the global
 * setting. Undefined when the result is blank (turned off).
 */
export function resolveAgentInstructions(
  harnessValue: string | undefined,
  globalValue: string | undefined,
): string | undefined {
  const text = (harnessValue ?? globalValue ?? '').trim();
  return text || undefined;
}
