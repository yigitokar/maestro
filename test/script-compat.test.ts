// Scripts written for Claude Code's own Workflow tool, and the slips that used to pass without a word: a
// script either runs as it is meant to, or says what is wrong with it.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateCostUsd } from '../src/eval.js';
import { resolveGeminiModel } from '../src/gemini-runner.js';
import { hashCall } from '../src/journal.js';
import { isClaudeModel, resolveClaudeModel } from '../src/models.js';
import { OpenAIRunner } from '../src/openai-runner.js';
import { defaultModelRoute } from '../src/routing-runner.js';
import { AnthropicRunner } from '../src/runner.js';
import { FakeRunner } from '../src/testing/fake-runner.js';
import { handleWorkflowToolCall } from '../src/tool.js';
import type { RunRequest } from '../src/types.js';
import { type RunOptions, run } from '../src/workflow.js';

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-compat-'));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

const META = `export const meta = { name: 'w', description: 'd' };\n`;
async function go(body: string, opts: Partial<RunOptions> & { meta?: string } = {}) {
  const { meta = META, ...rest } = opts;
  const runner = new FakeRunner((req) => ({ result: `r:${req.prompt}` }));
  const handle = run({ cwd, runner, script: meta + body, ...rest });
  const logs: string[] = [];
  handle.events.on('log', (e) => logs.push(e.message));
  const result = await handle.promise.catch((error: Error) => error);
  return { result, logs, runner };
}

describe('the meta block', () => {
  it('may name the model of a phase, for the reader', async () => {
    const meta = `export const meta = { name: 'w', description: 'd', phases: [{ title: 'Scan', detail: 'x', model: 'haiku' }] };\n`;
    const { result, logs, runner } = await go(`phase('Scan'); return agent('a')`, { meta });
    expect(result).toBe('r:a');
    expect(logs).toEqual([]);
    expect(runner.calls[0]!.model).toBe('claude-opus-5-5');
  });

  it('warns about an unknown key of a phase, and still refuses a wrong type', async () => {
    const phases = (p: string) => `export const meta = { name: 'w', description: 'd', phases: [${p}] };\n`;
    const typo = await go(`return agent('a')`, { meta: phases(`{ title: 'Scan', modle: 'haiku' }`) });
    expect(typo.result).toBe('r:a');
    expect(typo.logs[0]).toMatch(/^meta: unknown key "phases\[0\]\.modle" ignored/);
    const wrong = await go(`return 1`, { meta: phases(`{ title: 'Scan', model: 5 }`) });
    expect(wrong.result).toMatchObject({
      message: expect.stringMatching(/phases\[0\]\.model must be a string/),
    });
  });
});

describe('agent options', () => {
  it('an unknown one is named once and has no other effect than before', async () => {
    const { result, logs, runner } = await go(
      `return parallel([1, 2].map((i) => () => agent('p' + i, { efort: 'high', agentType: 'Explore', label: undefined, x: undefined })))`,
    );
    expect(result).toEqual(['r:p1', 'r:p2']);
    const known = 'label, phase, schema, model, effort, isolation, tools, pdfs, board';
    expect(logs).toEqual([
      `agent(): the option "efort" does not exist and has no effect (known: ${known})`,
      `agent(): the option "agentType" does not exist and has no effect (known: ${known})`,
    ]);
    expect(runner.calls[0]!.effort).toBeUndefined();
    // Old journals have it in the key.
    expect(hashCall('p', { efort: 'high' } as never)).not.toBe(hashCall('p'));
  });

  it.each([
    [
      `{ effort: 'extreme' }`,
      /invalid_call: agent\(\): opts\.effort must be one of low, medium, high, xhigh, max/,
    ],
    [`{ isolation: 'copy' }`, /invalid_call: agent\(\): opts\.isolation must be 'worktree', got "copy"/],
  ])('%s ends the run, also inside parallel()', async (opts, message) => {
    const { result, runner } = await go(`return parallel([() => agent('a', ${opts})])`);
    expect(result).toMatchObject({ message: expect.stringMatching(message) });
    expect(runner.calls).toEqual([]);
  });

  it('an effort of null means none, as the runners read it', async () => {
    expect((await go(`return agent('a', { effort: null })`)).result).toBe('r:a');
  });
});

describe('parallel()', () => {
  it('uses the results of promises and says once that functions are expected', async () => {
    const { result, logs } = await go(
      `const a = await parallel(['x', 'y'].map((p) => agent(p)));
       const b = await parallel([agent('z'), () => agent('f'), parallel([() => agent('n')])]);
       return [a, b];`,
    );
    expect(result).toEqual([
      ['r:x', 'r:y'],
      ['r:z', 'r:f', ['r:n']],
    ]);
    expect(logs).toEqual([
      expect.stringMatching(/^parallel\(\) got promises instead of functions\..*\(\) => agent/),
    ]);
  });

  it('a promise that rejects is a lost slot like any other', async () => {
    const { result, logs } = await go(
      `return parallel([(async () => { throw new Error('bad') })(), agent('ok')])`,
    );
    expect(result).toEqual([null, 'r:ok']);
    expect(logs).toContainEqual('parallel slot 0 null: bad');
  });

  it.each([
    [`['a', 'b']`, /slot 0 is of type string/],
    [`[() => agent('a'), { prompt: 'b' }]`, /slot 1 is of type object/],
    [`[[() => agent('a')]]`, /slot 0 is an array/],
  ])('refuses %s before an agent starts', async (slots, message) => {
    const { result, runner } = await go(`return parallel(${slots})`);
    expect(result).toMatchObject({ message: expect.stringMatching(message) });
    expect(result).toMatchObject({ message: expect.stringContaining('() => agent(...)') });
    expect(runner.calls).toEqual([]);
  });

  it('keeps an empty slot as null, for `condition && (() => ...)`', async () => {
    const { result } = await go(`return parallel([false && (() => 1), undefined, null, () => agent('a')])`);
    expect(result).toEqual([null, null, null, 'r:a']);
  });

  it('pipeline() refuses a promise where a stage is expected', async () => {
    const { result } = await go(`return pipeline([1, 2], agent('a'))`);
    expect(result).toMatchObject({ message: expect.stringMatching(/pipeline\(\) stage 0 is a promise/) });
  });
});

describe('an unknown workflow name', () => {
  it('is answered with the names that exist, in the tool and in a script', async () => {
    const dir = path.join(cwd, '.megaswarm/workflows');
    const none = await handleWorkflowToolCall({ name: 'review' }, { cwd, runner: new FakeRunner() });
    expect(none).toEqual({
      is_error: true,
      content: `unknown workflow "review" (looked for review.js in ${dir}). No workflow is saved there`,
    });
    await mkdir(dir, { recursive: true });
    for (const name of ['triage.js', 'audit.js', 'notes.md']) await writeFile(path.join(dir, name), '');
    const some = await handleWorkflowToolCall({ name: 'review' }, { cwd, runner: new FakeRunner() });
    expect(some).toMatchObject({ content: expect.stringMatching(/Saved there: audit, triage$/) });
    const { result } = await go(`return workflow('review')`);
    expect(result).toMatchObject({
      message: expect.stringMatching(/unknown workflow "review".*audit, triage/),
    });
  });
});

describe('short model names', () => {
  const names = ['fable', 'opus', 'sonnet', 'haiku'];

  it('stand for a Claude model wherever a runner looks at the name', () => {
    for (const name of [...names, 'Opus', ' haiku ']) {
      expect(isClaudeModel(name)).toBe(true);
      expect(resolveClaudeModel(name)).toMatch(new RegExp(`^claude-${name.trim().toLowerCase()}-\\d`));
      expect(defaultModelRoute(name)).toBe('anthropic');
      expect(resolveGeminiModel(name)).toBe(resolveGeminiModel('claude-opus-5-5'));
      expect(
        estimateCostUsd({ input_tokens: 1e6, output_tokens: 0 }, resolveClaudeModel(name)),
      ).toBeGreaterThan(0);
    }
    for (const other of ['claude-opus-5-5', 'gpt-6', 'opus-mini', 'my/opus', 'toString', '']) {
      expect(resolveClaudeModel(other)).toBe(other);
    }
    expect(isClaudeModel('opus-mini')).toBe(false);
  });

  const request = (model: string): RunRequest => ({
    prompt: 'p',
    system: 's',
    tools: [],
    model,
    cwd,
    signal: new AbortController().signal,
    isolated: false,
    onUsage: () => {},
    log: () => {},
  });

  it('are sent to the Claude API as an ID, and reported as that', async () => {
    const sent: string[] = [];
    const client = {
      beta: {
        messages: {
          toolRunner: (params: { model: string }) => {
            sent.push(params.model);
            throw new Error('stop here');
          },
        },
      },
    };
    const runner = new AnthropicRunner({ client: client as never, retryDelayMs: 0 });
    const res = await runner.run(request('haiku'));
    expect(sent).toEqual(['claude-haiku-5-5']);
    expect(res).toMatchObject({ status: 'null', model: 'claude-haiku-5-5' });
  });

  it('are refused by the OpenAI runner like a Claude ID', async () => {
    await expect(new OpenAIRunner({ apiKey: 'k' }).run(request('sonnet'))).rejects.toThrow(
      /needs an OpenAI model ID, got "sonnet"/,
    );
  });
});
