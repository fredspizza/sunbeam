/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The Review Branch Committee (#248): the session orchestrates a branch review by delegating it to every review
 * preset (`sunbeam.reviewPresets`, #237) through the built-in MCP server's delegation tools (#29), then merges the
 * findings. Here: the reviewers, the `{{reviewPresets}}` text and why the committee cannot run. Pure.
 */
import {
  type PresetDesignations,
  type PresetRef,
  reviewTargets,
} from '../harness/presetDesignations';

/** A harness as the committee needs it: enabled, with its presets' ids and labels. */
export interface CommitteeHarness {
  id: string;
  name: string;
  presets: readonly { id: string; label: string }[];
}

/** One review preset that can run: the ids for `delegate` and a display name. */
export interface Reviewer extends PresetRef {
  name: string;
}

/** The available review presets in their order (a harness removed or disabled, or a preset gone, is skipped). */
export function committeeReviewers(
  d: PresetDesignations,
  harnesses: readonly CommitteeHarness[],
): Reviewer[] {
  return reviewTargets(d, harnesses).map((ref) => {
    const h = harnesses.find((x) => x.id === ref.harness);
    const label = h?.presets.find((p) => p.id === ref.preset)?.label;
    const harness = h?.name ?? ref.harness;
    return { ...ref, name: label ? `${harness} · ${label}` : harness };
  });
}

/** `{{reviewPresets}}`: one Markdown list item per reviewer, with the exact `delegate` arguments. */
export function formatReviewPresets(reviewers: readonly Reviewer[]): string {
  return reviewers
    .map(
      (r) =>
        `- ${r.name} — agent: \`${r.harness}\`, ` +
        (r.preset !== undefined ? `preset: \`${r.preset}\`` : 'no preset (the harness defaults)'),
    )
    .join('\n');
}

/** What decides whether a session can run the committee. */
export interface CommitteeSession {
  /** The workspace is trusted (the built-in MCP server is never attached otherwise). */
  trusted: boolean;
  /** `sunbeam.mcp.delegation`. */
  delegationSetting: boolean;
  connected: boolean;
  /** A delegate (#29) or temporary (#134) session: they take prompts from their caller only. */
  delegateOrTemporary: boolean;
  /** The built-in Sunbeam MCP server was passed at the last setup; undefined while not connected. */
  sunbeamMcp: boolean | undefined;
}

/** Why the committee cannot run; `managePresets`: Manage Presets would fix it. */
export interface CommitteeBlock {
  reason: string;
  managePresets?: true;
}

/** Why `s` cannot run the committee with `reviewers` now; undefined when it can. */
export function committeeBlocked(
  s: CommitteeSession,
  reviewers: readonly Reviewer[],
): CommitteeBlock | undefined {
  if (s.delegateOrTemporary)
    return { reason: 'Delegate and temporary sessions take prompts from their caller only.' };
  if (!s.trusted) return { reason: 'Delegation needs a trusted workspace.' };
  if (!s.delegationSetting)
    return { reason: 'Delegation is turned off (setting sunbeam.mcp.delegation).' };
  if (!reviewers.length)
    return {
      reason:
        'No review presets are available. Choose the presets code reviews run on in Manage Presets.',
      managePresets: true,
    };
  if (!s.connected) return { reason: 'The session is not connected. Reconnect it first.' };
  if (s.sunbeamMcp === false)
    return {
      reason:
        "This session's agent did not get Sunbeam's MCP server when it connected (it offers no MCP transport " +
        'Sunbeam can serve, or every Sunbeam MCP tool group was off then), so it cannot delegate.',
    };
  return undefined;
}
