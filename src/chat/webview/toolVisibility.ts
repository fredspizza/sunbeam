/**
 * Hidden tool calls (#81, #231): like hidden walkthroughs and plans, tool calls leave no trace. Permission requests
 * (#162) waiting for an answer keep their card: a request the user must answer is never hidden. Pure, so the
 * webview and unit tests share it.
 */

/** One chat item, as far as hiding tool calls needs it. */
export interface ToolRow {
  id: string;
  kind: string;
  /** Tool calls: their ACP status. Permission requests (#162): `pending` until answered, then `answered`. */
  status?: string | undefined;
}

/** Whether the tool calls toggle, when off, hides this item: every tool call, and answered permission requests. */
export function hiddenWithToolCalls(row: ToolRow | undefined): boolean {
  if (row?.kind === 'tool') return true;
  if (row?.kind === 'permission') return row.status === 'answered';
  return false;
}
