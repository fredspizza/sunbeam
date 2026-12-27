/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { getConfig, getOtherConfig } from './config';
import { type SessionStore } from './SessionStore';
import { type SessionNode } from './types';

const CATEGORIES = ['mode', 'model', 'model_config', 'speed', 'thought_level'] as const;

/** Plain-JSON view of one node and (recursively) its subagents, including derived values. */
function serializeNode(store: SessionStore, node: SessionNode): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const c of CATEGORIES) {
    const v = getConfig(node, c);
    if (v)
      config[c] = {
        id: v.option.id,
        label: v.currentLabel,
        ...(v.legacyMode ? { legacyMode: true } : {}),
      };
  }
  const other = getOtherConfig(node).map((v) => ({
    id: v.option.id,
    label: v.currentLabel,
    ...(v.option.rawCategory ? { rawCategory: v.option.rawCategory } : {}),
  }));
  if (other.length) config['other'] = other;

  const base = {
    id: node.id,
    kind: node.kind,
    title: node.title,
    state: node.state ?? null,
    aggregateState: store.aggregateState(node.id) ?? null,
    stopReason: node.stopReason,
    unseen: store.isUnseen(node.id),
    roots: store.effectiveRoots(node.id),
    config,
    configOptions: node.configOptions,
    modes: node.modes,
    usage: node.usage,
    plans: [...node.plans.values()],
    toolCalls: [...node.toolCalls.values()],
    modifiedFiles: [...node.modifiedFiles.values()],
    commands: node.commands,
    pendingRequests: node.pendingRequests,
    transcript: node.transcript,
  };
  const extra =
    node.kind === 'session'
      ? {
          record: node.record,
          protocolVersion: node.protocolVersion,
          agentInfo: node.agentInfo,
          connected: node.connected,
          promptInFlight: node.promptInFlight,
        }
      : {
          parentId: node.parentId,
          description: node.description,
          cwd: node.cwd,
          additionalDirectories: node.additionalDirectories,
          canCancel: node.canCancel,
          isWorktree: node.isWorktree,
          reportedState: node.reportedState,
        };
  return {
    ...base,
    ...extra,
    subagents: store.children(node.id).map((c) => serializeNode(store, c)),
  };
}

/** The whole store as JSON-serializable data (debug dump, golden tests). */
export function dumpStore(store: SessionStore): { sessions: Record<string, unknown>[] } {
  return { sessions: store.topLevel().map((s) => serializeNode(store, s)) };
}
