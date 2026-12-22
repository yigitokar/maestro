// The file listing and the content search behind the agents' grep and glob tools. An agent takes "No
// matches" as proof that something does not exist, so whatever was not searched has to be said.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { agentCommandEnv } from './git-env.js';
import { runProcess } from './run-process.js';
import { LEGACY_STATE_DIR, STATE_DIR } from './state-dir.js';

/** Never entered from above, tracked or not. */
const SKIP_DIRS = new Set(['.git', 'node_modules']);
/** What runs write into the state directory: their records, and a copy of the repository per writer. */
const RUN_OUTPUT = new Set(['runs', 'worktrees', 'evals']);
const FILE_CAP = 50_000;
const GIT_TIMEOUT_MS = 30_000;
const STAT_BATCH = 256;

export interface FileListing {
  /** Regular files as posix paths relative to the root, sorted. Symlinks are left out. */
  files: string[];
  /** There are more files than were listed. */
  capped: boolean;
  /** Git left ignored files out. */
  byGit: boolean;
}

const toPosix = (p: string) => p.split(path.sep).join('/');
const isStateDir = (name: string | undefined) => name === STATE_DIR || name === LEGACY_STATE_DIR;
const isSkipped = (name: string, parent: string | undefined) =>
  SKIP_DIRS.has(name) || (RUN_OUTPUT.has(name) && isStateDir(parent));
/** `rel` lies in a directory that is not entered. */
const skippedPath = (rel: string) => rel.split('/').some((part, i, all) => isSkipped(part, all[i - 1]));

function git(cwd: string, args: string[], signal?: AbortSignal) {
  return runProcess('git', args, { cwd, timeout: GIT_TIMEOUT_MS, signal, env: agentCommandEnv() });
}

/** Tracked and untracked paths under `dir` that git does not ignore; undefined when git cannot say. */
async function gitPaths(
  dir: string,
  signal?: AbortSignal,
): Promise<{ paths: string[]; cut: boolean } | undefined> {
  const res = await git(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal).catch(
    () => undefined,
  );
  signal?.throwIfAborted();
  if (res?.code !== 0 || res.timedOut) return undefined;
  // Unmerged files are listed once per stage.
  const paths = [...new Set(res.stdout.split('\0'))].filter((p) => p !== '');
  if (res.truncated) paths.pop();
  // Nothing at all is what git also says from inside an ignored directory.
  return paths.length > 0 ? { paths: paths.sort(), cut: res.truncated } : undefined;
}

/**
 * The files under `start` (a directory inside `root`) that pass `keep`. In a git repository that is what
 * git does not ignore, elsewhere every file. A `start` that is itself ignored was named on purpose, so
 * everything in it is listed.
 */
export async function listFiles(
  root: string,
  start: string,
  keep: (rel: string) => boolean,
  signal?: AbortSignal,
): Promise<FileListing> {
  const out: FileListing = { files: [], capped: false, byGit: false };
  const relOf = (abs: string) => toPosix(path.relative(root, abs));
  const full = () => {
    const reached = out.files.length >= FILE_CAP;
    if (reached) out.capped = true;
    return reached;
  };

  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    signal?.throwIfAborted();
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (full()) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!isSkipped(e.name, relOf(dir).split('/').at(-1))) await walk(abs);
      } else if (e.isFile() && keep(relOf(abs))) out.files.push(relOf(abs));
    }
  };

  const list = async (dir: string): Promise<void> => {
    const listed = await gitPaths(dir, signal);
    if (!listed) return walk(dir);
    out.byGit = true;
    if (listed.cut) out.capped = true;
    const wanted = listed.paths.filter((p) => !skippedPath(relOf(path.join(dir, p))));
    for (let i = 0; i < wanted.length && !full(); i += STAT_BATCH) {
      const batch = wanted.slice(i, i + STAT_BATCH).map((p) => path.join(dir, p));
      // A deleted file is still listed and has no stat. A submodule or nested repository is one entry, its
      // directory, so the name filter cannot come first.
      const stats = await Promise.all(batch.map((abs) => fs.lstat(abs).catch(() => undefined)));
      signal?.throwIfAborted();
      for (const [n, abs] of batch.entries()) {
        if (full()) return;
        if (stats[n]?.isDirectory()) await list(abs);
        else if (stats[n]?.isFile() && keep(relOf(abs))) out.files.push(relOf(abs));
      }
    }
  };

  // Asked from inside `start`, so that a submodule answers for its own files.
  const ignored =
    start !== root &&
    (await git(start, ['check-ignore', '-q', '.'], signal).then(
      (res) => res.code === 0,
      () => false,
    ));
  signal?.throwIfAborted();
  if (ignored || skippedPath(relOf(start))) await walk(start);
  else await list(start);
  return out;
}

/**
 * One sentence naming what git ignores under `dir`, where the text may still be; '' when nothing is. `searched`
 * are files, relative to `root`, that were searched although git ignores them.
 */
export async function ignoredNote(
  root: string,
  dir: string,
  signal?: AbortSignal,
  searched: readonly string[] = [],
): Promise<string> {
  const args = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'];
  const res = await git(dir, args, signal).catch(() => undefined);
  signal?.throwIfAborted();
  if (res?.code !== 0) return '';
  // The state directory is worth a name only where it has more than what runs write.
  const onlyRuns = async (p: string) =>
    isStateDir(path.basename(p)) &&
    (await fs.readdir(path.join(dir, p)).catch(() => [])).every((name) => RUN_OUTPUT.has(name));
  const relOf = (p: string) => toPosix(path.join(path.relative(root, dir), p));
  const paths: string[] = [];
  for (const p of res.stdout.split('\0'))
    if (p !== '' && !skippedPath(p) && !searched.includes(relOf(p)) && !(await onlyRuns(p))) paths.push(p);
  const dirs = paths.filter((p) => p.endsWith('/'));
  const files = paths.length - dirs.length;
  if (paths.length === 0) return '';
  const named = dirs.slice(0, 5).map(relOf);
  const parts = [
    ...(named.length > 0 ? [named.join(', ')] : []),
    ...(dirs.length > named.length ? [`${dirs.length - named.length} more directories`] : []),
    ...(files > 0 ? [`${files} ${files === 1 ? 'file' : 'files'}`] : []),
  ];
  return `Not searched because git ignores it: ${parts.join(' and ')}. Name a path to search it anyway.`;
}

export interface SearchRequest {
  root: string;
  files: string[];
  /** Source of a JavaScript regular expression, already known to compile. */
  pattern: string;
  matchCap: number;
  lineCap: number;
  /** Larger files are not searched but returned in `big`. */
  sizeCap: number;
}

export interface SearchResult {
  /** "file:line:text" */
  matches: string[];
  /** There are more than `matchCap` matches. */
  truncated: boolean;
  big: string[];
  binary: number;
  unreadable: number;
}

// Plain JavaScript in a string, because a worker thread cannot load TypeScript and the tests run it.
const SEARCH_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const { root, files, pattern, matchCap, lineCap, sizeCap } = workerData;
const re = new RegExp(pattern);
const out = { matches: [], truncated: false, big: [], binary: 0, unreadable: 0 };
search: for (const rel of files) {
  let data;
  try {
    const file = path.join(root, rel);
    if (fs.statSync(file).size > sizeCap) {
      out.big.push(rel);
      continue;
    }
    data = fs.readFileSync(file);
  } catch {
    out.unreadable++;
    continue;
  }
  if (data.subarray(0, 8192).includes(0)) {
    out.binary++;
    continue;
  }
  const lines = data.toString('utf8').split('\\n');
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    if (out.matches.length >= matchCap) {
      out.truncated = true;
      break search;
    }
    const line = lines[i];
    out.matches.push(rel + ':' + (i + 1) + ':' + (line.length > lineCap ? line.slice(0, lineCap) + '…' : line));
  }
}
parentPort.postMessage(out);
`;

/**
 * Matches in a worker thread: a pattern that backtracks without end would otherwise stop every agent of
 * the run, and nothing in this process could interrupt it.
 */
export function searchFiles(
  request: SearchRequest,
  opts: { timeout: number; signal?: AbortSignal },
): Promise<SearchResult> {
  return new Promise((resolve, reject) => {
    opts.signal?.throwIfAborted();
    const worker = new Worker(SEARCH_WORKER, { eval: true, execArgv: [], workerData: request });
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      fn();
    };
    const onAbort = () => settle(() => reject(new Error('aborted')));
    const timer = setTimeout(
      () =>
        settle(() =>
          reject(
            new Error(
              `the search took longer than ${opts.timeout / 1000} s and was stopped: use a simpler pattern (no nested repeats such as (a+)+) or a narrower path`,
            ),
          ),
        ),
      opts.timeout,
    );
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (result: SearchResult) => settle(() => resolve(result)));
    worker.once('error', (error) => settle(() => reject(error)));
  });
}
