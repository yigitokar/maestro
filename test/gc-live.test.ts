// `gc --delete` runs in its own process, often while a workflow is still going. It must never take a
// worktree or a branch away from that run, wherever the run was started and wherever it keeps its state.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { type GcResult, gc, Isolation } from '../src/isolation.js';
import type { AgentRunner, RunRequest } from '../src/types.js';
import { replay, run } from '../src/workflow.js';

let dir: string;
let repo: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const branches = () => git(repo, 'branch', '--list', 'wf/*', '--format=%(refname:short)').split('\n');
const inUseFiles = () => readdir(path.join(repo, '.git', 'megaswarm', 'in-use')).catch(() => []);

beforeEach(async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'megaswarm-gc-')));
  repo = path.join(dir, 'repo');
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.name', 'T'],
    ['user.email', 't@example.com'],
    ['commit.gpgsign', 'false'],
  ])
    git(repo, 'config', key!, value!);
  await writeFile(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function commit(cwd: string, file: string): Promise<void> {
  await writeFile(path.join(cwd, file), `${file}\n`);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', file);
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'close');
  return child.pid!;
}

it('leaves a live run alone, even with --force and when it was started in a linked worktree', async () => {
  const linked = path.join(dir, 'linked');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);
  const during: GcResult[] = [];
  let reader = '';
  const runner: AgentRunner = {
    async run(req: RunRequest) {
      if (req.prompt === 'write') await commit(req.cwd, 'new.txt');
      else {
        reader = req.cwd;
        // What is at stake: a clean worktree, and work that exists only on an unmerged branch.
        during.push(await gc({ repoDir: repo, delete: true, force: true }));
        expect(existsSync(path.join(req.cwd, 'a.txt'))).toBe(true);
      }
      return { status: 'ok', result: 'done', usage: { input_tokens: 1, output_tokens: 1 }, turns: 1 };
    },
  };
  const script = `export const meta = { name: 'w', description: 'd' }
    const written = await agent('write', { label: 'w', isolation: 'worktree', tools: ['write_file'] })
    await agent('read', { isolation: 'worktree' })
    return written`;
  const handle = run({ script, runId: 'r1', cwd: linked, stateDir: path.join(dir, 'state'), runner });
  expect(await handle.promise).toEqual({ result: 'done', branchName: 'wf/r1/w' });
  expect(during).toEqual([
    {
      dirtyWorktrees: [],
      mergedBranches: [],
      unmergedBranches: [],
      removed: [],
      inUse: [reader, 'wf/r1/w'],
    },
  ]);

  // Over: nothing says "in use" any more, and the branch is an ordinary leftover.
  expect(await inUseFiles()).toEqual([]);
  expect(await gc({ repoDir: repo })).toMatchObject({ unmergedBranches: ['wf/r1/w'], inUse: [] });
});

// A resumed run, or a replay, has work on branches long before it reaches the calls that made them. Its own
// lock is no help here: gc looks for locks under the main checkout, and this state is in a linked worktree.
it('leaves the saved branches of a resumed run and of a replay alone from the start', async () => {
  const linked = path.join(dir, 'linked');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);
  const during: GcResult[] = [];
  const runner: AgentRunner = {
    async run(req: RunRequest) {
      if (req.prompt === 'write') await commit(req.cwd, 'new.txt');
      else during.push(await gc({ repoDir: repo, delete: true, force: true }));
      return { status: 'ok', result: 'done', usage: { input_tokens: 1, output_tokens: 1 }, turns: 1 };
    },
  };
  // The first agent has another prompt each time, so it runs before the saved writer is reached.
  const script = `export const meta = { name: 'w', description: 'd' }
    await agent('look ' + args, { label: 'look' })
    return agent('write', { label: 'w', isolation: 'worktree', tools: ['write_file'] })`;
  const written = { result: 'done', branchName: 'wf/r1/w' };
  expect(await run({ script, args: 1, runId: 'r1', cwd: linked, runner }).promise).toEqual(written);
  expect(await run({ script, args: 2, resumeFromRunId: 'r1', cwd: linked, runner }).promise).toEqual(written);
  const fork = replay({ fromRunId: 'r1', script, args: 3, cwd: linked, runner });
  expect(await fork.promise).toEqual(written);
  const nothing = { mergedBranches: [], unmergedBranches: [], removed: [], inUse: [] };
  expect(during).toEqual([
    { dirtyWorktrees: [], ...nothing },
    { dirtyWorktrees: [], ...nothing, inUse: ['wf/r1/w'] },
    { dirtyWorktrees: [], ...nothing, inUse: ['wf/r1/w'] },
  ]);
  expect(await inUseFiles()).toEqual([]);
});

describe('gc --delete --force', () => {
  const force = () => gc({ repoDir: repo, delete: true, force: true });

  it('collects what a killed run left, and its in-use file', async () => {
    const iso = new Isolation({ repoDir: repo, runId: 'dead' });
    const lease = await iso.open({ key: 'a:0', label: 'a', hash: 'a'.repeat(64), n: 0, writer: true });
    const inUse = path.join(repo, '.git', 'megaswarm', 'in-use');
    await mkdir(inUse, { recursive: true });
    const content = JSON.stringify({ run: 'dead', root: path.dirname(lease.path) });
    await writeFile(path.join(inUse, `${await deadPid()}-${randomUUID()}`), content);
    expect((await gc({ repoDir: repo })).inUse).toEqual([]);
    expect(await inUseFiles()).toHaveLength(1); // listing changes nothing
    expect((await force()).removed).toEqual([lease.path, 'wf/dead/a']);
    expect(await inUseFiles()).toEqual([]);
  });

  it('removes nothing while a live process uses something it cannot read', async () => {
    git(repo, 'branch', 'wf/r1/x');
    const inUse = path.join(repo, '.git', 'megaswarm', 'in-use');
    await mkdir(inUse, { recursive: true });
    await writeFile(path.join(inUse, `${process.pid}-${randomUUID()}`), '');
    expect(await force()).toMatchObject({ removed: [], inUse: ['wf/r1/x'] });
  });

  it('goes by the lock of the run where there is no in-use file (an older version)', async () => {
    git(repo, 'branch', 'wf/r1/x');
    git(repo, 'branch', 'wf/r2/x');
    const lock = (run: string, pid: number) =>
      mkdir(path.join(repo, '.megaswarm', 'runs', run, '.writer', `${pid}-${randomUUID()}`), {
        recursive: true,
      });
    await lock('r1', process.pid);
    await lock('r2', await deadPid());
    expect(await force()).toMatchObject({ removed: ['wf/r2/x'], inUse: ['wf/r1/x'] });
  });

  it('keeps the branches that a replay takes over from its source run', async () => {
    git(repo, 'branch', 'wf/source/w');
    const fork = new Isolation({ repoDir: repo, runId: 'copy', live: true });
    const commitSha = git(repo, 'rev-parse', 'HEAD');
    const writer = { branchName: 'wf/source/w', commitSha };
    await fork.reserve([{ writer }, {}] as unknown as Parameters<Isolation['reserve']>[0]);
    expect(await inUseFiles()).toHaveLength(1);
    expect(await force()).toMatchObject({ removed: [], inUse: ['wf/source/w'] });
    await fork.release();
    expect(await force()).toMatchObject({ removed: ['wf/source/w'], inUse: [] });
    expect(branches()).toEqual(['']);
  });
});

it('the CLI lists what is in use apart from what can be deleted', async () => {
  const iso = new Isolation({ repoDir: repo, runId: 'r1', live: true });
  const lease = await iso.open({ key: 'a:0', label: 'a', hash: 'a'.repeat(64), n: 0, writer: true });
  let stdout = '';
  const write = (text: string) => {
    stdout += text;
    return true;
  };
  const io = { cwd: repo, stdout: { write }, stderr: { write: () => true } };
  expect(await main(['gc', '--delete'], io as unknown as Parameters<typeof main>[1])).toBe(0);
  expect(stdout).toContain(
    `in use by a run that is still going (never deleted):\n  ${lease.path}\n  wf/r1/a\nremoved:\n  (none)`,
  );
  await lease.close(true);
  await iso.release();
});
