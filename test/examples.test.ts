// The Seviye 4 example scripts (examples/workflows/*.js) run through run() with FakeRunner rules:
// Example 1 review-changes (null votes, finder null, no synthesis, no Find→Verify barrier), Example 2
// find-edge-cases (dry/round termination, dedup on `seen`) and fan-out writers → coordinator merge on a
// temporary git repo. Never the network.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type FakeResponse, FakeRunner } from '../src/testing/fake-runner.js';
import type { RunRequest, WorkflowEvent } from '../src/types.js';
import { type RunOptions, run } from '../src/workflow.js';

beforeAll(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(prefix = 'megaswarm-examples-'): Promise<string> {
  const d = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function makeRepo(): Promise<string> {
  const dir = await tmp('megaswarm-examples-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(path.join(dir, 'README.md'), 'hello\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const example = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../examples/workflows/${name}.js`, import.meta.url)), 'utf8');

function start(cwd: string, opts: RunOptions) {
  const handle = run({ cwd, concurrency: 4, ...opts });
  const logs: string[] = [];
  handle.events.on('log', (e: WorkflowEvent & { type: 'log' }) => logs.push(e.message));
  return { handle, logs };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// -----------------------------------------------------------------------------------------------------

describe.each(['README.md', 'docs/megaswarm/getting-started.md'])('quick-review in %s', (file) => {
  const markdown = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const script = [...markdown.matchAll(/```js\r?\n([\s\S]*?)\r?\n```/g)]
    .map((match) => match[1]!)
    .find((source) => source.includes('quick-review'));

  it.each([
    { votes: [null, null], confirm: false },
    { votes: [false, null], confirm: false },
    { votes: [false, true], confirm: false },
    { votes: [false, false], confirm: true },
  ])('handles refuted votes $votes', async ({ votes, confirm }) => {
    const finding = { file: 'a.ts', claim: 'wrong result' };
    let count = 0;
    const runner = new FakeRunner(({ prompt }) => {
      if (prompt.includes('correctness')) return { result: { findings: [finding] } };
      if (prompt.includes('security')) return { result: { findings: [] } };
      const refuted = votes[count++];
      return { result: refuted === null ? null : { refuted } };
    });
    const { handle } = start(await tmp(), { script, runner, args: { diffRef: 'main...HEAD' } });
    expect(await handle.promise).toEqual(confirm ? [expect.objectContaining(finding)] : []);
    expect(count).toBe(2);
  });
});

describe('the review in the guide (skill/SKILL.md)', () => {
  const guide = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
  const script = [...guide.matchAll(/```js\r?\n([\s\S]*?)\r?\n```/g)]
    .map((match) => match[1]!)
    .find((source) => source.includes("name: 'review-changes', description: 'Three finders"))!;
  const found = (...claims: string[]) => ({
    findings: claims.map((claim) => ({ file: 'a.ts', claim, failure: 'f' })),
  });

  it('gives each verifier the diff, keeps what was not verified apart, and loses nothing in the synthesis', async () => {
    const runner = new FakeRunner(({ prompt }): FakeResponse => {
      if (prompt.includes('Look only for correctness')) return { result: found('real', 'wrong', 'left out') };
      if (prompt.includes('Look only for security')) return { result: found('no verifier') };
      if (prompt.includes('Look only for data loss')) return { status: 'null' };
      if (prompt.includes('Try to REFUTE')) {
        if (prompt.includes('no verifier')) return { status: 'null' };
        const verdict = (index: number, refuted: boolean) => ({ index, refuted, reason: 'r' });
        return { result: { verdicts: [verdict(1, true), verdict(0, false)] } };
      }
      return { result: { notes: [{ index: 0, severity: 'high', fix: 'do it' }] } };
    });
    const { handle, logs } = start(await tmp(), { script, runner, args: { diffRef: 'main...HEAD' } });
    const out = (await handle.promise) as Record<string, Array<Record<string, unknown>>>;
    expect(out.findings).toEqual([
      expect.objectContaining({
        claim: 'real',
        dimension: 'correctness',
        note: expect.objectContaining({ fix: 'do it' }),
      }),
    ]);
    expect(out.unverified!.map((f) => f.claim)).toEqual(['left out', 'no verifier']);
    expect(logs).toContain('4 findings: 1 confirmed, 2 not verified');
    expect(runner.liveCalls).toBe(6);
    const verifiers = runner.calls.filter((c) => c.prompt.includes('Try to REFUTE'));
    expect(verifiers.every((c) => c.prompt.includes('git diff main...HEAD'))).toBe(true);
    expect(verifiers[0]!.prompt).toContain('0. a.ts: real Scenario: f\n1. a.ts: wrong');
  });

  it('runs from end to end in a dry run', async () => {
    const { handle, logs } = start(await tmp(), {
      script,
      runner: new FakeRunner(),
      args: { diffRef: 'main...HEAD' },
    });
    await handle.promise;
    expect(logs.join('\n')).toMatch(/3 findings: \d confirmed/);
    expect(logs.filter((line) => /schema|option|promise/.test(line))).toEqual([]);
  });
});

describe('Example 1: review-changes', () => {
  const finding = (file: string, line: number, claim: string) => ({
    file,
    line,
    claim,
    failure: `${claim} fails`,
  });
  const A = finding('a.ts', 1, 'claim-A');
  const B = finding('b.ts', 2, 'claim-B');
  const C = finding('c.ts', 3, 'claim-C');

  it('null votes do not count, a null finder gives [] + log, Verify starts before the slowest Find ends', async () => {
    const dir = await tmp();
    let slowFinderDone = false;
    const verifySawSlowDone: boolean[] = [];
    const votes: Record<string, Array<FakeResponse>> = {
      // 2 of 3 survive: alive.
      'claim-A': [
        { result: { refuted: false, reason: 'r' } },
        { result: { refuted: false, reason: 'r' } },
        { status: 'null' },
      ],
      // Only 1 non-null "not refuted": counting nulls as survivors would wrongly keep it.
      'claim-B': [{ result: { refuted: false, reason: 'r' } }, { status: 'null' }, { status: 'null' }],
      'claim-C': [0, 1, 2].map(() => ({ result: { refuted: true, reason: 'r' } })),
    };
    const runner = new FakeRunner(async (req): Promise<FakeResponse> => {
      const p = req.prompt;
      if (p.includes('Look only for logic errors')) return { result: { findings: [A, B] } };
      if (p.includes('Look only for security problems')) return { status: 'null' };
      if (p.includes('Look only for data loss')) {
        // The flag flips only when the slow finder's result is produced, i.e. after its turn wait.
        return {
          delayMs: 400,
          result: () => {
            slowFinderDone = true;
            return { findings: [C] };
          },
        };
      }
      if (p.startsWith('Try to REFUTE this claim')) {
        verifySawSlowDone.push(slowFinderDone);
        const claim = /claim-[ABC]/.exec(p)![0];
        const i = Number(/Perspective (\d)/.exec(p)![1]);
        return votes[claim]![i]!;
      }
      if (p.includes('one note per index'))
        return { result: { notes: [{ index: 0, severity: 'high', fix: 'fix it' }] } };
      throw new Error(`unexpected prompt: ${p}`);
    });
    const { handle, logs } = start(dir, {
      runner,
      runId: 'rc1',
      script: example('review-changes'),
      args: { diffRef: 'main...HEAD' },
    });
    const out = await handle.promise;

    expect(out).toEqual({
      findings: [{ ...A, dimension: 'correctness', severity: 'high', fix: 'fix it' }],
      unverified: [{ ...B, dimension: 'correctness' }],
    });
    expect(logs).toContain('security: finder returned null');
    expect(logs).toContain('1 findings passed the vote');
    expect(logs).toContain('1 findings got too few votes to decide');
    // No Find→Verify barrier: correctness verifiers ran while data-loss was still finding.
    expect(verifySawSlowDone.length).toBe(9);
    expect(verifySawSlowDone[0]).toBe(false);
    // Synthesis gets only the confirmed finding (A), with its dimension.
    const synth = runner.calls.filter((c) => c.prompt.includes('one note per index'));
    expect(synth).toHaveLength(1);
    expect(synth[0]!.prompt).toContain('"claim":"claim-A"');
    expect(synth[0]!.prompt).toContain('"dimension":"correctness"');
    expect(synth[0]!.prompt).not.toContain('claim-B');
    expect(synth[0]!.prompt).not.toContain('claim-C');
    // Verifiers run with effort high (spec: refutation stages use high effort).
    const verifiers = runner.calls.filter((c) => c.prompt.startsWith('Try to REFUTE this claim'));
    expect(verifiers.every((c) => c.effort === 'high')).toBe(true);
  });

  it("args.skepticEffort overrides the verifiers' effort; finders and synthesis keep the default", async () => {
    const dir = await tmp();
    const runner = new FakeRunner((req): FakeResponse => {
      if (req.prompt.startsWith('Diff:')) {
        return { result: { findings: [{ file: 'a.ts', line: 1, claim: 'c', failure: 'f' }] } };
      }
      if (req.prompt.startsWith('Try to REFUTE this claim'))
        return { result: { refuted: false, reason: 'r' } };
      return { status: 'null' };
    });
    const { handle, logs } = start(dir, {
      runner,
      runId: 'rc-effort',
      script: example('review-changes'),
      args: { diffRef: 'main...HEAD', skepticEffort: 'medium' },
    });
    // A synthesis that fails takes nothing away: the findings were confirmed before it ran.
    const { findings } = (await handle.promise) as { findings: object[] };
    expect(findings).toHaveLength(3);
    expect(findings[0]).toMatchObject({ claim: 'c', severity: 'unknown', fix: '' });
    expect(logs).toContain('severities and fixes are missing: the synthesis returned null');
    const verifiers = runner.calls.filter((c) => c.prompt.startsWith('Try to REFUTE this claim'));
    expect(verifiers).toHaveLength(9);
    expect(verifiers.every((c) => c.effort === 'medium')).toBe(true);
    const others = runner.calls.filter((c) => !c.prompt.startsWith('Try to REFUTE this claim'));
    expect(others.every((c) => c.effort === undefined)).toBe(true);
  });

  it('nothing confirmed: { findings: [] } and no synthesis agent', async () => {
    const dir = await tmp();
    const runner = new FakeRunner((req): FakeResponse => {
      if (req.prompt.startsWith('Diff:')) return { result: { findings: [] } };
      throw new Error(`unexpected prompt: ${req.prompt}`);
    });
    const { handle, logs } = start(dir, {
      runner,
      runId: 'rc2',
      script: example('review-changes'),
      args: { diffRef: 'HEAD~1' },
    });
    expect(await handle.promise).toEqual({ findings: [] });
    expect(runner.liveCalls).toBe(3);
    expect(runner.calls.some((c) => c.prompt.includes('one note per index'))).toBe(false);
    expect(logs).toContain('0 findings passed the vote');
  });
});

// -----------------------------------------------------------------------------------------------------

describe('Example 2: find-edge-cases (loop-until-dry)', () => {
  const round = (p: string) => Number(/Round (\d+)\./.exec(p)![1]);
  const lens = (p: string) => ['empty input', 'concurrency', 'error paths'].findIndex((l) => p.includes(l));
  const isVerify = (p: string) => p.includes('a real bug?');

  it('stops after 2 dry rounds; dedup is on seen, so a rejected bug that comes back is not re-verified', async () => {
    const dir = await tmp();
    const runner = new FakeRunner((req): FakeResponse => {
      const p = req.prompt;
      if (isVerify(p)) {
        if (p.includes('"d1"')) return { result: { real: true } };
        if (p.includes('"d2"')) return { result: { real: false } };
        if (p.includes('"d3"')) return { status: 'null' };
        throw new Error(`unexpected verify: ${p}`);
      }
      const r = round(p);
      const l = lens(p);
      if (r === 1 && l === 0)
        return {
          result: {
            bugs: [
              { key: 'k1', desc: 'd1' },
              { key: 'k2', desc: 'd2' },
            ],
          },
        };
      if (r === 1 && l === 1) return { result: { bugs: [{ key: 'k3', desc: 'd3' }] } };
      if (r === 1 && l === 2) return { status: 'null' };
      // k2 was rejected by the jury; it is in seen (not in confirmed), so this round stays dry.
      if (r === 2 && l === 0) return { result: { bugs: [{ key: 'k2', desc: 'd2' }] } };
      return { result: { bugs: [] } };
    });
    const { handle, logs } = start(dir, {
      runner,
      runId: 'fe1',
      script: example('find-edge-cases'),
      args: { target: 'src/journal.ts' },
    });
    // k3 lost its verdict to a failed agent: neither confirmed nor dropped.
    expect(await handle.promise).toEqual({
      confirmed: [{ key: 'k1', desc: 'd1' }],
      rounds: 3,
      unverified: [{ key: 'k3', desc: 'd3' }],
    });
    expect(logs).toContain('1 got no verdict');

    const verifies = runner.calls.filter((c) => isVerify(c.prompt));
    expect(verifies).toHaveLength(3);
    expect(runner.calls.filter((c) => !isVerify(c.prompt))).toHaveLength(9);
    expect(logs).toContain('round 1: 3 new, 1 confirmed');
    expect(logs).toContain('round 2: nothing new (1/2)');
    expect(logs).toContain('round 3: nothing new (2/2)');
    expect(logs.some((m) => m.startsWith('round cap'))).toBe(false);
    // Each round tells the finders what is already known.
    const finders = runner.calls.filter((c) => !isVerify(c.prompt));
    expect(
      finders.filter((c) => round(c.prompt) === 1).every((c) => c.prompt.endsWith('(do not repeat): none')),
    ).toBe(true);
    expect(
      finders
        .filter((c) => round(c.prompt) === 2)
        .every((c) => c.prompt.endsWith('(do not repeat): k1, k2, k3')),
    ).toBe(true);
  });

  it('round cap 6: stops with the log line when every round finds something new', async () => {
    const dir = await tmp();
    const runner = new FakeRunner((req): FakeResponse => {
      const p = req.prompt;
      if (isVerify(p)) return { result: { real: false } };
      const key = `r${round(p)}-l${lens(p)}`;
      return { result: { bugs: [{ key, desc: `desc ${key}` }] } };
    });
    const { handle, logs } = start(dir, {
      runner,
      runId: 'fe2',
      script: example('find-edge-cases'),
      args: { target: 'x.ts' },
    });
    expect(await handle.promise).toEqual({ confirmed: [], rounds: 6 });
    expect(runner.calls.filter((c) => !isVerify(c.prompt))).toHaveLength(18);
    expect(runner.calls.filter((c) => isVerify(c.prompt))).toHaveLength(18);
    expect(logs).toContain('round cap reached, the search may not be complete');
  });
});

// -----------------------------------------------------------------------------------------------------

describe('Fan-out writers → coordinator merge', () => {
  const isCoordinator = (p: string) => p.startsWith('Cherry-pick these branches');

  function commits(files: Record<string, string>, result: unknown): FakeResponse {
    return {
      effect: async (req: RunRequest) => {
        for (const [f, body] of Object.entries(files)) await writeFile(path.join(req.cwd, f), body);
        git(req.cwd, 'add', '-A');
        git(req.cwd, 'commit', '-q', '-m', Object.keys(files).join(' '));
      },
      result,
    };
  }

  it('null writers are filtered, the coordinator gets branch names + summaries + overlap, writers never see a branch', async () => {
    const repo = await makeRepo();
    const runner = new FakeRunner(async (req): Promise<FakeResponse> => {
      const p = req.prompt;
      if (p.startsWith('alpha')) {
        return commits(
          { 'shared.txt': 'alpha\n', 'alpha.txt': 'a\n' },
          { summary: 'alpha summary', filesTouched: ['shared.txt', 'alpha.txt'] },
        );
      }
      if (p.startsWith('beta')) {
        await sleep(50);
        return commits(
          { 'shared.txt': 'beta\n', 'beta.txt': 'b\n' },
          { summary: 'beta summary', filesTouched: ['shared.txt', 'beta.txt'] },
        );
      }
      if (p.startsWith('gamma')) return { status: 'null', error: 'gave up' };
      if (isCoordinator(p))
        return commits({ 'merged.txt': 'm\n' }, { summary: 'merged', filesTouched: ['merged.txt'] });
      throw new Error(`unexpected prompt: ${p}`);
    });
    const tasks = ['alpha', 'beta', 'gamma'].map((key) => ({ key, brief: `${key}: do this task` }));
    const { handle, logs } = start(repo, {
      runner,
      runId: 'fan1',
      script: example('fanout-writers'),
      args: { tasks },
    });
    const out = await handle.promise;

    expect(out).toEqual({
      summary: 'merged',
      filesTouched: ['merged.txt'],
      branchName: 'wf/fan1/coordinator',
    });
    expect(logs).toContain('2/3 branches arrived');
    expect(logs).toContain('files that may conflict: shared.txt');

    const writers = runner.calls.filter((c) => !isCoordinator(c.prompt));
    expect(writers).toHaveLength(3);
    // spec 3.6: the runtime opens the branch; the agent never reads its name.
    expect(writers.every((c) => !c.prompt.includes('wf/') && !c.system.includes('wf/'))).toBe(true);
    expect(writers.every((c) => c.isolated && c.cwd !== repo)).toBe(true);

    const coord = runner.calls.filter((c) => isCoordinator(c.prompt));
    expect(coord).toHaveLength(1);
    const cp = coord[0]!.prompt;
    expect(cp).toContain('Files that may conflict: shared.txt.');
    expect(cp).toContain('- wf/fan1/alpha: alpha summary (2 files)');
    expect(cp).toContain('- wf/fan1/beta: beta summary (2 files)');
    expect(cp).not.toContain('gamma');
    expect(coord[0]).toMatchObject({ isolated: true, effort: 'high' });

    expect(git(repo, 'show', 'wf/fan1/alpha:shared.txt')).toBe('alpha');
    expect(git(repo, 'show', 'wf/fan1/beta:shared.txt')).toBe('beta');
    expect(git(repo, 'show', 'wf/fan1/coordinator:merged.txt')).toBe('m');
  });

  it('no branch arrives: the coordinator is not called and the run returns null', async () => {
    const repo = await makeRepo();
    const runner = new FakeRunner((req): FakeResponse => {
      if (isCoordinator(req.prompt)) throw new Error('coordinator must not run');
      return { status: 'null' };
    });
    const tasks = ['alpha', 'beta'].map((key) => ({ key, brief: `${key}: do this task` }));
    const { handle, logs } = start(repo, {
      runner,
      runId: 'fan2',
      script: example('fanout-writers'),
      args: { tasks },
    });
    expect(await handle.promise).toBeNull();
    expect(logs).toContain('0/2 branches arrived');
    expect(runner.liveCalls).toBe(2);
    expect(runner.calls.some((c) => isCoordinator(c.prompt))).toBe(false);
  });
});
