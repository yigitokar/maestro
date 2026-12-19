import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { CodexRunner } from '../src/codex-runner.js';
import { discussionGatewayKey, discussionScript, isBundledDiscussion } from '../src/discuss.js';
import { GatewayRunner } from '../src/gateway-runner.js';
import { GeminiRunner } from '../src/gemini-runner.js';
import { readEntries } from '../src/journal.js';
import { AnthropicRunner, validateValue } from '../src/runner.js';
import { FakeRunner, stubFromSchema } from '../src/testing/fake-runner.js';
import type { RunRequest } from '../src/types.js';

let cwd: string;
const keys = { GOOGLE_API_KEY: 'fake-google', ANTHROPIC_API_KEY: 'fake-anthropic' };
const panel = { A: 'gemini-4-neon', B: 'gpt-6.3-astra', C: 'claude-opus-5-5' };
const topic = 'Should a run stop on the first failure?';

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-discuss-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

async function cli(argv: string[], env: Record<string, string> = {}) {
  let stdout = '';
  let stderr = '';
  const opened: string[] = [];
  const code = await main(argv, {
    cwd,
    env,
    openBrowser: (url) => opened.push(url),
    stdout: { write: (s) => (stdout += s) },
    stderr: { write: (s) => (stderr += s), isTTY: false },
  });
  return { code, stdout, stderr, opened, id: /megaswarm: run (\S+)/.exec(stderr)?.[1] };
}

function mockPanel(failOnce?: number) {
  const fake = new FakeRunner((req, i) => {
    if (i === failOnce) return { status: 'null', error: 'unavailable' };
    const result = stubFromSchema(req.schema!, `call-${i}`) as Record<string, unknown>;
    if (i === 7) result.changed = true;
    return { result, delayMs: 3 };
  });
  const run = (req: RunRequest) => fake.run(req);
  vi.spyOn(GeminiRunner.prototype, 'run').mockImplementation(run);
  vi.spyOn(CodexRunner.prototype, 'run').mockImplementation(run);
  vi.spyOn(AnthropicRunner.prototype, 'run').mockImplementation(run);
  return fake;
}

describe('megaswarm discuss', () => {
  it('recognizes the previous bundled script and keeps its routing separate from edited scripts', async () => {
    const legacy = path.join(cwd, '.maestro');
    await mkdir(legacy);
    const gateway = { neon: 'google/custom-neon' };
    await writeFile(path.join(legacy, 'discuss.json'), JSON.stringify({ gateway }));
    const bundled = await readFile(discussionScript, 'utf8');
    const previous = bundled.replace('Megaswarm run records', 'Maestro run records');
    expect(previous).not.toEqual(bundled);
    const file = path.join(cwd, 'old.js');
    await writeFile(file, previous);
    expect(await isBundledDiscussion(file)).toBe(true);
    await writeFile(file, `${previous}\n// edited`);
    expect(await isBundledDiscussion(file)).toBe(false);

    const result = await cli(['discuss', topic, '--dry-run', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).panel.A).toBe(gateway.neon);
    expect(result.stderr).toContain(path.join(legacy, 'runs'));
  });

  it('routes independent openings, challenges both peers, returns each challenge to its target, then synthesizes', async () => {
    const fake = mockPanel();
    const result = await cli(['discuss', topic, '--concurrency', '3', '--json'], keys);
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ topic, panel, replies: { B: { changed: true } } });
    expect(GeminiRunner.prototype.run).toHaveBeenCalledTimes(3);
    expect(CodexRunner.prototype.run).toHaveBeenCalledTimes(3);
    expect(AnthropicRunner.prototype.run).toHaveBeenCalledTimes(4);
    expect(fake.maxConcurrent).toBe(3);
    const models = Object.values(panel);
    expect(fake.calls.map((req) => req.model)).toEqual([...models, ...models, ...models, panel.C]);
    for (const req of fake.calls) {
      for (const model of models) expect(req.prompt).not.toContain(model);
      expect(req.isolated).toBe(false);
      expect(req.tools.some((tool) => tool.write)).toBe(false);
    }
    const data = fake.calls.map((req) => JSON.parse(req.prompt.split('\n').at(-1)!));
    for (const [i, id] of Object.keys(panel).entries()) {
      const others = Object.keys(panel).filter((other) => other !== id);
      expect(data[i]).toEqual({ topic });
      expect(data[i + 3]).toEqual({ topic, openings: report.openings });
      expect(Object.keys(report.challenges[id])).toEqual(others);
      expect(data[i + 6]).toEqual({
        topic,
        openings: report.openings,
        challengesToYou: Object.fromEntries(others.map((other) => [other, report.challenges[other][id]])),
      });
      expect(Object.keys(report.replies[id].answers)).toEqual(others);
    }
    const { openings, challenges, replies } = report;
    expect(data[9]).toEqual({ topic, openings, challenges, replies });
    expect(fake.calls[9]!.tools).toEqual([]);
    const results = [
      ...Object.values(openings),
      ...Object.values(challenges),
      ...Object.values(replies),
      report.synthesis,
    ];
    for (const [i, req] of fake.calls.entries()) expect(validateValue(req.schema, results[i])).toEqual([]);
  });

  it('pairs questions with their replies in the terminal and shows changes of mind and dissent', async () => {
    mockPanel();
    const result = await cli(['discuss', topic], keys);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('B → A  call-4.A\n  A → B  call-6.answers.B');
    expect(result.stdout).toContain('Revised · call-7.position');
    expect(result.stdout).toContain('Maintained · call-8.position');
    expect(result.stdout).toContain('Open disagreements\n- call-9.disagreements[0]');
    expect(result.stdout).toContain('Next step\ncall-9.nextStep');
    expect(result.stderr).toContain('B → A · call-4.A');
    expect(result.stderr).toContain('B revised · call-7.position');
  });

  it('keeps topics as data, supports custom models and dry runs with no credentials', async () => {
    const fake = mockPanel();
    const input = 'Plan `x`?\n"; throw new Error("no"); //';
    const result = await cli([
      'discuss',
      input,
      '--dry-run',
      '--models',
      'Claude, neon, custom-model',
      '--json',
      '--budget',
      '50k',
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      topic: input,
      panel: { A: panel.C, B: panel.A, C: 'custom-model' },
    });
    expect(result.stderr).toContain('budget: total 50000');
    expect(result.opened).toEqual([expect.stringMatching(/^file:.*\/discussion.html$/)]);
    expect(fake.liveCalls).toBe(0);
    const dir = path.join(cwd, '.megaswarm', 'runs', result.id!);
    expect(await readFile(path.join(dir, 'script.js'), 'utf8')).not.toContain('throw new Error("no")');
    expect(await readEntries(dir)).toHaveLength(10);
  });

  it('uses explicit Gateway IDs and the third model for the brief', async () => {
    const fake = mockPanel();
    const ids = ['google/gemini-x', 'anthropic/claude-y', 'openai/gpt-z'];
    const res = await cli(['discuss', topic, '--runner', 'gateway', '--models', ids.join(',')], {
      AI_GATEWAY_API_KEY: 'fake-gateway',
    });
    expect(res.code, res.stderr).toBe(0);
    expect(fake.calls.map((req) => req.model)).toEqual([...ids, ...ids, ...ids, ids[2]]);
    expect(GeminiRunner.prototype.run).not.toHaveBeenCalled();
    expect(CodexRunner.prototype.run).not.toHaveBeenCalled();
  });

  it('keeps the viewer on a resumed all-Gateway discussion without loading the auto profile', async () => {
    const fake = mockPanel(9);
    vi.spyOn(GatewayRunner.prototype, 'run').mockImplementation((req) => fake.run(req));
    const env = { AI_GATEWAY_API_KEY: 'fake-gateway' };
    const res = await cli(['discuss', topic, '--runner', 'gateway', '--models', 'a/x,b/y,c/z'], env);
    expect(res.code).toBe(1);
    await writeFile(path.join(cwd, '.megaswarm', 'discuss.json'), 'not a valid auto profile');
    const again = await cli(['run', '--resume', res.id!, '--runner', 'gateway', '--no-open'], env);
    expect(again.code, again.stderr).toBe(0);
    expect(fake.liveCalls).toBe(11);
    expect(JSON.parse(again.stdout).synthesis.recommendation).toBe('call-10.recommendation');
    expect(again.stderr).toMatch(/megaswarm viz: saved file:.*\/discussion.html/);
    expect(again.opened).toEqual([]);
  });

  it('mixes Gateway with desktop Codex for a project and keeps those routes on resume', async () => {
    const gateway = { neon: 'google/gemini-4-neon', claude: 'anthropic/claude-opus-5.5' };
    await mkdir(path.join(cwd, '.megaswarm'));
    await writeFile(
      path.join(cwd, '.megaswarm', 'discuss.json'),
      JSON.stringify({ gateway, codex: 'desktop' }),
    );
    await writeFile(
      path.join(cwd, '.env.local'),
      'AI_GATEWAY_API_KEY="local-fake-key"\nMEGASWARM_TEST_UNUSED=private',
    );
    expect(await discussionGatewayKey(cwd, {})).toBe('local-fake-key');
    expect(await discussionGatewayKey(cwd, { AI_GATEWAY_API_KEY: 'shell-key' })).toBe('shell-key');
    expect(process.env.MEGASWARM_TEST_UNUSED).toBeUndefined();
    const fake = mockPanel(1);
    const viaGateway = vi.spyOn(GatewayRunner.prototype, 'run').mockImplementation((req) => fake.run(req));
    const env = { CODEX_APP_RUNTIME_CLI_PATH: process.execPath };
    const res = await cli(['discuss', topic], env);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Openings incomplete for gpt-6.3-astra');
    const again = await cli(['run', '--resume', res.id!, '--runner', 'auto'], env);
    expect(again.code, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout).panel).toEqual({ A: gateway.neon, B: panel.B, C: gateway.claude });
    expect(viaGateway.mock.calls.map(([req]) => req.model)).toEqual([
      gateway.neon,
      gateway.claude,
      gateway.neon,
      gateway.claude,
      gateway.neon,
      gateway.claude,
      gateway.claude,
    ]);
    expect(CodexRunner.prototype.run).toHaveBeenCalledTimes(4);
    for (const context of vi.mocked(CodexRunner.prototype.run).mock.contexts) {
      expect(context).toMatchObject({ opts: { bin: process.execPath } });
    }
    expect(GeminiRunner.prototype.run).not.toHaveBeenCalled();
    expect(AnthropicRunner.prototype.run).not.toHaveBeenCalled();
    const dir = path.join(cwd, '.megaswarm', 'runs', res.id!);
    for (const f of ['args.json', 'journal.jsonl', 'events.jsonl', 'run.json', 'outcome.json']) {
      expect(await readFile(path.join(dir, f), 'utf8')).not.toContain('local-fake-key');
    }
    expect(res.stderr + again.stderr + again.stdout).not.toContain('local-fake-key');
  });

  it('requires an explicit mapping before using a local key and rejects unsafe executable settings', async () => {
    const fake = mockPanel();
    await writeFile(path.join(cwd, '.env.local'), 'AI_GATEWAY_API_KEY=unused-test-key');
    expect((await cli(['discuss', topic])).stderr).toContain('GEMINI_API_KEY');
    await mkdir(path.join(cwd, '.megaswarm'));
    const file = path.join(cwd, '.megaswarm', 'discuss.json');
    await writeFile(file, JSON.stringify({ codex: './untrusted' }));
    expect((await cli(['discuss', topic], keys)).stderr).toContain('discuss.json');
    await writeFile(file, JSON.stringify({ gateway: { neon: 'missing-provider' } }));
    expect((await cli(['discuss', topic], keys)).stderr).toContain('Invalid Gateway mapping');
    await writeFile(file, JSON.stringify({ codex: 'desktop' }));
    const invalid = await cli(['discuss', topic], { ...keys, CODEX_APP_RUNTIME_CLI_PATH: 'relative' });
    expect(invalid.stderr).toContain('Desktop Codex CLI unavailable');
    expect(fake.liveCalls).toBe(0);
  });

  it('does not start paid calls on an invalid viewer port', async () => {
    const fake = mockPanel();
    const res = await cli(['discuss', topic, '--viz', '--no-open', '--port', '99999'], keys);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('invalid --port');
    expect(res.id).toBeUndefined();
    expect(fake.liveCalls).toBe(0);
  });

  it('can follow a dry run with the local viewer and keep stdout machine-readable', async () => {
    const res = await cli(['discuss', topic, '--viz', '--no-open', '--dry-run', '--json']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain('megaswarm viz: http://127.0.0.1:');
    expect(JSON.parse(res.stdout).panel).toEqual(panel);
    expect(res.stderr).toContain('megaswarm viz: saved file:');
    expect(res.opened).toEqual([]);
    const report = await readFile(path.join(cwd, '.megaswarm', 'runs', res.id!, 'discussion.html'), 'utf8');
    expect(report).toContain(panel.A);
    expect(report).toContain('dry-run #10.recommendation');
  });

  it.each([4, 9])(
    'stops on missing call %i and resumes without repeating successful calls',
    async (failed) => {
      const fake = mockPanel(failed);
      const res = await cli(['discuss', topic], keys);
      expect(res.code).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain(
        failed === 4 ? 'Challenges incomplete for gpt-6.3-astra' : 'Synthesis incomplete',
      );
      expect(res.stderr).toContain(`megaswarm run --resume ${res.id} --runner auto`);
      expect(fake.liveCalls).toBe(failed === 4 ? 6 : 10);
      const again = await cli(['run', '--resume', res.id!, '--runner', 'auto'], keys);
      expect(again.code, again.stderr).toBe(0);
      expect(JSON.parse(again.stdout).synthesis).toBeDefined();
      expect(fake.liveCalls).toBe(11);
    },
  );

  it('checks all required keys before sending the topic to any participant', async () => {
    const fake = mockPanel();
    const res = await cli(['discuss', topic]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('ANTHROPIC_API_KEY');
    expect(res.stderr).toContain('GEMINI_API_KEY');
    expect(fake.liveCalls).toBe(0);
    expect(res.id).toBeUndefined();
  });

  it.each([
    [' '],
    [topic, '--models', 'one,two'],
    [topic, '--models', 'a, ,c'],
    [topic, '--models', 'a,b,a'],
    [topic, '--models', 'neon,gemini-4-neon,claude'],
    [topic, '--runner', 'codex'],
    [topic, '--runner', 'gateway'],
    [topic, '--model', 'one'],
  ])('rejects invalid discussion arguments %s', async (...args) => {
    const res = await cli(['discuss', '--dry-run', ...args]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('usage:');
    expect(res.id).toBeUndefined();
  });
});
