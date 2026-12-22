// A run whose process was killed has no end record. It must not look like a run that is still going, and
// whoever finds it has to learn how to finish it.

import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { inspectRun } from '../src/inspect.js';
import { createMcpServer } from '../src/mcp.js';
import { abortableSleep, FakeRunner } from '../src/testing/fake-runner.js';
import { readSnapshot } from '../src/viz.js';
import { widgetModel } from '../src/viz-widget.js';
import { readOutcome, run } from '../src/workflow.js';

const SCRIPT = `export const meta = { name: 'review', description: 'd' };
return await parallel(['one', 'two', 'slow'].map((p) => () => agent(p, { label: p })));`;

/** A pid that belonged to a process and does not any more. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

let cwd: string;
beforeEach(async () => {
  cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'megaswarm-killed-')));
});
afterEach(() => fs.rm(cwd, { recursive: true, force: true }));

const runDirOf = (runId: string) => path.join(cwd, '.megaswarm/runs', runId);

/** Two of three agents have answered. `slow` waits until the run stops. */
async function halfway() {
  const runner = new FakeRunner(async (req) => {
    if (req.prompt === 'slow') await abortableSleep(60_000, req.signal);
    return { result: req.prompt };
  });
  const handle = run({ cwd, runner, script: SCRIPT });
  let answers = 0;
  await new Promise<void>((resolve) => {
    handle.events.on('agent_end', () => {
      if (++answers === 2) resolve();
    });
  });
  return handle;
}

/** The files a kill -9 leaves behind half-way: a copy of a live run whose lock names a dead process. */
async function killedRun(runId = 'killed'): Promise<string> {
  const handle = await halfway();
  await fs.cp(handle.runDir, runDirOf(runId), { recursive: true });
  handle.stop();
  await handle.promise.catch(() => {});
  const lock = path.join(runDirOf(runId), '.writer');
  const [owner] = await fs.readdir(lock);
  await fs.rename(path.join(lock, owner!), path.join(lock, owner!.replace(/^\d+/, String(deadPid()))));
  return runDirOf(runId);
}

async function cli(...argv: string[]): Promise<{ code: number; out: string }> {
  const stdout = new PassThrough();
  const chunks: Buffer[] = [];
  stdout.on('data', (chunk) => chunks.push(chunk));
  const code = await main(argv, { cwd, stdout, stderr: new PassThrough() });
  return { code, out: Buffer.concat(chunks).toString('utf8') };
}

async function askServer(runId: string, wait = false) {
  const server = createMcpServer({ cwd, runner: new FakeRunner() });
  const client = new Client({ name: 'test', version: '0' });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  try {
    const res: any = await client.callTool({ name: 'WorkflowResult', arguments: { runId, wait } });
    const { text } = res.content[0];
    return { isError: res.isError === true, reply: text.startsWith('{') ? JSON.parse(text) : text };
  } finally {
    await client.close();
  }
}

describe('a run whose process was killed', () => {
  it('is interrupted everywhere, with the way to finish it, and a resume finishes it', async () => {
    const runDir = await killedRun();
    const command = 'megaswarm run --resume killed --dry-run';

    const report = await inspectRun(runDir, 'killed');
    expect(report).toMatchObject({ status: 'interrupted', degraded: false });
    expect(report.warning).toBe(
      'The process that ran this run is gone and left no result. 2 answers are saved. To finish it, resume it in ' +
        `the same directory: Workflow({ resumeFromRunId: "killed" }) or \`${command}\`.`,
    );
    const { out } = await cli('runs');
    expect(out).toMatch(
      /^killed {2}\[interrupted\] {2}review .*\n {4}resume: megaswarm run --resume killed --dry-run$/m,
    );

    for (const wait of [false, true]) {
      const { isError, reply } = await askServer('killed', wait);
      expect(isError).toBe(true);
      expect(reply).toMatchObject({ runId: 'killed', status: 'interrupted', warning: report.warning });
      expect(reply.stats).toMatchObject({ ok: 2 });
    }
    const snapshot = await readSnapshot(runDir, 'killed');
    expect(snapshot.interrupted).toBe(true);
    const widget = widgetModel(snapshot);
    expect(widget).toMatchObject({ status: 'interrupted', counts: { ok: 2, skipped: 1, running: 0 } });

    const resumed = run({
      cwd,
      runner: new FakeRunner((req) => ({ result: req.prompt })),
      resumeFromRunId: 'killed',
    });
    expect(await resumed.promise).toEqual(['one', 'two', 'slow']);
    expect(await inspectRun(runDir, 'killed')).toMatchObject({
      status: 'done',
      stats: { journalCacheHits: 2 },
    });
    expect((await cli('runs')).out).toMatch(/^killed {2}\[done\]/m);
    expect((await readSnapshot(runDir, 'killed')).interrupted).toBeUndefined();
  });

  it('repeats the runner, the model and the directory in the command', async () => {
    const runDir = await killedRun();
    const events = path.join(runDir, 'events.jsonl');
    const lines = (await fs.readFile(events, 'utf8')).split('\n');
    const start = { ...JSON.parse(lines[0]!), runner: 'CodexRunner', model: 'gpt-6', dryRun: false };
    await fs.writeFile(events, [JSON.stringify(start), ...lines.slice(1)].join('\n'));
    const { out } = await cli('runs', '--cwd', cwd);
    expect(out).toContain(
      `resume: megaswarm run --resume killed --runner codex --model gpt-6 --cwd ${cwd}\n`,
    );
  });
});

it('a run that another process is working on is running, not unknown', async () => {
  const handle = await halfway();
  try {
    expect(await inspectRun(handle.runDir, handle.runId)).toMatchObject({ status: 'running' });
    expect((await cli('runs')).out).toContain('[running]');
    const { isError, reply } = await askServer(handle.runId, true);
    expect(isError).toBe(false);
    expect(reply).toMatchObject({ status: 'running', warning: expect.stringMatching(/^Another process/) });
    expect((await readSnapshot(handle.runDir, handle.runId)).interrupted).toBeUndefined();
  } finally {
    handle.stop('enough');
    await handle.promise.catch(() => {});
  }
  // A stopped run has an outcome, and the same way to go on.
  const { isError, reply } = await askServer(handle.runId);
  expect(isError).toBe(true);
  expect(reply).toMatchObject({ status: 'failed', error: expect.stringMatching(/stopped: enough$/) });
  expect(reply.warning).toMatch(
    /^The run was stopped before it finished\. 2 answers are saved\. To finish it, resume/,
  );
});

it('an id that exists nowhere is still unknown', async () => {
  expect((await askServer('nope')).reply).toMatch(/^unknown runId nope: this server did not start it/);
});

describe('a signal that asks the process to end', () => {
  // main() leaves this handler to its process. Here it would hide stray rejections from Vitest.
  const others = process.listeners('unhandledRejection');
  afterEach(() => {
    for (const listener of process.listeners('unhandledRejection'))
      if (!others.includes(listener)) process.off('unhandledRejection', listener);
  });

  /** The handlers that main() adds; calling them is what the signal would do, without ending the test. */
  function handlers(signal: NodeJS.Signals) {
    const before = process.listeners(signal);
    return () => process.listeners(signal).filter((listener) => !before.includes(listener));
  }

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('%s stops a run in order, once', async (signal) => {
    const script = path.join(cwd, 'hang.js');
    await fs.writeFile(
      script,
      `export const meta = { name: 'h', description: 'd' };\nawait new Promise(() => {});`,
    );
    const ours = handlers(signal);
    const stderr = new PassThrough();
    let log = '';
    const started = new Promise<string>((resolve) => {
      stderr.on('data', (chunk) => {
        log += chunk;
        const id = /run (\S+) \(dry run\) in/.exec(log)?.[1];
        if (id) resolve(id);
      });
    });
    const io = { cwd, stdout: new PassThrough(), stderr, handleSignals: true };
    const code = main(['run', script, '--dry-run', '--no-viz'], io);
    const runId = await started;
    while (!(await fs.stat(path.join(runDirOf(runId), 'script.js')).catch(() => null)))
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ours()).toHaveLength(1);
    ours()[0]!(signal);
    // The next one ends the process: nothing of ours is left to catch it.
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
      expect(process.listeners(name).filter((listener) => listener === ours()[0])).toEqual([]);
    expect(await code).toBe(1);
    expect(await readOutcome(runDirOf(runId))).toMatchObject({
      ok: false,
      error: expect.stringContaining(`stopped: interrupted (${signal})`),
    });
    expect(log).toContain(`resume with: megaswarm run --resume ${runId} --dry-run`);
  });

  it('SIGTERM makes the MCP server stop its runs and leave', async () => {
    const ours = handlers('SIGTERM');
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const io = { cwd, stdin, stdout, stderr: new PassThrough(), handleSignals: true };
    const code = main(['mcp', '--dry-run', '--no-viz'], io as never);
    const send = (id: number, method: string, params: object) =>
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const reply = (id: number) =>
      new Promise<any>((resolve) => {
        let buffer = '';
        const read = (chunk: Buffer) => {
          buffer += chunk;
          for (const line of buffer.split('\n').slice(0, -1)) {
            const message = JSON.parse(line);
            if (message.id !== id) continue;
            stdout.off('data', read);
            resolve(message.result);
          }
        };
        stdout.on('data', read);
      });
    send(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '0' },
    });
    await reply(1);
    const script = `export const meta = { name: 'h', description: 'd' };\nawait new Promise(() => {});`;
    send(2, 'tools/call', { name: 'Workflow', arguments: { script } });
    const { runId } = JSON.parse((await reply(2)).content[0].text);
    while (!(await fs.stat(path.join(runDirOf(runId), 'script.js')).catch(() => null)))
      await new Promise((resolve) => setTimeout(resolve, 5));
    ours()[0]!('SIGTERM');
    expect(await code).toBe(0);
    expect(ours()).toEqual([]);
    let outcome = await readOutcome(runDirOf(runId));
    const deadline = Date.now() + 20_000;
    while (!outcome && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      outcome = await readOutcome(runDirOf(runId));
    }
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('stopped') });
  });
});
