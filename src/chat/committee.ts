/**
 * The Review Branch Committee in VS Code (#248): the available review presets, whether a session can run the
 * committee now (and why not), and the cap allowance its turn carries.
 */
import * as vscode from 'vscode';
import { type PresetDesignations } from '../harness/presetDesignations';
import { type CapAllowances } from '../mcp/delegation/capAllowances';
import { type SessionStore } from '../model/SessionStore';
import { delegateOf, temporaryOf, type TurnScope } from '../model/types';
import {
  type CommitteeBlock,
  committeeBlocked,
  type CommitteeHarness,
  committeeReviewers,
  type Reviewer,
} from '../prompts/committee';

export interface CommitteeDeps {
  store: SessionStore;
  /** The enabled harnesses with their presets. */
  harnesses(): CommitteeHarness[];
  designations(): PresetDesignations;
  allowances: CapAllowances;
  /** Workspace trust; default `vscode.workspace.isTrusted`. */
  trusted?(): boolean;
  /** `sunbeam.mcp.delegation`; default the setting. */
  delegationSetting?(): boolean;
}

export class Committee {
  constructor(private readonly deps: CommitteeDeps) {}

  /** The available review presets, in the order set. */
  reviewers(): Reviewer[] {
    return committeeReviewers(this.deps.designations(), this.deps.harnesses());
  }

  /** Why `sessionId` cannot run the committee now; undefined when it can. */
  blocked(sessionId: string): CommitteeBlock | undefined {
    const session = this.deps.store.getSession(sessionId);
    if (!session) return { reason: 'Select a session first.' };
    const trusted = this.deps.trusted?.() ?? vscode.workspace.isTrusted;
    const delegationSetting =
      this.deps.delegationSetting?.() ??
      vscode.workspace.getConfiguration('sunbeam').get<boolean>('mcp.delegation', true);
    return committeeBlocked(
      {
        trusted,
        delegationSetting,
        connected: session.connected,
        delegateOrTemporary:
          delegateOf(session.record) !== undefined || temporaryOf(session.record) !== undefined,
        sunbeamMcp: session.connected ? (session.capabilities?.sunbeamMcp ?? false) : undefined,
      },
      this.reviewers(),
    );
  }

  /** Shows why the committee cannot run, with Manage Presets when that would fix it. */
  explain(block: CommitteeBlock, what = 'Review Branch Committee'): void {
    const action = block.managePresets ? 'Manage Presets' : undefined;
    void vscode.window
      .showInformationMessage(`${what}: ${block.reason}`, ...(action ? [action] : []))
      .then((choice) => {
        if (choice === action) void vscode.commands.executeCommand('sunbeam.managePresets');
      });
  }

  /** The cap allowance (#248) the committee prompt's turn carries: one delegate per available review preset. */
  turn(): TurnScope {
    return this.deps.allowances.scope(this.reviewers());
  }
}
