/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { toText } from '../util/text';
import { whenAborted, type InteractionBroker } from './InteractionBroker';
import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from './types';

const CANCELLED = Symbol('cancelled');

const KIND_ICON: Record<string, string> = {
  allow_once: '$(check)',
  allow_always: '$(check-all)',
  reject_once: '$(close)',
  reject_always: '$(circle-slash)',
};

/** Shows a QuickPick and resolves with the picked item, or undefined when dismissed/aborted. */
function pick<T extends vscode.QuickPickItem>(
  items: T[],
  options: { title: string; placeholder?: string | undefined },
  signal: AbortSignal,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<T>();
    qp.title = options.title;
    qp.placeholder = options.placeholder;
    qp.items = items;
    qp.ignoreFocusOut = true;
    let done = false;
    const finish = (value: T | undefined) => {
      if (done) return;
      done = true;
      resolve(value);
      qp.dispose();
    };
    qp.onDidAccept(() => {
      finish(qp.selectedItems[0]);
    });
    qp.onDidHide(() => {
      finish(undefined);
    });
    void whenAborted(signal).then(() => {
      finish(undefined);
    });
    qp.show();
  });
}

function input(
  options: {
    title: string;
    prompt?: string | undefined;
    value?: string | undefined;
    validate?: (v: string) => string | undefined;
  },
  signal: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const box = vscode.window.createInputBox();
    box.title = options.title;
    box.prompt = options.prompt;
    box.value = options.value ?? '';
    box.ignoreFocusOut = true;
    let done = false;
    const finish = (value: string | undefined) => {
      if (done) return;
      done = true;
      resolve(value);
      box.dispose();
    };
    box.onDidChangeValue((v) => (box.validationMessage = options.validate?.(v)));
    box.onDidAccept(() => {
      if (options.validate?.(box.value)) return;
      finish(box.value);
    });
    box.onDidHide(() => {
      finish(undefined);
    });
    void whenAborted(signal).then(() => {
      finish(undefined);
    });
    box.show();
  });
}

/** Phase-1 broker: non-modal QuickPicks / InputBoxes. Dismissing a permission picker counts as cancelled. */
export class QuickPickInteractionBroker implements InteractionBroker {
  constructor(private readonly sessionLabel: (sessionId: string) => string) {}

  async requestPermission(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionOutcome> {
    const items = request.options.map((o) => ({
      label: `${KIND_ICON[o.kind] ?? ''} ${o.name}`.trim(),
      description: o.kind,
      optionId: o.optionId,
    }));
    const picked = await pick(
      items,
      {
        title: `Permission requested — ${this.sessionLabel(request.sessionId)}`,
        placeholder: request.description
          ? `${request.title}: ${request.description}`
          : request.title,
      },
      signal,
    );
    return picked ? { outcome: 'selected', optionId: picked.optionId } : { outcome: 'cancelled' };
  }

  async elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult> {
    const title = `${this.sessionLabel(request.sessionId ?? '')}: ${request.message}`;
    if (request.mode === 'url' && request.url) {
      const choice = await pick(
        [
          { label: '$(link-external) Open', action: 'accept' as const },
          { label: '$(close) Decline', action: 'decline' as const },
        ],
        { title, placeholder: request.url },
        signal,
      );
      if (!choice) return { action: 'cancel' };
      if (choice.action === 'accept') await vscode.env.openExternal(vscode.Uri.parse(request.url));
      return { action: choice.action };
    }
    if (request.mode !== 'form') return { action: 'decline' };

    const content: Record<string, unknown> = {};
    const required = new Set(request.requestedSchema?.required ?? []);
    for (const [key, schema] of Object.entries(request.requestedSchema?.properties ?? {})) {
      const label = typeof schema['title'] === 'string' ? schema['title'] : key;
      const fieldTitle = `${title} — ${label}${required.has(key) ? ' (required)' : ''}`;
      const value = await this.askField(schema, fieldTitle, required.has(key), signal);
      if (signal.aborted || value === CANCELLED) return { action: 'cancel' };
      if (value !== undefined) content[key] = value;
    }
    return { action: 'accept', content };
  }

  private async askField(
    schema: Record<string, unknown>,
    title: string,
    isRequired: boolean,
    signal: AbortSignal,
  ): Promise<unknown> {
    const description =
      typeof schema['description'] === 'string' ? schema['description'] : undefined;
    const type = schema['type'];
    const enumValues = Array.isArray(schema['enum'])
      ? (schema['enum'] as unknown[]).map(String)
      : undefined;
    const oneOf = Array.isArray(schema['oneOf'])
      ? (schema['oneOf'] as { const?: unknown; title?: string | undefined }[]).map((o) => ({
          value: String(o.const),
          label: o.title ?? String(o.const),
        }))
      : undefined;
    if (type === 'boolean') {
      const r = await pick(
        [
          { label: 'Yes', v: true },
          { label: 'No', v: false },
        ],
        { title, placeholder: description },
        signal,
      );
      return r ? r.v : CANCELLED;
    }
    if (type === 'string' && (enumValues || oneOf)) {
      const items = oneOf ?? (enumValues ?? []).map((v) => ({ value: v, label: v }));
      const r = await pick(items, { title, placeholder: description }, signal);
      return r ? r.value : CANCELLED;
    }
    if (type === 'array') {
      const items = (schema['items'] ?? {}) as {
        enum?: unknown[] | undefined;
        anyOf?: { const?: unknown; title?: string | undefined }[];
      };
      const choices = items.anyOf
        ? items.anyOf.map((o) => ({ label: o.title ?? String(o.const), value: String(o.const) }))
        : (items.enum ?? []).map((v) => ({ label: String(v), value: String(v) }));
      const picked = await vscode.window.showQuickPick(choices, {
        title,
        canPickMany: true,
        ignoreFocusOut: true,
      });
      return picked ? picked.map((p) => p.value) : CANCELLED;
    }
    const numeric = type === 'number' || type === 'integer';
    const raw = await input(
      {
        title,
        prompt: description,
        value: schema['default'] !== undefined ? toText(schema['default']) : undefined,
        validate: (v) => {
          if (!v) return isRequired ? 'A value is required' : undefined;
          if (numeric && Number.isNaN(Number(v))) return 'Enter a number';
          if (type === 'integer' && !Number.isInteger(Number(v))) return 'Enter an integer';
          return undefined;
        },
      },
      signal,
    );
    if (raw === undefined) return CANCELLED;
    if (raw === '') return undefined;
    return numeric ? Number(raw) : raw;
  }
}
