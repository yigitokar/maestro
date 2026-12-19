import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Interactions } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GEMINI_MODEL,
  type GeminiInteractionResponse,
  type GeminiInteractionsClient,
  GeminiRunner,
  geminiUsageOf,
  resolveGeminiModel,
  toGeminiThinkingLevel,
} from '../src/gemini-runner.js';
import { COMMIT_REMINDER_MESSAGE, SUBMIT_RESULT_TOOL_NAME } from '../src/runner.js';
import type { AgentProgress, RunRequest, ToolDef, Usage } from '../src/types.js';
import { MegaswarmError } from '../src/types.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

type CreateParams = Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming;

function makeMockClient(
  replies: Array<
    | GeminiInteractionResponse
    | Error
    | ((
        params: CreateParams,
        callIndex: number,
      ) => GeminiInteractionResponse | Promise<GeminiInteractionResponse>)
  >,
) {
  const calls: CreateParams[] = [];
  let idx = 0;
  const client: GeminiInteractionsClient = {
    interactions: {
      async create(params) {
        calls.push(structuredClone(params));
        const item = replies[idx++];
        if (item === undefined) throw new Error(`unexpected create() call #${idx}`);
        if (item instanceof Error) throw item;
        if (typeof item === 'function') return await item(params, idx - 1);
        return item;
      },
    },
  };
  return { client, calls };
}

function makeReq(overrides: Partial<RunRequest> = {}): {
  req: RunRequest;
  usages: Usage[];
  logs: string[];
  progress: AgentProgress[];
  controller: AbortController;
} {
  const controller = new AbortController();
  const usages: Usage[] = [];
  const logs: string[] = [];
  const progress: AgentProgress[] = [];
  const req: RunRequest = {
    prompt: 'Analyze the codebase',
    system: 'Return raw data.',
    tools: [],
    model: 'gemini-4-hydrogen',
    cwd: process.cwd(),
    signal: controller.signal,
    isolated: false,
    onUsage: (u) => usages.push(u),
    log: (m) => logs.push(m),
    onProgress: (p) => progress.push(p),
    ...overrides,
  };
  return { req, usages, logs, progress, controller };
}

describe('GeminiRunner helpers', () => {
  it('resolves Gemini model IDs, strips google/ prefix, and replaces Claude defaults', () => {
    expect(resolveGeminiModel('gemini-4-carbon')).toBe('gemini-4-carbon');
    expect(resolveGeminiModel('google/gemini-4-argon')).toBe('gemini-4-argon');
    expect(resolveGeminiModel('gemma-4-31b-it')).toBe('gemma-4-31b-it');
    expect(resolveGeminiModel('claude-opus-5-5')).toBe(DEFAULT_GEMINI_MODEL);
    expect(resolveGeminiModel('anthropic/claude-sonnet-5-5')).toBe(DEFAULT_GEMINI_MODEL);
    expect(resolveGeminiModel('claude-opus-5-5', 'google/gemini-3.5-flash-lite')).toBe(
      'gemini-3.5-flash-lite',
    );
  });

  it('maps Megaswarm Effort levels to Gemini ThinkingLevel', () => {
    expect(toGeminiThinkingLevel(undefined)).toBeUndefined();
    expect(toGeminiThinkingLevel('low')).toBe('low');
    expect(toGeminiThinkingLevel('medium')).toBe('medium');
    expect(toGeminiThinkingLevel('high')).toBe('high');
    expect(toGeminiThinkingLevel('xhigh')).toBe('high');
    expect(toGeminiThinkingLevel('max')).toBe('high');
  });

  it('converts Gemini usage (subtracting cached input and adding thought tokens to output)', () => {
    expect(
      geminiUsageOf({
        total_input_tokens: 1_000,
        total_cached_tokens: 750,
        total_output_tokens: 120,
        total_thought_tokens: 280,
      }),
    ).toEqual({
      input_tokens: 250,
      cache_read_input_tokens: 750,
      output_tokens: 400,
    });
    expect(geminiUsageOf({ total_input_tokens: 50, total_output_tokens: 10 })).toEqual({
      input_tokens: 50,
      output_tokens: 10,
    });
  });
});

describe('GeminiRunner execution', () => {
  it('rejects write tools without worktree isolation immediately', async () => {
    const { client } = makeMockClient([]);
    const runner = new GeminiRunner({ client });
    const writeTool: ToolDef = {
      name: 'write_file',
      description: 'write',
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      write: true,
      run: async () => 'ok',
    };
    const { req } = makeReq({ tools: [writeTool], isolated: false });
    await expect(runner.run(req)).rejects.toBeInstanceOf(MegaswarmError);
  });

  it('reports the model it sent: the runner override, else the resolved request model', async () => {
    const done: GeminiInteractionResponse = {
      status: 'completed',
      output_text: 'ok',
      usage: { total_input_tokens: 10, total_output_tokens: 1 },
    };
    const overridden = makeMockClient([done]);
    const res = await new GeminiRunner({ client: overridden.client, model: 'google/gemini-4-carbon' }).run(
      makeReq({ model: 'gemini-4-hydrogen' }).req,
    );
    expect(overridden.calls[0]!.model).toBe('gemini-4-carbon');
    expect(res).toMatchObject({ status: 'ok', model: 'gemini-4-carbon' });

    const defaulted = makeMockClient([done]);
    const fromClaude = await new GeminiRunner({ client: defaulted.client }).run(
      makeReq({ model: 'claude-opus-5-5' }).req,
    );
    expect(defaulted.calls[0]!.model).toBe(DEFAULT_GEMINI_MODEL);
    expect(fromClaude.model).toBe(DEFAULT_GEMINI_MODEL);

    const failing = makeMockClient([Object.assign(new Error('bad request'), { status: 400 })]);
    const failed = await new GeminiRunner({ client: failing.client, model: 'gemini-4-argon' }).run(
      makeReq().req,
    );
    expect(failed).toMatchObject({ status: 'null', model: 'gemini-4-argon' });
  });

  it('runs a multi-turn tool loop, preserves thought steps, records traces, and reports per-turn usage', async () => {
    const readTool: ToolDef = {
      name: 'lookup',
      description: 'Lookup a key',
      inputSchema: {
        type: 'object',
        properties: { key: { type: 'string' } },
        required: ['key'],
        additionalProperties: false,
      },
      write: false,
      async run(input) {
        if (input.key === 'boom') throw new Error('not found');
        return `value:${input.key}`;
      },
    };
    const { client, calls } = makeMockClient([
      {
        status: 'requires_action',
        steps: [
          { type: 'thought', signature: 'sig-1', summary: [{ type: 'text', text: 'checking' }] },
          { type: 'function_call', id: 'c1', name: 'lookup', arguments: { key: 'alpha' } },
          { type: 'function_call', id: 'c2', name: 'lookup', arguments: { key: 'boom' } },
        ],
        usage: {
          total_input_tokens: 400,
          total_cached_tokens: 100,
          total_output_tokens: 30,
          total_thought_tokens: 20,
        },
      },
      {
        status: 'completed',
        output_text: 'final answer',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'final answer' }] }],
        usage: { total_input_tokens: 600, total_cached_tokens: 400, total_output_tokens: 15 },
      },
    ]);

    const runner = new GeminiRunner({ client });
    const { req, usages, progress } = makeReq({ tools: [readTool], effort: 'high' });
    const res = await runner.run(req);

    expect(res.status).toBe('ok');
    expect(res.result).toBe('final answer');
    expect(res.turns).toBe(2);
    expect(usages).toEqual([
      { input_tokens: 300, cache_read_input_tokens: 100, output_tokens: 50 },
      { input_tokens: 200, cache_read_input_tokens: 400, output_tokens: 15 },
    ]);
    expect(res.usage).toEqual({ input_tokens: 500, cache_read_input_tokens: 500, output_tokens: 65 });
    expect(res.trace).toEqual({
      toolCalls: [
        { tool: 'lookup', inputSummary: '{"key":"alpha"}', ok: true },
        { tool: 'lookup', inputSummary: '{"key":"boom"}', ok: false },
      ],
      finalText: 'final answer',
    });
    expect(progress.some((p) => p.activity === 'tool' && p.tool === 'lookup')).toBe(true);

    // Second request includes thought step (with signature) and both function_result steps.
    const secondInput = calls[1]!.input as Interactions.Step[];
    expect(secondInput.some((s) => s.type === 'thought' && s.signature === 'sig-1')).toBe(true);
    const fnResults = secondInput.filter((s) => s.type === 'function_result');
    expect(fnResults).toEqual([
      { type: 'function_result', call_id: 'c1', name: 'lookup', result: 'value:alpha' },
      { type: 'function_result', call_id: 'c2', name: 'lookup', result: 'not found', is_error: true },
    ]);
    expect(calls[0]!.generation_config?.thinking_level).toBe('high');
    expect(calls[0]!.store).toBe(false);
  });

  it('supports two-stage structured output with retry and raised max_output_tokens on incomplete', async () => {
    const schema = {
      type: 'object',
      properties: { score: { type: 'integer', minimum: 1 } },
      required: ['score'],
    };
    const { client, calls } = makeMockClient([
      {
        status: 'completed',
        output_text: 'Analysis prose',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Analysis prose' }] }],
        usage: { total_input_tokens: 100, total_output_tokens: 40 },
      },
      {
        status: 'incomplete',
        output_text: '{"score":',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"score":' }] }],
        usage: { total_input_tokens: 150, total_output_tokens: 100 },
      },
      {
        status: 'completed',
        output_text: '{"score": 5}',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"score": 5}' }] }],
        usage: { total_input_tokens: 150, total_output_tokens: 10 },
      },
    ]);

    const runner = new GeminiRunner({ client, maxTokens: 1_000, structuredMode: 'two-stage' });
    const { req } = makeReq({ schema });
    const res = await runner.run(req);

    expect(res.status).toBe('ok');
    expect(res.result).toEqual({ score: 5 });
    expect(calls[1]!.response_format).toMatchObject({ type: 'text', mime_type: 'application/json' });
    expect(calls[1]!.generation_config?.max_output_tokens).toBe(1_000);
    expect(calls[2]!.generation_config?.max_output_tokens).toBe(2_000);
  });

  it('retries only formatting after a transient error, retaining signed steps and completed tool results', async () => {
    const lookup = vi.fn(async () => 'one match');
    const { req, logs, usages } = makeReq({
      schema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
      tools: [
        {
          name: 'lookup',
          description: 'Find a match',
          write: false,
          inputSchema: { type: 'object', properties: {} },
          run: lookup,
        },
      ],
    });
    const { client, calls } = makeMockClient([
      {
        status: 'requires_action',
        steps: [
          { type: 'thought', signature: 'signature-1', summary: [] },
          { type: 'function_call', name: 'lookup', id: 'lookup-1', arguments: {} },
        ],
      },
      { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'notes' }] }] },
      Object.assign(new Error('busy key-not-for-logs'), { status: 503 }),
      { status: 'completed', output_text: '{"count":"invalid"}' },
      { status: 'completed', output_text: '{"count":1}' },
    ]);
    const result = await new GeminiRunner({ client, apiKey: 'key-not-for-logs', retryDelayMs: 0 }).run(req);
    expect(result).toMatchObject({ status: 'ok', result: { count: 1 }, turns: 4 });
    expect(usages).toHaveLength(4);
    expect(lookup).toHaveBeenCalledOnce();
    expect(logs.join('\n')).toContain('busy [REDACTED]');
    expect(logs.join('\n')).not.toContain('key-not-for-logs');
    expect(calls).toHaveLength(5);
    for (const call of calls.slice(2)) {
      expect(call.generation_config?.tool_choice).toBe('none');
      expect(call.input).toEqual(calls[2]!.input);
      expect(call.input).toContainEqual(
        expect.objectContaining({ type: 'thought', signature: 'signature-1' }),
      );
      expect(call.input).toContainEqual(
        expect.objectContaining({ type: 'function_result', call_id: 'lookup-1' }),
      );
    }
  });

  it('retains the prompt and signed history when continuing an incomplete text response', async () => {
    const { client, calls } = makeMockClient([
      {
        status: 'incomplete',
        steps: [
          { type: 'thought', signature: 'signature-2', summary: [] },
          { type: 'model_output', content: [{ type: 'text', text: 'part one' }] },
        ],
      },
      { status: 'completed', output_text: ' and two' },
    ]);
    const result = await new GeminiRunner({ client }).run(makeReq().req);
    expect(result).toMatchObject({ status: 'ok', result: 'part one and two', turns: 2 });
    const next = calls[1]!.input as Interactions.Step[];
    expect(next.map((s) => s.type)).toEqual(['user_input', 'thought', 'model_output', 'user_input']);
    expect(next[1]).toMatchObject({ signature: 'signature-2' });
  });

  it('supports submit-tool structured mode (fast path and validation retry)', async () => {
    const schema = {
      type: 'object',
      properties: { verdict: { type: 'string', enum: ['pass', 'fail'] }, note: { type: 'string' } },
      required: ['verdict'],
    };
    const { client, calls } = makeMockClient([
      {
        status: 'requires_action',
        steps: [
          {
            type: 'function_call',
            id: 'sub1',
            name: SUBMIT_RESULT_TOOL_NAME,
            arguments: { verdict: 'maybe', note: null },
          },
        ],
        usage: { total_input_tokens: 80, total_output_tokens: 20 },
      },
      {
        status: 'requires_action',
        steps: [
          {
            type: 'function_call',
            id: 'sub2',
            name: SUBMIT_RESULT_TOOL_NAME,
            arguments: { verdict: 'pass', note: null },
          },
        ],
        usage: { total_input_tokens: 120, total_output_tokens: 15 },
      },
    ]);

    const runner = new GeminiRunner({ client, structuredMode: 'submit-tool' });
    const { req } = makeReq({ schema });
    const res = await runner.run(req);

    expect(res.status).toBe('ok');
    // Synthetic null on optional `note` is stripped.
    expect(res.result).toEqual({ verdict: 'pass' });
    expect(calls).toHaveLength(2);
    const secondInput = calls[1]!.input as Interactions.Step[];
    expect(secondInput.some((s) => s.type === 'function_result' && s.is_error === true)).toBe(true);
  });

  it('supports single-stage structured mode and falls back to stage 2 on validation error', async () => {
    const schema = {
      type: 'object',
      properties: { count: { type: 'integer', minimum: 10 } },
      required: ['count'],
    };
    const { client, calls } = makeMockClient([
      {
        status: 'completed',
        output_text: '{"count": 2}',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"count": 2}' }] }],
        usage: { total_input_tokens: 50, total_output_tokens: 10 },
      },
      {
        status: 'completed',
        output_text: '{"count": 12}',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"count": 12}' }] }],
        usage: { total_input_tokens: 70, total_output_tokens: 10 },
      },
    ]);

    const runner = new GeminiRunner({ client, structuredMode: 'single-stage' });
    const { req } = makeReq({ schema });
    const res = await runner.run(req);

    expect(res.status).toBe('ok');
    expect(res.result).toEqual({ count: 12 });
    expect(calls[0]!.response_format).toMatchObject({ type: 'text', mime_type: 'application/json' });
  });

  it.each([1, 3])('never retries a billed turn if onUsage fails (maxTurns=%i)', async (maxTurns) => {
    const { client, calls } = makeMockClient([
      { status: 'completed', output_text: 'done', usage: { total_input_tokens: 9, total_output_tokens: 4 } },
    ]);
    const { req } = makeReq({
      onUsage() {
        throw new Error('network');
      },
    });
    const result = await new GeminiRunner({ client, maxTurns, retryDelayMs: 0 }).run(req);
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({
      status: 'null',
      error: 'error: network',
      turns: 1,
      usage: { input_tokens: 9, output_tokens: 4 },
    });
  });

  it('reports cancellation if the last allowed tool aborts the run', async () => {
    const { client, calls } = makeMockClient([
      {
        status: 'requires_action',
        steps: [{ type: 'function_call', name: 'lookup', id: 'lookup-1', arguments: {} }],
      },
    ]);
    const { req, controller } = makeReq();
    req.tools = [
      {
        name: 'lookup',
        description: 'Find a match',
        write: false,
        inputSchema: { type: 'object', properties: {} },
        async run() {
          controller.abort();
          return 'done';
        },
      },
    ];
    const result = await new GeminiRunner({ client, maxTurns: 1 }).run(req);
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ status: 'skipped', error: 'aborted', turns: 1, result: null });
  });

  it('retries once on transient 429/5xx errors and fails cleanly on 400', async () => {
    const err429 = Object.assign(new Error('rate limited'), { status: 429 });
    const { client } = makeMockClient([
      err429,
      {
        status: 'completed',
        output_text: 'recovered',
        usage: { total_input_tokens: 10, total_output_tokens: 5 },
      },
    ]);
    const runner = new GeminiRunner({ client, retryDelayMs: 1 });
    const { req, logs } = makeReq();
    const res = await runner.run(req);
    expect(res.status).toBe('ok');
    expect(res.result).toBe('recovered');
    expect(logs.some((l) => l.includes('429') && l.includes('retrying once'))).toBe(true);

    const err400 = Object.assign(new Error('bad schema'), { status: 400 });
    const { client: client2, calls: calls2 } = makeMockClient([err400]);
    const runner2 = new GeminiRunner({ client: client2, retryDelayMs: 1 });
    const { req: req2 } = makeReq();
    const res2 = await runner2.run(req2);
    expect(res2.status).toBe('null');
    expect(res2.error).toContain('400 bad request');
    expect(calls2).toHaveLength(1);
  });

  it('delivers live follow-up messages before the next model turn and rejects undelivered on finish', async () => {
    let sendLive: ((msg: string) => Promise<void>) | undefined;
    const { client, calls } = makeMockClient([
      async () => {
        // Queue a follow-up while turn 1 is completing.
        void sendLive?.('Focus on edge cases.');
        return {
          status: 'completed',
          output_text: 'first pass',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'first pass' }] }],
          usage: { total_input_tokens: 20, total_output_tokens: 10 },
        };
      },
      {
        status: 'completed',
        output_text: 'refined pass',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'refined pass' }] }],
        usage: { total_input_tokens: 30, total_output_tokens: 10 },
      },
    ]);

    const runner = new GeminiRunner({ client });
    const { req } = makeReq({
      registerMessageHandler(handler) {
        sendLive = handler;
        return () => {
          sendLive = undefined;
        };
      },
    });
    const res = await runner.run(req);
    expect(res.status).toBe('ok');
    expect(res.result).toBe('refined pass');
    const secondInput = calls[1]!.input as Interactions.Step[];
    expect(
      secondInput.some(
        (s) =>
          s.type === 'user_input' &&
          s.content?.some((c) => c.type === 'text' && c.text === 'Focus on edge cases.'),
      ),
    ).toBe(true);
  });

  it('prompts isolated writers once when uncommitted changes remain', async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-gemini-git-'));
    dirs.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFile(path.join(repo, 'dirty.txt'), 'uncommitted\n');

    const writerTool: ToolDef = {
      name: 'write_file',
      description: 'write',
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      write: true,
      run: async () => 'ok',
    };
    const { client, calls } = makeMockClient([
      {
        status: 'completed',
        output_text: 'done editing',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'done editing' }] }],
        usage: { total_input_tokens: 10, total_output_tokens: 5 },
      },
      {
        status: 'completed',
        output_text: 'committed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'committed' }] }],
        usage: { total_input_tokens: 20, total_output_tokens: 5 },
      },
    ]);
    const runner = new GeminiRunner({ client });
    const { req } = makeReq({ cwd: repo, isolated: true, tools: [writerTool] });
    const res = await runner.run(req);

    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(2);
    const secondInput = calls[1]!.input as Interactions.Step[];
    expect(
      secondInput.some(
        (s) =>
          s.type === 'user_input' &&
          s.content?.some((c) => c.type === 'text' && c.text === COMMIT_REMINDER_MESSAGE),
      ),
    ).toBe(true);
  });

  it('redacts apiKey from errors and fails gracefully when credentials are missing', async () => {
    const secret = 'AIza-super-secret-test-key';
    const { client } = makeMockClient([new Error(`upstream rejected ${secret}`)]);
    const runner = new GeminiRunner({ client, apiKey: secret });
    const { req, logs } = makeReq();
    const res = await runner.run(req);
    expect(res.status).toBe('null');
    expect(res.error).not.toContain(secret);
    expect(res.error).toContain('[REDACTED]');
    expect(logs.join('\n')).not.toContain(secret);

    const noKeyRunner = new GeminiRunner({ apiKey: '' });
    const { req: req2 } = makeReq();
    const res2 = await noKeyRunner.run(req2);
    expect(res2.status).toBe('null');
    expect(res2.error).toContain('GEMINI_API_KEY');
  });

  it('returns status skipped when aborted', async () => {
    const { client } = makeMockClient([]);
    const runner = new GeminiRunner({ client });
    const { req, controller } = makeReq();
    controller.abort();
    const res = await runner.run(req);
    expect(res.status).toBe('skipped');
    expect(res.result).toBeNull();
  });
});
