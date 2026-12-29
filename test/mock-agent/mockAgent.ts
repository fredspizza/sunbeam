/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Scriptable mock ACP agent (agent side of the official SDK), driven by a JSON scenario file.
 *
 *   node mockAgent.js <scenario.json>
 *
 * Negotiates v1 and/or v2 per scenario (`protocolVersions`) through the SDK's protocol router. During
 * `session/prompt` it runs the scenario's `prompt` steps for the negotiated version: scripted session updates,
 * permission / elicitation requests and (v1) fs / terminal requests. Results of client-served requests are
 * echoed back as `agent_message_chunk` text (`permission:<optionId>`, `read:<content>`, …) so tests can check them.
 * Strings in steps may use `${cwd}`, `${cwdUri}` (the folder as a `file:` URI, right on every platform) and
 * `${sessionId}`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
// Unstable entries: their request schemas keep initial `configOptions` (#28), which the stable ones strip.
import * as v1 from '@agentclientprotocol/sdk/unstable';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';

type Json = Record<string, unknown>;

export type Step =
  | {
      update: Json;
      /** Send on another session ID (e.g. a subagent's, for nested subagents). */ sessionId?:
        string | undefined;
    }
  | { permission: Json; /** Ask on another session ID (e.g. a subagent's). */ sessionId?: string }
  | { readFile: { path: string; line?: number | undefined; limit?: number | undefined } }
  | { writeFile: { path: string; content: string } }
  | {
      terminal: {
        command: string;
        args?: string[] | undefined;
        outputByteLimit?: number | undefined;
        cwd?: string | undefined;
      };
    }
  | { elicit: Json }
  /**
   * A non-blocking question (#84, like Codex ACP's async questions): `elicitation/create` marked
   * `_meta.codex.delivery: "async"`, not awaited; the answer is echoed as `async-answer:<json>` when it comes.
   */
  | { elicitAsync: Json }
  /** Wait until a steer arrives (#84): `_session/steering` on v1, a mid-turn `session/prompt` on v2. */
  | { waitForSteer: true }
  /** Send `quota/status_update` with this snapshot (`{ pools }`); later `quota/status` calls answer it too. */
  | { quotaUpdate: Json }
  /** Say `system-prompt:<json>` with the `systemPrompt` of the session's last setup request (#55), or `none`. */
  | { saySystemPrompt: true }
  /** Say `mcp-servers:<json>` with the `mcpServers` of the session's last setup request (#66), or `none`. */
  | { sayMcpServers: true }
  /**
   * Call a tool of the built-in `sunbeam` MCP server (#66) over the transport it was declared with (acp: an
   * `mcp/message` request; http: a modern MCP POST; stdio: launch it and speak 2025-era MCP). Says
   * `tool:<transport>:<first text content>`, `tool-error:<transport>:<text>` or `tool-missing`.
   */
  | { callSunbeamTool: { name: string; arguments?: Json } }
  /** #158: like `callSunbeamTool`, with the call taken from the prompt text (`{"name": …, "arguments": …}`). */
  | { callSunbeamToolFromPrompt: true }
  /**
   * Say `prompt-blocks:<list>` (#59): the last prompt's blocks, `text`, `resource_link`, … and images as
   * `image/png:<width>x<height>` (PNG size from its header; `?` for other types), with `@<uri>` when present.
   */
  | { sayPromptBlocks: true }
  | { sleep: number }
  | { waitForCancel: true }
  /** Exit the process with `code` after `afterMs` (not awaited: later steps run meanwhile) — a mid-turn crash. */
  | { exit: number; afterMs?: number | undefined };

export interface Scenario {
  protocolVersions: (1 | 2)[];
  agentInfo?: { name: string; title?: string | null; version: string } | undefined;
  /** v1 `agentCapabilities` / v2 `capabilities` to advertise (defaults: everything supported). */
  agentCapabilities?: Json | undefined;
  capabilities?: Json | undefined;
  /** v1 auth methods (`id`) / v2 auth methods (`methodId`). */
  authMethods?: Json[] | undefined;
  /** When true, session/new fails with -32000 until `authenticate` / `auth/login` succeeded. */
  requireAuth?: boolean | undefined;
  listSessions?:
    | {
        sessionId: string;
        cwd: string;
        title?: string | undefined;
        updatedAt?: string | undefined;
      }[]
    | undefined;
  /** Steps per protocol version, run on each `session/prompt`. */
  prompt: { v1?: Step[] | undefined; v2?: Step[] | undefined };
  /** Updates replayed on `session/load` (v1) / `session/resume` with replay (v2). */
  replay?: { v1?: Json[] | undefined; v2?: Json[] | undefined } | undefined;
  /** v1 `session/load`: wait this long before replaying (the client shows its cached chat meanwhile, #77). */
  replayDelayMs?: number | undefined;
  /**
   * Live updates sent right after `session/load` / `session/resume` responded (e.g. re-announcing subagents).
   * Each may carry `onSession` to send it on another session (a child's).
   */
  afterSetup?: { v1?: Json[] | undefined; v2?: Json[] | undefined } | undefined;
  /** Live updates sent right after `session/new` responded (Claude Agent announces its slash commands so, #56). */
  afterNew?: { v1?: Json[] | undefined; v2?: Json[] | undefined } | undefined;
  stopReason?: string | undefined;
  /** Exit the process (code 3) when a prompt arrives — simulates a crash. */
  crashOnPrompt?: boolean | undefined;
  /** v1 agent that echoes `protocolVersion: 2` with a v1-shaped body (seen in Google Antigravity ACP 1.5.2). */
  misreportVersion?: boolean | undefined;
  /** Write this line to stderr at startup (traffic log test). */
  stderr?: string | undefined;
  /** v1 config options returned by `session/new`; `session/set_config_option` updates and returns them. */
  configOptions?: Json[] | undefined;
  /**
   * #212: config options after switching to a model (v1), by model value: `session/set_config_option` for the
   * `model`-category option replaces the session's options with a copy of the entry (its model set to the value).
   */
  configByModel?: Record<string, Json[]> | undefined;
  /** #213: option ids whose value the session keeps across model switches (like Claude Agent's mode). */
  keepOnModelSwitch?: string[] | undefined;
  /** #213: values a switch to the model forces, by model value then option id (Claude Agent: Haiku drops `auto`). */
  driftByModel?: Record<string, Record<string, Json>> | undefined;
  /** #212: `session/set_config_option` answers with an empty option list (and sends no update). */
  configAnswerEmpty?: boolean | undefined;
  /**
   * Advertise initial `configOptions` (#28; v1 `sessionCapabilities.options`, v2 `session.options`). `session/new`
   * then applies them to `configOptions` in order, skipping unknown ids.
   */
  sessionOptions?: boolean | undefined;
  /**
   * Commands the agent serves itself (like Claude Agent ACP's `/remote-control`): a prompt whose text starts with
   * the key ends the turn after replying with the text, without running the prompt steps.
   */
  commandReplies?: Record<string, string> | undefined;
  /**
   * Account quota (#51, unstable): advertise `quota` and answer `quota/status` with this snapshot (`{ pools }`).
   * Prompt steps may replace it with `quotaUpdate`.
   */
  quota?: Json | undefined;
  /** `quota/status` fails (the agent cannot get quota data). */
  quotaError?: boolean | undefined;
  /**
   * v1: advertise `_meta.steering.supported` and serve `_session/steering` (#84). A steer during a turn is echoed
   * as `steered:<text>` and answered `injected`; with no turn, `promptRequired` when asked for, else a new turn.
   */
  steering?: boolean | undefined;
  /** v1: `_session/steering` fails (the agent rejects the steer). */
  steeringError?: boolean | undefined;
  /** v1: refuses a prompt that starts with `/clear`, `/reset` or `/new` as Claude Agent ACP 0.117 does (#178). */
  refuseClear?: boolean | undefined;
  /**
   * Advertise `systemPrompt` (#55; v1 `sessionCapabilities.systemPrompt`, v2 `session.systemPrompt`), append mode
   * only. Without it, a setup request carrying `systemPrompt` fails with -32602, as do `override` and empty content.
   */
  systemPrompt?: boolean | undefined;
  /**
   * MCP transports to advertise (#66). v1: `http`/`sse` in `mcpCapabilities` (stdio is baseline); v2: `stdio`/`http`
   * in `session.mcp`. A setup request with a server of another transport, a relative stdio `command` or a duplicate
   * name fails with -32602, as the spec requires.
   */
  mcp?: { stdio?: boolean; http?: boolean; sse?: boolean; acp?: boolean } | undefined;
  /** Advertise image prompts (#59; v1 `promptCapabilities.image`, v2 `session.prompt.image`). */
  images?: boolean | undefined;
  /**
   * v1 `session/resume` fails like codex-acp for a session it has no rollout for (#152): -32603 "Internal error"
   * with this text in `data.details` (`${sessionId}` is expanded).
   */
  resumeError?: string | undefined;
  /**
   * #317 review: v1 `session/load` asks for this permission (without waiting for the answer), waits `delayMs` (default
   * 200) and then fails with -32603 and `error` in `data.details`, after replaying `replay.v1`.
   */
  loadRefusedWithPermission?: { permission: Json; error: string; delayMs?: number } | undefined;
  /** Ignores `session/cancel`: a prompt waiting for a cancel never ends (an agent that hangs, #29). */
  ignoreCancel?: boolean | undefined;
  /** #212: never answers `initialize` (v1): an agent that hangs while starting. */
  initializeHangs?: boolean | undefined;
  /**
   * #88: follow-up prompts sent as `prompt_suggestions_update` at the end of each turn, only when the client
   * advertised `session.promptSuggestions` (as the draft requires).
   */
  promptSuggestions?: string[] | undefined;
}

const scenarioPath = process.argv[2];
if (!scenarioPath) {
  process.stderr.write('usage: mockAgent <scenario.json>\n');
  process.exit(2);
}
const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8')) as Scenario;
if (scenario.stderr) process.stderr.write(`${scenario.stderr}\n`);
// #212: tests that must see whether the process ended read its PID from here.
const pidFile = process.env['MOCK_AGENT_PID_FILE'];
if (pidFile) writeFileSync(pidFile, String(process.pid));
// #213: an agent that takes a while to shut down (flushing its session store): SIGTERM exits after this delay.
const exitDelayMs = Number(process.env['MOCK_AGENT_EXIT_DELAY_MS'] ?? 0);
if (exitDelayMs > 0)
  process.on('SIGTERM', () => {
    setTimeout(() => process.exit(0), exitDelayMs);
  });

const sessions = new Map<
  string,
  {
    cwd: string;
    cancel?: (() => void) | undefined;
    config?: Json[] | undefined;
    /** Set while a `waitForSteer` step waits; called with the steered text. */
    steered?: ((text: string) => void) | undefined;
    /** `systemPrompt` of the last setup request (#55). */
    systemPrompt?: unknown;
    /** `mcpServers` of the last setup request (#66). */
    mcpServers?: unknown;
    /** Blocks of the last `session/prompt` (#59). */
    lastPrompt?: readonly unknown[] | undefined;
  }
>();
let nextSession = 1;
let nextMessage = 1;
let authenticated = !scenario.requireAuth;
let quota = scenario.quota;

function quotaStatus(): Json {
  if (scenario.quotaError || !quota) throw new Error('No quota data from the provider');
  return quota;
}

function expand<T>(value: T, vars: Record<string, string>): T {
  if (typeof value === 'string') {
    return value.replace(/\$\{(\w+)\}/g, (m, k: string) => vars[k] ?? m) as T;
  }
  if (Array.isArray(value)) return (value as unknown[]).map((v) => expand(v, vars)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, vars)])) as T;
  }
  return value;
}

function newSessionId(): string {
  return `mock-session-${nextSession++}-${Math.random().toString(16).slice(2, 10)}`;
}

function errMsg(err: unknown): string {
  return err instanceof Error
    ? err.message
    : String((err as { message?: unknown } | null)?.message ?? err);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal request/notify surface shared by the v1 and v2 agent contexts. */
interface Peer {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
}

async function runSteps(
  version: 1 | 2,
  peer: Peer,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  const session = sessions.get(sessionId)!;
  const vars = { cwd: session.cwd, cwdUri: pathToFileURL(session.cwd).href, sessionId };
  const steps = expand((version === 1 ? scenario.prompt.v1 : scenario.prompt.v2) ?? [], vars);
  const say = (text: string) =>
    peer.notify('session/update', {
      sessionId,
      update:
        version === 1
          ? { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
          : {
              sessionUpdate: 'agent_message_chunk',
              messageId: `echo-${nextMessage++}`,
              content: { type: 'text', text },
            },
    });

  for (const step of steps) {
    if (signal.aborted) return;
    try {
      if ('update' in step) {
        await peer.notify('session/update', {
          sessionId: step.sessionId ?? sessionId,
          update: step.update,
        });
      } else if ('permission' in step) {
        const res = (await peer.request('session/request_permission', {
          sessionId: step.sessionId ?? sessionId,
          ...step.permission,
        })) as {
          outcome: { outcome: string; optionId?: string | undefined };
        };
        await say(
          `permission:${res.outcome.outcome === 'selected' ? res.outcome.optionId : res.outcome.outcome}`,
        );
      } else if ('sayPromptBlocks' in step) {
        await say(`prompt-blocks:${(session.lastPrompt ?? []).map(describeBlock).join(',')}`);
      } else if ('callSunbeamTool' in step) {
        // One line per call: the echoes of consecutive steps join into one agent message.
        await say(`${await callSunbeamTool(peer, sessionId, step.callSunbeamTool)}\n`);
      } else if ('callSunbeamToolFromPrompt' in step) {
        const call = JSON.parse(promptText(session.lastPrompt ?? [])) as {
          name: string;
          arguments?: Json;
        };
        await say(`${await callSunbeamTool(peer, sessionId, call)}\n`);
      } else if ('sayMcpServers' in step) {
        const servers = sessions.get(sessionId)?.mcpServers;
        await say(`mcp-servers:${servers === undefined ? 'none' : JSON.stringify(servers)}`);
      } else if ('saySystemPrompt' in step) {
        const sp = sessions.get(sessionId)?.systemPrompt;
        await say(`system-prompt:${sp === undefined ? 'none' : JSON.stringify(sp)}`);
      } else if ('readFile' in step) {
        const res = (await peer.request('fs/read_text_file', { sessionId, ...step.readFile })) as {
          content: string;
        };
        await say(`read:${res.content}`);
      } else if ('writeFile' in step) {
        await peer.request('fs/write_text_file', { sessionId, ...step.writeFile });
        await say(`wrote:${step.writeFile.path}`);
      } else if ('terminal' in step) {
        const { toolCallId, ...create } = step.terminal as Json & { toolCallId?: string };
        const { terminalId } = (await peer.request('terminal/create', {
          sessionId,
          ...create,
        })) as {
          terminalId: string;
        };
        if (toolCallId) {
          // Show the terminal in a tool call, as agents do (v1 `{type: 'terminal', terminalId}` content).
          await peer.notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: `Run ${String(create['command'])}`,
              kind: 'execute',
              status: 'in_progress',
              content: [{ type: 'terminal', terminalId }],
            },
          });
        }
        const exit = (await peer.request('terminal/wait_for_exit', { sessionId, terminalId })) as {
          exitCode?: number | undefined;
        };
        const out = (await peer.request('terminal/output', { sessionId, terminalId })) as {
          output: string;
          truncated: boolean;
        };
        await peer.request('terminal/release', { sessionId, terminalId });
        await say(
          `terminal:${exit.exitCode}:${out.truncated ? 'truncated:' : ''}${out.output.trim()}`,
        );
      } else if ('elicit' in step) {
        const res = (await peer.request('elicitation/create', {
          sessionId,
          ...step.elicit,
        })) as Json;
        await say(`elicit:${JSON.stringify(res)}`);
      } else if ('elicitAsync' in step) {
        void peer
          .request('elicitation/create', {
            sessionId,
            ...step.elicitAsync,
            _meta: { codex: { delivery: 'async' } },
          })
          .then(
            (res) => say(`async-answer:${JSON.stringify(res)}`),
            (err: unknown) => say(`async-error:${errMsg(err)}`),
          );
      } else if ('waitForSteer' in step) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
          session.steered = () => {
            session.steered = undefined;
            resolve();
          };
        });
      } else if ('quotaUpdate' in step) {
        quota = step.quotaUpdate;
        await peer.notify('quota/status_update', quota);
      } else if ('exit' in step) {
        const code = step.exit;
        setTimeout(() => process.exit(code), step.afterMs ?? 0);
      } else if ('sleep' in step) {
        await sleep(step.sleep);
      } else if ('waitForCancel' in step) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        });
      }
    } catch (err) {
      await say(`error:${errMsg(err)}`);
    }
  }
}

function v1Capabilities(): Json {
  return (
    scenario.agentCapabilities ?? {
      loadSession: true,
      promptCapabilities: { image: scenario.images === true, embeddedContext: true },
      sessionCapabilities: {
        list: {},
        resume: {},
        close: {},
        delete: {},
        additionalDirectories: {},
        ...(scenario.sessionOptions ? { options: {} } : {}),
        ...(scenario.systemPrompt ? { systemPrompt: {} } : {}),
      },
      ...(scenario.mcp
        ? {
            mcpCapabilities: {
              http: !!scenario.mcp.http,
              sse: !!scenario.mcp.sse,
              ...(scenario.mcp.acp ? { acp: true } : {}),
            },
          }
        : {}),
      ...(scenario.quota ? { quota: {} } : {}),
    }
  );
}

function v2Capabilities(): Json {
  return (
    scenario.capabilities ?? {
      session: {
        prompt: { embeddedContext: {}, ...(scenario.images ? { image: {} } : {}) },
        delete: {},
        additionalDirectories: {},
        ...(scenario.sessionOptions ? { options: {} } : {}),
        ...(scenario.systemPrompt ? { systemPrompt: {} } : {}),
        ...(scenario.mcp
          ? {
              mcp: {
                ...(scenario.mcp.stdio ? { stdio: {} } : {}),
                ...(scenario.mcp.http ? { http: {} } : {}),
              },
            }
          : {}),
      },
      ...(scenario.quota ? { quota: {} } : {}),
    }
  );
}

interface ToolResult {
  content?: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}

function describeToolResult(transport: string, result: ToolResult | undefined): string {
  const image = result?.content?.find((c) => c.type === 'image');
  // #71: an image result (a browser screenshot) is described by its type and size.
  let text =
    result?.content?.find((c) => c.type === 'text')?.text ??
    (image
      ? `[image ${image.mimeType ?? '?'} ${Buffer.from(image.data ?? '', 'base64').length} bytes]`
      : '');
  try {
    text = JSON.stringify(JSON.parse(text));
  } catch {
    text = text.replace(/\n/g, ' ');
  }
  return `${result?.isError ? 'tool-error' : 'tool'}:${transport}:${text}`;
}

/** Runs a stdio MCP server, initializes (2025-11-25) and calls one tool; resolves with the call's result. */
function callStdioTool(
  server: Json,
  call: { name: string; arguments?: Json },
): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(
      ((server['env'] as { name: string; value: string }[] | undefined) ?? []).map((e) => [
        e.name,
        e.value,
      ]),
    );
    const child = spawn(String(server['command']), (server['args'] as string[] | undefined) ?? [], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('stdio MCP server timed out'));
    }, 10_000);
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const msg = JSON.parse(line) as {
          id?: unknown;
          result?: unknown;
          error?: { message: string };
        };
        if (msg.id === 1 && msg.error) reject(new Error(msg.error.message));
        if (msg.id === 1 && msg.result) {
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
          );
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: call.name, arguments: call.arguments ?? {} } })}\n`,
          );
        }
        if (msg.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result as ToolResult);
        }
      }
    });
    child.on('error', reject);
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'mock', version: '1' },
        },
      })}\n`,
    );
  });
}

async function callSunbeamTool(
  peer: Peer,
  sessionId: string,
  call: { name: string; arguments?: Json },
): Promise<string> {
  const servers = (sessions.get(sessionId)?.mcpServers ?? []) as Json[];
  const server = servers.find((s) => s['name'] === 'sunbeam');
  if (!server) return 'tool-missing';
  const transport = typeof server['type'] === 'string' ? server['type'] : 'stdio';
  const params = v1.withMcpRequestMeta(
    { name: call.name, arguments: call.arguments ?? {} },
    { clientInfo: { name: 'mock', version: '1' } },
  );
  try {
    if (transport === 'acp') {
      const outcome = (await peer.request('mcp/message', {
        serverId: server['serverId'],
        requestId: `r${nextMessage++}`,
        method: 'tools/call',
        params,
        sessionId,
      })) as { result?: ToolResult; error?: { message: string } };
      if (outcome.error) return `tool-error:acp:${outcome.error.message}`;
      return describeToolResult('acp', outcome.result);
    }
    if (transport === 'http') {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        // MCP 2026-07-28 HTTP: the envelope is mirrored in headers.
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': call.name,
      };
      for (const h of (server['headers'] as { name: string; value: string }[] | undefined) ?? [])
        headers[h.name] = h.value;
      const res = await fetch(String(server['url']), {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
      });
      const text = await res.text();
      const body = (
        res.headers.get('content-type')?.includes('text/event-stream')
          ? JSON.parse(
              text
                .split('\n')
                .find((l) => l.startsWith('data:'))
                ?.slice(5) ?? '{}',
            )
          : JSON.parse(text)
      ) as { result?: ToolResult; error?: { message: string } };
      if (body.error) return `tool-error:http:${body.error.message}`;
      return describeToolResult('http', body.result);
    }
    return describeToolResult('stdio', await callStdioTool(server, call));
  } catch (err) {
    return `tool-error:${transport}:${errMsg(err)}`;
  }
}

/**
 * Checks a setup request's `mcpServers` as an agent must (#66): advertised transports only (v1: stdio is baseline
 * and has no `type`), an absolute stdio `command`, unique names. Returns the list to keep, or an error message.
 */
function checkMcpServers(params: unknown, version: 1 | 2): { value?: unknown; error?: string } {
  const servers = (params as { mcpServers?: unknown } | null)?.mcpServers;
  if (servers === undefined) return {};
  if (!Array.isArray(servers)) return { error: 'mcpServers must be an array' };
  const names = new Set<string>();
  for (const raw of servers as Json[]) {
    const name = raw['name'];
    if (typeof name !== 'string' || names.has(name))
      return { error: `duplicate or missing MCP server name ${String(name)}` };
    names.add(name);
    const type =
      typeof raw['type'] === 'string' ? raw['type'] : version === 1 ? 'stdio' : undefined;
    const advertised =
      type === 'stdio'
        ? version === 1 || !!scenario.mcp?.stdio
        : !!scenario.mcp?.[type as 'http' | 'sse' | 'acp'];
    if (version === 2 && type === 'sse') return { error: 'sse is not a v2 MCP transport' };
    if (!advertised) return { error: `MCP transport ${type ?? '(none)'} is not supported` };
    if (type === 'stdio' && !isAbsolute(String(raw['command'])))
      return { error: `MCP server ${name}: command must be absolute` };
  }
  return { value: servers };
}

/**
 * Checks a setup request's `systemPrompt` as an agent must (#55): only when advertised, `append` mode only, and
 * non-empty text content. Returns it to keep with the session, or an invalid-params message.
 */
function checkSystemPrompt(params: unknown): { value?: unknown; error?: string } {
  const sp = (params as { systemPrompt?: unknown } | null)?.systemPrompt;
  if (sp === undefined || sp === null) return {};
  if (!scenario.systemPrompt) return { error: 'systemPrompt is not supported' };
  const { mode, content } = sp as { mode?: unknown; content?: unknown };
  if (mode !== 'append') return { error: `systemPrompt mode ${String(mode)} is not supported` };
  if (!Array.isArray(content) || !content.length) return { error: 'systemPrompt content is empty' };
  if (content.some((b) => (b as { type?: unknown }).type !== 'text'))
    return { error: 'systemPrompt content must be text' };
  return { value: sp };
}

/** Initial `configOptions` of a setup request (unstable; read raw), applied in order to the tracked options. */
function applyInitialOptions(params: unknown, config: Json[] | undefined): void {
  const entries = (params as { configOptions?: unknown }).configOptions;
  if (!scenario.sessionOptions || !Array.isArray(entries) || !config) return;
  for (const e of entries as Json[]) {
    const option = config.find((o) => o['id'] === e['configId'] || o['configId'] === e['configId']);
    if (option) option['currentValue'] = e['value'];
  }
}

/** A prompt block for `sayPromptBlocks` (#59). */
function describeBlock(raw: unknown): string {
  const b = raw as { type?: unknown; mimeType?: unknown; data?: unknown; uri?: unknown };
  if (b.type !== 'image') return String(b.type);
  let size = '?';
  if (b.mimeType === 'image/png' && typeof b.data === 'string') {
    // IHDR: width and height are big-endian at bytes 16 and 20.
    const png = Buffer.from(b.data, 'base64');
    if (png.length >= 24) size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
  }
  return `${String(b.mimeType)}:${size}${typeof b.uri === 'string' ? `@${b.uri}` : ''}`;
}

/** The text of a prompt's first block. */
function promptText(prompt: readonly unknown[]): string {
  const first = prompt[0] as { type?: unknown; text?: unknown } | undefined;
  return first?.type === 'text' && typeof first.text === 'string' ? first.text : '';
}

/** The reply of a command the agent serves itself, if the prompt is one. */
function commandReply(prompt: readonly unknown[]): string | undefined {
  const first = prompt[0] as { type?: unknown; text?: unknown } | undefined;
  if (first?.type !== 'text' || typeof first.text !== 'string') return undefined;
  const text = first.text;
  const key = Object.keys(scenario.commandReplies ?? {}).find(
    (k) => text === k || text.startsWith(`${k} `),
  );
  return key === undefined ? undefined : scenario.commandReplies?.[key];
}

function listResponse(cwd: string | null | undefined) {
  const created = [...sessions.entries()].map(([sessionId, s]) => ({ sessionId, cwd: s.cwd }));
  // `${cwd}` in scripted sessions is the requested folder, so tests can list sessions "in the workspace".
  const scripted = expand(scenario.listSessions ?? [], { cwd: cwd ?? '' });
  return { sessions: [...scripted, ...created].filter((s) => !cwd || s.cwd === cwd) };
}

/** Sends `afterSetup` updates shortly after the setup response (the SDK sends the response first). */
function afterSetup(
  version: 1 | 2,
  peer: Peer,
  sessionId: string,
  cwd: string,
  steps = scenario.afterSetup,
): void {
  const updates = expand((version === 1 ? steps?.v1 : steps?.v2) ?? [], {
    cwd,
    cwdUri: pathToFileURL(cwd).href,
    sessionId,
  });
  if (!updates.length) return;
  setTimeout(() => {
    void (async () => {
      for (const u of updates) {
        const { onSession, ...update } = u as Json & { onSession?: string };
        await peer.notify('session/update', { sessionId: onSession ?? sessionId, update });
      }
    })();
  }, 50);
}

// ---------------- v1 ----------------

/** #88: the client advertised `session.promptSuggestions` in `initialize`. */
let clientTakesSuggestions = false;

/** #88: the scenario's suggestions after a turn, when the client takes them. */
async function sendSuggestions(notify: (update: Json) => Promise<void>): Promise<void> {
  if (!scenario.promptSuggestions || !clientTakesSuggestions) return;
  await notify({
    sessionUpdate: 'prompt_suggestions_update',
    suggestions: scenario.promptSuggestions.map((text) => ({ prompt: [{ type: 'text', text }] })),
  });
}

/** v1 `initialize` answer; never comes with `initializeHangs` (#212). */
async function v1Initialized() {
  if (scenario.initializeHangs) await new Promise<never>(() => undefined);
  return {
    protocolVersion: scenario.misreportVersion ? 2 : 1,
    agentInfo: scenario.agentInfo ?? { name: 'mock-agent', title: 'Mock Agent', version: '1.0.0' },
    agentCapabilities: v1Capabilities(),
    authMethods: (scenario.authMethods ?? []) as v1.AuthMethod[],
    ...(scenario.steering ? { _meta: { steering: { supported: true } } } : {}),
  };
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null;
}

const v1Agent = v1
  .agent({ name: 'mock-agent-v1' })
  .onRequest(v1.methods.agent.initialize, async ({ params }) => {
    clientTakesSuggestions = isSet(params.clientCapabilities?.session?.promptSuggestions);
    return v1Initialized();
  })
  .onRequest(v1.methods.agent.authenticate, () => {
    authenticated = true;
    return {};
  })
  .onRequest(v1.methods.agent.session.new, ({ params, client }) => {
    if (!authenticated) throw v1.RequestError.authRequired();
    const sp = checkSystemPrompt(params);
    if (sp.error) throw v1.RequestError.invalidParams(undefined, sp.error);
    const mcp = checkMcpServers(params, 1);
    if (mcp.error) throw v1.RequestError.invalidParams(undefined, mcp.error);
    const sessionId = newSessionId();
    afterSetup(1, client, sessionId, params.cwd, scenario.afterNew);
    const config = scenario.configOptions
      ? (JSON.parse(JSON.stringify(scenario.configOptions)) as Json[])
      : undefined;
    sessions.set(sessionId, {
      cwd: params.cwd,
      config,
      systemPrompt: sp.value,
      mcpServers: mcp.value,
    });
    applyInitialOptions(params, config);
    return {
      sessionId,
      ...(config ? { configOptions: config as unknown as v1.SessionConfigOption[] } : {}),
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'plan', name: 'Plan' },
        ],
      },
    };
  })
  .onRequest(v1.methods.agent.session.load, async ({ params, client }) => {
    if (!v1Capabilities()['loadSession']) throw v1.RequestError.methodNotFound('session/load');
    const sp = checkSystemPrompt(params);
    if (sp.error) throw v1.RequestError.invalidParams(undefined, sp.error);
    const mcp = checkMcpServers(params, 1);
    if (mcp.error) throw v1.RequestError.invalidParams(undefined, mcp.error);
    sessions.set(params.sessionId, {
      cwd: params.cwd,
      systemPrompt: sp.value,
      mcpServers: mcp.value,
    });
    afterSetup(1, client, params.sessionId, params.cwd);
    if (scenario.replayDelayMs) await sleep(scenario.replayDelayMs);
    for (const update of expand(scenario.replay?.v1 ?? [], {
      cwd: params.cwd,
      sessionId: params.sessionId,
    })) {
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: update as v1.SessionUpdate,
      });
    }
    const refusal = scenario.loadRefusedWithPermission;
    if (refusal) {
      // Left open: the client cancels it when it closes the connection after the refusal.
      client
        .request('session/request_permission', {
          sessionId: params.sessionId,
          ...refusal.permission,
        })
        .catch(() => undefined);
      await sleep(refusal.delayMs ?? 200);
      throw v1.RequestError.internalError({ details: refusal.error });
    }
    return {};
  })
  .onRequest(v1.methods.agent.session.resume, ({ params, client }) => {
    if (scenario.resumeError)
      throw v1.RequestError.internalError({
        details: scenario.resumeError.replace('${sessionId}', params.sessionId),
      });
    const sp = checkSystemPrompt(params);
    if (sp.error) throw v1.RequestError.invalidParams(undefined, sp.error);
    const mcp = checkMcpServers(params, 1);
    if (mcp.error) throw v1.RequestError.invalidParams(undefined, mcp.error);
    sessions.set(params.sessionId, {
      cwd: params.cwd,
      systemPrompt: sp.value,
      mcpServers: mcp.value,
    });
    afterSetup(1, client, params.sessionId, params.cwd);
    return {};
  })
  .onRequest(v1.methods.agent.session.list, ({ params }) => listResponse(params.cwd))
  .onRequest(v1.methods.agent.session.close, ({ params }) => {
    sessions.get(params.sessionId)?.cancel?.();
    sessions.delete(params.sessionId);
    return {};
  })
  .onRequest(v1.methods.agent.session.delete, ({ params }) => {
    sessions.delete(params.sessionId);
    return {};
  })
  .onRequest(
    v1.methods.agent.quota.status,
    () => quotaStatus() as unknown as v1.QuotaStatusResponse,
  )
  .onRequest(v1.methods.agent.session.setMode, () => ({}))
  .onRequest(v1.methods.agent.session.setConfigOption, ({ params }) => {
    // Update the tracked option and answer with the full set (the client replaces its options with it).
    const session = sessions.get(params.sessionId);
    let config = session?.config ?? [];
    const option = config.find((o) => o['id'] === params.configId);
    const perModel =
      option?.['category'] === 'model' ? scenario.configByModel?.[String(params.value)] : undefined;
    if (session && perModel) {
      const previous = session.config;
      config = JSON.parse(JSON.stringify(perModel)) as Json[];
      for (const id of scenario.keepOnModelSwitch ?? []) {
        const kept = previous?.find((o) => o['id'] === id);
        const next = config.find((o) => o['id'] === id);
        if (kept && next) next['currentValue'] = kept['currentValue'];
      }
      for (const [id, value] of Object.entries(
        scenario.driftByModel?.[String(params.value)] ?? {},
      )) {
        const next = config.find((o) => o['id'] === id);
        if (next) next['currentValue'] = value;
      }
      session.config = config;
    }
    const target = config.find((o) => o['id'] === params.configId);
    if (target) target['currentValue'] = params.value;
    if (scenario.configAnswerEmpty) return { configOptions: [] };
    return { configOptions: config as unknown as v1.SessionConfigOption[] };
  })
  .onRequest(v1.methods.agent.session.prompt, async ({ params, client }) => {
    if (scenario.crashOnPrompt) process.exit(3);
    const session = sessions.get(params.sessionId);
    if (!session) throw v1.RequestError.sessionNotFound(params.sessionId);
    session.lastPrompt = params.prompt;
    const last = params.prompt.at(-1);
    const clear =
      last?.type === 'text' ? /^\/(clear|reset|new)(?!\S)/.exec(last.text)?.[1] : undefined;
    if (scenario.refuseClear && clear)
      throw v1.RequestError.invalidRequest(
        undefined,
        `/${clear} would start a new conversation that this session can't follow. Start a new session to clear the context.`,
      );
    const reply = commandReply(params.prompt);
    if (reply !== undefined) {
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      });
      return { stopReason: 'end_turn' };
    }
    const controller = new AbortController();
    session.cancel = () => {
      controller.abort();
    };
    await runSteps(1, client, params.sessionId, controller.signal);
    session.cancel = undefined;
    if (!controller.signal.aborted)
      await sendSuggestions((update) =>
        client.notify('session/update', {
          sessionId: params.sessionId,
          update: update as v1.SessionUpdate,
        }),
      );
    return {
      stopReason: controller.signal.aborted
        ? 'cancelled'
        : ((scenario.stopReason ?? 'end_turn') as v1.StopReason),
    };
  })
  .onNotification(v1.methods.agent.session.cancel, ({ params }) =>
    scenario.ignoreCancel ? undefined : sessions.get(params.sessionId)?.cancel?.(),
  )
  .onRequest(
    '_session/steering',
    (raw: unknown) => raw as { sessionId: string; prompt: unknown[]; _meta?: Json | null },
    async ({ params, client }) => {
      if (!scenario.steering) throw v1.RequestError.methodNotFound('_session/steering');
      if (scenario.steeringError) throw new Error('Steering is not available right now');
      const session = sessions.get(params.sessionId);
      if (!session) throw v1.RequestError.sessionNotFound(params.sessionId);
      const text = promptText(params.prompt);
      if (session.cancel) {
        // A turn is running: inject (v1 agents do not echo the steered message).
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `steered:${text}` },
          },
        });
        session.steered?.(text);
        return { outcome: 'injected' };
      }
      const steering = (params._meta?.['steering'] ?? undefined) as Json | undefined;
      if (steering?.['idleBehavior'] === 'promptRequired')
        return { outcome: 'promptRequired', reason: 'noRunningTurn' };
      return { outcome: 'startedNewTurn' };
    },
  );

// ---------------- v2 ----------------

function v2Initialized() {
  return {
    protocolVersion: 2,
    info: scenario.agentInfo ?? { name: 'mock-agent', title: 'Mock Agent', version: '2.0.0' },
    capabilities: v2Capabilities(),
    authMethods: (scenario.authMethods ?? []) as v2.AuthMethod[],
  };
}

const v2Agent = v2
  .agent({ name: 'mock-agent-v2' })
  .onRequest(v2.methods.agent.initialize, ({ params }) => {
    clientTakesSuggestions = isSet(params.capabilities?.session?.promptSuggestions);
    return v2Initialized();
  })
  .onRequest(v2.methods.agent.auth.login, () => {
    authenticated = true;
    return {};
  })
  .onRequest(v2.methods.agent.auth.logout, () => {
    authenticated = !scenario.requireAuth;
    return {};
  })
  .onRequest(v2.methods.agent.session.new, ({ params, client }) => {
    if (!authenticated) throw v2.RequestError.authRequired();
    const sp = checkSystemPrompt(params);
    if (sp.error) throw v2.RequestError.invalidParams(undefined, sp.error);
    const mcp = checkMcpServers(params, 2);
    if (mcp.error) throw v2.RequestError.invalidParams(undefined, mcp.error);
    const sessionId = newSessionId();
    afterSetup(2, client, sessionId, params.cwd, scenario.afterNew);
    sessions.set(sessionId, { cwd: params.cwd, systemPrompt: sp.value, mcpServers: mcp.value });
    return { sessionId };
  })
  .onRequest(v2.methods.agent.session.resume, async ({ params, client }) => {
    const sp = checkSystemPrompt(params);
    if (sp.error) throw v2.RequestError.invalidParams(undefined, sp.error);
    const mcp = checkMcpServers(params, 2);
    if (mcp.error) throw v2.RequestError.invalidParams(undefined, mcp.error);
    sessions.set(params.sessionId, {
      cwd: params.cwd,
      systemPrompt: sp.value,
      mcpServers: mcp.value,
    });
    if (params.replayFrom) {
      for (const update of expand(scenario.replay?.v2 ?? [], {
        cwd: params.cwd,
        sessionId: params.sessionId,
      })) {
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: update as v2.SessionUpdate,
        });
      }
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'replay_complete' },
      });
    }
    await client.notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle' },
    });
    afterSetup(2, client, params.sessionId, params.cwd);
    return {};
  })
  .onRequest(v2.methods.agent.session.list, ({ params }) => listResponse(params.cwd))
  .onRequest(v2.methods.agent.session.close, ({ params }) => {
    sessions.get(params.sessionId)?.cancel?.();
    sessions.delete(params.sessionId);
    return {};
  })
  .onRequest(v2.methods.agent.session.delete, ({ params }) => {
    sessions.delete(params.sessionId);
    return {};
  })
  .onRequest(v2.methods.agent.session.setConfigOption, () => ({ configOptions: [] }))
  .onRequest(
    v2.methods.agent.quota.status,
    () => quotaStatus() as unknown as v2.QuotaStatusResponse,
  )
  .onRequest(v2.methods.agent.session.prompt, ({ params, client }) => {
    if (scenario.crashOnPrompt) process.exit(3);
    const session = sessions.get(params.sessionId);
    if (!session) throw v2.RequestError.sessionNotFound(params.sessionId);
    session.lastPrompt = params.prompt;
    const messageId = `user-${nextMessage++}`;
    if (session.cancel) {
      // A prompt during active work is inserted into it (#84): steering, as Claude Agent ACP and Codex ACP do.
      const text = promptText(params.prompt);
      setTimeout(() => {
        void (async () => {
          const notify = (update: Json) =>
            client.notify('session/update', {
              sessionId: params.sessionId,
              update: update as v2.SessionUpdate,
            });
          await notify({ sessionUpdate: 'user_message', messageId, content: params.prompt });
          await notify({
            sessionUpdate: 'agent_message',
            messageId: `reply-${messageId}`,
            content: [{ type: 'text', text: `steered:${text}` }],
          });
          session.steered?.(text);
        })();
      }, 20);
      return { messageId };
    }
    const controller = new AbortController();
    session.cancel = () => {
      controller.abort();
    };
    // v2: respond on insertion; the turn runs afterwards and ends with an idle state_update.
    void (async () => {
      const notify = (update: Json) =>
        client.notify('session/update', {
          sessionId: params.sessionId,
          update: update as v2.SessionUpdate,
        });
      await notify({ sessionUpdate: 'user_message', messageId, content: params.prompt });
      await notify({ sessionUpdate: 'state_update', state: 'running' });
      const reply = commandReply(params.prompt);
      if (reply !== undefined)
        await notify({
          sessionUpdate: 'agent_message',
          messageId: `reply-${messageId}`,
          content: [{ type: 'text', text: reply }],
        });
      else await runSteps(2, client, params.sessionId, controller.signal);
      session.cancel = undefined;
      if (!controller.signal.aborted) await sendSuggestions(notify);
      await notify({
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason: controller.signal.aborted ? 'cancelled' : (scenario.stopReason ?? 'end_turn'),
      });
    })().catch((err: unknown) => process.stderr.write(`mock prompt failed: ${errMsg(err)}\n`));
    return { messageId };
  })
  .onNotification(v2.methods.agent.session.cancel, ({ params }) =>
    scenario.ignoreCancel ? undefined : sessions.get(params.sessionId)?.cancel?.(),
  );

// ---------------- wiring ----------------

const router = v2.agentProtocolRouter();
if (scenario.protocolVersions.includes(1)) router.withV1(v1Agent);
if (scenario.protocolVersions.includes(2)) router.withV2(v2Agent);

const stream = v2.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
);
const connection = router.connect(stream);
void connection.closed.then(() => process.exit(0));
