/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** One argument, POSIX shell-quoted when it holds anything but safe characters. */
export function quoteArg(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

/**
 * A command and its arguments as one display line (#115): the command as given (it may be a whole command line when
 * there are no arguments), each argument shell-quoted.
 */
export function commandLine(command: string, args: readonly string[] = []): string {
  return [command, ...args.map(quoteArg)].join(' ');
}
