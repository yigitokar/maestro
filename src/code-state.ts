// What the code looked like when a run started. A resume reuses an answer when its prompt is the same, also
// when the files it was about have changed since. The journal key cannot see that (and must not: every fix
// would throw away every answer), so the run says it instead.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { childGitEnv } from './git-env.js';
import { runProcess } from './run-process.js';
import { LEGACY_STATE_DIR, STATE_DIR } from './state-dir.js';
import type { Entry } from './types.js';

export interface CodeState {
  /** The commit that is checked out; null before the first one. */
  head: string | null;
  /** The files under the run's cwd that differ from it, with the id of what is on disk (see `diskId`). */
  files: Record<string, string | null>;
  /** In place of `files` when there are more than MAX_FILES: a digest of all of them. */
  digest?: string;
}

const GIT_TIMEOUT_MS = 10_000;
const MAX_FILES = 2_000;
/** Larger files, and all files after this much in total, are told apart by size and time. */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
/** In a larger file, other line endings are a change like any other. Many of them take seconds and much memory. */
const MAX_TEXT_BYTES = 1024 * 1024;
const BATCH = 64;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const NOT_CODE = new Set(['.git', 'node_modules', STATE_DIR, LEGACY_STATE_DIR]);

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  // Without the optional locks, reading the status never gets in the way of the user's own git commands.
  const res = await runProcess('git', ['--no-optional-locks', ...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    env: childGitEnv({ LC_ALL: 'C' }),
  }).catch(() => undefined);
  return res?.code === 0 && !res.timedOut && !res.truncated ? res.stdout : undefined;
}

/** The id git gives this content, in a repository whose commits look like `head`. */
function blobId(content: string | Buffer, head: string | null): string {
  const data = Buffer.from(content);
  const hash = createHash(head?.length === 64 ? 'sha256' : 'sha1');
  return hash.update(`blob ${data.length}\0`).update(data).digest('hex');
}

/**
 * What is on disk at `abs`: the blob id of its bytes as they are, or its size and time where `byContent` says
 * no; null when there is nothing. A commit can hold other bytes for the same file (line endings, LFS), but to
 * ask git for its id runs the filters of the user, which can take seconds per file.
 */
async function diskId(
  abs: string,
  head: string | null,
  byContent: (bytes: number) => boolean,
  submodule = 'S...',
): Promise<string | null> {
  try {
    const st = await fs.lstat(abs);
    if (st.isDirectory()) {
      const commit = submodule.startsWith('S') ? await git(abs, ['rev-parse', 'HEAD']) : undefined;
      return `${commit?.trim() ?? 'directory'}${/[MU]/.test(submodule) ? '+' : ''}`;
    }
    if (st.isSymbolicLink()) return blobId(await fs.readlink(abs), head);
    return byContent(st.size) ? blobId(await fs.readFile(abs), head) : `${st.size}-${st.mtimeMs}`;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : 'unreadable';
  }
}

/** Whether the file has the content of `id` but for its line endings: git can write those anew (core.autocrlf). */
async function sameLines(abs: string, id: string, head: string | null): Promise<boolean> {
  try {
    if ((await fs.stat(abs)).size > MAX_TEXT_BYTES) return false;
    const lf = (await fs.readFile(abs, 'latin1')).replaceAll('\r\n', '\n');
    return [lf, lf.replaceAll('\n', '\r\n')].some((as) => blobId(Buffer.from(as, 'latin1'), head) === id);
  } catch {
    return false;
  }
}

/** Not all at once: there can be thousands, and each takes an open file. */
async function inBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += BATCH)
    out.push(...(await Promise.all(items.slice(i, i + BATCH).map(fn))));
  return out;
}

/**
 * Megaswarm's own files are not the code, wherever the state directory is. `rel` is relative to cwd, with
 * forward slashes.
 */
function isOwn(rel: string, cwd: string, stateDir: string): boolean {
  if (rel.split('/').some((part) => NOT_CODE.has(part))) return true;
  return ['runs', 'evals'].some((name) => {
    const dir = path.relative(cwd, path.join(stateDir, name)).split(path.sep).join('/');
    return rel.startsWith(`${dir}/`);
  });
}

/** Undefined outside a git repository, or when git does not answer in time. */
export async function readCodeState(cwd: string, stateDir: string): Promise<CodeState | undefined> {
  const [prefix, status] = await Promise.all([
    git(cwd, ['rev-parse', '--show-prefix']),
    git(cwd, [
      ...['status', '--porcelain=v2', '--branch', '-z'],
      ...['--no-renames', '--untracked-files=all', '--', '.'],
    ]),
  ]);
  if (prefix === undefined || status === undefined) return undefined;
  const cut = prefix.replace(/\n$/, '').length;
  let head: string | null = null;
  const changed: Array<{ rel: string; submodule: string }> = [];
  for (const line of status.split('\0')) {
    const oid = /^# branch\.oid ([0-9a-f]+)$/.exec(line);
    if (oid) head = oid[1]!;
    const file = /^(?:1 .. (\S+) (?:\S+ ){5}|u .. (\S+) (?:\S+ ){7}|\? )([\s\S]+)$/.exec(line);
    // An untracked directory is another repository, such as a worktree. It is not part of this one.
    if (!file || file[3]!.endsWith('/')) continue;
    const rel = file[3]!.slice(cut);
    if (!isOwn(rel, cwd, stateDir)) changed.push({ rel, submodule: file[1] ?? file[2] ?? 'N...' });
  }

  const few = changed.length <= MAX_FILES;
  let total = 0;
  const byContent = (bytes: number) => {
    if (!few || bytes > MAX_FILE_BYTES || total + bytes > MAX_TOTAL_BYTES) return false;
    total += bytes;
    return true;
  };
  const files = await inBatches(
    changed,
    async ({ rel, submodule }): Promise<[string, string | null]> => [
      rel,
      await diskId(path.join(cwd, rel), head, byContent, submodule),
    ],
  );
  files.sort(([a], [b]) => (a < b ? -1 : 1));
  if (few) return { head, files: Object.fromEntries(files) };
  return { head, files: {}, digest: createHash('sha256').update(JSON.stringify(files)).digest('hex') };
}

/** A short name for a state, for the journal rows. */
export function codeStateId(state: CodeState): string {
  const { head, files, digest } = state;
  return createHash('sha256')
    .update(JSON.stringify([head, files, digest ?? null]))
    .digest('hex')
    .slice(0, 12);
}

/**
 * The files whose content differs between two states; undefined when that cannot be told. Committing or
 * stashing and restoring the same content is no difference.
 */
async function changedFiles(
  cwd: string,
  stateDir: string,
  from: CodeState,
  to: CodeState,
): Promise<Array<{ rel: string; id: string | null | undefined }> | undefined> {
  if (codeStateId(from) === codeStateId(to)) return [];
  if (from.digest !== undefined || to.digest !== undefined) return undefined;
  // A file without an id has the content that both commits have.
  const before = new Map(Object.entries(from.files));
  const after = new Map(Object.entries(to.files));
  // One that differed then and does not now was committed, reverted or stashed. The file itself tells which.
  await inBatches(
    [...before].filter(([rel]) => !after.has(rel)),
    async ([rel, id]) => {
      const byContent = (bytes: number) => !id?.includes('-') && bytes <= MAX_FILE_BYTES;
      after.set(rel, await diskId(path.join(cwd, rel), from.head, byContent));
    },
  );
  if (from.head !== to.head) {
    const range = [from.head ?? EMPTY_TREE, to.head ?? EMPTY_TREE];
    const diff = await git(cwd, ['diff-tree', '-r', '-z', '--no-renames', '--relative', ...range, '--', '.']);
    if (diff === undefined) return undefined;
    // ":<mode> <mode> <old id> <new id> <status>", then the path. An id of zeros: there is no such file.
    const parts = diff.split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const rel = parts[i + 1]!;
      const [old, now] = parts[i]!.split(' ')
        .slice(2, 4)
        .map((id) => (/^0+$/.test(id) ? null : id));
      if (!before.has(rel)) before.set(rel, old!);
      if (!after.has(rel)) after.set(rel, now!);
    }
  }
  const differ = [...new Set([...before.keys(), ...after.keys()])]
    .filter((rel) => before.get(rel) !== after.get(rel) && !isOwn(rel, cwd, stateDir))
    .sort();
  // Only where one of the two ids is from disk. What two commits have is compared as git has it.
  const same = await inBatches(differ, async (rel) => {
    const [old, now] = [before.get(rel), after.get(rel)];
    const read = Object.hasOwn(from.files, rel) || Object.hasOwn(to.files, rel);
    if (!read || !old || !now || old.includes('-') || now.includes('-')) return false;
    return sameLines(path.join(cwd, rel), old, from.head);
  });
  return differ.filter((_, i) => !same[i]).map((rel) => ({ rel, id: after.get(rel) }));
}

/** Saved answers whose agent saw other code than there is now. */
export interface StaleAnswers {
  count: number;
  /** The states they were recorded in. */
  states: Set<string>;
  /** What changed since then; empty when git cannot tell. */
  files: string[];
}

/** Undefined when every saved answer is about the code as it is, or says nothing about it (older journals). */
export async function findStaleAnswers(opts: {
  cwd: string;
  stateDir: string;
  rows: readonly Entry[];
  /** The states in the run's run.json. */
  saved: Record<string, CodeState> | undefined;
  now: CodeState | undefined;
  /** The script about to run. Editing it is what a resume is for, so its file is not a change. */
  script: string;
}): Promise<StaleAnswers | undefined> {
  const { cwd, stateDir, saved, now } = opts;
  if (!now) return undefined;
  const latest = new Map<string, Entry>();
  for (const row of opts.rows) if (row.status === 'ok') latest.set(row.key, row);
  const counts = new Map<string, number>();
  for (const { code } of latest.values()) if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
  counts.delete(codeStateId(now));
  const script = [opts.script, opts.script.replaceAll('\r\n', '\n')].map((text) => blobId(text, now.head));
  const stale: StaleAnswers = { count: 0, states: new Set(), files: [] };
  const files = new Set<string>();
  for (const [id, count] of counts) {
    const from = saved?.[id];
    const changed = from && (await changedFiles(cwd, stateDir, from, now));
    const code = changed?.filter((file) => !script.includes(file.id!));
    if (code?.length === 0) continue;
    for (const { rel } of code ?? []) files.add(rel);
    stale.count += count;
    stale.states.add(id);
  }
  stale.files = [...files].sort();
  return stale.count > 0 ? stale : undefined;
}

/** "a.ts, b.ts and 3 more files"; '' without names. */
export function nameFiles(files: string[], total = files.length): string {
  const named = files.slice(0, 5);
  const more = total - named.length;
  if (named.length === 0) return '';
  return `${named.join(', ')}${more > 0 ? ` and ${more} more ${more === 1 ? 'file' : 'files'}` : ''}`;
}
