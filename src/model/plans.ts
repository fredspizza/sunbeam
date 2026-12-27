/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Plans the UI shows that the agent has not published as plans (#31). Pure: derived from the store's
 * node, so the views keep reading only from `SessionStore`.
 */
import { type Plan, type PlanEntry, type SessionNode, type ToolCall } from './types';

/** Plan id prefix of a proposed plan; the rest is the tool call id. */
const PROPOSED_PLAN_PREFIX = 'proposed:';

/** A markdown plan (the shape of a proposed plan). */
export type MarkdownPlan = Extract<Plan, { type: 'markdown' }>;

const FINISHED = new Set(['completed', 'failed', 'cancelled']);

export function isProposedPlanId(planId: string): boolean {
  return planId.startsWith(PROPOSED_PLAN_PREFIX);
}

/** The plan text of a plan-mode exit (`switch_mode` with a `plan` input), if the tool call is one. */
function planText(tc: ToolCall): string | undefined {
  if (tc.kind !== 'switch_mode') return undefined;
  const input = tc.rawInput;
  if (typeof input !== 'object' || input === null) return undefined;
  const plan = (input as Record<string, unknown>)['plan'];
  return typeof plan === 'string' && plan.trim() !== '' ? plan.trim() : undefined;
}

/**
 * The draft plan that waits for the user's approval. Claude Agent ACP sends a plan-mode plan only in
 * its ExitPlanMode tool call ("Approve Plan", kind `switch_mode`, the text in `rawInput.plan`) until it
 * is approved; then it publishes it as a plan of its own. The tool call is open only while it waits:
 * approval completes it, rejection fails it. A turn that ended leaves nothing to approve.
 */
export function proposedPlan(node: SessionNode): MarkdownPlan | undefined {
  if (node.state !== 'running' && node.state !== 'requires_action') return undefined;
  let found: MarkdownPlan | undefined;
  for (const tc of node.toolCalls.values()) {
    if (tc.status && FINISHED.has(tc.status)) continue;
    const content = planText(tc);
    // The latest open one wins (tool calls are kept in arrival order).
    if (content)
      found = { planId: PROPOSED_PLAN_PREFIX + tc.toolCallId, type: 'markdown', content };
  }
  return found;
}

/** A plan of the node by id: one the agent sent, or the proposed plan. */
export function findPlan(node: SessionNode | undefined, planId: string): Plan | undefined {
  if (!node) return undefined;
  const plan = node.plans.get(planId);
  if (plan || !isProposedPlanId(planId)) return plan;
  const proposed = proposedPlan(node);
  return proposed?.planId === planId ? proposed : undefined;
}

/**
 * Where the checklist Session Info shows starts after an update (#58). The agent may keep finished entries in the
 * same plan and append the next checklist's: entries added once every shown entry is completed (also in the same
 * update) start a new checklist. While the earlier entries are unchanged (same text, same order) the start is kept; any other change
 * (a replaced or reordered list) shows the whole list again.
 */
export function nextChecklistStart(
  previous: PlanEntry[] | undefined,
  next: PlanEntry[],
  start: number,
): number {
  if (!previous) return 0;
  const kept =
    previous.length <= next.length && previous.every((e, i) => next[i]?.content === e.content);
  if (!kept) return 0;
  // The earlier shown entries as they are now: one completed in this very update counts too.
  const shown = next.slice(start, previous.length);
  if (
    next.length > previous.length &&
    shown.length > 0 &&
    shown.every((e) => e.status === 'completed')
  )
    return previous.length;
  return Math.min(start, next.length);
}
