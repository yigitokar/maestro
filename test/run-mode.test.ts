import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeRunner } from '../src/testing/fake-runner.js';
import { handleWorkflowReplayCall, handleWorkflowToolCall } from '../src/tool.js';
import type { AgentRunner } from '../src/types.js';
import { replay, run } from '../src/workflow.js';

const SCRIPT = `export const meta = { name: 'review', description: 'd' };
const found = await agent('find');
return agent('verify ' + found, { label: 'verify' });`;

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function fixture(dryRun: boolean) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-mode-'));
  dirs.push(cwd);
  // A local stand-in for a provider. No network or credentials.
  let calls = 0;
  const provider: AgentRunner = {
    async run(req) {
      calls++;
      return { status: 'ok', result: req.prompt, usage: { input_tokens: 1, output_tokens: 1 }, turns: 1 };
    },
  };
  const fake = new FakeRunner();
  const runner = dryRun ? fake : provider;
  const first = run({ cwd, runner, script: SCRIPT });
  await first.promise;
  return {
    cwd,
    first,
    runner,
    other: dryRun ? provider : fake,
    otherCalls: () => (dryRun ? calls : fake.liveCalls),
  };
}

describe('dry-run and live journals', () => {
  it.each([true, false])(
    'rejects cross-mode resume and replay before touching files (source dryRun=%s)',
    async (dry) => {
      const { cwd, first, other, otherCalls } = await fixture(dry);
      const snapshot = () =>
        Promise.all(
          [
            'script.js',
            'args.json',
            'run.json',
            'calls.json',
            'journal.jsonl',
            'events.jsonl',
            'outcome.json',
          ].map((file) => readFile(path.join(first.runDir, file), 'utf8')),
        );
      const before = await snapshot();
      const resume = run({
        cwd,
        runner: other,
        resumeFromRunId: first.runId,
        script: SCRIPT.replace('verify ', 'recheck '),
      });
      await expect(resume.promise).rejects.toMatchObject({ code: 'run_mode_mismatch' });
      const fork = replay({ cwd, runner: other, fromRunId: first.runId, from: 'verify' });
      await expect(fork.promise).rejects.toMatchObject({ code: 'run_mode_mismatch' });
      expect(existsSync(fork.runDir)).toBe(false);
      expect(await snapshot()).toEqual(before);
      expect(otherCalls()).toBe(0);
    },
  );

  it('refuses to start a mixed-mode call through the workflow tools', async () => {
    const { cwd, first, other, otherCalls } = await fixture(true);
    const ctx = { cwd, runner: other };
    const err = { is_error: true, content: expect.stringContaining('--dry-run') };
    expect(await handleWorkflowToolCall({ resumeFromRunId: first.runId }, ctx)).toMatchObject(err);
    expect(await handleWorkflowReplayCall({ fromRunId: first.runId, from: 'verify' }, ctx)).toMatchObject(
      err,
    );
    expect(otherCalls()).toBe(0);
  });

  it('recognizes old dry runs and rejects an old journal with attempts in both modes', async () => {
    const { cwd, first, other, otherCalls } = await fixture(true);
    const config = path.join(first.runDir, 'run.json');
    await writeFile(config, JSON.stringify({ runner: 'FakeRunner' }));
    const opts = { cwd, runner: other, resumeFromRunId: first.runId };
    await expect(run(opts).promise).rejects.toMatchObject({ code: 'run_mode_mismatch' });
    await writeFile(config, JSON.stringify({ runner: 'AnthropicRunner' }));
    await appendFile(
      path.join(first.runDir, 'events.jsonl'),
      `${JSON.stringify({ type: 'run_start', runner: 'AnthropicRunner', t: 1 })}\n`,
    );
    await expect(run(opts).promise).rejects.toMatchObject({ code: 'run_mode_mismatch' });
    expect(otherCalls()).toBe(0);
  });

  it.each([true, false])('still reuses older unambiguous journals (dryRun=%s)', async (dry) => {
    const { cwd, first, runner } = await fixture(dry);
    const config = path.join(first.runDir, 'run.json');
    await writeFile(config, JSON.stringify({ runner: dry ? 'FakeRunner' : 'AnthropicRunner' }));
    await rm(path.join(first.runDir, 'events.jsonl'));
    const again = run({ cwd, runner, resumeFromRunId: first.runId, budget: 1 });
    expect(await again.promise).toEqual(await first.promise);
  });

  it('catches dry-run answers imported by an older live replay', async () => {
    const { cwd, first, other, otherCalls } = await fixture(true);
    const fork = replay({ cwd, runner: new FakeRunner(), fromRunId: first.runId, from: 'verify' });
    await fork.promise;
    // An older live replay recorded only its own runner. Its first result came from the dry run.
    await writeFile(path.join(fork.runDir, 'run.json'), JSON.stringify({ runner: 'AnthropicRunner' }));
    await rm(path.join(fork.runDir, 'events.jsonl'));
    const resume = run({ cwd, runner: other, resumeFromRunId: fork.runId });
    await expect(resume.promise).rejects.toMatchObject({ code: 'run_mode_mismatch' });
    expect(otherCalls()).toBe(0);
  });
});
