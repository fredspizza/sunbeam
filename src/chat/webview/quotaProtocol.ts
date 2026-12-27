/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Messages between the host and the Quota panel webview (#183). */

/** 0 = fine or not judged, 1 = warning, 2 = exceeded / pool not usable. */
export type QuotaSeverity = 0 | 1 | 2;

export interface QuotaMeterView {
  /** `<poolId>/<meterId>`. */
  key: string;
  label: string;
  /** Used share, 0–100+ (reported, or worked out from the limit); undefined without one (a balance). */
  /** Meters without a percent (a balance, an amount without a limit) are not shown (#186). */
  usedPercent: number;
  /** RFC 3339. */
  resetsAt?: string | undefined;
  /** Hover text: every reported value. */
  tooltip: string;
  severity: QuotaSeverity;
}

export interface QuotaPoolView {
  poolId: string;
  label: string;
  /** Pool state (when not usable) and description. */
  note?: string | undefined;
  severity: QuotaSeverity;
  meters: QuotaMeterView[];
}

export interface QuotaHarnessView {
  harnessId: string;
  name: string;
  /** Webview URIs of the harness icon (light/dark themes); undefined: the codicon is shown. */
  image?: { light: string; dark: string } | undefined;
  codicon: string;
  /** A session of the harness is connected; otherwise the last snapshot is shown greyed out. */
  connected: boolean;
  /** Epoch ms of the snapshot. */
  updatedAt: number;
  pools: QuotaPoolView[];
}

export interface QuotaPanelState {
  harnesses: QuotaHarnessView[];
}

/** What the webview shows, reported in test mode. */
export interface RenderedQuota {
  harnesses: {
    harnessId: string;
    name: string;
    connected: boolean;
    /** The harness icon: a codicon (no image sent), or the image's load state. */
    icon: 'codicon' | 'loading' | 'loaded' | 'broken';
    /** The note shown instead of pools when the harness has none to show (#278); empty otherwise. */
    empty: string;
    pools: {
      label: string;
      meters: { label: string; percent: string; reset: string; bar: number | null }[];
    }[];
  }[];
  empty: string;
}

export interface QuotaHostMessage {
  type: 'state';
  state: QuotaPanelState;
  testMode: boolean;
}

export type QuotaWebviewMessage = { type: 'ready' } | ({ type: 'rendered' } & RenderedQuota);
