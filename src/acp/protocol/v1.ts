/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as acp from '@agentclientprotocol/sdk';
import type * as acpUnstable from '@agentclientprotocol/sdk/unstable';
import { McpOverAcpProvider } from '@agentclientprotocol/sdk/unstable';
import { fromMcpServer } from '@agentclientprotocol/sdk/experimental/mcp-server';

type McpOverAcpServer = ReturnType<Parameters<typeof fromMcpServer>[0]>;
import { tapStream } from '../streamTap';
import {
  type AuthMethodInfo,
  type InitialConfigEntry,
  type InitializeOutcome,
  type ListSessionsResult,
  type McpServerFactory,
  type McpServerHandle,
  type McpServerSpec,
  type NewSessionParams,
  type PromptInput,
  type PromptResult,
  type RawSessionUpdate,
  type SessionRoots,
  type SessionSetupResult,
  type SetupExtras,
  type SteerOutcome,
} from '../types';
import {
  advertisesSteering,
  isAsyncElicitation,
  metaField,
  namedValues,
  present,
  systemPromptField,
  toQuotaSnapshot,
  toAgentInfo,
  toContentBlocks,
  type DriverOptions,
  type ProtocolDriver,
} from './driver';

/**
 * `mcpServers` for a v1 setup request (#66): stdio entries carry no `type`; `args`, `env` and `headers` are
 * required. `acp` (MCP over ACP) is unstable. The servers are already filtered to the advertised transports.
 */
export function toV1McpServers(servers: readonly McpServerSpec[] | undefined): acp.McpServer[] {
  const list = (servers ?? []).map((s): acpUnstable.McpServer => {
    if (s.transport === 'stdio')
      return { name: s.name, command: s.command, args: s.args, env: namedValues(s.env) };
    if (s.transport === 'acp') return { type: 'acp', name: s.name, serverId: s.serverId };
    return { type: s.transport, name: s.name, url: s.url, headers: namedValues(s.headers) };
  });
  // The unstable `acp` variant is not in the stable request type; the binding sends params as given.
  return list as acp.McpServer[];
}

/** `session/update` variants known to the stable v1 schema of the SDK version we ship. */
const V1_KNOWN_UPDATES: ReadonlySet<string> = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'subagent_update',
  'session_message',
  'session_message_chunk',
]);

/**
 * The v1 SDK rejects `session/update` variants it does not know before our handler runs. To pass them through
 * (never throw, keep ordering), the stream tap renames such notifications to this extension method, which the
 * SDK dispatches in order to our fallback handler.
 */
const UNKNOWN_UPDATE_METHOD = '_sunbeam/unknown_session_update';

/** Unstable quota methods (#51), not in the stable v1 method table. */
const QUOTA_STATUS = 'quota/status';
const QUOTA_STATUS_UPDATE = 'quota/status_update';
/** Steering extension (#84): input injected into the running turn (Claude Agent ACP, Codex ACP). */
const SESSION_STEERING = '_session/steering';

function rewriteUnknownUpdate(message: unknown): unknown {
  const m = message as
    | { method?: unknown; id?: unknown; params?: { update?: { sessionUpdate?: unknown } } }
    | null
    | undefined;
  if (m?.method !== 'session/update' || m.id !== undefined) return message;
  const tag = m.params?.update?.sessionUpdate;
  if (typeof tag === 'string' && V1_KNOWN_UPDATES.has(tag)) return message;
  return { ...(message as object), method: UNKNOWN_UPDATE_METHOD };
}

export function createV1Driver(o: DriverOptions): ProtocolDriver {
  const bytesStream = acp.ndJsonStream(o.bytes.output, o.bytes.input);
  const tapped = tapStream<acp.AnyMessage>(bytesStream, {
    inbound: (m) => o.observer.inbound?.(m),
    outbound: (m) => o.observer.outbound?.(m),
  });
  // Rename unknown update variants after logging them unchanged.
  const stream: acp.Stream = {
    writable: tapped.writable,
    readable: tapped.readable.pipeThrough(
      new TransformStream<acp.AnyMessage, acp.AnyMessage>({
        transform: (m, c) => {
          c.enqueue(rewriteUnknownUpdate(m) as acp.AnyMessage);
        },
      }),
    ),
  };

  const s = o.services;
  // MCP over ACP (#66, unstable): servers Sunbeam serves on this connection, answered through `mcp/message`.
  const mcp = new McpOverAcpProvider();
  const app = acp
    .client({ name: o.clientInfo.name })
    // Unstable: the stable v1 client has no typed `mcp/message`; the provider validates the envelope itself.
    .onRequest(
      'mcp/message',
      (params) => params as acpUnstable.McpMessageParams,
      (ctx) => mcp.handleRequest(ctx),
    )
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      const outcome = await s.requestPermission(
        {
          sessionId: params.sessionId,
          title: params.toolCall.title ?? params.toolCall.toolCallId,
          toolCallId: params.toolCall.toolCallId,
          options: params.options.map((p) => ({
            optionId: p.optionId,
            name: p.name,
            kind: p.kind,
          })),
          raw: params,
        },
        signal,
      );
      return { outcome };
    })
    .onRequest(acp.methods.client.fs.readTextFile, ({ params }) => s.readTextFile(params))
    .onRequest(acp.methods.client.fs.writeTextFile, async ({ params }) => {
      await s.writeTextFile(params);
      return {};
    })
    .onRequest(acp.methods.client.terminal.create, ({ params }) =>
      s.createTerminal({
        sessionId: params.sessionId,
        command: params.command,
        args: params.args,
        env: params.env,
        cwd: params.cwd,
        outputByteLimit: params.outputByteLimit,
      }),
    )
    .onRequest(acp.methods.client.terminal.output, ({ params }) =>
      s.terminalOutput(params.sessionId, params.terminalId),
    )
    .onRequest(acp.methods.client.terminal.waitForExit, ({ params, signal }) =>
      s.waitForTerminalExit(params.sessionId, params.terminalId, signal),
    )
    .onRequest(acp.methods.client.terminal.kill, ({ params }) => {
      s.killTerminal(params.sessionId, params.terminalId);
      return {};
    })
    .onRequest(acp.methods.client.terminal.release, ({ params }) => {
      s.releaseTerminal(params.sessionId, params.terminalId);
      return {};
    })
    .onRequest(acp.methods.client.elicitation.create, async ({ params, signal }) => {
      const p = params as acp.CreateElicitationRequest & Record<string, unknown>;
      const result = await s.elicit(
        {
          sessionId: typeof p.sessionId === 'string' ? p.sessionId : undefined,
          message: p.message,
          mode: typeof p.mode === 'string' ? p.mode : 'unknown',
          requestedSchema: p.requestedSchema as never,
          url: typeof p.url === 'string' ? p.url : undefined,
          elicitationId: typeof p.elicitationId === 'string' ? p.elicitationId : undefined,
          async: isAsyncElicitation(params),
          raw: params,
        },
        signal,
      );
      return result;
    })
    .onNotification(acp.methods.client.elicitation.complete, ({ params }) => {
      s.elicitationComplete(params.elicitationId);
    })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      o.onUpdate({
        sessionId: params.sessionId,
        protocolVersion: 1,
        update: params.update,
        known: true,
      });
    })
    .onNotification('*', ({ method, params }) => {
      // Unstable (#51): the stable v1 client has no typed handler for it, so it arrives here.
      if (method === QUOTA_STATUS_UPDATE) {
        o.onQuota(toQuotaSnapshot(params, o.logger));
        return;
      }
      if (method === UNKNOWN_UPDATE_METHOD) {
        const p = params as { sessionId?: unknown; update?: RawSessionUpdate } | undefined;
        if (typeof p?.sessionId === 'string' && p.update && typeof p.update === 'object') {
          o.logger.info(
            `Passing through unknown session/update variant "${p.update.sessionUpdate}"`,
          );
          o.onUpdate({
            sessionId: p.sessionId,
            protocolVersion: 1,
            update: p.update,
            known: false,
          });
        }
        return;
      }
      o.logger.debug(`Ignoring unhandled agent notification ${method}`);
    });

  const conn = app.connect(stream);
  const agent = conn.agent;

  let capabilities: acp.AgentCapabilities = {};

  const setup = (sessionId: string, res: unknown): SessionSetupResult => {
    const r = (res ?? {}) as { configOptions?: unknown[] | null; modes?: unknown };
    return {
      sessionId,
      configOptions: r.configOptions ?? undefined,
      modes: r.modes ?? undefined,
      raw: res,
    };
  };

  const additional = (dirs: string[] | undefined) =>
    dirs?.length && present(capabilities.sessionCapabilities?.additionalDirectories)
      ? { additionalDirectories: dirs }
      : {};

  /** v1 entries: `type` only for booleans (an id value is the default). Left out unless advertised. */
  const initialOptions = (
    entries: InitialConfigEntry[] | undefined,
  ): { configOptions?: acpUnstable.InitialSessionConfigOption[] } =>
    entries?.length &&
    present((capabilities.sessionCapabilities as Record<string, unknown> | undefined)?.['options'])
      ? {
          configOptions: entries.map((e) =>
            typeof e.value === 'boolean'
              ? { configId: e.configId, type: 'boolean', value: e.value }
              : { configId: e.configId, value: e.value },
          ),
        }
      : {};

  const systemPrompt = (text: string | undefined) =>
    systemPromptField(text, present(capabilities.sessionCapabilities?.systemPrompt));

  return {
    version: 1,
    closed: conn.closed,

    async initialize(): Promise<InitializeOutcome> {
      const initParams: acp.InitializeRequest = {
        protocolVersion: 1,
        clientInfo: o.clientInfo,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
          auth: { terminal: true },
          elicitation: { form: {}, url: {} },
          plan: {},
          subagents: {},
          session: {
            notices: {},
            compaction: {},
            configOptions: { boolean: {} },
            // #88: unstable, not in the stable v1 type; text and resource links only.
            ...(o.promptSuggestions ? { promptSuggestions: {} } : {}),
          },
        },
      };
      const res = await agent.request(acp.methods.agent.initialize, initParams);
      capabilities = res.agentCapabilities ?? {};
      const sc = capabilities.sessionCapabilities ?? {};
      const authMethods: AuthMethodInfo[] = (res.authMethods ?? []).map((m) => {
        const a = m as Record<string, unknown>;
        return {
          id: String(a['id']),
          name: String(a['name'] ?? a['id']),
          description: typeof a['description'] === 'string' ? a['description'] : undefined,
          type: typeof a['type'] === 'string' ? a['type'] : 'agent',
          args: Array.isArray(a['args']) ? (a['args'] as string[]) : undefined,
          env:
            a['env'] && typeof a['env'] === 'object'
              ? (a['env'] as Record<string, string>)
              : undefined,
        };
      });
      return {
        // This driver speaks v1 shapes regardless of what number the agent echoes.
        protocolVersion: 1,
        agentInfo: toAgentInfo(res.agentInfo),
        agentCapabilities: res.agentCapabilities,
        capabilities: {
          loadSession: !!capabilities.loadSession,
          listSessions: present(sc.list),
          resumeSession: present(sc.resume),
          closeSession: present(sc.close),
          deleteSession: present(sc.delete),
          additionalDirectories: present(sc.additionalDirectories),
          promptImage: !!capabilities.promptCapabilities?.image,
          promptEmbeddedContext: !!capabilities.promptCapabilities?.embeddedContext,
          // Not in the stable schema yet (RFD "Session options").
          sessionOptions: present((sc as Record<string, unknown>)['options']),
          // Unstable (#51): not in the stable v1 schema; the initialize response is not validated, so it survives.
          quota: present((capabilities as Record<string, unknown>)['quota']),
          // Extension (#84): top-level `_meta`, a sibling of `agentCapabilities`.
          steering: advertisesSteering(res),
          systemPrompt: present(sc.systemPrompt),
          // stdio is baseline in v1.
          mcp: {
            stdio: true,
            http: !!capabilities.mcpCapabilities?.http,
            sse: !!capabilities.mcpCapabilities?.sse,
            // Unstable MCP over ACP: not in the stable schema; the initialize response is not validated.
            acp:
              (capabilities.mcpCapabilities as Record<string, unknown> | undefined)?.['acp'] ===
              true,
          },
        },
        authMethods,
      };
    },

    async authenticate(methodId) {
      await agent.request(acp.methods.agent.authenticate, { methodId });
    },

    async newSession(p: NewSessionParams) {
      // Stable request plus the unstable `configOptions` (the binding sends params as given).
      const params: acp.NewSessionRequest & Pick<acpUnstable.NewSessionRequest, 'configOptions'> = {
        cwd: p.cwd,
        mcpServers: toV1McpServers(p.mcpServers),
        ...additional(p.additionalDirectories),
        ...initialOptions(p.configOptions),
        ...systemPrompt(p.systemPrompt),
        ...metaField(p.meta),
      };
      const res = await agent.request(acp.methods.agent.session.new, params);
      return setup(res.sessionId, res);
    },

    async loadSession(sessionId, roots: SessionRoots, extras: SetupExtras = {}) {
      const res = await agent.request(acp.methods.agent.session.load, {
        sessionId,
        cwd: roots.cwd,
        mcpServers: toV1McpServers(extras.mcpServers),
        ...additional(roots.additionalDirectories),
        ...systemPrompt(extras.systemPrompt),
        ...metaField(extras.meta),
      });
      return setup(sessionId, res);
    },

    async resumeSession(sessionId, roots: SessionRoots, _replay, extras: SetupExtras = {}) {
      const res = await agent.request(acp.methods.agent.session.resume, {
        sessionId,
        cwd: roots.cwd,
        mcpServers: toV1McpServers(extras.mcpServers),
        ...additional(roots.additionalDirectories),
        ...systemPrompt(extras.systemPrompt),
        ...metaField(extras.meta),
      });
      return setup(sessionId, res);
    },

    async listSessions(cwd, cursor): Promise<ListSessionsResult> {
      const res = await agent.request(acp.methods.agent.session.list, {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
      });
      return {
        sessions: res.sessions.map((x) => ({
          sessionId: x.sessionId,
          cwd: x.cwd,
          title: x.title ?? undefined,
          updatedAt: x.updatedAt ?? undefined,
          additionalDirectories: x.additionalDirectories ?? undefined,
        })),
        nextCursor: res.nextCursor ?? undefined,
      };
    },

    async closeSession(sessionId) {
      await agent.request(acp.methods.agent.session.close, { sessionId });
    },

    async deleteSession(sessionId) {
      await agent.request(acp.methods.agent.session.delete, { sessionId });
    },

    async prompt(sessionId, prompt: PromptInput): Promise<PromptResult> {
      const params: acp.PromptRequest = { sessionId, prompt: toContentBlocks(prompt) };
      const res = await agent.request(acp.methods.agent.session.prompt, params);
      return { stopReason: res.stopReason };
    },

    async steer(sessionId, prompt: PromptInput): Promise<SteerOutcome> {
      // `promptRequired`: when no turn is running the agent starts nothing, and the caller sends a normal prompt.
      const res: unknown = await agent.request(SESSION_STEERING, {
        sessionId,
        prompt: toContentBlocks(prompt),
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      });
      const outcome = (res as { outcome?: unknown } | null | undefined)?.outcome;
      if (outcome === 'promptRequired') return { outcome: 'promptRequired' };
      if (outcome !== 'injected' && outcome !== 'startedNewTurn')
        o.logger.warn(
          `Unknown steering outcome ${JSON.stringify(outcome)}; treating it as injected`,
        );
      return { outcome: outcome === 'startedNewTurn' ? 'startedNewTurn' : 'injected' };
    },

    async cancel(sessionId) {
      await agent.notify(acp.methods.agent.session.cancel, { sessionId });
    },

    async setMode(sessionId, modeId) {
      await agent.request(acp.methods.agent.session.setMode, { sessionId, modeId });
    },

    async setConfigOption(sessionId, configId, value) {
      const params: acp.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, value };
      // The SDK's typed overload does not accept the union request type; the explicit generic keeps the response typed.
      const res = await agent.request<acp.SetSessionConfigOptionResponse>(
        acp.methods.agent.session.setConfigOption,
        params,
      );
      return res.configOptions;
    },

    async quotaStatus() {
      const res: unknown = await agent.request(QUOTA_STATUS, {});
      return toQuotaSnapshot(res, o.logger);
    },

    registerMcpServer(name: string, factory: McpServerFactory): McpServerHandle {
      // Same MCP SDK module at runtime (esbuild bundles its ESM build once); TypeScript sees our CJS typings and the
      // ACP SDK's ESM typings as different `McpServer` classes.
      const adapter = fromMcpServer(() => factory() as unknown as McpOverAcpServer);
      const registration = mcp.registerServer(agent, { name, handler: adapter.handler });
      return {
        spec: { transport: 'acp', name, serverId: registration.serverId },
        dispose: async () => {
          await registration.dispose();
          await adapter.close();
        },
      };
    },

    close() {
      conn.close();
    },
  };
}
