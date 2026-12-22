// Where in the workflow script an error came from. A script runs in a vm context, so its errors carry a
// stack whose frames name the script file; the message alone ("x is not a function") does not say which
// of forty agent() calls was at fault, and the stack never reaches a caller of the MCP tools.

import path from 'node:path';

export function errorText(e: unknown): string {
  const m = (e as { message?: unknown } | null)?.message;
  return typeof m === 'string' ? m : String(e);
}

/** Positions of errors that ended a run, kept beside the errors so nothing is written into them. */
const positions = new WeakMap<object, string>();

/** Remembers the script position of the error a run rejects with; `files` are its script files. */
export function locateRunError(error: unknown, files: Iterable<string>): void {
  const position = scriptPosition(error, files);
  if (position !== undefined) positions.set(error as object, position);
}

/** The message of the error a run rejected with, with its script position when one is known. */
export function runErrorText(error: unknown): string {
  const text = errorText(error);
  const known = error !== null && typeof error === 'object' ? positions.get(error) : undefined;
  return known === undefined ? text : `${text} (at ${known})`;
}

/** `script.js:4:32` for the innermost stack frame that lies in one of `files`; undefined without one. */
export function scriptPosition(error: unknown, files: Iterable<string>): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const stack = (error as { stack?: unknown }).stack;
  if (typeof stack !== 'string') return undefined;
  const known = [...files];
  for (const line of stack.split('\n')) {
    // Only frames: the message can hold several lines and may quote a path of its own.
    if (!/^\s*at /.test(line)) continue;
    for (const file of known) {
      const at = line.indexOf(`${file}:`);
      if (at === -1) continue;
      const position = /^:(\d+):(\d+)\)?$/.exec(line.slice(at + file.length));
      if (position) return `${path.basename(file)}:${position[1]}:${position[2]}`;
    }
  }
  return undefined;
}
