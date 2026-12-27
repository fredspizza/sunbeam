/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `uiControl` port (#158) on Sunbeam's own services: the Prompt Library and its editor, the session store
 * and service, the chat tabs, the link service and the Sessions panel. Every view change goes through the same
 * objects the panels use; nothing here talks to an ACP connection.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type HarnessRegistry } from '../../harness/HarnessRegistry';
import {
  type BranchGraphOutcome,
  type FileDiffOutcome,
  type LinkService,
} from '../../links/LinkService';
import { modelLabel } from '../../model/config';
import { type SessionService } from '../../model/SessionService';
import { type SessionStore } from '../../model/SessionStore';
import { temporaryOf } from '../../model/types';
import { type PromptLibrary } from '../../prompts/PromptLibrary';
import { type PromptLibraryEditors } from '../../views/PromptLibraryEditors';
import { type Prompter } from '../../views/Prompter';
import { sessionTitle } from '../../views/sessionPresentation';
import { type FormPrefill } from '../../views/newSession/formModel';
import {
  type HarnessChoice,
  type NewSessionDraft,
  type PromptDraft,
  type PromptInfo,
  type ProposalOutcome,
  type SessionInfo,
  type UiControlPort,
} from './uiControl';

export interface VscodeUiControlDeps {
  store: SessionStore;
  sessions: Pick<SessionService, 'rename' | 'setArchived' | 'setGroup'>;
  registry: Pick<HarnessRegistry, 'getEnabled' | 'get'>;
  library: PromptLibrary;
  editors: Pick<PromptLibraryEditors, 'propose'>;
  links: Pick<LinkService, 'openLocation' | 'openFileDiff' | 'openAllChanges' | 'openBranchGraph'>;
  /** Temporary runs (#134) for a session that have not ended (`TemporarySessions.runningFor`). */
  temporaryRunsFor(id: string): number;
  openChat(id: string): void;
  revealSession(id: string): Promise<void>;
  openNewSessionForm(prefill: FormPrefill): Promise<'opened' | 'busy'>;
  prompter(): Prompter;
}

export class VscodeUiControl implements UiControlPort {
  constructor(private readonly d: VscodeUiControlDeps) {}

  async prompts(): Promise<PromptInfo[]> {
    await this.d.library.ready();
    return this.d.library.current().prompts.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      source: p.source,
      required: p.required,
      edited: p.edited,
      body: p.body,
      overrides: { ...p.overrides },
      file: p.file,
    }));
  }

  proposePrompt(
    id: string | undefined,
    draft: PromptDraft,
    target: 'user' | 'workspace',
  ): Promise<ProposalOutcome> {
    return this.d.editors.propose(id, draft, target);
  }

  canWriteRepositoryPrompts(): boolean {
    return this.d.library.workspaceDir() !== undefined;
  }

  deletePrompt(id: string): Promise<void> {
    return this.d.library.delete(id);
  }

  resetPrompt(id: string): Promise<void> {
    return this.d.library.reset(id);
  }

  sessions(): SessionInfo[] {
    const { store, registry } = this.d;
    return (
      store
        .topLevel()
        // Temporary and delegate sessions (#134, #29) are driven by their own tools, not these.
        .filter((s) => !s.record.temporary && !s.record.delegate)
        .map((s) => ({
          id: s.id,
          title: sessionTitle(s),
          harnessId: s.record.harnessId,
          harness:
            s.agentInfo?.title ??
            s.agentInfo?.name ??
            registry.get(s.record.harnessId)?.displayName ??
            s.record.harnessId,
          state: store.aggregateState(s.id) ?? 'unknown',
          connected: s.connected,
          cwd: s.record.cwd,
          additionalDirectories: [...s.record.additionalDirectories],
          branch: s.branch,
          model: modelLabel(s),
          archived: s.record.archived,
          group: s.record.group,
          temporaryRuns: this.d.temporaryRunsFor(s.id),
        }))
    );
  }

  originOf(id: string): string | undefined {
    const session = this.d.store.getSession(id);
    return session ? temporaryOf(session.record)?.originId : undefined;
  }

  renameSession(id: string, title: string | undefined): void {
    this.d.sessions.rename(id, title);
  }

  setArchived(id: string, archived: boolean): Promise<void> {
    return this.d.sessions.setArchived(id, archived);
  }

  setGroup(id: string, group: string | undefined): void {
    this.d.sessions.setGroup(id, group);
  }

  openChat(id: string): void {
    this.d.openChat(id);
  }

  revealSession(id: string): Promise<void> {
    return this.d.revealSession(id);
  }

  harnesses(): HarnessChoice[] {
    return this.d.registry.getEnabled().map((h) => ({
      id: h.id,
      name: h.displayName,
      presets: (h.startPresets ?? []).map((p) => ({ id: p.id, label: p.label })),
    }));
  }

  openNewSessionForm(draft: NewSessionDraft): Promise<'opened' | 'busy'> {
    return this.d.openNewSessionForm(draft);
  }

  openFile(file: string, line: number | undefined): Promise<void> {
    return this.d.links.openLocation(file, line);
  }

  sendFiles(sessionId: string, files: readonly string[], caption: string | undefined): boolean {
    const blocks = files.map((file) => ({
      type: 'resource_link',
      uri: pathToFileURL(file).href,
      name: path.basename(file),
    }));
    return this.d.store.addSentFiles(sessionId, blocks, caption);
  }

  openFileDiff(sessionId: string, file: string): Promise<FileDiffOutcome> {
    return this.d.links.openFileDiff(sessionId, file);
  }

  openAllChanges(
    sessionId: string,
    keep: (paths: readonly string[]) => Promise<boolean>,
  ): Promise<{ shown: number; hidden: number } | undefined> {
    return this.d.links.openAllChanges(sessionId, keep);
  }

  openBranchGraph(sessionId: string): Promise<BranchGraphOutcome> {
    return this.d.links.openBranchGraph(sessionId);
  }

  confirm(message: string, detail: string, action: string): Promise<boolean> {
    return this.d.prompter().confirm(message, detail, action);
  }
}
