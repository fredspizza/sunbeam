/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** A minimal MCP client for unit tests: JSON-RPC through the stdio bridge to a loopback registration. */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runBridge } from '../../src/mcp/bridge/stdioBridge';
import { type LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';

export interface ToolResult {
  isError?: boolean;
  content: { text: string }[];
}

/** An MCP client over the stdio bridge to a loopback registration (2025-era, as in the #66 tests). */
export async function connect(
  loopback: LoopbackMcpServer,
  factory: Parameters<LoopbackMcpServer['register']>[0],
) {
  const reg = await loopback.register(factory);
  const input = new PassThrough();
  const replies = new Map<number, { result?: Record<string, unknown>; error?: unknown }>();
  // `close()` aborts requests still in flight: the bridge waits for every answer, so a tool call that never
  // answers would otherwise keep `close()` (and the loopback server behind it) open forever (#196).
  const closing = new AbortController();
  const done = runBridge({
    url: reg.url,
    token: reg.token,
    input,
    fetch: (url, init) => fetch(url, { ...init, signal: closing.signal }),
    write: (l) => {
      const m = JSON.parse(l) as { id: number; result?: Record<string, unknown>; error?: unknown };
      replies.set(m.id, m);
    },
  });
  let nextId = 1;
  const request = async (method: string, params?: unknown) => {
    const id = nextId++;
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
    );
    for (let i = 0; i < 400 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 10));
    const reply = replies.get(id);
    assert.ok(reply, `no reply to ${method}`);
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result ?? {};
  };
  await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return {
    tools: async () =>
      ((await request('tools/list'))['tools'] as { name: string }[]).map((t) => t.name).sort(),
    call: async (name: string, args: Record<string, unknown> = {}) =>
      (await request('tools/call', { name, arguments: args })) as unknown as ToolResult,
    close: async () => {
      input.end();
      closing.abort();
      await done;
      await reg.dispose();
    },
  };
}
