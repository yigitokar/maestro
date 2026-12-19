import { once } from 'node:events';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as journal from '../src/journal.js';
import * as seeds from '../src/replay.js';
import { FakeRunner } from '../src/testing/fake-runner.js';
import { LIMITS } from '../src/types.js';
import { replay, run } from '../src/workflow.js';

// A writable copy lets us spy on copyFile without modifying Node's built-in ESM namespace.
vi.mock(import('node:fs/promises'), async (load) => ({ ...(await load()) }));

const script = `export const meta = { name: 'order', description: 'd' };
const out = [];
for (const step of args.steps) out.push(await agent(step, { label: args.label ?? step }));
if (args.wait) await new Promise(() => {});
return out;`;

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-replay-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

async function start(steps: string[]) {
  const runner = new FakeRunner((req) => ({ result: `source:${req.prompt}` }));
  const source = run({ cwd, script, runner, args: { steps } });
  await source.promise;
  return source;
}

async function expectRejectedFork(fromRunId: string, reason: RegExp) {
  const runner = new FakeRunner();
  const fork = replay({ cwd, runner, fromRunId, from: '#1' });
  await expect(fork.promise).rejects.toThrow(reason);
  expect(runner.liveCalls).toBe(0);
  expect(existsSync(fork.runDir)).toBe(false);
}

it('never pairs an earlier journal snapshot with the call order of a just-finished resume', async () => {
  const source = await start(['B']);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runner = new FakeRunner(async (req) => {
    await pending;
    return { result: `source:${req.prompt}` };
  });
  const resume = run({ cwd, runner, resumeFromRunId: source.runId, args: { steps: ['A', 'B'] } });
  await once(resume.events, 'agent_start');

  // If replay takes a snapshot before checking the order it sees only B, then reruns A as well.
  const read = journal.readEntries;
  const snapshot = vi.spyOn(journal, 'readEntries').mockImplementationOnce(async (dir) => {
    const rows = await read(dir);
    release();
    await resume.promise;
    return rows;
  });
  try {
    await rm(path.join(source.runDir, 'events.jsonl'));
    await expectRejectedFork(source.runId, /call order|active|running/);
  } finally {
    snapshot.mockRestore();
    release();
    await resume.promise;
  }
  const fork = new FakeRunner((req) => ({ result: `fork:${req.prompt}` }));
  const result = await replay({ cwd, runner: fork, fromRunId: source.runId, from: '#1' }).promise;
  expect(result).toEqual(['source:A', 'fork:B']);
  expect(fork.calls.map((req) => req.prompt)).toEqual(['B']);
});

it('rejects a replay if a cache-only resume changes the inputs after the cut is selected', async () => {
  const source = await start(['A', 'B']);
  const runner = new FakeRunner();
  const prepare = seeds.prepareReplaySeed;
  vi.spyOn(seeds, 'prepareReplaySeed').mockImplementationOnce(async (...args) => {
    const seed = await prepare(...args);
    await run({ cwd, runner, resumeFromRunId: source.runId, args: { steps: ['B', 'A'] } }).promise;
    return seed;
  });
  await expectRejectedFork(source.runId, /source run changed/);
  expect(runner.liveCalls).toBe(0);
  const fork = new FakeRunner((req) => ({ result: `fork:${req.prompt}` }));
  const result = await replay({ cwd, runner: fork, fromRunId: source.runId, from: '#1' }).promise;
  expect(result).toEqual(['source:B', 'fork:A']);
});

it('rejects a second writer without mutating the active attempt and allows a resume after stop', async () => {
  const source = await start(['A']);
  const runner = new FakeRunner();
  const resume = (label: string, wait = false) =>
    run({ cwd, runner, resumeFromRunId: source.runId, args: { steps: ['A'], label, wait } });
  const older = resume('older', true);
  const [hit] = await once(older.events, 'agent_end');
  const files = ['run.json', 'script.js', 'args.json', 'journal.jsonl', 'calls.json'];
  const snapshot = () => Promise.all(files.map((file) => readFile(path.join(source.runDir, file), 'utf8')));
  try {
    expect(hit.cached).toBe(true);
    const before = await snapshot();
    await expect(resume('newer').promise).rejects.toThrow(/active|running|busy|in use|locked/i);
    expect(await snapshot()).toEqual(before);
    expect(existsSync(path.join(source.runDir, 'outcome.json'))).toBe(false);
  } finally {
    older.stop();
    await expect(older.promise).rejects.toMatchObject({ code: 'run_stopped' });
  }
  await resume('newer').promise;
  expect(runner.liveCalls).toBe(0);
  const fork = replay({ cwd, runner, fromRunId: source.runId, from: 'newer' });
  await fork.promise;
  expect(runner.liveCalls).toBe(1);
});

it('discards staged blobs and leaves the fork ID reusable if the source resumes during copy', async () => {
  const big = 'x'.repeat(LIMITS.blobThresholdBytes + 1);
  const initial = new FakeRunner((req) => ({ result: req.prompt === 'A' ? big : 'source:B' }));
  const source = run({ cwd, script, runner: initial, args: { steps: ['A', 'B'] } });
  await source.promise;

  const runner = new FakeRunner((req) => ({ result: `fork:${req.prompt}` }));
  const fork = () => replay({ cwd, runner, fromRunId: source.runId, from: '#1', runId: 'blob-fork' });
  const files = async () => (await fs.readdir(cwd, { recursive: true })).sort();
  const before = await files();
  const copy = fs.copyFile;
  vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (...args) => {
    await copy(...args);
    await run({ cwd, runner, resumeFromRunId: source.runId }).promise;
  });
  const rejected = fork();
  await expect(rejected.promise).rejects.toThrow(/source run changed/);
  expect(runner.liveCalls).toBe(0);
  expect(existsSync(rejected.runDir)).toBe(false);
  expect(await files()).toEqual(before);

  expect(await fork().promise).toEqual([big, 'fork:B']);
  expect(runner.calls.map((req) => req.prompt)).toEqual(['B']);
});
