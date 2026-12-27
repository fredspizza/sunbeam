/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Tool calls (#81, #118, #231, #233). Shown: each run of consecutive tool calls folds into one line, the tool running
 * now while one runs, else a count; the line expands to the run's cards. Permission requests (#162) belong to the
 * run like tool calls: answered ones fold with it, pending ones keep their card. Hidden: tool calls leave no trace
 * and only pending permission requests show. Pure, so the webview and unit tests share it.
 */

/** One chat item, as far as grouping needs it. */
export interface ToolRow {
  id: string;
  kind: string;
  /** Tool calls: their ACP status. Permission requests (#162): `pending` until answered, then `answered`. */
  status?: string | undefined;
  /** Tool calls and permission requests: their title. */
  title?: string | undefined;
}

export interface ToolGroup {
  /** The run's tool calls and permission requests, in order. */
  ids: string[];
  /** The title of the tool running now (else of a permission request waiting for an answer); absent when none. */
  running?: string | undefined;
  /** `running` names a permission request waiting for the user, not a tool call under way (#162). */
  waiting: boolean;
  /** Whether the run has at least one card that hides behind the line, so toggling changes what is shown. */
  foldable: boolean;
  /** The run's tool calls. */
  total: number;
  /** The run's permission requests (#162). */
  permissions: number;
  failed: number;
}

/** Whether an item of `kind` belongs to a run: tool calls and permission requests (#162). */
function inRun(kind: string): boolean {
  return kind === 'tool' || kind === 'permission';
}

/** Splits the items into runs of consecutive tool calls and permission requests; any other item ends a run. */
export function toolGroups(rows: readonly ToolRow[]): ToolGroup[] {
  const groups: ToolGroup[] = [];
  let run: ToolRow[] = [];
  const close = () => {
    if (run.length) groups.push(group(run));
    run = [];
  };
  for (const row of rows) {
    if (inRun(row.kind)) run.push(row);
    else close();
  }
  close();
  return groups;
}

function group(run: ToolRow[]): ToolGroup {
  const tools = run.filter((r) => r.kind === 'tool');
  const permissions = run.filter((r) => r.kind === 'permission');
  // The newest one in progress; else the newest one about to start (e.g. waiting for permission); else a
  // permission request without its tool call in the run.
  const tool =
    tools.findLast((r) => r.status === 'in_progress') ??
    tools.findLast((r) => r.status === 'pending');
  const asking = permissions.findLast((r) => r.status === 'pending');
  return {
    ids: run.map((r) => r.id),
    running: tool ? tool.title || 'Tool call' : asking ? asking.title || 'Permission' : undefined,
    waiting: !tool && !!asking,
    foldable: run.some((r) => !staysVisible(r)),
    total: tools.length,
    permissions: permissions.length,
    failed: tools.filter((r) => r.status === 'failed').length,
  };
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** "5 tool calls, 2 permissions, 1 failure"; parts that are zero are left out (#162). */
export function groupSummary(g: Pick<ToolGroup, 'total' | 'permissions' | 'failed'>): string {
  const parts: string[] = [];
  if (g.total) parts.push(plural(g.total, 'tool call'));
  if (g.permissions) parts.push(plural(g.permissions, 'permission'));
  if (g.failed) parts.push(plural(g.failed, 'failure'));
  return parts.join(', ');
}

/**
 * A permission request waiting for an answer keeps its card, outside the line (#162): a request the user must answer
 * is never folded or hidden. Failed tool calls fold with the rest (#233).
 */
function staysVisible(row: ToolRow | undefined): boolean {
  return row?.kind === 'permission' && row.status !== 'answered';
}

/** Whether hidden tool calls (#231) hide this item: every tool call, and answered permission requests. */
export function hiddenWithToolCalls(row: ToolRow | undefined): boolean {
  if (row?.kind === 'tool') return true;
  return row?.kind === 'permission' && !staysVisible(row);
}

/**
 * A group's open state (#118): the state stored under its first tool call, else under another of its tool calls
 * (open winning), else undefined (never toggled). The caller stores it under all of the run's tool calls, so it
 * survives the run's first tool call changing: the oldest transcript items are trimmed, or runs merge.
 */
export function groupState(
  ids: readonly string[],
  stateOf: (id: string) => boolean | undefined,
): boolean | undefined {
  const own = stateOf(ids[0] ?? '');
  if (own !== undefined) return own;
  const states = ids.map(stateOf);
  return states.includes(true) ? true : states.includes(false) ? false : undefined;
}

/**
 * The items folded behind their group's line: all but pending permission requests, except in an expanded group
 * (#118), which shows all of its cards. `expanded` is asked by the group's first item id.
 */
export function foldedIds(
  groups: readonly ToolGroup[],
  rows: ReadonlyMap<string, ToolRow>,
  expanded: (firstId: string) => boolean,
): Set<string> {
  const folded = new Set<string>();
  for (const g of groups) {
    if (expanded(g.ids[0] ?? '')) continue;
    for (const id of g.ids) if (!staysVisible(rows.get(id))) folded.add(id);
  }
  return folded;
}

/**
 * A key on a group line (#118), as on a native button: Enter toggles on keydown, Space on keyup, and a held key
 * (auto-repeat) toggles only once. `consume`: the key is the line's (Space must not scroll the list) but does
 * nothing now.
 */
export function groupKeyAction(
  type: string,
  key: string,
  repeat: boolean,
): 'toggle' | 'consume' | 'ignore' {
  if (key !== 'Enter' && key !== ' ') return 'ignore';
  if (key === 'Enter') return type === 'keydown' && !repeat ? 'toggle' : 'consume';
  return type === 'keyup' ? 'toggle' : 'consume';
}
