/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Code review turns (#82, #131): which user prompts ask for a review, so the reply is parsed into finding cards.
 *
 * The Review actions send Prompt Library prompts (#131). A prompt is a review when it uses `{{findings}}`, found by
 * the expanded block's first line, or when it starts with an agent's own review command, whose output formats
 * Sunbeam parses (verified 2026-12-09, docs/STATUS.md → #82):
 * - Codex (`codex-acp` 2.13.0): `/review`, `/review-branch <base branch>`, `/review-commit <sha>`.
 * - Claude Agent (0.116.0): `/code-review …`, `/security-review`.
 */
import { FINDING_FORMAT_INTRO } from '../prompts/variables';

const REVIEW_COMMAND = /^\/(review|review-branch|review-commit|code-review|security-review)(\s|$)/;

/** Whether a user prompt asks for a code review, so the answer is parsed for findings. */
export function isReviewPrompt(text: string): boolean {
  const t = text.trimStart();
  return REVIEW_COMMAND.test(t) || t.includes(FINDING_FORMAT_INTRO);
}
