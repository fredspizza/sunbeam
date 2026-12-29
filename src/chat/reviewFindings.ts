/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Review findings in an agent's answer (#82). No harness sends structured findings over ACP (verified
 * 2026-12-09), so the known text formats are recognized line by line:
 * - Codex `/review` and Sunbeam's fallback prompt: `- [P1] <title> — <path>:<line>[-<end>]`, the explanation
 *   indented on the following lines.
 * - Claude `/code-review`: `<path>:<line> — <important|pre_existing|nit> — <text>`, one paragraph.
 * Everything else stays Markdown around the findings.
 */

import { createHash } from 'node:crypto';

type SeverityLevel = 'high' | 'medium' | 'low';

export interface ReviewFinding {
  /** As shown on the badge: `P1`, `Important`, `Nit`. */
  severity: string;
  level: SeverityLevel;
  title: string;
  body: string;
  /** As written by the agent: absolute, or relative to the working directory. */
  path: string;
  line: number;
  endLine?: number | undefined;
}

export type ReviewSegment =
  { kind: 'text'; text: string } | { kind: 'finding'; finding: ReviewFinding };

const DASH = '\\s+[—–-]{1,2}\\s+';
const LOCATION = '`?([^\\s`]+?):(\\d+)(?:-(\\d+))?`?';
const PRIORITY_LINE = new RegExp(
  `^\\s*(?:[-*]|\\d+\\.)\\s+\\[(P[0-3])\\]\\s+(.+?)${DASH}${LOCATION}\\s*$`,
);
const CLAUDE_LINE = new RegExp(
  `^\\s*(?:[-*]\\s+)?${LOCATION}${DASH}(important|pre[_-]existing|nit)${DASH}(.+)$`,
  'i',
);

const PRIORITY_LEVELS: Record<string, SeverityLevel> = {
  P0: 'high',
  P1: 'high',
  P2: 'medium',
  P3: 'low',
};
const CLAUDE_SEVERITIES: Record<string, { label: string; level: SeverityLevel }> = {
  important: { label: 'Important', level: 'high' },
  pre_existing: { label: 'Pre-existing', level: 'medium' },
  nit: { label: 'Nit', level: 'low' },
};

/** Splits Claude's one-paragraph finding into a title (first sentence) and the rest. */
function splitSentence(text: string): { title: string; body: string } {
  const match = /^(.+?[.!?])\s+(\S[\s\S]*)$/.exec(text);
  return match?.[1] && match[2] ? { title: match[1], body: match[2] } : { title: text, body: '' };
}

function lineNumber(s: string | undefined): number | undefined {
  const n = s === undefined ? NaN : Number(s);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

interface Start {
  finding: ReviewFinding;
  /** Claude's format: the paragraph continues on unindented lines too. */
  paragraph: boolean;
}

function findingStart(line: string): Start | undefined {
  const p = PRIORITY_LINE.exec(line);
  if (p?.[1] && p[2] && p[3]) {
    const start = lineNumber(p[4]);
    if (start === undefined) return undefined;
    const end = lineNumber(p[5]);
    return {
      paragraph: false,
      finding: {
        severity: p[1],
        level: PRIORITY_LEVELS[p[1]] ?? 'medium',
        title: p[2].trim(),
        body: '',
        path: p[3],
        line: start,
        ...(end !== undefined && end !== start ? { endLine: end } : {}),
      },
    };
  }
  const c = CLAUDE_LINE.exec(line);
  if (c?.[1] && c[4] && c[5]) {
    const start = lineNumber(c[2]);
    if (start === undefined) return undefined;
    const end = lineNumber(c[3]);
    const severity = CLAUDE_SEVERITIES[c[4].toLowerCase().replace('-', '_')] ?? {
      label: c[4],
      level: 'medium' as const,
    };
    const { title, body } = splitSentence(c[5].trim());
    return {
      paragraph: true,
      finding: {
        severity: severity.label,
        level: severity.level,
        title,
        body,
        path: c[1],
        line: start,
        ...(end !== undefined && end !== start ? { endLine: end } : {}),
      },
    };
  }
  return undefined;
}

/**
 * The answer split into Markdown and findings, in order; undefined when it has no findings (render it as
 * plain Markdown). Fenced code blocks are never searched for findings.
 */
export function parseReview(text: string): ReviewSegment[] | undefined {
  const lines = text.split('\n');
  const segments: ReviewSegment[] = [];
  let prose: string[] = [];
  let current: { start: Start; body: string[] } | undefined;
  let fenced = false;
  let found = false;

  const flushProse = () => {
    const t = prose.join('\n');
    if (t.trim()) segments.push({ kind: 'text', text: t });
    prose = [];
  };
  const flushFinding = () => {
    if (!current) return;
    const { finding } = current.start;
    const extra = current.body.join('\n').trim();
    const body = [finding.body, extra].filter(Boolean).join(current.start.paragraph ? ' ' : '\n');
    segments.push({ kind: 'finding', finding: { ...finding, body } });
    current = undefined;
  };

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const start = fenced ? undefined : findingStart(line);
    if (start) {
      flushFinding();
      flushProse();
      current = { start, body: [] };
      found = true;
      continue;
    }
    if (current && !fenced) {
      const continues = current.start.paragraph
        ? line.trim() !== ''
        : /^\s{2,}\S/.test(line) || (line.trim() === '' && current.body.length === 0);
      if (continues) {
        if (line.trim())
          current.body.push(current.start.paragraph ? line.trim() : line.replace(/^\s{2,4}/, ''));
        continue;
      }
      flushFinding();
    }
    prose.push(line);
  }
  flushFinding();
  flushProse();
  return found ? segments : undefined;
}

function findingHeadline(f: ReviewFinding): string {
  return `[${f.severity}] ${f.title} — ${f.path}:${f.line}${f.endLine ? `-${f.endLine}` : ''}`;
}

/** The prompt for a finding card's fix button. */
export function fixPrompt(f: ReviewFinding): string {
  return [`Fix this review finding:`, '', findingHeadline(f), f.body]
    .filter((l, i) => i < 3 || l.trim())
    .join('\n');
}

/** The collapsed message's name (#231) for a fix of `count` review findings. */
export function fixFindingsTitle(count: number): string {
  return count === 1 ? 'Fix review finding' : `Fix ${count} review findings`;
}

/**
 * The prompt for Fix All / Fix Selected (#164): one finding as `fixPrompt`, several as a numbered list with each
 * body indented under its headline.
 */
export function fixFindingsPrompt(findings: readonly ReviewFinding[]): string {
  const [only] = findings;
  if (findings.length === 1 && only) return fixPrompt(only);
  const entries = findings.map((f, i) => {
    const lead = `${i + 1}. `;
    const pad = ' '.repeat(lead.length);
    const body = f.body
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => pad + l);
    return [lead + findingHeadline(f), ...body].join('\n');
  });
  return [`Fix these ${findings.length} review findings:`, '', entries.join('\n\n')].join('\n');
}

/**
 * A finding's content as a short hash (#164): sent with its card, and back with a fix request, so the host can tell
 * that the finding it resolves now is the one the user saw (the answer may still be streaming).
 */
export function findingFingerprint(f: ReviewFinding): string {
  return createHash('sha256')
    .update(JSON.stringify([f.severity, f.title, f.body, f.path, f.line, f.endLine ?? null]))
    .digest('base64url')
    .slice(0, 16);
}

/**
 * The findings a Fix All (`indices` undefined: every finding) or Fix Selected request names, in card order and
 * each once; undefined, refusing the whole request, unless every requested finding exists and still has the
 * fingerprint the webview rendered (`keys`, one per index, or one per finding for Fix All).
 */
export function requestedFindings(
  all: readonly ReviewFinding[],
  indices: readonly number[] | undefined,
  keys: readonly string[],
): ReviewFinding[] | undefined {
  const wanted = indices ?? all.map((_, i) => i);
  if (!wanted.length || keys.length !== wanted.length) return undefined;
  const byIndex = new Map<number, string>();
  for (const [n, index] of wanted.entries()) {
    const key = keys[n];
    const earlier = byIndex.get(index);
    if (key === undefined || (earlier !== undefined && earlier !== key)) return undefined;
    byIndex.set(index, key);
  }
  const chosen: ReviewFinding[] = [];
  for (const [index, key] of [...byIndex].sort((a, b) => a[0] - b[0])) {
    const f = all[index];
    if (!f || findingFingerprint(f) !== key) return undefined;
    chosen.push(f);
  }
  return chosen;
}
