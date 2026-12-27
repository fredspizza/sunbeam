/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The built-in Sunbeam MCP server (#66): one `McpServer` per request (as the MCP SDK requires), with the tools of
 * the enabled groups bound to one session's roots. Groups: IDE context (#66, read-only), UI control and configuration
 * (#158), delegation (#29), browser (#71).
 */
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
  keepInRealRoots,
  MAX_SELECTION_CHARS,
  scopeActiveEditor,
  scopeOpenEditors,
  scopeTerminalRuns,
  selectDiagnostics,
  SEVERITIES,
  type IdeContextSource,
} from './ideContext';
import { json, toolError } from '../toolResults';
import { type UiControlBinding } from '../ui/uiControl';
import { registerUiControlTools } from '../ui/uiTools';
import { type ConfigControlPort } from '../config/configControl';
import { registerConfigTools } from '../config/configTools';
import { type DelegationBinding } from '../delegation/delegationControl';
import { registerDelegationTools } from '../delegation/delegationTools';
import { type BrowserBinding } from '../browser/browserControl';
import { registerBrowserTools } from '../browser/browserTools';

/** Server name in `mcpServers` and the agent's tool names (`mcp__sunbeam__…` in Claude Code). */
export const SUNBEAM_MCP_NAME = 'sunbeam';

export interface IdeServerOptions {
  /** Session roots: cwd first, then additionalDirectories. */
  roots: readonly string[];
  /** IDE context tools; left out when that group is off. */
  source?: IdeContextSource | undefined;
  /** UI control tools (#158); left out when that group is off. */
  ui?: UiControlBinding | undefined;
  /** Configuration tools (#158); left out when that group is off. */
  config?: ConfigControlPort | undefined;
  /** Delegation tools (#29); left out when that group is off and for delegates (depth 1). */
  delegation?: DelegationBinding | undefined;
  /** Browser tools (#71); left out when that group is off or VS Code has no browser tools. */
  browser?: BrowserBinding | undefined;
  version: string;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

/** Registers the IDE-context tools on `server`. */
function registerIdeContextTools(
  server: McpServer,
  o: { roots: readonly string[]; source: IdeContextSource },
): void {
  // Every result passes the symlink-aware check before the lexical scoping below (review finding on #163).
  const real = <T>(items: readonly T[], pathOf: (item: T) => string | undefined) =>
    keepInRealRoots(items, pathOf, o.roots);

  server.registerTool(
    'get_diagnostics',
    {
      title: 'Get diagnostics',
      description:
        "Problems (errors, warnings, …) VS Code reports for files in this session's folders, most severe first. " +
        'Lines and columns are one-based.',
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe('A file or folder, absolute or relative to the session folder. Default: all.'),
        minSeverity: z
          .enum(SEVERITIES as [string, ...string[]])
          .optional()
          .describe('Least severe level to include. Default: hint (everything).'),
        limit: z.number().int().min(1).max(1000).optional().describe('Default 200.'),
      }),
      annotations: READ_ONLY,
    },
    async ({ path, minSeverity, limit }) => {
      const all = await real(o.source.diagnostics(), (d) => d.path);
      const r = selectDiagnostics(all, o.roots, {
        path,
        minSeverity: minSeverity as (typeof SEVERITIES)[number] | undefined,
        limit: limit ?? 200,
      });
      return 'error' in r ? toolError(r.error) : json(r);
    },
  );

  server.registerTool(
    'get_active_editor',
    {
      title: 'Get active editor',
      description:
        "The file the user is looking at in VS Code (or last focused, while they type in the chat), with the selections and selected text, if it is in this session's " +
        `folders. Selected text is cut at ${MAX_SELECTION_CHARS} characters. Lines and columns are one-based.`,
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      const active = o.source.activeEditor();
      const [inRoots] = await real(active ? [active] : [], (e) => e.path);
      const editor = scopeActiveEditor(inRoots, o.roots);
      return json(
        editor ?? { activeEditor: null, reason: "No active editor in this session's folders." },
      );
    },
  );

  server.registerTool(
    'get_open_editors',
    {
      title: 'Get open editors',
      description: "The files open in VS Code editor tabs that are in this session's folders.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      const editors = await real(o.source.openEditors(), (e) => e.path);
      return json({ editors: scopeOpenEditors(editors, o.roots) });
    },
  );

  server.registerTool(
    'get_terminal_output',
    {
      title: 'Get terminal output',
      description:
        "Recent commands run in the user's VS Code terminals whose working directory is in this session's folders, " +
        'newest first, with exit code and the tail of the output. Only commands run with shell integration after ' +
        'Sunbeam started are known. Secret-looking values are redacted.',
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('Number of commands. Default 5.'),
      }),
      annotations: READ_ONLY,
    },
    async ({ limit }) => {
      const runs = await real(o.source.terminalRuns(), (r) => r.cwd);
      return json({ runs: scopeTerminalRuns(runs, o.roots, limit ?? 5) });
    },
  );
}

/** A fresh server with the enabled tool groups. Called per MCP request (MCP 2026-07-28 servers are stateless). */
export function createSunbeamMcpServer(o: IdeServerOptions): McpServer {
  const server = new McpServer({ name: SUNBEAM_MCP_NAME, title: 'Sunbeam', version: o.version });
  if (o.source) registerIdeContextTools(server, { roots: o.roots, source: o.source });
  if (o.ui) registerUiControlTools(server, o.ui);
  if (o.config) registerConfigTools(server, o.config);
  if (o.delegation) registerDelegationTools(server, o.delegation);
  if (o.browser) registerBrowserTools(server, o.browser);
  return server;
}
