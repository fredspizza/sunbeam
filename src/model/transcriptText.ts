/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * `{{transcript}}` (#134): a session's conversation as plain text for a prompt to another agent. Pure.
 */
import { redactSecrets } from '../acp/redact';
import { textWithFileLinks } from './adapters/common';
import { clearedFrom, isClearCommand } from './commands';
import { type TranscriptItem } from './types';

/** Characters kept at most; the newest messages are kept. */
const TRANSCRIPT_LIMIT = 100_000;

const OMITTED = '[Earlier messages left out]';

/**
 * The user and agent messages since the last `/clear` (no thoughts, tool calls or other items), each as
 * `User:` / `Agent:` and its text, secrets redacted. Longer than `limit` characters: the newest messages that fit,
 * the oldest one cut at its start, after a line saying earlier messages were left out.
 */
export function transcriptForPrompt(
  transcript: readonly TranscriptItem[],
  limit = TRANSCRIPT_LIMIT,
): string {
  const parts: string[] = [];
  for (const t of transcript.slice(clearedFrom(transcript))) {
    if (t.kind !== 'message' || t.role === 'thought') continue;
    // Files the agent sent (#187) are kept as links.
    const text = textWithFileLinks(t.text, t.attachments);
    if (!text.trim()) continue;
    if (t.role === 'user' && isClearCommand(text)) continue;
    parts.push(`${t.role === 'user' ? 'User' : 'Agent'}:\n${redactSecrets(text.trim())}`);
  }
  const full = parts.join('\n\n');
  if (full.length <= limit) return full;
  const room = Math.max(0, limit - OMITTED.length - 2);
  return `${OMITTED}\n\n${full.slice(full.length - room)}`;
}
