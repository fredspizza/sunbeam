/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * stdio ↔ loopback HTTP relay for the built-in Sunbeam MCP server (#66), bundled as `dist/mcpBridge.js`. Agents
 * that accept only stdio MCP servers launch it (with VS Code's own runtime, `ELECTRON_RUN_AS_NODE=1`); it reads
 * newline-delimited JSON-RPC on stdin, POSTs each message to `SUNBEAM_MCP_URL` with `SUNBEAM_MCP_TOKEN`, and
 * writes every JSON-RPC message of the reply (JSON or SSE) to stdout. Stand-alone: no VS Code API, no imports
 * from the extension, so it stays small.
 */
import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

export interface BridgeOptions {
  url: string;
  token: string;
  input: NodeJS.ReadableStream;
  write: (line: string) => void;
  fetch?: typeof fetch;
}

/** JSON-RPC messages in an SSE body: the `data:` lines of each event, joined. */
export function sseMessages(body: string): unknown[] {
  const out: unknown[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // Not JSON (e.g. a priming event); skip.
    }
  }
  return out;
}

/** The `_meta` key a 2026-07-28 (modern) request names its protocol version under. */
const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

/** Methods whose `Mcp-Name` header mirrors a `params` field (MCP 2026-07-28 HTTP transport). */
const MCP_NAME_SOURCE: Readonly<Record<string, string>> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
};

function asObject(v: unknown): Json | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
}

/**
 * A header value as MCP writes it: plain when it is visible ASCII without surrounding spaces, else
 * `=?base64?<UTF-8 bytes>?=`.
 */
export function mcpHeaderValue(value: string): string {
  const plain =
    /^[\x20-\x7e]*$/.test(value) &&
    value.trim() === value &&
    !(value.startsWith('=?base64?') && value.endsWith('?='));
  return plain ? value : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/**
 * The standard headers HTTP needs for one JSON-RPC message. A modern message names its version in
 * `params._meta`; its `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` are derived from it. Any other message
 * is 2025-era traffic and carries the version negotiated in `initialize`, if any.
 */
export function mcpHeaders(message: Json, negotiated: string | undefined): Record<string, string> {
  const method = message['method'];
  const params = asObject(message['params']);
  const claimed = asObject(params?.['_meta'])?.[PROTOCOL_VERSION_META_KEY];
  if (typeof claimed !== 'string' || typeof method !== 'string')
    return negotiated ? { 'mcp-protocol-version': negotiated } : {};
  const headers: Record<string, string> = {
    'mcp-protocol-version': claimed,
    'mcp-method': method,
  };
  const field = Object.hasOwn(MCP_NAME_SOURCE, method) ? MCP_NAME_SOURCE[method] : undefined;
  const name = field ? params?.[field] : undefined;
  if (typeof name === 'string') headers['mcp-name'] = mcpHeaderValue(name);
  return headers;
}

function errorReply(id: unknown, message: string): Json {
  return { jsonrpc: '2.0', id, error: { code: -32603, message } };
}

/** Relays until `input` ends and every request is answered. */
export async function runBridge(o: BridgeOptions): Promise<void> {
  const doFetch = o.fetch ?? fetch;
  // 2025-era clients negotiate a version in `initialize`; later HTTP requests must name it in a header. Modern
  // (2026-07-28) clients name it in every request instead (`mcpHeaders`).
  let protocolVersion: string | undefined;
  const pending = new Set<Promise<void>>();

  const relay = async (line: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      o.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }),
      );
      return;
    }
    // A message is an object (or a batch array); `null`, numbers and strings are answered, not relayed.
    if (parsed === null || typeof parsed !== 'object') {
      o.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        }),
      );
      return;
    }
    const message = parsed as Json;
    const id = message['id'];
    const isRequest = id !== undefined && typeof message['method'] === 'string';
    try {
      const res = await doFetch(o.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${o.token}`,
          ...mcpHeaders(message, protocolVersion),
        },
        body: line,
      });
      const type = res.headers.get('content-type') ?? '';
      const text = await res.text();
      let replies: unknown[] = [];
      if (type.includes('text/event-stream')) replies = sseMessages(text);
      else if (type.includes('application/json') && text) {
        const parsed = JSON.parse(text) as unknown;
        replies = Array.isArray(parsed) ? parsed : [parsed];
      }
      if (!replies.length && isRequest && !res.ok)
        replies = [errorReply(id, `Sunbeam MCP: HTTP ${res.status} ${text.slice(0, 200)}`.trim())];
      for (const r of replies) {
        if (message['method'] === 'initialize') {
          const v = ((r as Json)['result'] as Json | undefined)?.['protocolVersion'];
          if (typeof v === 'string') protocolVersion = v;
        }
        o.write(JSON.stringify(r));
      }
    } catch (err) {
      if (isRequest)
        o.write(JSON.stringify(errorReply(id, `Sunbeam MCP unreachable: ${String(err)}`)));
    }
  };

  const lines = createInterface({ input: o.input, crlfDelay: Infinity });
  for await (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // Never let one message end the bridge (an unhandled rejection would exit the process).
    const p = relay(line)
      .catch((err: unknown) => {
        process.stderr.write(`mcpBridge: ${String(err)}\n`);
      })
      .finally(() => pending.delete(p));
    pending.add(p);
  }
  await Promise.all(pending);
}

if (require.main === module) {
  const url = process.env['SUNBEAM_MCP_URL'];
  const token = process.env['SUNBEAM_MCP_TOKEN'];
  if (!url || !token) {
    process.stderr.write('mcpBridge: SUNBEAM_MCP_URL and SUNBEAM_MCP_TOKEN are required\n');
    process.exit(2);
  }
  void runBridge({
    url,
    token,
    input: process.stdin,
    write: (line) => process.stdout.write(`${line}\n`),
  }).then(() => process.exit(0));
}
