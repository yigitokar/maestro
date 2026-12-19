import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';

export const STATE_DIR = '.megaswarm';
export const LEGACY_STATE_DIR = '.maestro';

/** Select a single project directory. Moving active worktrees or mixing two tool registries is unsafe. */
export function resolveStateDir(cwd: string, override?: string): string {
  if (override !== undefined) return path.resolve(cwd, override);
  const current = path.resolve(cwd, STATE_DIR);
  if (existsSync(current)) return current;
  const legacy = path.resolve(cwd, LEGACY_STATE_DIR);
  return lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory() ? legacy : current;
}
