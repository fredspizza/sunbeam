/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// The unstable v2 entry: a superset of the stable schema. The stable client parses the `initialize` response and
// would strip `capabilities.session.options` (initial `configOptions`, RFD "Session options", #28).
import * as acp from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { toText } from '../../util/text';
import { tapStream } from '../streamTap';
import {
  type AuthMethodInfo,
  type InitialConfigEntry,
  type InitializeOutcome,
  type ListSessionsResult,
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
  isAsyncElicitation,
  metaField,
  namedValues,
  present,
  systemPromptField,
  toQuotaSnapshot,
  ProtocolDowngradeError,
  toAgentInfo,
  toContentBlocks,
  UnsupportedOperationError,
  type DriverOptions,
  type ProtocolDriver,
} from './driver';

/**
 * `mcpServers` for a v2 setup request (#66): every entry carries `type`; empty `args`/`env`/`headers` are left
 * out, and so is the field when there are no servers. v2 has no `sse`; the servers are already filtered.
 */
export function toV2McpServers(servers: readonly McpServerSpec[] | undefined): {
  mcpServers?: acp.McpServer[];
} {
  const list = (servers ?? []).flatMap((s): acp.McpServer[] => {
    if (s.transport === 'stdio')
      return [
        {
          type: 'stdio',
          name: s.name,
          command: s.command,
          ...(s.args.length ? { args: s.args } : {}),
          ...(Object.keys(s.env).length ? { env: namedValues(s.env) } : {}),
        },
      ];
    if (s.transport === 'http')
      return [
        {
          type: 'http',
          name: s.name,
          url: s.url,
          ...(Object.keys(s.headers).length ? { headers: namedValues(s.headers) } : {}),
        },
      ];
    return [];
  });
  return list.length ? { mcpServers: list } : {};
}

/** `session/update` variants known to the stable v2 schema of the SDK version we ship. */
const V2_KNOWN_UPDATES: ReadonlySet<string> = new Set([
  'user_message_chunk',
  'user_message',
  'agent_message_chunk',
  'agent_message',
  'agent_thought_chunk',
  'agent_thought',
  'state_update',
  'tool_call_content_chunk',
  'tool_call_update',
  'terminal_update',
  'terminal_output_chunk',
  'plan_update',
  'plan_removed',
  'available_commands_update',
  'prompt_suggestions_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'replay_complete',
  'subagent_update',
  'session_message',
  'session_message_chunk',
]);

interface IdleWaiter {
  resolve(result: { stopReason?: string | undefined; error?: unknown }): void;
  reject(err: unknown): void;
}

export function createV2Driver(o: DriverOptions): ProtocolDriver {
  let initializing = false;
  let selectedVersion: number | undefined;

  const tapped = tapStream<acp.AnyMessage>(acp.ndJsonStream(o.bytes.output, o.bytes.input), {
    inbound: (m) => {
      if (initializing) {
        const result = (m as { result?: Record<string, unknown> | undefined }).result;
        if (result && typeof result['protocolVersion'] === 'number') {
          selectedVersion = result['protocolVersion'];
          // Some agents (e.g. Google Antigravity ACP 1.5.2) echo `protocolVersion: 2` but answer with the v1 shape
          // (`agentCapabilities`/`agentInfo`, no `info`). Treat that as the agent selecting v1.
          if (
            selectedVersion === 2 &&
            !('info' in result) &&
            ('agentCapabilities' in result || 'agentInfo' in result)
          ) {
            o.logger.warn(
              'Agent reported ACP v2 but sent a v1-shaped initialize response; falling back to v1',
            );
            selectedVersion = 1;
          }
        }
      }
      o.observer.inbound?.(m);
    },
    outbound: (m) => o.observer.outbound?.(m),
  });

  const idleWaiters = new Map<string, IdleWaiter[]>();
  const settleIdle = (
    sessionId: string,
    result: { stopReason?: string | undefined; error?: unknown },
  ) => {
    const waiters = idleWaiters.get(sessionId);
    idleWaiters.delete(sessionId);
    for (const w of waiters ?? []) w.resolve(result);
  };

  const s = o.services;
  const app = acp
    .client({ name: o.clientInfo.name })
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      const subject = params.subject as
        | {
            type?: string | undefined;
            toolCall?: { toolCallId?: string | undefined };
            toolCallId?: string | null;
          }
        | null
        | undefined;
      const toolCallId =
        subject?.type === 'tool_call'
          ? subject.toolCall?.toolCallId
          : (subject?.toolCallId ?? undefined);
      const outcome = await s.requestPermission(
        {
          sessionId: params.sessionId,
          title: params.title,
          description: params.description ?? undefined,
          toolCallId,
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
    .onRequest(acp.methods.client.elicitation.create, async ({ params, signal }) => {
      const p = params as Record<string, unknown>;
      const result = await s.elicit(
        {
          sessionId: typeof p['sessionId'] === 'string' ? p['sessionId'] : undefined,
          message: toText(p['message']),
          mode: typeof p['mode'] === 'string' ? p['mode'] : 'unknown',
          requestedSchema: p['requestedSchema'] as never,
          url: typeof p['url'] === 'string' ? p['url'] : undefined,
          elicitationId: typeof p['elicitationId'] === 'string' ? p['elicitationId'] : undefined,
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
      const update = params.update as unknown as RawSessionUpdate;
      const known = V2_KNOWN_UPDATES.has(update.sessionUpdate);
      if (!known)
        o.logger.info(`Passing through unknown session/update variant "${update.sessionUpdate}"`);
      o.onUpdate({ sessionId: params.sessionId, protocolVersion: 2, update, known });
      if (update.sessionUpdate === 'state_update' && update['state'] === 'idle') {
        settleIdle(params.sessionId, {
          stopReason: typeof update['stopReason'] === 'string' ? update['stopReason'] : undefined,
          error: update['error'] ?? undefined,
        });
      }
    })
    .onNotification(acp.methods.client.quota.statusUpdate, ({ params }) => {
      o.onQuota(toQuotaSnapshot(params, o.logger));
    })
    .onNotification('*', ({ method }) => {
      o.logger.debug(`Ignoring unhandled agent notification ${method}`);
    });

  const conn = app.connect(tapped as acp.Stream);
  const agent = conn.agent;
  let capabilities: acp.AgentCapabilities = {};

  void conn.closed.finally(() => {
    for (const [id, waiters] of idleWaiters) {
      idleWaiters.delete(id);
      for (const w of waiters) w.reject(new Error('Connection closed'));
    }
  });

  const setup = (sessionId: string, res: unknown): SessionSetupResult => {
    const r = (res ?? {}) as { configOptions?: unknown[] | null };
    return { sessionId, configOptions: r.configOptions ?? undefined, raw: res };
  };

  const additional = (dirs: string[] | undefined) =>
    dirs?.length && present(capabilities.session?.additionalDirectories)
      ? { additionalDirectories: dirs }
      : {};

  /** v2 entries always carry `type`. Left out unless advertised. */
  const initialOptions = (
    entries: InitialConfigEntry[] | undefined,
  ): Pick<acp.NewSessionRequest, 'configOptions'> =>
    entries?.length && present(capabilities.session?.options)
      ? {
          configOptions: entries.map((e) =>
            typeof e.value === 'boolean'
              ? { configId: e.configId, type: 'boolean', value: e.value }
              : { configId: e.configId, type: 'id', value: e.value },
          ),
        }
      : {};

  const systemPrompt = (text: string | undefined) =>
    systemPromptField(text, present(capabilities.session?.systemPrompt));

  const resume = async (
    sessionId: string,
    roots: SessionRoots,
    replay: boolean,
    extras: SetupExtras = {},
  ) => {
    const params: acp.ResumeSessionRequest = {
      sessionId,
      cwd: roots.cwd,
      ...toV2McpServers(extras.mcpServers),
      ...additional(roots.additionalDirectories),
      ...(replay ? { replayFrom: { type: 'start' } } : {}),
      ...systemPrompt(extras.systemPrompt),
      ...metaField(extras.meta),
    };
    const res = await agent.request(acp.methods.agent.session.resume, params);
    return setup(sessionId, res);
  };

  return {
    version: 2,
    closed: conn.closed,

    async initialize(): Promise<InitializeOutcome> {
      const params: acp.InitializeRequest = {
        protocolVersion: 2,
        info: o.clientInfo,
        capabilities: {
          auth: { terminal: {} },
          elicitation: { form: {}, url: {} },
          ...(o.promptSuggestions ? { session: { promptSuggestions: {} } } : {}),
        },
      };
      initializing = true;
      let res: acp.InitializeResponse;
      try {
        res = await agent.request(acp.methods.agent.initialize, params);
      } catch (err) {
        if (selectedVersion !== undefined && selectedVersion !== 2)
          throw new ProtocolDowngradeError(selectedVersion);
        throw err;
      } finally {
        initializing = false;
      }
      if (res.protocolVersion !== 2) throw new ProtocolDowngradeError(res.protocolVersion);
      capabilities = res.capabilities ?? {};
      const session = capabilities.session;
      const hasSession = present(session);
      const authMethods: AuthMethodInfo[] = (res.authMethods ?? []).map((m) => {
        const a = m as Record<string, unknown>;
        const env = Array.isArray(a['env'])
          ? Object.fromEntries(
              (a['env'] as { name: string; value: string }[]).map((e) => [e.name, e.value]),
            )
          : undefined;
        return {
          id: String(a['methodId']),
          name: String(a['name'] ?? a['methodId']),
          description: typeof a['description'] === 'string' ? a['description'] : undefined,
          type: typeof a['type'] === 'string' ? a['type'] : 'agent',
          args: Array.isArray(a['args']) ? (a['args'] as string[]) : undefined,
          env,
        };
      });
      return {
        protocolVersion: 2,
        agentInfo: toAgentInfo(res.info),
        agentCapabilities: res.capabilities,
        capabilities: {
          // v2: session/load is gone (resume with replay), list/resume/close are baseline.
          loadSession: hasSession,
          listSessions: hasSession,
          resumeSession: hasSession,
          closeSession: hasSession,
          deleteSession: present(session?.delete),
          additionalDirectories: present(session?.additionalDirectories),
          promptImage: present(session?.prompt?.image),
          promptEmbeddedContext: present(session?.prompt?.embeddedContext),
          // Not in the stable schema yet (RFD "Session options").
          sessionOptions: present(
            (session as Record<string, unknown> | null | undefined)?.['options'],
          ),
          // Unstable (#51).
          quota: present((capabilities as Record<string, unknown>)['quota']),
          // A client may send `session/prompt` in any state; the agent inserts it into the running work (#84).
          steering: true,
          systemPrompt: present(session?.systemPrompt),
          // v2 has no SSE transport, and SDK 2.13.2 has no MCP over ACP for v2.
          mcp: {
            stdio: present(session?.mcp?.stdio),
            http: present(session?.mcp?.http),
            sse: false,
            acp: false,
          },
        },
        authMethods,
      };
    },

    async authenticate(methodId) {
      await agent.request(acp.methods.agent.auth.login, { methodId });
    },

    async newSession(p: NewSessionParams) {
      const params: acp.NewSessionRequest = {
        cwd: p.cwd,
        ...toV2McpServers(p.mcpServers),
        ...additional(p.additionalDirectories),
        ...initialOptions(p.configOptions),
        ...systemPrompt(p.systemPrompt),
        ...metaField(p.meta),
      };
      const res = await agent.request(acp.methods.agent.session.new, params);
      return setup(res.sessionId, res);
    },

    loadSession: (sessionId, roots, extras) => resume(sessionId, roots, true, extras),
    resumeSession: (sessionId, roots, replay, extras) => resume(sessionId, roots, replay, extras),

    async listSessions(cwd, cursor): Promise<ListSessionsResult> {
      const params: acp.ListSessionsRequest = {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
      };
      const res = await agent.request(acp.methods.agent.session.list, params);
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

    /** v2: the response only acknowledges insertion; the turn ends with an idle `state_update`. */
    async prompt(sessionId, prompt: PromptInput): Promise<PromptResult> {
      const idle = new Promise<{ stopReason?: string | undefined; error?: unknown }>(
        (resolve, reject) => {
          const list = idleWaiters.get(sessionId) ?? [];
          list.push({ resolve, reject });
          idleWaiters.set(sessionId, list);
        },
      );
      const params: acp.PromptRequest = { sessionId, prompt: toContentBlocks(prompt) };
      let res: acp.PromptResponse;
      try {
        res = await agent.request(acp.methods.agent.session.prompt, params);
      } catch (err) {
        idleWaiters.delete(sessionId);
        throw err;
      }
      const end = await idle;
      return { messageId: res.messageId, stopReason: end.stopReason, error: end.error };
    },

    /**
     * v2 has no steering method: a prompt sent during active work is inserted by the agent (steering it, as Claude
     * Agent ACP and Codex ACP do). Unlike `prompt`, this does not wait for the idle state: the running turn's own
     * prompt waits for that.
     */
    async steer(sessionId, prompt: PromptInput): Promise<SteerOutcome> {
      const params: acp.PromptRequest = { sessionId, prompt: toContentBlocks(prompt) };
      const res = await agent.request(acp.methods.agent.session.prompt, params);
      return { outcome: 'injected', messageId: res.messageId };
    },

    async cancel(sessionId) {
      await agent.notify(acp.methods.agent.session.cancel, { sessionId });
    },

    setMode() {
      return Promise.reject(
        new UnsupportedOperationError('session/set_mode', 'ACP v2 models modes as config options'),
      );
    },

    async setConfigOption(sessionId, configId, value) {
      const params: acp.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, type: 'id', value };
      const res = await agent.request(acp.methods.agent.session.setConfigOption, params);
      return res.configOptions;
    },

    async quotaStatus() {
      const res: unknown = await agent.request(acp.methods.agent.quota.status, {});
      return toQuotaSnapshot(res, o.logger);
    },

    // MCP over ACP is not in the v2 schema of SDK 2.13.2 (#66).
    registerMcpServer: () => undefined,

    close() {
      conn.close();
    },
  };
}
