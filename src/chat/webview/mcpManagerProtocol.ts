/**
 * Messages between the Manage MCP Servers panel (#159 PR B) and the extension host (types only, shared by both
 * sides). The panel only shows the host's state and sends edits; the host validates them and writes the user or
 * workspace `sunbeam.mcpServers` setting or the managed servers in `globalState`.
 */

export type McpScopeView = 'user' | 'workspace' | 'managed';
type McpTransportView = 'stdio' | 'http' | 'sse';

/** The edit form's fields (the same shape as `McpServerForm` in `src/mcp/mcpServerCatalog.ts`). */
export interface McpFormView {
  name: string;
  transport: McpTransportView;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
  url: string;
  headers: { name: string; value: string }[];
  inDefault: boolean;
}

/** One user, workspace or managed server. */
export interface McpServerRow {
  scope: McpScopeView;
  /** The key exactly as stored (it may have spaces around `name`): edits, toggles and removals name it. */
  key: string;
  name: string;
  /** Stands for the stored entry: a save from a form opened on an older version is refused. */
  revision: string;
  /** Undefined for an invalid or removing entry. */
  transport?: McpTransportView | undefined;
  /** Command line or URL, with env and header names (values never shown). */
  summary: string;
  inDefault: boolean;
  /** A workspace `null` entry: it removes the user server of that name here. */
  removes?: boolean | undefined;
  /** Sessions get the entry of this scope instead (same name). */
  replacedBy?: McpScopeView | undefined;
  /** Why the entry is ignored. */
  problems: string[];
  /** Harnesses whose agent does not accept this transport. */
  unsupportedBy: string[];
  form: McpFormView;
}

/** A read-only server (`.mcp.json` or a harness entry). */
export interface McpReadOnlyRow {
  name: string;
  transport?: McpTransportView | undefined;
  summary: string;
  removes?: boolean | undefined;
}

/** One workspace folder's `.mcp.json`. */
export interface McpJsonView {
  file: string;
  /** The user's decision on this content (`undecided`: never asked, or the content changed). */
  approval: 'approved' | 'declined' | 'undecided';
  error?: string | undefined;
  servers: McpReadOnlyRow[];
}

/** A harness's own `mcpServers` entries. */
interface McpHarnessView {
  harnessId: string;
  harnessName: string;
  servers: McpReadOnlyRow[];
}

export interface McpManagerState {
  servers: McpServerRow[];
  mcpJson: McpJsonView[];
  harnesses: McpHarnessView[];
  /** Workspace servers can be added (a trusted workspace with a folder open). */
  canWriteWorkspace: boolean;
  /** Problems with a whole setting (e.g. the workspace value is not an object). */
  settingProblems: string[];
}

export type McpManagerHostMessage =
  | { type: 'state'; state: McpManagerState; testMode: boolean }
  /** A save or another action failed; `key` names the form that shows it. */
  | { type: 'error'; message: string; key?: string | undefined }
  /** The form `key` was saved: close it. */
  | { type: 'saved'; key: string }
  /** Test mode only. */
  | { type: 'testClick'; seq: number; selector: string }
  | { type: 'testInput'; seq: number; selector: string; value: string };

export type McpManagerWebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  /**
   * `key`: the form (`+new`, or `<scope>:<stored key>`); `original`: the stored key before the edit and
   * `revision` the row's revision then (both absent for a new server).
   */
  | {
      type: 'save';
      key: string;
      scope: McpScopeView;
      original?: string | undefined;
      revision?: string | undefined;
      form: McpFormView;
    }
  /** `name`: the key exactly as stored (`McpServerRow.key`). */
  | { type: 'setDefault'; scope: McpScopeView; name: string; inDefault: boolean }
  | { type: 'remove'; scope: McpScopeView; name: string }
  | { type: 'openSettingsJson'; scope: 'user' | 'workspace' }
  | { type: 'testAck'; seq: number }
  | ({ type: 'rendered' } & RenderedMcpManager);

/** What the panel shows (test mode). Env and header values are never reported. */
export interface RenderedMcpManager {
  servers: {
    scope: string;
    name: string;
    inDefault: boolean;
    replacedBy: string;
    problems: string[];
    actions: string[];
  }[];
  mcpJson: { file: string; approval: string; names: string[] }[];
  harnesses: { harnessId: string; names: string[] }[];
  /** The form open: `+new`, or `<scope>:<name>`; else empty. */
  editing: string;
  /** Scopes the new-server form offers. */
  scopes: string[];
  error: string;
  /** Buttons without a hover tooltip; should be empty. */
  untitledButtons: string[];
}
