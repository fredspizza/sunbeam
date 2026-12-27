/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Loopback HTTP host for the built-in Sunbeam MCP server (#66): the fallback for agents without MCP over ACP that
 * advertise `http`, and the endpoint the stdio bridge relays to. One listener per window on 127.0.0.1 (random
 * port, started on first use); one route and bearer token per registration, so a token only reaches the session
 * it was issued for. Serves MCP 2026-07-28 clients, and 2025-era clients without sessions (`createMcpHandler`).
 * No VS Code API.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { type McpServerFactory } from '../acp/types';
import { errorMessage, type Logger } from '../util/logger';

/** Largest request body read (the MCP SDK's own default bound is 4 MiB). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface LoopbackRegistration {
  /** `http://127.0.0.1:<port>/mcp/<id>` */
  url: string;
  /** Bearer token for this route only. */
  token: string;
  dispose(): Promise<void>;
}

interface Route {
  token: Buffer;
  handler: McpHttpHandler;
}

function sameSecret(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class LoopbackMcpServer {
  private server: http.Server | undefined;
  private listening: Promise<number> | undefined;
  private readonly routes = new Map<string, Route>();

  constructor(private readonly logger: Logger) {}

  /** Adds a route serving `factory`'s server; starts the listener on first use. */
  async register(factory: McpServerFactory): Promise<LoopbackRegistration> {
    const port = await this.listen();
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const handler = createMcpHandler(() => factory(), {
      legacy: 'stateless',
      onerror: (err) => {
        this.logger.debug(`Sunbeam MCP (HTTP): ${err.message}`);
      },
      logger: {
        debug: (...args: unknown[]) => {
          this.logger.debug(`Sunbeam MCP (HTTP): ${args.map(String).join(' ')}`);
        },
        warn: (...args: unknown[]) => {
          this.logger.warn(`Sunbeam MCP (HTTP): ${args.map(String).join(' ')}`);
        },
      },
    });
    this.routes.set(id, { token: Buffer.from(token), handler });
    return {
      url: `http://127.0.0.1:${port}/mcp/${id}`,
      token,
      dispose: async () => {
        if (this.routes.delete(id)) await handler.close();
      },
    };
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handle(req, res, (server.address() as AddressInfo).port);
      });
      const failed = (err: Error) => {
        // Not kept: the next setup tries to listen again instead of failing until the window reloads.
        this.listening = undefined;
        server.close();
        reject(err);
      };
      server.once('error', failed);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', failed);
        server.on('error', (err) => {
          this.logger.warn(`Sunbeam MCP (HTTP): ${errorMessage(err)}`);
        });
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
    return this.listening;
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    port: number,
  ): Promise<void> {
    const reply = (status: number, text: string) => {
      res.writeHead(status, { 'content-type': 'text/plain' }).end(text);
    };
    try {
      // DNS rebinding and browsers: only our own host name, and no web origin at all.
      const host = req.headers.host;
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        reply(403, 'Forbidden');
        return;
      }
      if (req.headers.origin !== undefined) {
        reply(403, 'Forbidden');
        return;
      }
      const match = /^\/mcp\/([0-9a-f-]{36})(?:\?.*)?$/.exec(req.url ?? '');
      const route = match ? this.routes.get(match[1] ?? '') : undefined;
      if (!route) {
        reply(404, 'Not found');
        return;
      }
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      if (!auth || !sameSecret(Buffer.from(auth[1] ?? ''), route.token)) {
        reply(401, 'Unauthorized');
        return;
      }

      let body: Buffer | undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        body = await readBody(req);
        if (!body) {
          reply(413, 'Request body too large');
          return;
        }
      }
      const aborted = new AbortController();
      res.on('close', () => {
        aborted.abort();
      });
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      const response = await route.handler.fetch(
        new Request(`http://127.0.0.1:${port}${req.url ?? '/'}`, {
          method: req.method ?? 'POST',
          headers,
          ...(body ? { body: new Uint8Array(body) } : {}),
          signal: aborted.signal,
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (!response.body) {
        res.end();
        return;
      }
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (aborted.signal.aborted) break;
        res.write(chunk);
      }
      res.end();
    } catch (err) {
      this.logger.warn(`Sunbeam MCP (HTTP): request failed: ${errorMessage(err)}`);
      if (!res.headersSent) reply(500, 'Internal error');
      else res.destroy();
    }
  }

  async dispose(): Promise<void> {
    const routes = [...this.routes.values()];
    this.routes.clear();
    await Promise.all(routes.map((r) => r.handler.close()));
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }
}
