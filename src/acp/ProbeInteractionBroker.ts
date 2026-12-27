/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type InteractionBroker } from './InteractionBroker';
import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from './types';

/**
 * #212: answers a harness probe's permission and elicitation requests without asking the user. A probe session
 * only gathers settings and runs no prompt, so whatever the agent asks is declined (never approved) and logged.
 */
export class ProbeInteractionBroker implements InteractionBroker {
  constructor(private readonly log: (message: string) => void) {}

  requestPermission(request: PermissionRequest): Promise<PermissionOutcome> {
    this.log(`Harness probe: permission request "${request.title}" cancelled`);
    return Promise.resolve({ outcome: 'cancelled' });
  }

  elicit(request: ElicitationRequest): Promise<ElicitationResult> {
    this.log(`Harness probe: question "${request.message}" declined`);
    return Promise.resolve({ action: 'decline' });
  }
}
