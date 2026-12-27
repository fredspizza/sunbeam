/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import { type LaunchSpec } from '../../src/harness/types';

/**
 * Locates the bundled mock agent and its scenarios. Test bundles live in `out/test/<suite>/`, the mock in
 * `out/test/mock-agent/`.
 */
const MOCK_AGENT_DIR = path.resolve(__dirname, '..', 'mock-agent');
const MOCK_AGENT_SCRIPT = path.join(MOCK_AGENT_DIR, 'mockAgent.js');

function scenarioPath(name: string): string {
  return path.join(MOCK_AGENT_DIR, 'scenarios', `${name}.json`);
}

/**
 * Launch spec running the mock agent with the current Node/Electron binary. Inside VS Code `process.execPath` is
 * Electron, which `ELECTRON_RUN_AS_NODE` turns into plain Node.
 */
export function mockLaunch(scenario: string): LaunchSpec {
  return {
    command: process.execPath,
    args: [MOCK_AGENT_SCRIPT, scenarioPath(scenario)],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    cwdPolicy: 'session',
  };
}
