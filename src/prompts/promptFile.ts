/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The file format of repository prompts (#131): one Markdown file per prompt in `.sunbeam/prompts/`. Pure.
 *
 * ```markdown
 * ---
 * name: Review API conventions
 * description: Check the change against our API rules
 * ---
 * The default body…
 *
 * <!-- sunbeam:override codex -->
 * The body for Codex sessions…
 * ```
 *
 * The front matter holds `key: value` lines (values plain, or quoted like YAML strings); other keys are ignored.
 * Per-harness bodies follow the default body, each after an HTML comment line, which Markdown previews hide.
 */
import { type PromptContent } from './types';

const OVERRIDE_MARKER = /^<!--\s*sunbeam:override\s+([A-Za-z0-9][\w.:-]*)\s*-->\s*$/;
const FENCE = '---';

export type ParsedPromptFile = { ok: true; prompt: PromptContent } | { ok: false; error: string };

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(v);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Not a JSON string: use it as written, without the quotes.
    }
    return v.slice(1, -1);
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'"))
    return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** A plain value needs no quotes: no leading/trailing space, quote, `#`, `: ` or line break. */
function quote(value: string): string {
  const plain =
    value === value.trim() &&
    value !== '' &&
    !/^["'#&*!|>%@`{[\-?]/.test(value) &&
    !/:(\s|$)|\s#|[\n\r]/.test(value);
  return plain ? value : JSON.stringify(value);
}

function trimSection(lines: string[]): string {
  return lines
    .join('\n')
    .replace(/^\s*\n/, '')
    .trimEnd();
}

export function parsePromptFile(text: string): ParsedPromptFile {
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  if (lines[0]?.trim() !== FENCE) return { ok: false, error: 'The file does not start with ---.' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === FENCE);
  if (end === -1) return { ok: false, error: 'The front matter has no closing ---.' };
  const fields = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z][\w-]*)\s*:(.*)$/.exec(line);
    if (m?.[1]) fields.set(m[1].toLowerCase(), unquote(m[2] ?? ''));
  }
  const name = fields.get('name')?.trim() ?? '';
  if (!name) return { ok: false, error: 'The front matter has no name.' };
  const overrides: Record<string, string> = {};
  let current: string[] = [];
  let body: string | undefined;
  let harness: string | undefined;
  const flush = () => {
    const section = trimSection(current);
    if (harness === undefined) body = section;
    else if (section) overrides[harness] = section;
    current = [];
  };
  for (const line of lines.slice(end + 1)) {
    const m = OVERRIDE_MARKER.exec(line);
    if (m?.[1]) {
      flush();
      harness = m[1];
    } else current.push(line);
  }
  flush();
  return {
    ok: true,
    prompt: {
      name,
      description: fields.get('description')?.trim() ?? '',
      body: body ?? '',
      overrides,
    },
  };
}

export function serializePromptFile(prompt: PromptContent): string {
  const head = [FENCE, `name: ${quote(prompt.name)}`];
  if (prompt.description) head.push(`description: ${quote(prompt.description)}`);
  head.push(FENCE);
  const parts = [head.join('\n'), prompt.body.trimEnd()];
  for (const [harness, body] of Object.entries(prompt.overrides))
    if (body.trim()) parts.push(`<!-- sunbeam:override ${harness} -->\n${body.trimEnd()}`);
  return `${parts.join('\n\n')}\n`;
}

/** A file name for a new prompt: its name in lower-case words joined by `-`. */
export function promptFileName(name: string, taken: readonly string[]): string {
  const stem =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'prompt';
  const lower = new Set(taken.map((t) => t.toLowerCase()));
  let file = `${stem}.md`;
  for (let n = 2; lower.has(file); n++) file = `${stem}-${n}.md`;
  return file;
}
