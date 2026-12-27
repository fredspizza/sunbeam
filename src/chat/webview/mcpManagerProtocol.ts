/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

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

/** An MCP marketplace (an MCP Registry API; #159 PR C). */
export interface McpMarketplaceView {
  /** The registry URL (no trailing slash); also its id. */
  id: string;
  label: string;
  /** `github` / `official` for the built-in ones (they can be turned off, never removed). */
  builtin?: 'github' | 'official' | undefined;
  enabled: boolean;
  /** Set in the workspace settings ("from this workspace"). */
  fromWorkspace: boolean;
  /** Can be changed here (a workspace entry needs a trusted workspace). */
  canChange: boolean;
}

/** A registry server in the search results. */
interface McpRegistrySummary {
  name: string;
  title: string;
  description: string;
  version: string;
  publisher: string;
  status: string;
}

/** A variable an install option needs. */
export interface McpRegistryVariableView {
  name: string;
  description: string;
  secret: boolean;
  required: boolean;
  /** What the install writes (a default or `${env:NAME}`); undefined: left out. */
  written?: string | undefined;
}

interface McpInstallOptionView {
  kind: string;
  label: string;
  installable: boolean;
  unsupported?: string | undefined;
  variables: McpRegistryVariableView[];
}

/** A registry server's details. */
export interface McpRegistryDetail extends McpRegistrySummary {
  /** Identifies this detail: Install names it, so it installs what was shown. */
  snapshot: number;
  marketplace: string;
  marketplaceLabel: string;
  websiteUrl?: string | undefined;
  repositoryUrl?: string | undefined;
  license?: string | undefined;
  readme?: string | undefined;
  options: McpInstallOptionView[];
}

/** One marketplace's answer to a search. */
export interface McpResultGroup {
  id: string;
  label: string;
  servers: McpRegistrySummary[];
  nextCursor?: string | undefined;
  error?: string | undefined;
}

export interface McpManagerState {
  servers: McpServerRow[];
  marketplaces: McpMarketplaceView[];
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
  /** Search results for `seq` (`append`: a Load More page of one marketplace). */
  | { type: 'results'; seq: number; groups: McpResultGroup[]; append?: boolean | undefined }
  | { type: 'detail'; detail: McpRegistryDetail }
  /** Install: the Add form, prefilled from a registry entry; `notes` lists the variables to set. */
  | {
      type: 'prefill';
      form: McpFormView;
      source: string;
      notes: McpRegistryVariableView[];
    }
  /** Open and show a section (`Sunbeam: Manage MCP Marketplaces`). */
  | { type: 'focus'; section: 'marketplaces' | 'discover' }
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
  /** Search the enabled marketplaces (`force`: not from the cache). */
  | { type: 'search'; seq: number; query: string; force?: boolean | undefined }
  | { type: 'loadMore'; seq: number; id: string; query: string; cursor: string }
  | { type: 'detail'; id: string; name: string }
  /** `option`: the index of the install option in the detail `snapshot` (stale snapshots are ignored). */
  | { type: 'install'; snapshot: number; option: number }
  | { type: 'setMarketplace'; id: string; enabled: boolean }
  | { type: 'addMarketplace'; url: string }
  | { type: 'removeMarketplace'; id: string }
  /** A link of the detail shown (website, repository). */
  | { type: 'openLink'; url: string }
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
  marketplaces: { id: string; enabled: boolean; fromWorkspace: boolean }[];
  /** The search results shown, per marketplace. */
  discover: { id: string; names: string[]; error: string; more: boolean }[];
  /** The registry server whose details are shown; else empty. */
  detail: string;
  /** The variables listed in a prefilled Add form. */
  installNotes: string[];
  error: string;
  /** Buttons without a hover tooltip; should be empty. */
  untitledButtons: string[];
}
