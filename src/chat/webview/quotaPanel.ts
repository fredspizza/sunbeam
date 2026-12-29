/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Quota panel (#183): per harness, its pools and their meters, each with a bar of what is used, the percent left
 * and the time until it resets. A harness without a connected session is shown greyed out. Runs in the browser
 * sandbox; the host sends the whole state, the countdowns tick here.
 */
import '@vscode/codicons/dist/codicon.css';
import './quotaPanel.css';
import { h, icon } from './dom';
import { formatCountdown, remainingPercent, resetPassed } from './quotaFormat';
import {
  type QuotaHarnessView,
  type QuotaHostMessage,
  type QuotaMeterView,
  type QuotaPanelState,
  type QuotaWebviewMessage,
  type RenderedQuota,
} from './quotaProtocol';

interface VsCodeApi {
  postMessage(message: QuotaWebviewMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: QuotaWebviewMessage) => {
  vscode.postMessage(message);
};

const EMPTY =
  'No quota reported yet. It appears once a session of an agent that reports its account limits (Claude Agent, ' +
  'Codex) is connected.';
/** A harness whose pools are all left out, e.g. unavailable ones (#278). */
const HARNESS_EMPTY = 'No quota data.';
/** How often the countdowns are redrawn. */
const TICK_MS = 30_000;

let state: QuotaPanelState | undefined;
let testMode = false;
const root = h('main', { class: 'quota' });
document.body.append(root);

const SEVERITY_CLASS = ['', 'warning', 'exceeded'] as const;

/** Load state of each harness image by URL, for the test report. */
const imageState = new Map<string, 'loaded' | 'broken'>();

function harnessImage(src: string, variant: 'light' | 'dark'): HTMLImageElement {
  const img = h('img', { class: variant, src, alt: '' });
  const settle = (s: 'loaded' | 'broken') => {
    if (imageState.get(src) === s) return;
    imageState.set(src, s);
    if (testMode) render();
  };
  img.addEventListener('load', () => {
    settle('loaded');
  });
  img.addEventListener('error', () => {
    settle('broken');
  });
  return img;
}

function harnessIcon(harness: QuotaHarnessView): HTMLElement {
  if (!harness.image) return icon(harness.codicon, 'harness-icon');
  return h(
    'span',
    { class: 'harness-icon', 'aria-hidden': 'true' },
    harnessImage(harness.image.light, 'light'),
    harnessImage(harness.image.dark, 'dark'),
  );
}

interface MeterText {
  percent: string;
  reset: string;
  bar: number | null;
  /** Past its reset time: shown as reset, judged neutral (#183 review). */
  stale: boolean;
}

function meterText(meter: QuotaMeterView, now: number): MeterText {
  if (resetPassed(meter.resetsAt, now))
    return { percent: 'reset', reset: 'waiting for new data', bar: null, stale: true };
  const countdown = formatCountdown(meter.resetsAt, now);
  const reset = countdown ? `resets in ${countdown}` : '';
  return {
    percent: `${remainingPercent(meter.usedPercent)}% left`,
    reset,
    bar: Math.max(0, Math.min(100, meter.usedPercent)),
    stale: false,
  };
}

/**
 * One meter in two compact lines around its bar (#186): the pool name and the percent left above it, the limit label
 * and the reset countdown below it.
 */
function renderMeter(poolLabel: string, meter: QuotaMeterView, text: MeterText): HTMLElement {
  const severity = text.stale ? 'stale' : SEVERITY_CLASS[meter.severity];
  const fill = h('div', { class: 'fill' });
  // Through the CSSOM: the CSP blocks inline `style` attributes.
  if (text.bar !== null) fill.style.width = `${text.bar}%`;
  return h(
    'div',
    { class: `meter ${severity}`.trim(), title: meter.tooltip, 'data-key': meter.key },
    h(
      'div',
      { class: 'meter-line' },
      h('span', { class: 'meter-pool' }, poolLabel),
      h('span', { class: 'meter-percent' }, text.percent),
    ),
    text.bar === null
      ? null
      : h(
          'div',
          {
            class: 'bar',
            role: 'progressbar',
            'aria-valuemin': '0',
            'aria-valuemax': '100',
            'aria-valuenow': String(Math.round(text.bar)),
            'aria-label': `${poolLabel}, ${meter.label}: ${text.percent}`,
          },
          fill,
        ),
    h(
      'div',
      { class: 'meter-line meter-foot' },
      h('span', { class: 'meter-label' }, meter.label),
      text.reset ? h('span', { class: 'meter-reset' }, text.reset) : null,
    ),
  );
}

function render(): void {
  const now = Date.now();
  const rendered: RenderedQuota = { harnesses: [], empty: '' };
  const harnesses = state?.harnesses ?? [];
  if (!harnesses.length) {
    rendered.empty = EMPTY;
    root.replaceChildren(h('p', { class: 'empty' }, EMPTY));
  } else {
    root.replaceChildren(
      ...harnesses.map((harness) => {
        const out: RenderedQuota['harnesses'][number] = {
          harnessId: harness.harnessId,
          name: harness.name,
          connected: harness.connected,
          icon: harness.image ? (imageState.get(harness.image.light) ?? 'loading') : 'codicon',
          empty: harness.pools.length ? '' : HARNESS_EMPTY,
          pools: [],
        };
        rendered.harnesses.push(out);
        const updated = new Date(harness.updatedAt).toLocaleTimeString();
        return h(
          'section',
          {
            class: `harness${harness.connected ? '' : ' disconnected'}`,
            'data-harness': harness.harnessId,
            title: harness.connected
              ? `${harness.name} · updated ${updated}`
              : `${harness.name} is not connected · last updated ${updated}`,
          },
          h(
            'h2',
            {},
            harnessIcon(harness),
            h('span', { class: 'harness-name' }, harness.name),
            harness.connected ? null : h('span', { class: 'muted' }, 'not connected'),
          ),
          out.empty ? h('p', { class: 'empty' }, out.empty) : null,
          ...harness.pools.map((pool) => {
            const poolOut: RenderedQuota['harnesses'][number]['pools'][number] = {
              label: pool.label,
              meters: [],
            };
            out.pools.push(poolOut);
            return h(
              'div',
              { class: `pool ${SEVERITY_CLASS[pool.severity]}`.trim() },
              pool.note ? h('div', { class: 'pool-note' }, pool.note) : null,
              ...pool.meters.map((meter) => {
                const text = meterText(meter, now);
                poolOut.meters.push({
                  label: meter.label,
                  percent: text.percent,
                  reset: text.reset,
                  bar: text.bar,
                });
                return renderMeter(pool.label, meter, text);
              }),
            );
          }),
        );
      }),
    );
  }
  if (testMode) post({ type: 'rendered', ...rendered });
}

window.addEventListener('message', (event: MessageEvent<QuotaHostMessage>) => {
  const msg = event.data;
  state = msg.state;
  testMode = msg.testMode;
  render();
});

setInterval(render, TICK_MS);
render();
post({ type: 'ready' });
