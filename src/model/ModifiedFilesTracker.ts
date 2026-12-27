/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import { isRecord, str } from './adapters/common';
import {
  type FileChangeKind,
  type ModifiedFile,
  type ShellChangedFile,
  type ToolCall,
} from './types';

const LOCATION_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

/**
 * Agent-evidenced modified files of one session (phase-2 §5), attributed to the session whose id carried the
 * update. Evidence:
 * - tool-call `diff` content: v1 `{path, oldText, newText}`; v2 `{changes: [{operation, path, oldPath}], patch}` (#11);
 * - `locations[].path` of `edit` / `delete` / `move` tool calls once `completed`;
 * - `fs/write_text_file` requests served by the client (v1 only — v2 has no client fs methods);
 * - files an `execute` tool call changed, measured by the client around the command (#112).
 * Repeated updates of the same tool call never count the same evidence twice.
 */
export class ModifiedFilesTracker {
  private readonly seen = new Set<string>();
  /** `toolCallId|path` pairs already counted, so diff + location evidence of one edit counts once. */
  private readonly counted = new Set<string>();

  constructor(
    readonly files: Map<string, ModifiedFile>,
    private readonly cwd: () => string | undefined,
  ) {}

  private abs(p: string): string {
    if (path.isAbsolute(p)) return path.normalize(p);
    const cwd = this.cwd();
    return cwd ? path.resolve(cwd, p) : p;
  }

  private record(
    rawPath: string,
    evidence: {
      key: string;
      source: string;
      toolCallId?: string | undefined;
      kind?: FileChangeKind | undefined;
      keepKind?: boolean | undefined;
    },
    extra: Partial<Pick<ModifiedFile, 'lastOldText' | 'lastNewText' | 'lastPatch'>> = {},
  ): boolean {
    const p = this.abs(rawPath);
    const key = `${evidence.key}|${p}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    const file = this.files.get(p) ?? { path: p, editCount: 0, sources: [] };
    const editKey = evidence.toolCallId ? `${evidence.toolCallId}|${p}` : undefined;
    // Location evidence of a tool call that already reported a diff for this file is the same edit.
    if (!(evidence.source === 'location' && editKey && this.counted.has(editKey))) file.editCount++;
    if (editKey) this.counted.add(editKey);
    if (evidence.toolCallId) {
      file.firstToolCallId ??= evidence.toolCallId;
      file.lastToolCallId = evidence.toolCallId;
    }
    if (evidence.kind && !(evidence.keepKind && file.kind))
      file.kind = mergeKind(file.kind, evidence.kind);
    if (!file.sources.includes(evidence.source)) file.sources.push(evidence.source);
    Object.assign(file, extra);
    this.files.set(p, file);
    return true;
  }

  /** Feeds the merged state of a tool call after each upsert. Returns true when the file list changed. */
  onToolCall(tc: ToolCall): boolean {
    let changed = false;
    for (const item of tc.content) {
      if (!isRecord(item) || item['type'] !== 'diff') continue;
      if (Array.isArray(item['changes'])) {
        // v2 diff: operations per path, optional git patch.
        const patch = isRecord(item['patch']) ? str(item['patch']['text']) : undefined;
        for (const ch of item['changes']) {
          if (!isRecord(ch) || typeof ch['path'] !== 'string') continue;
          const op = String(ch['operation']);
          const base = `${tc.toolCallId}|diff2|${op}|${patch ?? ''}`;
          const kind: FileChangeKind | undefined =
            op === 'add' || op === 'copy' || op === 'move'
              ? 'added'
              : op === 'delete'
                ? 'deleted'
                : op === 'modify'
                  ? 'modified'
                  : undefined;
          changed =
            this.record(
              ch['path'],
              { key: base, source: 'diff', toolCallId: tc.toolCallId, kind },
              patch ? { lastPatch: patch } : {},
            ) || changed;
          if (op === 'move' && typeof ch['oldPath'] === 'string') {
            changed =
              this.record(ch['oldPath'], {
                key: `${base}|old`,
                source: 'diff',
                toolCallId: tc.toolCallId,
                kind: 'deleted',
              }) || changed;
          }
        }
      } else if (typeof item['path'] === 'string') {
        // v1 diff: one file with old/new text. No old text = new file.
        const oldText = item['oldText'] === undefined ? null : (item['oldText'] as string | null);
        const newText = str(item['newText']) ?? '';
        const kind: FileChangeKind = oldText === null ? 'added' : 'modified';
        changed =
          this.record(
            item['path'],
            {
              key: `${tc.toolCallId}|diff1|${oldText ?? ''}\u0000${newText}`,
              source: 'diff',
              toolCallId: tc.toolCallId,
              kind,
            },
            { lastOldText: oldText, lastNewText: newText },
          ) || changed;
      }
    }
    if (tc.status === 'completed' && tc.kind && LOCATION_KINDS.has(tc.kind)) {
      const kind: FileChangeKind = tc.kind === 'delete' ? 'deleted' : 'modified';
      for (const loc of tc.locations) {
        // Diff evidence is more precise than the tool kind: keep its kind when present.
        changed =
          this.record(loc.path, {
            key: `${tc.toolCallId}|loc`,
            source: 'location',
            toolCallId: tc.toolCallId,
            kind,
            keepKind: true,
          }) || changed;
      }
    }
    return changed;
  }

  /** Files an `execute` tool call changed, measured around the command (#112). */
  onShellChanges(toolCallId: string, files: readonly ShellChangedFile[]): boolean {
    let changed = false;
    for (const f of files) {
      changed =
        this.record(f.path, {
          key: `${toolCallId}|shell`,
          source: 'shell',
          toolCallId,
          kind: f.kind,
        }) || changed;
    }
    return changed;
  }

  /** `fs/write_text_file` served by us. Each write counts as one edit. */
  onFsWrite(filePath: string, sequence: number): boolean {
    return this.record(filePath, {
      key: `fs|${sequence}`,
      source: 'fs_write',
      kind: 'modified',
      keepKind: true,
    });
  }
}

/** A file added then modified stays added; a deletion wins; re-adding a deleted file counts as modified. */
function mergeKind(prev: FileChangeKind | undefined, next: FileChangeKind): FileChangeKind {
  if (!prev) return next;
  if (next === 'deleted') return 'deleted';
  if (prev === 'added' && next === 'modified') return 'added';
  if (prev === 'deleted' && next === 'added') return 'modified';
  return next;
}
