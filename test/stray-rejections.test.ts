// A script can leave a promise that fails before anything awaits it. Node ends a process for that, and the
// process may be an MCP server with other runs in it.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { noteStrayRejection } from '../src/run-error.js';
import { readOutcome } from '../src/workflow.js';

const META = `export const meta = { name: 'w', description: 'd' };\n`;
/** Fails while the second agent works: the promise is the script's own, made from one of the host's. */
const FORGOTTEN = `${META}agent('a').then((text) => text.missing.length);
const b = await agent('b');
for (let i = 0; i < 20; i++) await agent('c' + i);
return b;`;
const NOTE = 'a promise of the script failed while nothing awaited it: ';

let cwd: string;
let vitestListeners: NodeJS.UnhandledRejectionListener[];
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'megaswarm-stray-')));
  // Vitest's own handler fails the test run for every stray rejection. Without any, Node ends the process.
  vitestListeners = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
});
afterEach(async () => {
  process.removeAllListeners('unhandledRejection');
  process.removeAllListeners('rejectionHandled');
  for (const listener of vitestListeners) process.on('unhandledRejection', listener);
  await rm(cwd, { recursive: true, force: true });
});

function cli() {
  const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const text = { out: '', err: '' };
  stdout.on('data', (chunk) => {
    text.out += chunk;
  });
  stderr.on('data', (chunk) => {
    text.err += chunk;
  });
  return { io: { cwd, stdin, stdout, stderr, handleSignals: true } as never, stdin, text };
}

async function runScript(body: string) {
  const file = path.join(cwd, 'w.js');
  await writeFile(file, body.startsWith(META) ? body : META + body);
  const { io, text } = cli();
  return { code: await main(['run', file, '--dry-run', '--no-viz'], io), ...text };
}

/** `megaswarm mcp` in this process, and its tools. */
async function server() {
  const { io, stdin, text } = cli();
  const code = main(['mcp', '--dry-run', '--no-viz'], io);
  let id = 0;
  const call = async (method: string, params: object) => {
    const mine = ++id;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: mine, method, params })}\n`);
    return vi.waitFor(
      () => {
        const lines = text.out.split('\n').slice(0, -1);
        const reply = lines.map((line) => JSON.parse(line)).find((message) => message.id === mine);
        if (!reply) throw new Error(`no answer to ${method}`);
        return reply.result;
      },
      { timeout: 20_000, interval: 5 },
    );
  };
  const tool = async (name: string, input: object) =>
    JSON.parse((await call('tools/call', { name, arguments: input })).content[0].text);
  await call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '0' },
  });
  return { tool, code, text, leave: () => stdin.end() };
}

it('megaswarm run goes on and says it', async () => {
  const { code, out, err } = await runScript(FORGOTTEN);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toBe('fake result for: b');
  expect(err).toMatch(new RegExp(`${NOTE}Cannot read .* \\(at script\\.js:2:\\d+\\)`));
});

it('a promise that is awaited after it failed ends the script, without a warning of Node', async () => {
  const warnings: string[] = [];
  const onWarning = (warning: Error) => warnings.push(warning.name);
  process.on('warning', onWarning);
  const { code, err } = await runScript(
    FORGOTTEN.replace('agent(', 'const a = agent(').replace('return b', 'return a'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  process.off('warning', onWarning);
  expect(code).toBe(1);
  expect(err).toContain(NOTE);
  expect(warnings).toEqual([]);
});

it('says that a call came too late, when the script is done before it', async () => {
  const { code, err } = await runScript(`agent('find').then((r) => agent('fix ' + r)); return 'all fixed';`);
  expect(code).toBe(0);
  expect(err).toMatch(
    new RegExp(`${NOTE}run has finished: the script ended before this call \\(at script\\.js:2:\\d+\\)`),
  );
});

it('an agent whose worktree could not be made is missing in the summary, and ends nothing', async () => {
  const { tool, code, leave } = await server();
  const script = `${META}const fix = agent('fix', { label: 'fix', isolation: 'worktree' });
fix.then((r) => r.branchName);
await fix.catch(() => agent('look at it by hand'));
return 'ok';`;
  const { runId } = await tool('Workflow', { script });
  const end = await tool('WorkflowResult', { runId, wait: true });
  expect(end).toMatchObject({
    status: 'done',
    degraded: true,
    warning: expect.stringMatching(/1 of 2 agents has no result\. .*not a git repository/),
    failures: [{ count: 1, where: ['fix'] }],
  });
  leave();
  expect(await code).toBe(0);
});

it('an MCP server keeps its other runs, and the log of the right one has the failure', async () => {
  const { tool, code, leave } = await server();
  const calm = `${META}for (let i = 0; i < 40; i++) await agent('d' + i);\nreturn 'calm';`;
  const other = await tool('Workflow', { script: calm });
  const mine = await tool('Workflow', { script: FORGOTTEN });
  const [mineEnd, otherEnd] = await Promise.all(
    [mine, other].map(({ runId }) => tool('WorkflowResult', { runId, wait: true })),
  );
  expect(mineEnd).toMatchObject({ status: 'done', logs: [expect.stringContaining(NOTE)] });
  expect(otherEnd).toMatchObject({ status: 'done', result: 'calm' });
  expect(otherEnd.logs).toBeUndefined();
  leave();
  expect(await code).toBe(0);
});

it('the log has the failure whatever was thrown, and whoever threw it', async () => {
  const { tool, code, text, leave } = await server();
  const script = `${META}const later = async (then) => { await agent('a'); return then(); };
later(() => args.files.reduce((a, b) => a + b));
later(() => { throw 'no luck'; });
later(() => { throw Object.create(null); });
later(() => agent('b', { effort: 'huge' }));
later(() => phase(7));
later(() => Promise.any([]));
later(async () => (await parallel([null]))[0].file);
parallel([() => null]).then((found) => found.reduce(args.files));
for (let i = 0; i < 20; i++) await agent('c' + i);
return 'ok';`;
  const { runId } = await tool('Workflow', { script, args: { files: [] } });
  const { status, logs } = await tool('WorkflowResult', { runId, wait: true });
  expect(status).toBe('done');
  for (const reason of [
    'Reduce of empty array with no initial value',
    'no luck',
    'an error that has no text',
    'invalid_call: agent(): opts.effort must be one of',
    'phase(title): title must be a string',
    'All promises were rejected',
    "Cannot read properties of null (reading 'file')",
    'is not a function',
  ])
    expect(logs.filter((line: string) => line.startsWith(NOTE) && line.includes(reason))).toHaveLength(1);
  expect(logs).toHaveLength(8);
  leave();
  expect(await code).toBe(0);
  expect(text.err).toBe('');
});

it('two runs that use the same nested workflow do not get the failures of each other', async () => {
  const dir = path.join(cwd, '.megaswarm/workflows');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'check.js'),
    `${META}agent('peek ' + args.who).then((text) => { if (args.bad) text.missing.length; });
for (let i = 0; i < 40; i++) await agent(args.who + i);
return args.who;`,
  );
  const { tool, code, leave } = await server();
  const start = (who: string, bad: boolean) =>
    tool('Workflow', { script: `${META}return workflow('check', args);`, args: { who, bad } });
  const runs = [await start('good', false), await start('bad', true)];
  const [good, bad] = await Promise.all(
    runs.map(({ runId }) => tool('WorkflowResult', { runId, wait: true })),
  );
  expect(good).toMatchObject({ status: 'done', result: 'good' });
  expect(good.logs).toBeUndefined();
  expect(bad).toMatchObject({ status: 'done', logs: [expect.stringContaining(NOTE)] });
  leave();
  expect(await code).toBe(0);
});

it('a client that leaves ends the runs, and what their scripts hold on to does not end the process', async () => {
  const { tool, code, text, leave } = await server();
  const script = `${META}const later = agent('a').then(() => agent('b')).then(async () => {
  for (let i = 0; ; i++) await agent('c' + i);
});
await new Promise(() => {});
return later;`;
  const runs = [await tool('Workflow', { script }), await tool('Workflow', { script })];
  await new Promise((resolve) => setTimeout(resolve, 100));
  leave();
  expect(await code).toBe(0);
  // The runs are still closing.
  expect(process.listenerCount('unhandledRejection')).toBe(1);
  for (const { runId } of runs) {
    const runDir = path.join(cwd, '.megaswarm/runs', runId);
    const outcome = await vi.waitFor(
      async () => (await readOutcome(runDir)) ?? Promise.reject(new Error('no outcome yet')),
      { timeout: 20_000 },
    );
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('MCP client disconnected') });
  }
  expect(text.err).toBe('');
});

it('a failure of no script is not taken for one', () => {
  const inScript = { message: 'bad', stack: 'Error: bad\n    at /runs/r1/script.js:3:7' };
  for (const error of [new Error('a bug of ours'), inScript, 'text', undefined, null])
    for (const promise of [new Promise(() => {}), undefined])
      expect(noteStrayRejection(error, promise)).toBe(false);
});
