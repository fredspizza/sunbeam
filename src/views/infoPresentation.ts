/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure presentation logic for the Session Info Panel (overview §6.2, phase 4): plan rows, modified-file
 * rows and the drill-in breadcrumb. No VS Code API, so it is unit-tested in plain Node.
 */
import path from 'node:path';
import { isProposedPlanId, proposedPlan } from '../model/plans';
import {
  commandStatus,
  contextDifference,
  costDifference,
  shortCommand,
  walkthroughHeadline,
} from '../chat/chatPresentation';
import { type SessionStore } from '../model/SessionStore';
import { lastTurnEnd } from '../model/transcriptSearch';
import { recordStartMcpServers } from '../model/config';
import {
  type CommandOutcome,
  type McpSetupSource,
  type ModifiedFile,
  type Plan,
  type PlanEntry,
  type SessionLive,
  type SessionNode,
} from '../model/types';
import { truncate } from './sessionPresentation';

/** Plan entry icon (§6.4): pending → circle-large-outline, in_progress → spinner, completed → green check. */
export function planEntryIcon(status: string | undefined): { icon: string; color?: string } {
  if (status === 'in_progress') return { icon: 'loading~spin', color: 'charts.blue' };
  if (status === 'completed') return { icon: 'pass-filled', color: 'charts.green' };
  return { icon: 'circle-large-outline' };
}

export function planEntryDescription(entry: PlanEntry): string {
  return entry.priority ?? '';
}

function isEmptyPlan(plan: Plan): boolean {
  if (plan.type === 'items' && 'entries' in plan) return plan.entries.length === 0;
  if (plan.type === 'markdown' && 'content' in plan) return plan.content.trim() === '';
  return false;
}

/**
 * Plans to show: a proposed plan awaiting approval first (#31), then the current plan document, then the current
 * checklist with the step statuses (#49), each unless it is empty or removed (#43: the plan of its kind the agent
 * sent or changed last in this conversation).
 */
export function visiblePlans(node: SessionNode): Plan[] {
  const current = (id: string | undefined) => (id === undefined ? undefined : node.plans.get(id));
  return [proposedPlan(node), current(node.currentPlanId), shownChecklist(node)].filter(
    (p): p is Plan => p !== undefined && !isEmptyPlan(p),
  );
}

/** The current checklist as shown: its entries from `checklistStart` on, hiding finished earlier ones (#58). */
function shownChecklist(node: SessionNode): Plan | undefined {
  const plan =
    node.currentChecklistId === undefined ? undefined : node.plans.get(node.currentChecklistId);
  const start = node.checklistStart ?? 0;
  if (!plan || !start || plan.type !== 'items' || !('entries' in plan)) return plan;
  return { ...plan, entries: plan.entries.slice(start) };
}

/** A plan as Session Info shows it (a shown checklist starts at `checklistStart`), else as the agent sent it. */
export function shownPlan(node: SessionNode, planId: string): Plan | undefined {
  return visiblePlans(node).find((p) => p.planId === planId) ?? node.plans.get(planId);
}

/** Progress of a checklist from its ACP entries, e.g. "2/5 done"; empty for other plans. */
export function planProgress(plan: Plan): string {
  if (plan.type !== 'items' || !('entries' in plan) || !plan.entries.length) return '';
  const done = plan.entries.filter((e) => e.status === 'completed').length;
  return `${done}/${plan.entries.length} done`;
}

/** Label of a markdown plan's document row. */
export function planDocLabel(plan: Plan | undefined): string {
  return plan && isProposedPlanId(plan.planId) ? 'Proposed plan' : 'Plan document';
}

/** Label of a plan when several are shown: "Checklist" / first markdown line, else its id. */
export function planLabel(plan: Plan): string {
  if (plan.planId === '__legacy') return 'Plan';
  if (isProposedPlanId(plan.planId)) return 'Proposed plan';
  if (plan.type === 'items') return 'Checklist';
  if (plan.type === 'markdown' && 'content' in plan) {
    const line = plan.content.split('\n').find((l) => l.trim() !== '');
    if (line) return truncate(line.replace(/^#+\s*/, ''), 48);
  }
  return plan.planId;
}

/** Whether to show the "No plan" placeholder: only after the agent has sent a plan at some point. */
export function showNoPlan(node: SessionNode): boolean {
  return visiblePlans(node).length === 0 && node.hasHadPlan === true;
}

export interface FileRow {
  path: string;
  label: string;
  description: string;
  tooltip: string;
}

/**
 * Modified files relative to `cwd` (absolute when outside), sorted by label. The description is the edit count;
 * the status letter comes from Source Control (#41), so the agent's own change kind is only in the tooltip.
 */
export function fileRows(node: SessionNode, cwd: string | undefined): FileRow[] {
  const rows = [...node.modifiedFiles.values()].map((f: ModifiedFile) => {
    const rel = cwd ? path.relative(cwd, f.path) : '';
    const inside =
      cwd !== undefined && rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    const edits = `${f.editCount} edit${f.editCount === 1 ? '' : 's'}`;
    return {
      path: f.path,
      label: inside ? rel : f.path,
      description: edits,
      tooltip: [
        f.path,
        f.kind ? `Agent change: ${f.kind}` : undefined,
        `Evidence: ${f.sources.join(', ')}`,
      ]
        .filter((l): l is string => l !== undefined)
        .join('\n'),
    };
  });
  return rows.sort((a, b) => a.label.localeCompare(b.label));
}

/** View description while drilled in: `Parent › Child` (titles truncated). */
export function breadcrumb(
  store: SessionStore,
  path: readonly string[],
  title: (id: string) => string,
): string {
  return path.map((id) => truncate(store.get(id) ? title(id) : id, 24)).join(' › ');
}

/** A directory row in the Environment section (#203): the working directory or an additional directory. */
export interface DirectoryRow {
  label: string;
  description: string;
  tooltip: string;
  icon: 'folder' | 'warning';
}

/**
 * The Working Directory and additional-directory rows (#203): the path as the label; a missing folder shows a
 * warning icon and "not found" (it replaces the old warning row above the sections).
 */
export function directoryRow(
  dir: string,
  role: 'cwd' | 'additional',
  exists: boolean,
): DirectoryRow {
  const name = role === 'cwd' ? 'Working Directory' : 'Additional Directory';
  const kind = role === 'cwd' ? '' : 'additional';
  return {
    label: dir,
    description: exists ? kind : kind ? `${kind} · not found` : 'not found',
    tooltip: exists ? `${name}: ${dir}` : `${name} not found: ${dir}`,
    icon: exists ? 'folder' : 'warning',
  };
}

const MCP_SOURCE_LABEL: Record<McpSetupSource, string> = {
  'mcp.json': '.mcp.json',
  settings: 'settings',
  managed: 'managed',
  harness: 'harness',
  builtin: 'built-in',
};

/** #159: one row of Session Info's MCP Servers section. */
export interface McpInfoRow {
  key: string;
  label: string;
  description: string;
  tooltip: string;
  icon: 'server' | 'warning' | 'info';
}

/**
 * #159: the MCP servers of a session (its root for a subagent): those its last setup sent, then those left out with
 * the reason. Before the first setup in this window, its selection (Default or the Custom names) instead.
 */
export function mcpInfoRows(root: SessionLive): McpInfoRow[] {
  const setup = root.mcpSetup;
  if (!setup) {
    const selection = recordStartMcpServers(root.record);
    return [
      {
        key: 'selection',
        label: selection === 'default' ? 'Default set' : 'Custom list',
        description:
          selection === 'default'
            ? 'listed once the session connects'
            : selection.length
              ? selection.join(', ')
              : 'no servers',
        tooltip:
          'The servers sent are listed once the session connects in this window; .mcp.json and harness servers ' +
          'are added then too.',
        icon: 'info',
      },
    ];
  }
  return [
    ...setup.sent.map((s): McpInfoRow => ({
      key: `sent/${s.name}`,
      label: s.name,
      description: `${s.transport} · ${MCP_SOURCE_LABEL[s.source]}`,
      tooltip: `Sent to the agent at the last start or reconnect (${MCP_SOURCE_LABEL[s.source]}).`,
      icon: 'server',
    })),
    ...setup.skipped.map((s): McpInfoRow => ({
      key: `skipped/${s.name}`,
      label: s.name,
      description: 'not sent',
      tooltip: `Not sent: ${s.reason}.`,
      icon: 'warning',
    })),
  ];
}

const COMMAND_MARK: Record<CommandOutcome, string> = {
  ok: '✓',
  failed: '✗',
  cancelled: '•',
  unknown: '•',
};

/** Rows per list in the "Last turn" tooltip; the rest are counted. */
const LAST_TURN_TOOLTIP_ROWS = 10;

export interface LastTurnRow {
  label: string;
  /** The walkthrough headline and the cost the turn added (`—` when unknown). */
  description: string;
  tooltip: string;
}

function tooltipList(title: string, lines: string[]): string[] {
  if (!lines.length) return [];
  const more = lines.length - LAST_TURN_TOOLTIP_ROWS;
  return [
    '',
    `${title}:`,
    ...lines.slice(0, LAST_TURN_TOOLTIP_ROWS).map((l) => `  ${l}`),
    ...(more > 0 ? [`  … and ${more} more`] : []),
  ];
}

/**
 * The Environment section's "Last turn" row (#114): the walkthrough (#73) of the node's latest finished turn,
 * undefined when that turn did no work (or there is none since the last `/clear`).
 */
export function lastTurnRow(
  node: SessionNode,
  cwd: string | undefined,
  locale?: string,
): LastTurnRow | undefined {
  const s = lastTurnEnd(node.transcript)?.summary;
  if (!s) return undefined;
  const headline = walkthroughHeadline(s);
  const cost = costDifference(s.usageBefore, s.usageAfter, locale);
  const context = contextDifference(s.usageBefore, s.usageAfter);
  const rel = (p: string) => {
    const r = cwd ? path.relative(cwd, p) : p;
    return r === '' || r.startsWith('..') || path.isAbsolute(r) ? p : r;
  };
  return {
    label: 'Last turn',
    description: `${headline} · ${cost}`,
    tooltip: [
      `Last turn: ${headline}`,
      `Cost: ${cost}`,
      ...(context ? [`Context: ${context}`] : []),
      ...tooltipList(
        'Files changed',
        s.files.map((f) => rel(f.path)),
      ),
      ...tooltipList(
        'Commands',
        s.commands.map(
          (c) => `${COMMAND_MARK[c.outcome]} ${shortCommand(c.command)} (${commandStatus(c)})`,
        ),
      ),
      ...tooltipList('Steps done', s.completedSteps),
      '',
      'Click to show the walkthrough in the chat.',
    ].join('\n'),
  };
}
