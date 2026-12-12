import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Return contract (spec Level 1, the return contract). */
export const RETURN_CONTRACT =
  'Your final message IS the return value of this call: it is raw data for the program that called you, ' +
  'not a message to a human. Do not add greetings, explanations or summaries around it.';

/** The commit sentence of WRITER_INSTRUCTION; a runner that commits for the agent replaces it. */
export const WRITER_COMMIT_INSTRUCTION =
  'When finished, commit your changes with git_commit. Uncommitted work is not handed off.';

export const WRITER_INSTRUCTION =
  'You are on a branch prepared for you; work only in the current working directory. ' +
  `${WRITER_COMMIT_INSTRUCTION}\n` +
  // spec 3.6: node_modules and build artifacts are not copied into the worktree; the agent does not install.
  'Do not run npm install or any other package install (npm/pnpm/yarn/bun/pip install, npm ci): ' +
  'node_modules and build artifacts are not copied into this worktree (at most symlinked from the main checkout).';

/** System prompt: return contract + project CLAUDE.md (when present) + commit instruction for writers. */
export function systemPrompt(opts: { cwd: string; writer: boolean }): string {
  const parts = [RETURN_CONTRACT];
  if (opts.writer) parts.push(WRITER_INSTRUCTION);
  try {
    const md = readFileSync(path.join(opts.cwd, 'CLAUDE.md'), 'utf8').trim();
    if (md !== '') parts.push(`Project instructions (CLAUDE.md):\n\n${md}`);
  } catch {
    // no CLAUDE.md
  }
  return parts.join('\n\n');
}
