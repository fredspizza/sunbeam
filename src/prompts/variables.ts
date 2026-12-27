/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Prompt variables (#131): `{{name}}` placeholders that Sunbeam fills when a prompt is used. Pure.
 *
 * `{{findings}}` expands to the findings-format block of the code review (#82). A prompt that uses it is a review
 * turn: the block's first line is how the reply is recognized for finding cards, also after a reload.
 *
 * `{{input}}` (#134) is the prompt editor's text. A prompt that uses it is a transform: the editor's Improve menu
 * lists it and the composer's `//` list leaves it out. Its answer is taken from `<result>…</result>`.
 *
 * `{{reviewPresets}}` (#248) lists the available review presets with their `delegate` arguments: a prompt that uses
 * it runs only where the session can delegate, and its turn may start one delegate per preset beyond
 * `sunbeam.delegation.maxRunning`.
 *
 * `{{issue}}` and `{{pullRequest}}` (#154) quote a GitHub issue or pull request (number, title, URL, description). Only
 * the GitHub Pull Requests extension's rows fill them (Start Session for Issue / PR, Review PR): a prompt that uses
 * them is left out of the composer's `//` list.
 *
 * `{{parameters}}` (#223) is the text typed after a slash command that the Prompt Library answered for the agent
 * (the slash-command fallback); empty when the prompt is used otherwise. Unlike `{{input}}` it marks nothing.
 */

/** The findings block's first line; also how a review turn is recognized again after a reload. */
export const FINDING_FORMAT_INTRO = 'Report each finding in exactly this format:';

export const FINDINGS_BLOCK = [
  FINDING_FORMAT_INTRO,
  '',
  '- [P1] <one-line title> — <path>:<line>',
  '  <why it is a problem, and how to fix it>',
  '',
  'Severity: P0 = must fix before merging (data loss, security, crash), P1 = a real bug, P2 = a likely bug or',
  'risky code, P3 = minor. Use paths relative to the working directory. Put the findings first, most severe',
  'first, then one line with your overall verdict. If you find nothing worth fixing, say so. Do not change any',
  'files.',
].join('\n');

/**
 * Text quoted into a prompt (the transcript) without the findings format (#223): a quoted review prompt would
 * otherwise make the new prompt look like a review (`isReviewPrompt` looks for `FINDING_FORMAT_INTRO`).
 */
export function withoutFindingsFormat(text: string): string {
  return text
    .split(FINDINGS_BLOCK)
    .join('[the findings format]')
    .split(FINDING_FORMAT_INTRO)
    .join('[the findings format]');
}

/** The variables Sunbeam knows, in the order the editor lists them. */
export const PROMPT_VARIABLES = [
  { name: 'branch', description: "The session's current branch" },
  {
    name: 'base',
    description:
      'The base branch the changes are compared with (the merge-base commit when there is none)',
  },
  {
    name: 'mergeBase',
    description: 'The merge-base commit (short SHA) of the branch and its base',
  },
  { name: 'commit', description: 'A commit (short SHA); asks which one when it is not given' },
  {
    name: 'file',
    description: "A file relative to the session's folder: the clicked or active file, else asks",
  },
  { name: 'selection', description: "The active editor's selected text" },
  {
    name: 'findings',
    description: 'How to report review findings; marks the prompt as a code review',
  },
  {
    name: 'input',
    description:
      "The prompt editor's text; marks the prompt as a transform for the editor's Improve menu",
  },
  {
    name: 'parameters',
    description:
      'The text typed after the slash command when the prompt answers one the agent does not offer (else empty)',
  },
  {
    name: 'reviewPresets',
    description:
      'The review presets as delegate arguments, one per line (Manage Presets); the prompt then needs delegation',
  },
  {
    name: 'issue',
    description:
      'A GitHub issue (number, title, URL, description); only Start Session for Issue in the GitHub Issues view fills it',
  },
  {
    name: 'pullRequest',
    description:
      'A GitHub pull request (number, title, URL, description); only the GitHub Pull Requests view actions fill it',
  },
  {
    name: 'transcript',
    description:
      "The session's user and agent messages since the last /clear (newest 100,000 characters, secrets redacted)",
  },
] as const;

export type PromptVariable = (typeof PROMPT_VARIABLES)[number]['name'];

const KNOWN = new Set<string>(PROMPT_VARIABLES.map((v) => v.name));
const PLACEHOLDER = /\{\{\s*([A-Za-z][\w]*)\s*\}\}/g;

function isPromptVariable(name: string): name is PromptVariable {
  return KNOWN.has(name);
}

/** The known variables `text` uses, each once, in order of first use. Unknown `{{…}}` are plain text. */
export function usedVariables(text: string): PromptVariable[] {
  const used: PromptVariable[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    const name = m[1] ?? '';
    if (isPromptVariable(name) && !used.includes(name)) used.push(name);
  }
  return used;
}

/**
 * Replaces the known variables with their values. `{{findings}}` is always known; others missing from `values`
 * stay as typed (callers resolve every used variable first). Unknown `{{…}}` stay as typed.
 */
export function expandVariables(
  text: string,
  values: Partial<Record<PromptVariable, string>>,
): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    if (!isPromptVariable(name)) return whole;
    if (name === 'findings') return FINDINGS_BLOCK;
    const value = values[name];
    return value ?? whole;
  });
}

/** The start of a body for the picker when a prompt has no description: its first non-empty line, shortened. */
export function bodySummary(body: string, max = 120): string {
  const line =
    body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l !== '') ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Whether a prompt body is about a GitHub issue or pull request (#154): it uses `{{issue}}` or `{{pullRequest}}`. */
export function isGitHubBody(body: string): boolean {
  const used = usedVariables(body);
  return used.includes('issue') || used.includes('pullRequest');
}

/** Whether a prompt body is a transform (#134): it uses `{{input}}`. */
export function isTransformBody(body: string): boolean {
  return usedVariables(body).includes('input');
}

/** What Sunbeam appends to a transform prompt (#134): where the answer goes, so it can be taken out. */
export const RESULT_INSTRUCTION = [
  'Answer with the complete new text between <result> and </result> on their own lines, and nothing else',
  'inside them. Do not change any files.',
].join(' ');

/**
 * The answer's result (#134), without the line breaks right inside the markers; undefined when it has none. The
 * markers on their own lines (as `RESULT_INSTRUCTION` asks) win: from the first line that is just `<result>` to the
 * last line that is just `</result>`, so a preamble that mentions the tag and a result that itself contains the
 * markers both stay out of / inside it (#139). Without such lines: the first `<result>` to the last `</result>`.
 */
export function extractResult(answer: string): string | undefined {
  const open = /^[ \t]*<result>[ \t]*\r?$/m.exec(answer);
  const closes = [...answer.matchAll(/^[ \t]*<\/result>[ \t]*\r?$/gm)];
  const close = closes.at(-1);
  if (open && close && close.index > open.index) {
    const body = answer.slice(open.index + open[0].length, close.index);
    return body.replace(/^\n/, '').replace(/\r?\n$/, '');
  }
  const start = answer.indexOf('<result>');
  if (start < 0) return undefined;
  const end = answer.lastIndexOf('</result>');
  if (end < start + '<result>'.length) return undefined;
  return answer
    .slice(start + '<result>'.length, end)
    .replace(/^[ \t]*\r?\n/, '')
    .replace(/\r?\n[ \t]*$/, '');
}
