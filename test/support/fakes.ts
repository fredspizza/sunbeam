/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type FileAccess } from '../../src/acp/ClientHandlers';
import { type InteractionBroker } from '../../src/acp/InteractionBroker';
import { type LogSink } from '../../src/acp/TrafficLog';
import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from '../../src/acp/types';
import { type Logger } from '../../src/util/logger';

/** Node-fs FileAccess for tests outside VS Code. */
export class NodeFileAccess implements FileAccess {
  readText(p: string): Promise<string> {
    return fs.readFile(p, 'utf8');
  }
  async writeText(p: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content, 'utf8');
  }
}

/** Broker that answers from a script and records what it was asked. */
export class ScriptedBroker implements InteractionBroker {
  readonly permissions: PermissionRequest[] = [];
  readonly elicitations: ElicitationRequest[] = [];
  /** Option ID to select, or `'wait'` to block until answered (`answerWaiting`) or cancelled. */
  permissionAnswer = 'allow';
  elicitationAnswer: ElicitationResult = { action: 'accept', content: { color: 'blue' } };
  private readonly waiting: ((outcome: PermissionOutcome) => void)[] = [];

  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> {
    this.permissions.push(request);
    if (this.permissionAnswer !== 'wait') {
      return Promise.resolve({ outcome: 'selected', optionId: this.permissionAnswer });
    }
    return new Promise((resolve) => {
      if (signal.aborted) resolve({ outcome: 'cancelled' });
      this.waiting.push(resolve);
      signal.addEventListener(
        'abort',
        () => {
          resolve({ outcome: 'cancelled' });
        },
        { once: true },
      );
    });
  }

  /** Answers the permission requests waiting (`permissionAnswer = 'wait'`) with `optionId`. */
  answerWaiting(optionId: string): void {
    for (const resolve of this.waiting.splice(0)) resolve({ outcome: 'selected', optionId });
  }

  elicit(request: ElicitationRequest, _signal?: AbortSignal): Promise<ElicitationResult> {
    this.elicitations.push(request);
    return Promise.resolve(this.elicitationAnswer);
  }
}

export class MemorySink implements LogSink {
  readonly lines: string[] = [];
  shown = false;
  disposed = false;
  info(m: string) {
    this.lines.push(`info ${m}`);
  }
  warn(m: string) {
    this.lines.push(`warn ${m}`);
  }
  error(m: string) {
    this.lines.push(`error ${m}`);
  }
  show() {
    this.shown = true;
  }
  dispose() {
    this.disposed = true;
  }
  get text(): string {
    return this.lines.join('\n');
  }
}

export class MemoryLogger implements Logger {
  readonly lines: string[] = [];
  info = (m: string) => void this.lines.push(`info ${m}`);
  warn = (m: string) => void this.lines.push(`warn ${m}`);
  error = (m: string) => void this.lines.push(`error ${m}`);
  debug = (m: string) => void this.lines.push(`debug ${m}`);
}

/** Polls until `predicate` is true or the timeout elapses. */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  what = 'condition',
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
