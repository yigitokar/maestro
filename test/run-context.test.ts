import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Budget } from '../src/budget.js';
import { hashCall, makeKey, readEntries } from '../src/journal.js';
import { type FakeResponse, FakeRunner } from '../src/testing/fake-runner.js';
import { type RunHandle, type RunOptions, readOutcome, run } from '../src/workflow.js';

let cwd: string;
const handles: RunHandle[] = [];
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-context-'));
});
afterEach(async () => {
  for (const handle of handles) handle.stop();
  await Promise.allSettled(handles.splice(0).map((handle) => handle.promise));
  await rm(cwd, { recursive: true, force: true });
});

function start(opts: RunOptions) {
  const handle = run({ cwd, concurrency: 1, ...opts });
  handles.push(handle);
  return handle;
}

describe('run context boundaries', () => {
  it('assigns occurrences and reserves running and queued calls before the script first yields', async () => {
    const budget = new Budget({ total: 10, reserveFloor: 5 });
    const runner = new FakeRunner((_req, call) => ({ result: call, outputTokensPerTurn: 1 }));
    const handle = start({
      budget,
      runner,
      script: `export const meta = { name: 'admit', description: 'd' };
        const first = agent('same');
        const second = agent('same');
        let refused;
        try { agent('same').catch(() => {}); } catch (e) { refused = e.code; }
        log('checkpoint');
        return [refused, await first, await second];`,
    });
    const keys: string[] = [];
    let checkpoint: { keys: string[]; reserved: number; running: number } | undefined;
    handle.events.on('agent_start', ({ key }) => keys.push(key));
    handle.events.on('log', ({ message }) => {
      if (message === 'checkpoint') {
        checkpoint = { keys: [...keys], reserved: budget.inflight(), running: runner.liveCalls };
      }
    });
    await expect(handle.promise).resolves.toEqual(['budget_exceeded', 0, 1]);
    const hash = hashCall('same');
    expect(checkpoint).toEqual({ keys: [makeKey(hash, 0), makeKey(hash, 1)], reserved: 2, running: 0 });
    expect(budget.inflight()).toBe(0);
  });

  it('observes an orphaned workflow when a sibling throws before Promise.all can attach', async () => {
    await writeFile(
      path.join(cwd, 'child.js'),
      `export const meta = { name: 'child', description: 'd' }; return 42;`,
    );
    const handle = start({
      runner: new FakeRunner(),
      budget: 1,
      script: `export const meta = { name: 'parent', description: 'd' };
        const child = workflow({ scriptPath: 'child.js' });
        try { await Promise.all([child, agent('B')]); }
        catch (e) { return { code: e.code, child }; }`,
    });
    const result = (await handle.promise) as { code: string; child: Promise<unknown> };
    expect(result.code).toBe('budget_exceeded');
    // Leave it unobserved for a turn so Node reports an unhandled rejection to Vitest on regression.
    await setImmediate();
    await expect(result.child).rejects.toMatchObject({ code: 'run_stopped' });
  });

  it('still propagates a child script failure to an awaiting parent', async () => {
    await writeFile(
      path.join(cwd, 'child.js'),
      `export const meta = { name: 'child', description: 'd' }; throw new Error('child failed');`,
    );
    const handle = start({
      runner: new FakeRunner(),
      script: `export const meta = { name: 'parent', description: 'd' };
        return await workflow({ scriptPath: 'child.js' });`,
    });
    await expect(handle.promise).rejects.toThrow('child failed');
  });

  it('scopes stop, skip and steering to one handle when concurrent runs share a runner and agent IDs', async () => {
    const runner = new FakeRunner((req) => {
      if (req.prompt === 'second') return { result: 'done' };
      return new Promise<FakeResponse>((resolve) => {
        req.signal.addEventListener('abort', () => resolve({}), { once: true });
        req.registerMessageHandler?.(async (text) => resolve({ result: text }));
      });
    });
    async function ready(runId: string) {
      const handle = start({
        runId,
        runner,
        script: `export const meta = { name: 'pair', description: 'd' };
          return Promise.all([agent('first'), agent('second')]);`,
      });
      await new Promise<void>((resolve) => {
        handle.events.on('agent_status', ({ agent }) => {
          if (agent.canMessage) resolve();
        });
      });
      return handle;
    }
    const [a, b] = await Promise.all([ready('a'), ready('b')]);
    expect(a.skip(1)).toBe(true);
    a.stop('only a');
    await expect(a.promise).rejects.toMatchObject({ code: 'run_stopped' });
    expect(a.liveAgents()).toEqual([]);
    expect(b.liveAgents().map(({ id, state }) => [id, state])).toEqual([
      [0, 'running'],
      [1, 'queued'],
    ]);
    expect(b.sendMessage(0, 'only b')).toMatchObject({ status: 'queued' });
    await expect(b.promise).resolves.toEqual(['only b', 'done']);
    expect(b.liveAgents()).toEqual([]);
    expect(runner.active).toBe(0);
  });

  it('preserves the fatal error when a listener stops the run during the append failure log', async () => {
    const handle = start({
      runner: new FakeRunner(() => ({ result: 1n })),
      script: `export const meta = { name: 'race', description: 'd' };
        return agent('bad');`,
    });
    let stopped = false;
    handle.events.on('log', ({ message }) => {
      if (message.includes('journal append failed')) {
        stopped = true;
        handle.stop('stopping on error');
      }
    });
    await expect(handle.promise).rejects.toMatchObject({ code: 'journal_unwritable' });
    expect(stopped).toBe(true);
    expect(await readOutcome(handle.runDir)).toMatchObject({
      ok: false,
      error: expect.stringContaining('journal append failed'),
    });
  });

  it('interrupts a pending script and drains running and queued siblings on fatal append failure', async () => {
    const budget = new Budget({ total: null });
    const runner = new FakeRunner(async (req) => {
      if (req.prompt === 'bad') return { result: 1n }; // JSON serialization fails at journal.append.
      await once(req.signal, 'abort');
      return {};
    });
    const handle = start({
      budget,
      runner,
      script: `export const meta = { name: 'fatal', description: 'd' };
        for (const p of ['bad', 'running', 'queued']) agent(p).catch(() => {});
        await new Promise(() => {});`,
    });
    const ended: number[] = [];
    handle.events.on('agent_end', ({ id }) => ended.push(id));
    await expect(handle.promise).rejects.toMatchObject({ code: 'journal_unwritable' });
    expect(runner.calls.map(({ prompt }) => prompt)).toEqual(['bad', 'running']);
    expect(ended.sort()).toEqual([0, 1, 2]);
    expect(budget.inflight()).toBe(0);
    expect(runner.active).toBe(0);
    expect(handle.liveAgents()).toEqual([]);
    const rows = await readEntries(handle.runDir);
    expect(rows.map(({ index }) => index).sort()).toEqual([1, 2]);
    expect(rows.every(({ status }) => status === 'skipped')).toBe(true);
    expect(await readOutcome(handle.runDir)).toMatchObject({
      ok: false,
      error: expect.stringContaining('journal append failed'),
    });
  }, 5000);
});
