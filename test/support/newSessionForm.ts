/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type RenderedForm } from '../../src/views/newSession/NewSessionForms';
import { type FieldName, type TestAction } from '../../src/views/newSession/webview/protocol';
import { waitFor } from './fakes';

/**
 * Drives the New Session form (#32) through its webview, like a user: fields are set in the DOM (firing
 * `change`), buttons clicked; the webview reports what it rendered after each update.
 */
export class FormDriver {
  constructor(private readonly api: SunbeamApi) {}

  private get forms() {
    return this.api.sessionsPanel.newSessionForms;
  }

  rendered(): RenderedForm | undefined {
    return this.forms.rendered();
  }

  /** Runs `command` (New Session, or New Session from This One with `arg`) and waits for the form. */
  async open(command = 'sunbeam.newSession', arg?: unknown): Promise<RenderedForm> {
    await vscode.commands.executeCommand(command, arg);
    await waitFor(() => this.rendered() !== undefined, 10_000, 'New Session form rendered');
    return this.rendered()!;
  }

  /** Waits until the rendered form satisfies `check`. */
  async until(check: (r: RenderedForm) => boolean, what: string): Promise<RenderedForm> {
    await waitFor(() => !!this.rendered() && check(this.rendered()!), 10_000, what);
    return this.rendered()!;
  }

  /** Sets a field (waiting for a select / radio to offer the value first) and waits for the update. */
  async set(field: FieldName, value: string): Promise<RenderedForm> {
    await this.until((r) => r.fields[field].visible, `${field} shown`);
    if (field === 'harness' || field === 'preset' || field === 'source' || field === 'isolation')
      await this.until((r) => r.fields[field].choices.includes(value), `${field} offers ${value}`);
    this.forms.testSet(field, value);
    return this.until((r) => r.fields[field].value === value, `${field} = ${value}`);
  }

  click(action: TestAction): void {
    this.forms.testClick(action);
  }

  /** Chooses a setting (#212), once the form offers the value, and waits for the update. */
  async setting(configId: string, value: string): Promise<RenderedForm> {
    await this.until(
      (r) => !!r.settings.find((s) => s.configId === configId)?.choices.includes(value),
      `${configId} offers ${value}`,
    );
    this.forms.testSetting(configId, value);
    return this.until(
      (r) => r.settings.find((s) => s.configId === configId)?.value === value,
      `${configId} = ${value}`,
    );
  }

  /** Clicks Create and waits for the new session; the form closes when it started. */
  async create(): Promise<string> {
    const before = new Set(this.api.store.topLevel().map((s) => s.id));
    this.click('create');
    await waitFor(
      () => this.api.store.topLevel().some((s) => !before.has(s.id)) && !this.forms.isOpen,
      20_000,
      'session created and the form closed',
    );
    return this.api.store.topLevel().find((s) => !before.has(s.id))!.id;
  }

  /** Opens the form, sets `fields` in order and creates the session. */
  async createSession(fields: Partial<Record<FieldName, string>>): Promise<string> {
    await this.open();
    for (const [field, value] of Object.entries(fields) as [FieldName, string][])
      await this.set(field, value);
    return this.create();
  }
}
