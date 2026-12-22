// A run that lost agents must not look like a clean one: WorkflowResult, WorkflowInspect, the log and the
// CLI all say how much is missing and why.

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/budget.js';
import { main } from '../src/cli.js';
import { CodexRunner } from '../src/codex-runner.js';
import { formatInspectMarkdown, inspectRun, summarizeRun } from '../src/inspect.js';
import { createMcpServer, type McpServerOptions } from '../src/mcp.js';
import { AnthropicRunner } from '../src/runner.js';
import { FakeRunner } from '../src/testing/fake-runner.js';
import { handleWorkflowToolCall } from '../src/tool.js';
import type { AgentRunner } from '../src/types.js';
import { readOutcome, run } from '../src/workflow.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-visible-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const META = "export const meta = { name: 'm', description: 'd' };\n";
/** The usual shape of a script: lost agents are filtered out, so the result alone looks complete. */
const FAN_OUT = `${META}const r = await parallel(args.map((p) => () => agent(p, { label: p })));
log('collected');
return { findings: r.filter(Boolean) };`;

async function connect(options: McpServerOptions): Promise<Client> {
  const server = createMcpServer(options);
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  return { isError: res.isError === true, text: (res.content as Array<{ text: string }>)[0]!.text };
}

async function runOverMcp(client: Client, script: string, args?: unknown) {
  const started = JSON.parse(
    (await call(client, 'Workflow', { script, args: args === undefined ? null : JSON.stringify(args) })).text,
  );
  const settled = await call(client, 'WorkflowResult', { runId: started.runId, wait: true });
  return { started, isError: settled.isError, reply: JSON.parse(settled.text) };
}

const failing = (pattern: RegExp, error: string): AgentRunner =>
  new FakeRunner((req) =>
    pattern.test(req.prompt) ? { status: 'null', result: null, error } : { result: `did ${req.prompt}` },
  );

describe('WorkflowResult', () => {
  it('names the lost agents and their reasons next to a result that looks complete', async () => {
    const cwd = await tmp();
    const client = await connect({ cwd, runner: failing(/bugs|perf/, 'model x is not supported') });
    const { reply, isError, started } = await runOverMcp(client, FAN_OUT, ['bugs', 'perf', 'docs']);
    expect(isError).toBe(false);
    expect(started).not.toHaveProperty('warning');
    expect(reply).toMatchObject({
      status: 'done',
      degraded: true,
      warning:
        'The result may be incomplete: 2 of 3 agents have no result. Most common reason: model x is not supported',
      stats: { totalAgents: 3, ok: 1, null: 2, skipped: 0, droppedSlots: 0, durationMs: expect.any(Number) },
      failures: [{ reason: 'model x is not supported', count: 2, where: ['bugs', 'perf'] }],
      result: { findings: ['did docs'] },
      logs: ['collected'],
    });
    // A client that cuts a long reply keeps its beginning.
    const keys = Object.keys(reply);
    expect(keys.indexOf('warning')).toBeLessThan(keys.indexOf('result'));
  });

  it('says so when no agent succeeded, as with missing credentials', async () => {
    const cwd = await tmp();
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE'])
      vi.stubEnv(name, undefined);
    // Not this machine's own sign-in either.
    vi.stubEnv('HOME', cwd);
    vi.stubEnv('XDG_CONFIG_HOME', cwd);
    const client = await connect({ cwd, runner: new AnthropicRunner({ retryDelayMs: 0 }) });
    const { reply } = await runOverMcp(client, FAN_OUT, ['a', 'b']);
    expect(reply).toMatchObject({ status: 'done', degraded: true, result: { findings: [] } });
    expect(reply.warning).toMatch(/^No agent succeeded \(0 of 2\)\. Most common reason: .*authentication/);
    expect(reply.failures).toEqual([
      { reason: expect.stringContaining('authentication'), count: 2, where: ['a', 'b'] },
    ]);
  });

  it('reports slots the budget refused, and warns when a run starts on a spent budget', async () => {
    const cwd = await tmp();
    const budget = new Budget({ total: 6_000 });
    const client = await connect({ cwd, runner: new FakeRunner(), budget });
    budget.report(5_000);
    const { reply, started } = await runOverMcp(client, FAN_OUT, ['a', 'b', 'c']);
    expect(started.status).toBe('started');
    expect(started.warning).toContain('1000 of 6000 output tokens are left and one agent needs 5000');
    expect(reply).toMatchObject({
      status: 'done',
      degraded: true,
      stats: { totalAgents: 0, droppedSlots: 3 },
      failures: [
        {
          reason: expect.stringContaining('budget exceeded'),
          count: 3,
          where: ['parallel slot 0', 'parallel slot 1', 'parallel slot 2'],
        },
      ],
    });
    expect(reply.warning).toMatch(
      /^No agent ran: 3 parallel\(\)\/pipeline\(\) slots were dropped\. .*budget exceeded/,
    );
  });

  it('gives the same account after a server restart, and stays short when many agents fail alike', async () => {
    const cwd = await tmp();
    let n = 0;
    const runner = new FakeRunner(() => ({
      status: 'null',
      result: null,
      error: `529 overloaded, request_id req_${++n}abc`,
    }));
    const names = Array.from({ length: 30 }, (_, i) => `agent-${i}`);
    const { reply, started } = await runOverMcp(await connect({ cwd, runner }), FAN_OUT, names);
    expect(reply.failures).toEqual([
      { reason: expect.stringMatching(/^529 overloaded/), count: 30, where: names.slice(0, 8) },
    ]);
    const later = await call(await connect({ cwd, runner }), 'WorkflowResult', { runId: started.runId });
    expect(JSON.parse(later.text)).toEqual(reply);
  });

  it('adds nothing alarming to a clean run', async () => {
    const cwd = await tmp();
    const { reply } = await runOverMcp(await connect({ cwd, runner: new FakeRunner() }), FAN_OUT, ['a']);
    expect(Object.keys(reply)).toEqual(['runId', 'status', 'stats', 'result', 'logs']);
  });

  it('keeps the counts and the script position of a run that failed', async () => {
    const cwd = await tmp();
    const script = `${META}const r = await agent('x', { label: 'x' });
return r.findings.map((f) => f);`;
    const client = await connect({ cwd, runner: failing(/x/, 'boom') });
    const { reply, isError } = await runOverMcp(client, script);
    expect(isError).toBe(true);
    expect(reply).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/^Cannot read properties of null .*\(at script\.js:3:\d+\)$/),
      stats: { totalAgents: 1, null: 1 },
      failures: [{ reason: 'boom', count: 1, where: ['x'] }],
    });
  });
});

it('WorkflowResult says where the edits of an isolated agent without a write tool are', async () => {
  const cwd = await tmp();
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  // As a Codex agent can: it has its own shell, whatever tools it was given.
  const runner = new FakeRunner(async (req) => {
    await writeFile(path.join(req.cwd, 'fix.txt'), 'the fix\n');
    return { result: 'fixed' };
  });
  const client = await connect({ cwd, runner });
  const script = `${META}return await agent('fix it', { isolation: 'worktree' });`;
  const { reply } = await runOverMcp(client, script);
  expect(reply.result).toBe('fixed');
  const line = (reply.logs as string[]).find((l) => l.startsWith('dirty worktree kept: '))!;
  expect(line).toMatch(/no write tool, so its changes are on no branch; with one, for example tools: \[/);
  const kept = /kept: (\S+)/.exec(line)![1]!;
  expect(await readFile(path.join(kept, 'fix.txt'), 'utf8')).toBe('the fix\n');
});

describe('inspect', () => {
  it('counts dropped slots as degraded and shows the log', async () => {
    const cwd = await tmp();
    const handle = run({
      cwd,
      runner: new FakeRunner(),
      script: `${META}log('scope: 2 files');
const r = await pipeline(['a', 'b'], (f) => agent(f), (prev, f) => { if (f === 'b') throw new Error('bad shape'); return prev; });
return r.filter(Boolean);`,
    });
    await handle.promise;
    const report = await inspectRun(handle.runDir, handle.runId, { compact: true });
    expect(report).toMatchObject({
      status: 'done',
      degraded: true,
      stats: { ok: 2, null: 0, droppedSlots: 1 },
      failures: [{ reason: 'bad shape', count: 1, where: ['pipeline item 1'] }],
      logs: ['scope: 2 files'],
    });
    const md = formatInspectMarkdown(report);
    expect(md).toContain('— done, degraded');
    expect(md).toContain(
      '**warning:** The result may be incomplete: 1 parallel()/pipeline() slot was dropped.',
    );
    expect(md).toContain('- 1 × bad shape (pipeline item 1)');
    expect(md).toContain('## Log (1)\n- scope: 2 files');
    // `full` also has the lines about single agents and slots.
    const full = await inspectRun(handle.runDir, handle.runId, { full: true });
    expect(full.logs).toEqual(['scope: 2 files', 'pipeline item 1 null: bad shape']);
  });

  it('counts an agent that failed once, and the slots that waited for it', async () => {
    const cwd = await tmp(); // no git repository, so no worktree can be opened
    const isolated = "{ label: 'fix', isolation: 'worktree' }";
    const stats = async (body: string) => {
      const handle = run({ cwd, runner: new FakeRunner(), script: `${META}${body}` });
      await handle.promise;
      return (await inspectRun(handle.runDir, handle.runId, { compact: true })).stats;
    };
    expect(
      await stats(`return parallel([1, 2, 3].map((n) => () => agent('fix ' + n, ${isolated})));`),
    ).toMatchObject({ null: 3, droppedSlots: 0 });
    // The first of the three slots stands for the agent, so that three are missing in all.
    expect(
      await stats(`const fix = agent('fix', ${isolated});
const reviews = await pipeline([1, 2, 3], () => fix, (r) => agent(r.branchName));
return [...reviews, await agent('a'), await agent('b')];`),
    ).toMatchObject({ ok: 2, null: 1, droppedSlots: 2 });
  });

  it('reads the dropped slots of logs written before they were marked', async () => {
    const cwd = await tmp();
    const handle = run({ cwd, runner: new FakeRunner(), script: `${META}return agent('a');` });
    await handle.promise;
    await writeFile(
      path.join(handle.runDir, 'events.jsonl'),
      [
        {
          t: 1000,
          type: 'run_start',
          resume: false,
          name: 'm',
          description: 'd',
          phases: [],
          runner: 'FakeRunner',
          model: 'x',
          concurrency: 1,
          budget: null,
        },
        { t: 1500, type: 'log', message: 'parallel slot 4 null: budget exceeded: spent 9' },
        { t: 3000, type: 'run_end', ok: true },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(''),
    );
    expect(await summarizeRun(handle.runDir, handle.runId)).toMatchObject({
      degraded: true,
      stats: { droppedSlots: 1, durationMs: 2000 },
      failures: [{ reason: 'budget exceeded: spent 9', count: 1, where: ['parallel slot 4'] }],
      logs: [],
    });
  });

  it('describes only the latest attempt after a resume', async () => {
    const cwd = await tmp();
    const script = `${META}log('attempt ' + args); return (await parallel([() => agent('a', { label: 'a' })])).filter(Boolean);`;
    const first = run({ cwd, runner: failing(/a/, 'down'), script, args: 1 });
    await first.promise;
    expect(await summarizeRun(first.runDir, first.runId)).toMatchObject({ degraded: true });
    const again = run({ cwd, runner: new FakeRunner(), resumeFromRunId: first.runId, args: 2 });
    await again.promise;
    const summary = await summarizeRun(first.runDir, first.runId);
    expect(summary).toMatchObject({ degraded: false, failures: [], logs: ['attempt 2'] });
    expect(summary).not.toHaveProperty('warning');
  });
});

describe('the run log', () => {
  async function logsOf(runner: AgentRunner, script: string) {
    const handle = run({ cwd: await tmp(), runner, script });
    const logs: Array<{ message: string; agentId?: number }> = [];
    handle.events.on('log', (ev) => logs.push(ev));
    await handle.promise;
    return logs.map(({ message, agentId }) => ({ message, agentId }));
  }

  it('has a labelled line for an agent whose runner returned null with a reason', async () => {
    expect(
      await logsOf(failing(/x/, 'no such model'), `${META}return agent('x', { label: 'find:x' });`),
    ).toEqual([{ message: 'agent find:x failed: no such model', agentId: 0 }]);
  });

  it('labels what a runner logs and does not repeat the same reason', async () => {
    const runner: AgentRunner = {
      async run(req) {
        req.log('turn cap: 40');
        return {
          result: null,
          status: 'null',
          usage: { input_tokens: 0, output_tokens: 0 },
          turns: 40,
          error: 'turn cap: 40',
        };
      },
    };
    expect(await logsOf(runner, `${META}return agent('x', { label: 'find:x' });`)).toEqual([
      { message: 'agent find:x: turn cap: 40', agentId: 0 },
    ]);
  });
});

describe('the position of a script error', () => {
  const failsWith = async (script: string, workflows: Record<string, string> = {}) => {
    const cwd = await tmp();
    for (const [name, source] of Object.entries(workflows)) await writeFile(path.join(cwd, name), source);
    const handle = run({ cwd, runner: new FakeRunner(), script });
    await expect(handle.promise).rejects.toThrow();
    return (await readOutcome(handle.runDir)) as { ok: false; error: string };
  };

  it('is the line of the script, also for an error raised by a host function', async () => {
    expect((await failsWith(`${META}const a = 1;\nundefinedName(a);`)).error).toBe(
      'undefinedName is not defined (at script.js:3:1)',
    );
    expect((await failsWith(`${META}\n\nawait agent('x', { tools: ['nope'] });`)).error).toMatch(
      /^unknown tool "nope".*\(at script\.js:4:7\)$/,
    );
  });

  it('is there however deep in a schema the mistake is', async () => {
    let schema: object = { type: 'object', properties: {}, required: ['line'] };
    for (let i = 0; i < 12; i++) schema = { type: 'object', properties: { inner: schema } };
    const script = `${META}await agent('x');\nawait agent('y', { schema: ${JSON.stringify(schema)} });`;
    expect((await failsWith(script)).error).toMatch(/^schema_invalid: .*\(at script\.js:3:7\)$/);
    expect(Error.stackTraceLimit).toBe(new Function('return Error.stackTraceLimit')());
  });

  it('names the child file when a nested workflow fails', async () => {
    const child = "export const meta = { name: 'child', description: 'd' };\nnull.x;";
    const { error } = await failsWith(`${META}await workflow({ scriptPath: 'child.js' });`, {
      'child.js': child,
    });
    expect(error).toMatch(/\(at child\.js:2:6\)$/);
  });

  it('is left out when the error has none', async () => {
    expect((await failsWith(`${META}throw 'plain text';`)).error).toBe('plain text');
    expect((await failsWith(`${META}phase('a'); throw { message: 'no stack' };`)).error).toBe('no stack');
  });

  it('reaches the tool callback', async () => {
    const cwd = await tmp();
    const error = await new Promise<string>((resolve) => {
      void handleWorkflowToolCall(
        { script: `${META}null.x;` },
        { cwd, runner: new FakeRunner(), onComplete: (_, o) => resolve(o.ok ? 'ok' : o.error) },
      );
    });
    expect(error).toMatch(/\(at script\.js:2:6\)$/);
  });
});

it('the CLI ends a degraded run with the warning, on stderr only', async () => {
  const cwd = await tmp();
  await writeFile(
    path.join(cwd, 'w.js'),
    `${META}const r = await parallel([() => agent('a'), () => { throw new Error('bad slot'); }]);\nreturn r.filter(Boolean).length;`,
  );
  let stdout = '';
  let stderr = '';
  const code = await main(['run', 'w.js', '--dry-run', '--no-viz'], {
    cwd,
    env: {},
    stdin: new PassThrough(),
    stdout: { write: (s: string) => (stdout += s) } as never,
    stderr: { write: (s: string) => (stderr += s), isTTY: false },
  });
  expect(code).toBe(0);
  expect(stdout).toBe('1\n');
  expect(stderr).toContain(
    'megaswarm: The result may be incomplete: 1 parallel()/pipeline() slot was dropped. Most common reason: bad slot',
  );
  expect(stderr).toMatch(/details: megaswarm inspect \S+ --compact/);
});

describe('the Codex usage limit', () => {
  const bin = path.join(import.meta.dirname, 'fixtures', 'fake-codex-app-server.mjs');
  const LIMIT = "You've hit your usage limit. Try again later.";

  async function codexRun(scenario: Record<string, unknown>, runner: CodexRunner, script: string) {
    const cwd = await tmp();
    vi.stubEnv('FAKE_APP_SERVER_RECORD', path.join(cwd, 'calls.jsonl'));
    vi.stubEnv('FAKE_APP_SERVER_SCENARIO', JSON.stringify(scenario));
    const handle = run({ cwd, runner, concurrency: 1, script });
    const logs: string[] = [];
    handle.events.on('log', (ev) => logs.push(ev.message));
    const result = await handle.promise;
    const { readFile } = await import('node:fs/promises');
    const started = (await readFile(path.join(cwd, 'calls.jsonl'), 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line.includes('"type":"startup"')).length;
    return { result, logs, started, summary: await summarizeRun(handle.runDir, handle.runId) };
  }
  const SIX = `${META}return (await parallel([0,1,2,3,4,5].map((i) => () => agent('p' + i)))).filter(Boolean);`;

  it('stops new agents and says why, once', async () => {
    const runner = new CodexRunner({ bin, minimal: false, killGraceMs: 15 });
    const { result, logs, started, summary } = await codexRun(
      { status: 'failed', finalText: null, error: LIMIT, errorInfo: 'usageLimitExceeded' },
      runner,
      SIX,
    );
    expect(result).toEqual([]);
    expect(started).toBe(1);
    expect(logs.filter((line) => line.includes('no Codex agent is started'))).toHaveLength(1);
    expect(summary?.warning).toMatch(/^No agent succeeded \(0 of 6\)\..*usage limit/);
    expect(summary?.failures.map((f) => [f.count, f.reason])).toEqual([
      [5, `not started, Codex usage limit: ${LIMIT}`],
      [1, LIMIT],
    ]);
  });

  it('tries again after a minute, and never blocks for another kind of failure', async () => {
    const runner = new CodexRunner({ bin, minimal: false, killGraceMs: 15 });
    const failed = { status: 'failed', finalText: null };
    const other = await codexRun({ ...failed, error: 'boom', errorInfo: 'serverOverloaded' }, runner, SIX);
    expect(other.started).toBe(6);
    await codexRun({ ...failed, error: LIMIT }, runner, `${META}return agent('x');`);
    expect((await codexRun({}, runner, `${META}return agent('x');`)).started).toBe(0);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 61_000);
    try {
      expect(await codexRun({}, runner, `${META}return agent('x');`)).toMatchObject({
        started: 1,
        result: 'done',
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
