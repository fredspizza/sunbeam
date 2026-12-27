/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Remembered sign-in methods (#13). Some agents (Antigravity ACP) answer every new connection with "auth
 * required" until the client calls `authenticate` with a method, even when their own stored credentials are
 * valid. We remember the last `agent`-type method that worked per harness — only its ID, never credentials —
 * and use it on the next auth-required error, falling back to asking the user.
 */
import { type AuthMethodInfo } from './types';

export const AUTH_METHODS_KEY = 'sunbeam.authMethods';

/** Persistent harness ID → method ID map (the extension's `globalState`). */
export interface AuthMethodStore {
  get(harnessId: string): string | undefined;
  set(harnessId: string, methodId: string | undefined): Promise<void>;
}

/** The parts of a connection the handler uses. */
interface AuthConnection {
  readonly harnessId: string;
  authenticate(methodId: string): Promise<void>;
}

/** Asking the user: pick a method (undefined = cancelled), then run it (true = signed in). */
export interface AuthUi<C extends AuthConnection = AuthConnection> {
  pick(connection: C, methods: AuthMethodInfo[]): Promise<AuthMethodInfo | undefined>;
  run(connection: C, method: AuthMethodInfo): Promise<boolean>;
}

/** A `Memento` (or anything like it) as an `AuthMethodStore`; stored data is validated, not trusted. */
export function mementoAuthStore(memento: {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void>;
}): AuthMethodStore & { all(): Record<string, string> } {
  const all = (): Record<string, string> => {
    const raw = memento.get(AUTH_METHODS_KEY);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === 'string',
      ),
    );
  };
  return {
    all,
    get: (harnessId) => all()[harnessId],
    set: async (harnessId, methodId) => {
      const next = Object.fromEntries(Object.entries(all()).filter(([id]) => id !== harnessId));
      if (methodId !== undefined) next[harnessId] = methodId;
      await memento.update(AUTH_METHODS_KEY, next);
    },
  };
}

/**
 * #212: an `AuthHandler` for harness probes. It signs in with the harness's remembered method only and never asks
 * the user. A failure leaves the remembered method alone (a background probe must not make the next session ask);
 * the next real session's handler deals with it.
 */
export function rememberedOnlyAuthHandler(
  store: Pick<AuthMethodStore, 'get'>,
  log: (message: string) => void = () => undefined,
): (connection: AuthConnection, methods: AuthMethodInfo[]) => Promise<boolean> {
  return async (connection, methods) => {
    const harnessId = connection.harnessId;
    const rememberedId = store.get(harnessId);
    const method =
      rememberedId === undefined
        ? undefined
        : methods.find((m) => m.id === rememberedId && m.type === 'agent');
    if (!method) return false;
    try {
      await connection.authenticate(method.id);
      log(`${harnessId}: probe signed in with the remembered method "${method.id}"`);
      return true;
    } catch (err) {
      log(
        `${harnessId}: probe sign-in with the remembered method "${method.id}" failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  };
}

/**
 * An `AuthHandler` that signs in with the harness's remembered method first. Requests are queued per harness,
 * so connections that start together (startup reconnect) show one picker, then reuse what it remembered. A
 * cancelled picker also cancels the requests that were waiting behind it.
 */
export function rememberingAuthHandler<C extends AuthConnection>(
  store: AuthMethodStore,
  ui: AuthUi<C>,
  log: (message: string) => void = () => undefined,
): (connection: C, methods: AuthMethodInfo[]) => Promise<boolean> {
  const queues = new Map<string, Promise<unknown>>();
  const cancelledUpTo = new Map<string, number>();
  let seq = 0;

  const attempt = async (
    connection: C,
    methods: AuthMethodInfo[],
    ticket: number,
  ): Promise<boolean> => {
    const harnessId = connection.harnessId;
    const rememberedId = store.get(harnessId);
    if (rememberedId !== undefined) {
      const method = methods.find((m) => m.id === rememberedId && m.type === 'agent');
      if (!method) {
        log(`${harnessId}: the remembered sign-in method "${rememberedId}" is no longer offered`);
        await store.set(harnessId, undefined);
      } else {
        try {
          await connection.authenticate(method.id);
          log(`${harnessId}: signed in with the remembered method "${method.id}"`);
          return true;
        } catch (err) {
          log(
            `${harnessId}: signing in with the remembered method "${method.id}" failed, asking instead: ${err instanceof Error ? err.message : String(err)}`,
          );
          await store.set(harnessId, undefined);
        }
      }
    }
    if (ticket <= (cancelledUpTo.get(harnessId) ?? 0)) return false;
    const picked = await ui.pick(connection, methods);
    if (!picked) {
      cancelledUpTo.set(harnessId, seq);
      return false;
    }
    const ok = await ui.run(connection, picked);
    if (ok && picked.type === 'agent') await store.set(harnessId, picked.id);
    return ok;
  };

  return (connection, methods) => {
    const ticket = ++seq;
    const previous = queues.get(connection.harnessId) ?? Promise.resolve();
    const result = previous.then(() => attempt(connection, methods, ticket));
    queues.set(
      connection.harnessId,
      result.catch(() => undefined),
    );
    return result;
  };
}
