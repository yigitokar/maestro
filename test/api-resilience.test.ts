// What an API agent survives: an overload of minutes, a reply that is cut off, the turn cap. And what it must
// not pass off as an answer. The loop is shared by the SDK runners; OpenAIRunner keeps its own.

import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiRunner } from '../src/gemini-runner.js';
import { OpenAIRunner } from '../src/openai-runner.js';
import { AnthropicRunner } from '../src/runner.js';
import { CUT_OFF_MESSAGE, Retries, retryAfterMs } from '../src/sdk-loop.js';
import { buildTools } from '../src/tools.js';
import type { AgentRunner, RunRequest, ToolDef } from '../src/types.js';

type Reply =
  | { text: string }
  | { tool: string; input?: unknown }
  | { cut: string; tool?: string }
  | { status: number; headers?: Record<string, string> };
/** One request as every provider sends it: the text the model saw last, its output limit, the whole body. */
interface Seen {
  last: string;
  maxTokens: number;
  body: any;
}
type Model = (seen: Seen, index: number) => Reply;

const PROVIDERS = ['Anthropic', 'OpenAI', 'Gemini'] as const;
type Provider = (typeof PROVIDERS)[number];

interface Options {
  maxTurns?: number;
  maxTokens?: number;
  retryDelayMs?: number;
  maxRetryMs?: number;
}

/** A runner of the provider in front of a scripted model. */
function agent(provider: Provider, model: Model, options: Options = {}) {
  const seen: Seen[] = [];
  const ask = (last: string, maxTokens: number, body: any): Reply => {
    seen.push({ last, maxTokens, body });
    return model(seen.at(-1)!, seen.length - 1);
  };
  const id = () => `call_${seen.length}`;
  const usage = { input_tokens: 1, output_tokens: 1 };
  const settings = { retryDelayMs: 1, ...options };
  let runner: AgentRunner;
  if (provider === 'Anthropic') {
    const fetch = async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const { content } = body.messages.at(-1);
      const r = ask(typeof content === 'string' ? content : '', body.max_tokens, body);
      if ('status' in r) {
        const error = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
        return Response.json(error, { status: r.status, headers: r.headers });
      }
      const text = 'text' in r ? r.text : 'cut' in r ? r.cut : '';
      const tool = 'tool' in r ? r.tool : undefined;
      return Response.json({
        type: 'message',
        role: 'assistant',
        usage,
        stop_reason: 'cut' in r ? 'max_tokens' : tool ? 'tool_use' : 'end_turn',
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          ...(tool
            ? [{ type: 'tool_use', id: id(), name: tool, input: 'input' in r ? (r.input ?? {}) : {} }]
            : []),
        ],
      });
    };
    const client = new Anthropic({ apiKey: 'test', maxRetries: 0, fetch: fetch as typeof globalThis.fetch });
    runner = new AnthropicRunner({ client, ...settings });
  } else if (provider === 'OpenAI') {
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const r = ask(String(body.input.at(-1).content ?? ''), body.max_output_tokens, body);
      if ('status' in r) {
        return Response.json({ error: { message: 'Overloaded' } }, { status: r.status, headers: r.headers });
      }
      const text = 'text' in r ? r.text : 'cut' in r ? r.cut : '';
      const args = JSON.stringify('input' in r ? (r.input ?? {}) : {});
      return Response.json({
        status: 'cut' in r ? 'incomplete' : 'completed',
        ...('cut' in r ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        usage,
        output: [
          { type: 'reasoning', id: 'rs', encrypted_content: 'enc' },
          ...(text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : []),
          ...('tool' in r && r.tool
            ? [{ type: 'function_call', call_id: id(), name: r.tool, arguments: args }]
            : []),
        ],
      });
    });
    runner = new OpenAIRunner({ apiKey: 'test', ...settings });
  } else {
    const create = async (body: any) => {
      const step = body.input.at(-1);
      const last = step.type === 'user_input' ? step.content.at(-1).text : '';
      const r = ask(last, body.generation_config.max_output_tokens, body);
      if ('status' in r) throw Object.assign(new Error('Overloaded'), { status: r.status });
      const text = 'text' in r ? r.text : 'cut' in r ? r.cut : '';
      const call = 'tool' in r && !('cut' in r) ? { name: r.tool, arguments: r.input ?? {} } : undefined;
      return {
        status: 'cut' in r ? 'incomplete' : 'completed',
        output_text: text,
        steps: [
          ...(text ? [{ type: 'model_output', content: [{ type: 'text', text }] }] : []),
          ...(call ? [{ type: 'function_call', id: id(), ...call }] : []),
        ],
        usage: { total_input_tokens: 1, total_output_tokens: 1 },
      };
    };
    runner = new GeminiRunner({ client: { interactions: { create } } as never, ...settings });
  }
  const logs: string[] = [];
  const progress: string[] = [];
  const run = (overrides: Partial<RunRequest> = {}) =>
    runner.run({
      prompt: 'go',
      system: 's',
      model: { Anthropic: 'claude-opus-5-5', OpenAI: 'gpt-6', Gemini: 'gemini-4' }[provider],
      tools: [look],
      cwd: dir,
      isolated: false,
      signal: AbortSignal.timeout(20_000),
      onUsage: () => {},
      log: (line) => logs.push(line),
      onProgress: (p) => progress.push(p.summary),
      ...overrides,
    });
  return { run, seen, logs, progress };
}

let looks: number;
const look: ToolDef = {
  name: 'look',
  description: 'Look',
  write: false,
  inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  run: async () => `look ${++looks}`,
};

let dir: string;
beforeEach(async () => {
  looks = 0;
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'megaswarm-api-')));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe.each(PROVIDERS)('%s agent', (provider) => {
  it('survives an overload that outlasts several retries, with its finished turns', async () => {
    const script: Reply[] = [{ tool: 'look' }, ...Array(5).fill({ status: 529 }), { text: 'found it' }];
    const { run, logs, progress, seen } = agent(provider, (_, i) => script[i]!);
    expect(await run()).toMatchObject({ status: 'ok', result: 'found it', turns: 2 });
    expect(looks).toBe(1);
    expect(JSON.stringify(seen.at(-1)!.body)).toContain('look 1');
    expect(logs.filter((line) => /529: .*Overloaded.*; retrying in \d+ ms$/.test(line))).toHaveLength(5);
    expect(progress).toContain('Request failed, retrying in 1 s');
  });

  it('gives up when its time is used up, and says how long it tried', async () => {
    const { run, seen } = agent(provider, () => ({ status: 503 }), { retryDelayMs: 10, maxRetryMs: 60 });
    const result = await run();
    expect(result).toMatchObject({ status: 'null', result: null });
    expect(result.error).toMatch(/^API error 503: .*Overloaded.* \(gave up after \d retr(y|ies) in 0 s\)$/);
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.length).toBeLessThan(9);
  });

  it('is asked for its answer before the last turn instead of losing everything there', async () => {
    const model: Model = ({ last }) =>
      last.includes('last turn') ? { text: 'so far: x' } : { tool: 'look' };
    const { run, seen, logs } = agent(provider, model, { maxTurns: 5 });
    expect(await run()).toMatchObject({ status: 'ok', result: 'so far: x', turns: 5 });
    expect(looks).toBe(4);
    expect(seen.filter((s) => s.last.includes('last turn'))).toHaveLength(1);
    expect(logs).toEqual(['turn cap: 1 of 5 turns left, asking for the answer with what there is']);
  });

  it('is not told about turns while it has enough of them, nor when it never used a tool', async () => {
    const busy = agent(provider, (_, i) => (i < 3 ? { tool: 'look' } : { text: 'done' }), { maxTurns: 5 });
    expect(await busy.run()).toMatchObject({ status: 'ok', result: 'done' });
    const single = agent(provider, () => ({ text: 'done' }), { maxTurns: 1 });
    expect(await single.run()).toMatchObject({ status: 'ok', result: 'done' });
    expect(JSON.stringify([busy.seen, single.seen])).not.toMatch(/last turn|turns left/);
  });

  it('gets one continuation with a higher limit for every reply that is cut off', async () => {
    const script: Reply[] = [{ cut: 'a' }, { tool: 'look' }, { cut: 'b' }, { text: 'c' }];
    const { run, seen } = agent(provider, (_, i) => script[i]!);
    expect(await run()).toMatchObject({ status: 'ok', result: 'bc', turns: 4 });
    expect(seen.map((s) => s.maxTokens)).toEqual([16_000, 32_000, 16_000, 32_000]);
    expect(seen[1]!.last).toMatch(/^Continue: your previous reply was cut off/);
  });

  it('becomes null when the continuation is cut off too, and keeps the text for the journal', async () => {
    const { run, seen } = agent(provider, (_, i) => ({ cut: i === 0 ? 'one ' : 'two' }));
    expect(await run()).toMatchObject({
      status: 'null',
      result: null,
      error: 'max_tokens reached again after one continuation',
      raw: 'one two',
    });
    expect(seen).toHaveLength(2);
  });

  it('sends its requests also with a limit that the SDK takes only from a stream', async () => {
    const { run, seen } = agent(provider, () => ({ text: 'ok' }), { maxTokens: 64_001 });
    expect(await run()).toMatchObject({ status: 'ok', result: 'ok' });
    expect(seen.map((s) => s.maxTokens)).toEqual([64_001]);
  });

  it('is told when nothing of a cut-off reply is usable, and that reply is not sent back', async () => {
    const { run, seen } = agent(provider, (_, i) => (i === 0 ? { cut: '', tool: 'look' } : { text: 'ok' }));
    expect(await run()).toMatchObject({ status: 'ok', result: 'ok' });
    expect(seen[1]!.last).toBe(CUT_OFF_MESSAGE);
    expect(looks).toBe(0);
    // The API rejects a call without its result, an empty reply, and reasoning without what it led to.
    const { messages, input } = seen[1]!.body;
    expect(messages ?? input).toHaveLength(2);
  });
});

describe.each(['Anthropic', 'OpenAI'] as const)('%s writer', (provider) => {
  it('is told early enough to commit and then answer', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    for (const [key, value] of [
      ['user.name', 'T'],
      ['user.email', 't@example.com'],
      ['commit.gpgsign', 'false'],
    ])
      git('config', key!, value!);
    const script: Model = ({ last }, i) => {
      if (last.includes('You have 3 turns left')) return { tool: 'git_commit', input: { message: 'work' } };
      if (i === 3) return { text: 'committed' };
      return { tool: 'write_file', input: { path: `f${i}`, content: 'x' } };
    };
    const { run, seen } = agent(provider, script, { maxTurns: 5 });
    const tools = buildTools(['write_file', 'git_commit'], true);
    expect(await run({ tools, isolated: true })).toMatchObject({ status: 'ok', result: 'committed' });
    expect(seen[2]!.last).toMatch(/Commit your finished work with `git_commit` first/);
    expect(git('status', '--porcelain')).toBe('');
  });
});

describe('stop reasons that are not an answer', () => {
  const stopped = (stops: Array<[stop_reason: string, text: string]>) => {
    const bodies: any[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const [stop_reason, text] = stops[bodies.length - 1]!;
      const content = [
        { type: 'text', text },
        ...(stop_reason === 'schema_enforcement_failed'
          ? [{ type: 'tool_use', id: 'c1', name: 'look', input: {} }]
          : []),
      ];
      const usage = { input_tokens: 1, output_tokens: 1 };
      return Response.json({ type: 'message', role: 'assistant', usage, stop_reason, content });
    };
    const client = new Anthropic({ apiKey: 'test', maxRetries: 0, fetch: fetch as typeof globalThis.fetch });
    const logs: string[] = [];
    const run = () =>
      new AnthropicRunner({ client, retryDelayMs: 0 }).run({
        prompt: 'go',
        system: 's',
        model: 'claude-opus-5-6',
        tools: [look],
        cwd: dir,
        isolated: false,
        signal: AbortSignal.timeout(10_000),
        onUsage: () => {},
        log: (line) => logs.push(line),
      });
    return { run, bodies, logs };
  };

  it('a full context window is null, with the cut text for the journal', async () => {
    const { run } = stopped([['model_context_window_exceeded', 'half an ans']]);
    expect(await run()).toMatchObject({
      status: 'null',
      result: null,
      error: 'context window full: the reply was cut off and cannot be continued',
      raw: 'half an ans',
    });
  });

  it('schema_enforcement_failed is discarded and asked for once more', async () => {
    const { run, bodies, logs } = stopped([
      ['schema_enforcement_failed', 'broken'],
      ['end_turn', 'fine'],
    ]);
    expect(await run()).toMatchObject({ status: 'ok', result: 'fine', turns: 2 });
    expect(looks).toBe(0);
    expect(bodies[1].messages).toEqual(bodies[0].messages);
    expect(logs[0]).toMatch(/schema_enforcement_failed\); asking again/);
    const twice = stopped([
      ['schema_enforcement_failed', 'broken'],
      ['schema_enforcement_failed', 'broken'],
    ]);
    expect(await twice.run()).toMatchObject({ status: 'null', result: null });
  });
});

it('an OpenAI response that fails after it was accepted is sent again', async () => {
  const failed = { status: 'failed', error: { code: 'server_error', message: 'oops' } };
  const done = {
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
  };
  const replies = [failed, done];
  vi.stubGlobal('fetch', async () => Response.json(replies.shift()));
  const runner = new OpenAIRunner({ apiKey: 'test', retryDelayMs: 0 });
  const request = { prompt: 'go', system: 's', model: 'gpt-6', tools: [], cwd: dir, isolated: false };
  const signal = AbortSignal.timeout(10_000);
  expect(await runner.run({ ...request, signal, onUsage: () => {}, log: () => {} })).toMatchObject({
    status: 'ok',
    result: 'ok',
  });
});

describe('Retries', () => {
  const policy = { retryDelayMs: 5_000, maxRetryMs: 180_000 };
  /** The waits of a request that never succeeds, with the clock moved by exactly what was asked for. */
  async function waits(retryAfter?: number, random = 1, options = policy): Promise<number[]> {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const delays: number[] = [];
    const log = (line: string) => delays.push(Number(/retrying in (\d+) ms/.exec(line)![1]));
    const retries = new Retries({ log, signal: new AbortController().signal }, options);
    for (;;) {
      const next = retries.wait('busy', retryAfter);
      await vi.advanceTimersByTimeAsync(delays.at(-1) ?? 0);
      if (!(await next)) return delays;
    }
  }

  it('doubles the wait up to a minute and stops three minutes after the first failure', async () => {
    expect(await waits()).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 45_000]);
  });

  it('spreads agents out with jitter, and has a last try even without any wait', async () => {
    expect((await waits(undefined, 0)).slice(0, 3)).toEqual([2_500, 5_000, 10_000]);
    expect(await waits(undefined, 1, { retryDelayMs: 0, maxRetryMs: 180_000 })).toEqual(Array(8).fill(0));
  });

  it('waits at least as long as the server asks, but never longer than there is time', async () => {
    expect(await waits(50_000)).toEqual([50_000, 50_000, 50_000, 30_000]);
    expect(await waits(3_600_000)).toEqual([180_000]);
  });

  it('reads both forms of the retry-after header', () => {
    const read = (headers: Record<string, string>) => retryAfterMs(new Headers(headers));
    expect(read({ 'retry-after-ms': '250', 'retry-after': '9' })).toBe(250);
    expect(read({ 'retry-after': '1.5' })).toBe(1_500);
    expect(read({ 'retry-after': new Date(Date.now() + 60_000).toUTCString() })).toBeGreaterThan(50_000);
    expect(read({ 'retry-after': 'soon' })).toBeUndefined();
    expect(read({ 'retry-after': '-3' })).toBeUndefined();
    expect(read({})).toBeUndefined();
  });
});
