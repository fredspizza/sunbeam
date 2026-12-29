/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { errorMessage } from '../util/logger';
import { type AcpConnection, type AuthHandler } from './AcpConnection';
import { mementoAuthStore, rememberedOnlyAuthHandler, rememberingAuthHandler } from './authMemory';
import { type AuthMethodInfo } from './types';

const CONTINUE = 'I have logged in';

/**
 * The auth handler: the harness's remembered method first (#13), else the user picks one of the agent's
 * methods. `agent` methods call `authenticate` / `auth/login`; `terminal` methods run the agent's own login
 * flow in a VS Code terminal. Credentials never pass through us; only the chosen method ID is remembered.
 */
export function createAuthHandler(
  globalState: vscode.Memento,
  log: (message: string) => void,
): AuthHandler {
  return rememberingAuthHandler<AcpConnection>(
    mementoAuthStore(globalState),
    { pick: pickAuthMethod, run: runAuthMethod },
    log,
  );
}

/** #212: harness probes sign in with the remembered method only; they never ask the user. */
export function createProbeAuthHandler(
  globalState: vscode.Memento,
  log: (message: string) => void,
): AuthHandler {
  return rememberedOnlyAuthHandler(mementoAuthStore(globalState), log);
}

async function pickAuthMethod(
  connection: AcpConnection,
  methods: AuthMethodInfo[],
): Promise<AuthMethodInfo | undefined> {
  const picked = await vscode.window.showQuickPick(
    methods.map((m) => ({
      label: m.name,
      ...(m.type === 'terminal' ? { description: 'in a terminal' } : {}),
      ...(m.description ? { detail: m.description } : {}),
      method: m,
    })),
    {
      title: `${connection.displayName} requires authentication`,
      placeHolder: 'Choose how to sign in',
      ignoreFocusOut: true,
    },
  );
  return picked?.method;
}

async function runAuthMethod(connection: AcpConnection, method: AuthMethodInfo): Promise<boolean> {
  if (method.type === 'terminal') {
    const launch = connection.launch;
    const terminal = vscode.window.createTerminal({
      name: `${connection.displayName}: ${method.name}`,
      shellPath: launch.command,
      shellArgs: [...launch.args, ...(method.args ?? [])],
      cwd: connection.processCwd,
      env: { ...launch.env, ...method.env },
    });
    terminal.show();
    const choice = await vscode.window.showInformationMessage(
      `Complete "${method.name}" in the terminal, then continue.`,
      CONTINUE,
    );
    return choice === CONTINUE;
  }
  if (method.type !== 'agent') {
    void vscode.window.showErrorMessage(`Unsupported authentication method type "${method.type}".`);
    return false;
  }
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Signing in to ${connection.displayName}…`,
      },
      () => connection.authenticate(method.id),
    );
    return true;
  } catch (err) {
    void vscode.window.showErrorMessage(`Authentication failed: ${errorMessage(err)}`);
    return false;
  }
}

/**
 * "Forget Remembered Sign-in Methods…": pick harnesses whose remembered method to drop, so the next
 * auth-required error asks again (e.g. to switch accounts).
 */
export async function forgetAuthMethods(
  globalState: vscode.Memento,
  displayName: (harnessId: string) => string | undefined,
): Promise<void> {
  const store = mementoAuthStore(globalState);
  const entries = Object.entries(store.all());
  if (!entries.length) {
    void vscode.window.showInformationMessage('No sign-in methods are remembered.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    entries.map(([harnessId, methodId]) => ({
      label: displayName(harnessId) ?? harnessId,
      description: methodId,
      picked: true,
      harnessId,
    })),
    {
      title: 'Forget remembered sign-in methods',
      placeHolder: 'The next sign-in for these harnesses asks again',
      canPickMany: true,
    },
  );
  if (!picked?.length) return;
  for (const p of picked) await store.set(p.harnessId, undefined);
  void vscode.window.showInformationMessage(
    `Forgot the sign-in method of ${picked.map((p) => p.label).join(', ')}.`,
  );
}
