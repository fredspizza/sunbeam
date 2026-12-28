/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Search Sessions (#77): QuickPick rows for search hits. Pure: no VS Code API, unit-tested in plain Node.
 */
import { type SessionStore } from '../model/SessionStore';
import { type SearchHit, type SearchHitKind } from '../model/transcriptSearch';
import { type PickItem } from './sessionPresentation';

/** Codicon and what the hit is, per kind. */
const KINDS: Record<SearchHitKind, { icon: string; label: string }> = {
  title: { icon: 'comment-discussion', label: 'title' },
  user: { icon: 'account', label: 'prompt' },
  agent: { icon: 'hubot', label: 'reply' },
  thought: { icon: 'lightbulb', label: 'thought' },
  tool: { icon: 'tools', label: 'tool call' },
  sessionMessage: { icon: 'mail', label: 'subagent message' },
  notice: { icon: 'info', label: 'notice' },
  compaction: { icon: 'fold', label: 'compaction' },
};

/**
 * VS Code draws `$(name)` in QuickPick labels, descriptions and details as an icon (e.g. a shell `$(date)` in a tool
 * title). A backslash before it shows the text instead. Only icon-shaped `$(…)` is escaped: VS Code's pattern
 * (`iconNameExpression` and `iconModifierExpression`, the same in 1.106 and 1.150), so `$(npm bin)` keeps no stray
 * backslash. An already escaped `\$(x)` gets one more, so its backslash shows too.
 */
export function escapeIcons(text: string): string {
  return text.replace(/\$\([A-Za-z0-9-]+(?:~[A-Za-z]+)?\)/g, '\\$&');
}

/** Breadcrumb of a node: `session › subagent › …`. */
export function nodePath(
  store: SessionStore,
  nodeId: string,
  titleOf: (id: string) => string,
): string {
  const parts: string[] = [];
  let node = store.get(nodeId);
  for (let i = 0; node && i < 100; i++) {
    parts.unshift(titleOf(node.id));
    node = node.kind === 'subagent' ? store.get(node.parentId) : undefined;
  }
  return parts.join(' › ');
}

export interface SearchPickContext {
  store: SessionStore;
  titleOf: (id: string) => string;
  harnessName: (harnessId: string) => string;
}

/**
 * One row per hit: the kind's icon as label, the snippet beside it, and the session (or `session › subagent`), what
 * matched, the harness and `archived` below. `value` is the hit's index.
 *
 * The label holds no text on purpose (#110): VS Code sorts QuickPick rows by how well the typed text matches their
 * labels (`QuickPick.sortByLabel` is still a proposed API), and rows whose labels do not match keep the order given.
 * An icon-only label never matches, so the rows stay in `searchSessions` order.
 */
export function searchPickItems(ctx: SearchPickContext, hits: readonly SearchHit[]): PickItem[] {
  return hits.map((hit, index) => {
    const kind = KINDS[hit.kind];
    const root = ctx.store.rootOf(hit.nodeId);
    const detail = [
      escapeIcons(nodePath(ctx.store, hit.nodeId, ctx.titleOf)),
      kind.label,
      root ? escapeIcons(ctx.harnessName(root.record.harnessId)) : undefined,
      root?.record.archived ? 'archived' : undefined,
    ].filter((p): p is string => !!p);
    return {
      label: `$(${kind.icon})`,
      // Only the kind's icon is drawn as one: transcript text and titles are escaped.
      description: escapeIcons(hit.snippet),
      detail: detail.join(' · '),
      value: String(index),
    };
  });
}

/** The QuickPick's placeholder row when there is nothing to list. */
export function searchEmptyItem(query: string, minLength: number): PickItem {
  return query.trim().length < minLength
    ? { label: `Type at least ${minLength} characters to search titles and chats` }
    : { label: `No session or chat matches "${escapeIcons(query.trim())}"` };
}
