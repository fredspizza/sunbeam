/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** MCP tool results shared by the built-in Sunbeam server's tool groups. */

/** A JSON result. */
export function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

/** A tool error (the agent sees the message; the call itself succeeds). */
export function toolError(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}
