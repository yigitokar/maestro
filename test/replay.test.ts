import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RecordedCall } from '../src/call-order.js';
import { main } from '../src/cli.js';
import { inspectRun } from '../src/inspect.js';
import { readEntries } from '../src/journal.js';
import { prepareReplaySeed, resolveReplayTarget } from '../src/replay.js';
import { FakeRunner } from '../src/testing/fake-runner.js';
import { LIMITS, type WorkflowEvent } from '../src/types.js';
import { replay, run } from '../src/workflow.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-replay-'));
  dirs.push(d);
  return d;
}

const THREE_PHASE_SCRIPT = `export const meta = {
  name: 'three-phase',
  description: 'ingest -> analyze -> synth',
  phases: [{ title: 'Ingest' }, { title: 'Analyze' }, { title: 'Synth' }],
};
const docs = await agent('read repo', { label: 'ingest', phase: 'Ingest' });
const issues = await agent('analyze: ' + docs, { label: 'analyze', phase: 'Analyze' });
const report = await agent('summarize: ' + issues, { label: 'synth', phase: 'Synth' });
return { docs, issues, report };`;

describe('time-travel replay', () => {
  it('reserves #digits for indices while bare digits prefer labels', () => {
    const timeline = ['first', '#0', '0', '#9'].map((label, id) => ({ id, key: label, pos: id, label }));
    expect(resolveReplayTarget(timeline, '#0')?.id).toBe(0);
    expect(resolveReplayTarget(timeline, '0')?.id).toBe(2);
    expect(resolveReplayTarget(timeline, '#9')).toBeUndefined();
  });

  it('forks into a new runId, serves upstream nodes from cache, re-runs target & downstream live, and leaves source untouched', async () => {
    const cwd = await tmp();
    const r1 = new FakeRunner((req) => ({ result: `v1:${req.prompt}` }));
    const first = run({ cwd, runner: r1, script: THREE_PHASE_SCRIPT, runId: 'run-v1' });
    const out1 = await first.promise;
    expect(r1.liveCalls).toBe(3);

    const beforeJournal = await readFile(path.join(first.runDir, 'journal.jsonl'), 'utf8');
    const beforeOutcome = await readFile(path.join(first.runDir, 'outcome.json'), 'utf8');
    const beforeRunJson = await readFile(path.join(first.runDir, 'run.json'), 'utf8');

    // Replay from `analyze` with a new runner returning v2 answers — prompt didn't change,
    // yet `analyze` and `synth` must execute live while `ingest` is served from cache!
    const r2 = new FakeRunner((req) => ({ result: `v2:${req.prompt}` }));
    const events: WorkflowEvent[] = [];
    const second = replay({
      cwd,
      runner: r2,
      fromRunId: 'run-v1',
      from: 'analyze',
      runId: 'run-v2',
    });
    second.events.on('event', (ev: WorkflowEvent) => events.push(ev));
    const out2 = await second.promise;

    expect(r2.liveCalls).toBe(2);
    expect(r2.calls.map((c) => c.prompt)).toEqual([
      'analyze: v1:read repo',
      'summarize: v2:analyze: v1:read repo',
    ]);
    expect(out2).toEqual({
      docs: 'v1:read repo',
      issues: 'v2:analyze: v1:read repo',
      report: 'v2:summarize: v2:analyze: v1:read repo',
    });
    expect(out2).not.toEqual(out1);

    const ends = events.filter(
      (e): e is Extract<WorkflowEvent, { type: 'agent_end' }> => e.type === 'agent_end',
    );
    expect(ends.map((e) => [e.label, e.cached])).toEqual([
      ['ingest', true],
      ['analyze', false],
      ['synth', false],
    ]);

    // Original v1 run directory is completely untouched.
    expect(await readFile(path.join(first.runDir, 'journal.jsonl'), 'utf8')).toBe(beforeJournal);
    expect(await readFile(path.join(first.runDir, 'outcome.json'), 'utf8')).toBe(beforeOutcome);
    expect(await readFile(path.join(first.runDir, 'run.json'), 'utf8')).toBe(beforeRunJson);

    // Forked run records provenance in run.json and inspectRun.
    const runJson2 = JSON.parse(await readFile(path.join(second.runDir, 'run.json'), 'utf8'));
    expect(runJson2.replayedFrom).toEqual({
      runId: 'run-v1',
      from: 'analyze',
      seededAgents: 1,
      invalidatedAgents: 2,
    });
    const inspected = await inspectRun(second.runDir, second.runId, { compact: true });
    expect(inspected.replayedFrom).toMatchObject({ runId: 'run-v1', from: 'analyze' });
    expect(inspected.stats.journalCacheHits).toBe(1);
    expect(inspected.stats.liveCalls).toBe(2);
  });

  it('supports phase:<title>, #index, and edited script hot-reload without re-running upstream nodes', async () => {
    const cwd = await tmp();
    const r1 = new FakeRunner((req) => ({ result: `v1:${req.prompt}` }));
    const first = run({ cwd, runner: r1, script: THREE_PHASE_SCRIPT, runId: 'src-phases' });
    await first.promise;

    // Replay by `phase:Synth` — `ingest` and `analyze` both come from cache!
    const r2 = new FakeRunner((req) => ({ result: `v2:${req.prompt}` }));
    const byPhase = replay({
      cwd,
      runner: r2,
      fromRunId: 'src-phases',
      from: 'phase:Synth',
      runId: 'replay-phase',
    });
    await byPhase.promise;
    expect(r2.liveCalls).toBe(1);
    expect(r2.calls[0]!.prompt).toContain('summarize:');

    // Replay by `#2` with an edited final prompt.
    const edited = THREE_PHASE_SCRIPT.replace('summarize: ', 'concise summary: ');
    const r3 = new FakeRunner((req) => ({ result: `v3:${req.prompt}` }));
    const byIndex = replay({
      cwd,
      runner: r3,
      fromRunId: 'src-phases',
      from: '#2',
      script: edited,
      runId: 'replay-index',
    });
    const out3 = (await byIndex.promise) as { docs: string; issues: string; report: string };
    expect(r3.liveCalls).toBe(1);
    expect(out3.docs).toBe('v1:read repo');
    expect(out3.report).toBe('v3:concise summary: v1:analyze: v1:read repo');
  });

  it('preserves the run charged for each row through resume and another replay', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner();
    const source = run({ cwd, runner, script: THREE_PHASE_SCRIPT });
    await source.promise;
    const fork = replay({ cwd, runner, fromRunId: source.runId, from: 'analyze' });
    await fork.promise;
    await run({ cwd, runner, resumeFromRunId: fork.runId }).promise;
    expect(runner.liveCalls).toBe(5);
    const child = replay({ cwd, runner, fromRunId: fork.runId, from: '2' });
    await child.promise;
    const rows = await readEntries(child.runDir);
    expect(rows.map((row) => row.cachedFrom)).toEqual([source.runId, fork.runId, undefined]);
    expect(rows.map((row) => row.usage.input_tokens)).toEqual([50, 50, 50]);
  });

  it.each(['label', 'key prefix'])(
    'rejects an ambiguous %s before creating the replay directory',
    async (kind) => {
      const cwd = await tmp();
      const runner = new FakeRunner();
      const script = `export const meta = { name: 'workers', description: 'd' };
for (let i = 0; i < 3; i++) await agent('work', { label: 'worker' });`;
      const source = run({ cwd, runner, script });
      await source.promise;
      const from = kind === 'label' ? 'worker' : (await readEntries(source.runDir))[0]!.hash;
      const fork = replay({ cwd, runner, fromRunId: source.runId, from });
      await expect(fork.promise).rejects.toThrow(/ambiguous.*pass one of.*#0.*#1.*#2/i);
      expect(existsSync(fork.runDir)).toBe(false);
    },
  );

  it('copies >64 KB upstream result blobs cleanly into the forked run', async () => {
    const cwd = await tmp();
    const bigPayload = 'x'.repeat(LIMITS.blobThresholdBytes + 2048);
    const r1 = new FakeRunner((req) => ({
      result: req.prompt === 'big' ? { text: bigPayload } : `small:${req.prompt.length}`,
    }));
    const script = `export const meta = { name: 'blobs', description: 'd' };
const big = await agent('big', { label: 'big' });
const end = await agent('tail:' + big.text.length, { label: 'tail' });
return { len: big.text.length, end };`;
    const first = run({ cwd, runner: r1, script, runId: 'blob-v1' });
    await first.promise;

    const r2 = new FakeRunner(() => ({ result: 'replayed-tail' }));
    const second = replay({ cwd, runner: r2, fromRunId: 'blob-v1', from: 'tail', runId: 'blob-v2' });
    expect(await second.promise).toEqual({ len: bigPayload.length, end: 'replayed-tail' });
    expect(r2.liveCalls).toBe(1);
  });

  it('fails cleanly before creating a run directory when --from does not match any node', async () => {
    const cwd = await tmp();
    const first = run({ cwd, runner: new FakeRunner(), script: THREE_PHASE_SCRIPT, runId: 'src-err' });
    await first.promise;

    const bad = replay({
      cwd,
      runner: new FakeRunner(),
      fromRunId: 'src-err',
      from: 'nonexistent',
      runId: 'bad-fork',
    });
    await expect(bad.promise).rejects.toThrow(/node "nonexistent" not found.*available:.*ingest/);
    expect(existsSync(bad.runDir)).toBe(false);
  });

  it('supports CLI `megaswarm replay <runId> --from <node> [script.js]`', async () => {
    const cwd = await tmp();
    await writeFile(path.join(cwd, 'wf.js'), THREE_PHASE_SCRIPT);

    const runCli = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await main(argv, {
        cwd,
        stdout: { write: (s) => (stdout += s) },
        stderr: { write: (s) => (stderr += s), isTTY: false },
      });
      return { code, stdout, stderr };
    };

    const r1 = await runCli(['run', 'wf.js', '--dry-run']);
    expect(r1.code, r1.stderr).toBe(0);
    const sourceRunId = r1.stderr.match(/megaswarm: run (\S+)/)![1]!;

    const editedPath = path.join(cwd, 'wf-v2.js');
    await writeFile(editedPath, THREE_PHASE_SCRIPT.replace('summarize: ', 'refined: '));
    const r2 = await runCli(['replay', sourceRunId, 'wf-v2.js', '--from', 'synth', '--dry-run']);
    expect(r2.code, r2.stderr).toBe(0);
    expect(r2.stderr).toContain(`from ${sourceRunId} --from synth`);
    expect(r2.stderr).toContain('seeded 2 cached agents, invalidated 1');
    const listing = await runCli(['runs']);
    expect(listing.stdout).toMatch(/3 agents \(3 ok\) +50 in, 100 out/);
    expect(listing.stdout).toMatch(/3 agents \(3 ok\) +150 in, 300 out/);
    const parsed = JSON.parse(r2.stdout);
    expect(parsed.report).toContain('refined:');
  });
});

describe('targeted replay order', () => {
  it('uses the latest cache-only call order and labels even when the event log is stale or missing', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner((req) => ({ result: `cached ${req.prompt}` }));
    const script = `export const meta = { name: 'order', description: 'd' };
const out = [];
for (const step of args.steps) out.push(await agent(step, { label: args.prefix + step }));
return out;`;
    const source = run({ cwd, runner, script, args: { steps: ['search', 'summarize'], prefix: 'old-' } });
    await source.promise;
    const events = path.join(source.runDir, 'events.jsonl');
    const oldEvents = await readFile(events);
    const config = path.join(source.runDir, 'run.json');
    const previous = JSON.parse(await readFile(config, 'utf8'));
    const resumed = run({
      cwd,
      runner,
      resumeFromRunId: source.runId,
      args: { steps: ['summarize', 'search'], prefix: 'new-' },
    });
    await resumed.promise;
    expect(runner.liveCalls).toBe(2);
    expect((await readEntries(source.runDir)).map((row) => row.label)).toEqual([
      'old-search',
      'old-summarize',
    ]);
    const current = JSON.parse(await readFile(config, 'utf8'));
    expect(current.attemptId).toBeTruthy();
    expect(current.attemptId).not.toBe(previous.attemptId);
    await writeFile(events, oldEvents);
    expect((await prepareReplaySeed(source.runDir, source.runId, 'new-search')).target?.id).toBe(1);
    await rm(events);
    const fresh = new FakeRunner((req) => ({ result: `live ${req.prompt}` }));
    const fork = replay({ cwd, runner: fresh, fromRunId: source.runId, from: '#1' });
    expect(await fork.promise).toEqual(['cached summarize', 'live search']);
    expect(fresh.liveCalls).toBe(1);
  });

  it('keeps targeted replay usable when a JS workflow passes a null label', async () => {
    const cwd = await tmp();
    const script = `export const meta = { name: 'labels', description: 'd' };
await agent('first', { label: args.label });
return agent('second', { label: 'end' });`;
    const source = run({ cwd, script, runner: new FakeRunner(), args: { label: null } });
    await source.promise;
    const runner = new FakeRunner();
    await replay({ cwd, runner, fromRunId: source.runId, from: 'end' }).promise;
    expect(runner.calls.map((req) => req.prompt)).toEqual(['second']);
  });

  it('uses invocation order for parallel calls that finish in reverse order', async () => {
    const cwd = await tmp();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = new FakeRunner(async (req) => {
      if (req.prompt === 'first') await gate;
      return { result: req.prompt };
    });
    const source = run({
      cwd,
      runner,
      concurrency: 2,
      script: `export const meta = { name: 'parallel-order', description: 'd' };
return parallel([() => agent('first', { phase: 'One' }), () => agent('second', { phase: 'Two' })]);`,
    });
    source.events.on('agent_end', release);
    await source.promise;
    expect((await readEntries(source.runDir)).map((row) => row.index)).toEqual([1, 0]);
    await rm(path.join(source.runDir, 'events.jsonl'));
    const seed = await prepareReplaySeed(source.runDir, source.runId, 'phase:Two');
    expect(seed.seededRows.map((row) => row.index)).toEqual([0]);
  });

  it('rejects a previous record while a resume is running and records the stopped attempt', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner();
    const source = run({ cwd, runner, script: THREE_PHASE_SCRIPT });
    await source.promise;
    const resume = run({
      cwd,
      runner,
      resumeFromRunId: source.runId,
      script: `export const meta = { name: 'waiting', description: 'd' };
await agent('read repo', { label: 'new-start' });
await new Promise(() => {});`,
    });
    await once(resume.events, 'agent_start');
    const read = () => prepareReplaySeed(source.runDir, source.runId, '#0');
    try {
      await expect(read()).rejects.toThrow(/call order/);
    } finally {
      resume.stop();
      await expect(resume.promise).rejects.toMatchObject({ code: 'run_stopped' });
    }
    expect((await read()).target?.label).toBe('new-start');
  });

  it('rejects stale, truncated or missing records before forking, even with a complete event log', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner();
    const source = run({ cwd, runner, script: THREE_PHASE_SCRIPT });
    await source.promise;
    const file = path.join(source.runDir, 'calls.json');
    const record = JSON.parse(await readFile(file, 'utf8'));
    for (const bad of [
      { ...record, attemptId: 'previous' },
      { ...record, calls: record.calls.slice(0, -1) },
      { ...record, calls: [...record.calls].reverse() },
      { ...record, calls: record.calls.map((call: RecordedCall) => ({ ...call, key: record.calls[0].key })) },
    ]) {
      await writeFile(file, JSON.stringify(bad));
      await expect(prepareReplaySeed(source.runDir, source.runId, '#1')).rejects.toThrow(/call order/);
    }
    await writeFile(file, '{"attemptId":');
    await expect(prepareReplaySeed(source.runDir, source.runId, '#1')).rejects.toThrow(/call order/);
    await rm(file);
    const fork = replay({ cwd, runner, fromRunId: source.runId, from: '#1' });
    await expect(fork.promise).rejects.toThrow(/call order/);
    expect(existsSync(fork.runDir)).toBe(false);
    await replay({ cwd, runner, fromRunId: source.runId }).promise;
    expect(runner.liveCalls).toBe(3);
    await writeFile(file, JSON.stringify(record));
    await rm(path.join(source.runDir, 'run.json'));
    await expect(prepareReplaySeed(source.runDir, source.runId, '#1')).rejects.toThrow(/call order/);
  });

  it('allows a failed publication to be repaired by resuming without repeating successful calls', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner();
    const source = run({ cwd, runner, script: THREE_PHASE_SCRIPT });
    const result = await source.promise;
    const file = path.join(source.runDir, 'calls.json');
    await rm(file);
    await mkdir(file);
    const resume = () => run({ cwd, runner, resumeFromRunId: source.runId }).promise;
    expect(await resume()).toEqual(result);
    await expect(prepareReplaySeed(source.runDir, source.runId, '#1')).rejects.toThrow(/call order/);
    await rm(file, { recursive: true });
    expect(await resume()).toEqual(result);
    expect((await prepareReplaySeed(source.runDir, source.runId, '#1')).target?.label).toBe('analyze');
    expect(runner.liveCalls).toBe(3);
  });

  it('accepts a complete legacy attempt but rejects incomplete logs and journal-only guesses', async () => {
    const cwd = await tmp();
    const source = run({ cwd, runner: new FakeRunner(), script: THREE_PHASE_SCRIPT });
    await source.promise;
    const config = path.join(source.runDir, 'run.json');
    const legacy = JSON.parse(await readFile(config, 'utf8'));
    delete legacy.attemptId;
    await writeFile(config, JSON.stringify(legacy));
    await rm(path.join(source.runDir, 'calls.json'));
    const read = () => prepareReplaySeed(source.runDir, source.runId, '#1');
    expect((await read()).target?.label).toBe('analyze');
    const events = path.join(source.runDir, 'events.jsonl');
    const lines = (await readFile(events, 'utf8')).trimEnd().split('\n');
    for (const incomplete of [
      lines.slice(0, -1),
      lines.filter((line) => JSON.parse(line).type !== 'agent_end'),
      [...lines, lines[0]],
      [...lines, '{"type":"run_start",'],
    ]) {
      await writeFile(events, `${incomplete.join('\n')}\n`);
      await expect(read()).rejects.toThrow(/call order/);
    }
    await rm(events);
    await expect(read()).rejects.toThrow(/call order/);
  });
});
