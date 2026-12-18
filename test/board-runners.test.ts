import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIRunner } from '../src/openai-runner.js';
import { RunContext } from '../src/run-context.js';
import { AnthropicRunner, type StructuredMode, SUBMIT_RESULT_TOOL_NAME } from '../src/runner.js';
import type { RunRequest } from '../src/types.js';

afterEach(() => vi.unstubAllGlobals());

const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] };
const answer = { value: 'finished' };
type Reply = string | { name: string; input?: object };

describe.each(['Anthropic', 'OpenAI'])('%s board notices', (provider) => {
  // Post while a provider request is in flight. Drive the real SDK and tool loop up to the
  // HTTP boundary, including the separate channel that can interrupt a turn for a human.
  async function exercise(replies: Reply[], publishAt: number, structuredMode?: StructuredMode) {
    const context = new RunContext('race');
    const signal = new AbortController().signal;
    const writer = context.register({ id: 0, key: 'writer', board: 'team' }, signal);
    const reader = context.register({ id: 1, key: 'reader', board: 'team' }, signal);
    const req: RunRequest = {
      cwd: process.cwd(),
      signal: reader.signal,
      prompt: 'Check',
      system: 'Check',
      isolated: false,
      model: provider === 'Anthropic' ? 'claude-test' : 'gpt-test',
      schema: structuredMode ? schema : undefined,
      tools: reader.board!.tools,
      board: 'team',
      boardNotices: reader.board!.notices,
      registerMessageHandler: (handler) => reader.control.register(handler),
      log: vi.fn(),
      onUsage: vi.fn(),
    };
    const bodies: string[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      const idx = bodies.push(String(init?.body)) - 1;
      if (idx === publishAt) {
        await writer.board!.tools.find((t) => t.name === 'board_post')!.run({ text: 'peer-payload' }, req);
      }
      const reply = replies[idx];
      if (reply === undefined) throw new Error('Unexpected turn');
      const usage = { input_tokens: 1, output_tokens: 1 };
      if (provider === 'Anthropic') {
        return Response.json({
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: req.model,
          usage,
          stop_reason: typeof reply === 'string' ? 'end_turn' : 'tool_use',
          content: [
            typeof reply === 'string'
              ? { type: 'text', text: reply }
              : { type: 'tool_use', id: `call${idx}`, name: reply.name, input: reply.input ?? {} },
          ],
        });
      }
      return Response.json({
        status: 'completed',
        usage,
        output: [
          typeof reply === 'string'
            ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }
            : {
                type: 'function_call',
                call_id: `call${idx}`,
                name: reply.name,
                arguments: JSON.stringify(reply.input ?? {}),
              },
        ],
      });
    };
    vi.stubGlobal('fetch', fetch);
    const options = { structuredMode, maxTurns: 40 };
    const runner =
      provider === 'Anthropic'
        ? new AnthropicRunner({ ...options, client: new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 }) })
        : new OpenAIRunner({ ...options, apiKey: 'test', maxRetries: 0 });
    try {
      const result = await runner.run(req);
      expect(result).toMatchObject({
        status: 'ok',
        turns: replies.length,
        result: structuredMode ? answer : 'done',
      });
      expect(bodies).toHaveLength(replies.length);
      expect(bodies.join('')).not.toContain('New peer findings');
      return bodies;
    } finally {
      await context.unregister(0);
      await context.unregister(1);
    }
  }

  it('preserves a valid submission on the last allowed turn', async () => {
    await exercise(
      [...Array(39).fill({ name: 'board_read' }), { name: SUBMIT_RESULT_TOOL_NAME, input: answer }],
      39,
      'submit-tool',
    );
  });

  it('never reopens a final answer', async () => {
    await exercise(['done'], 0);
  });

  it('drops a stale hint when a tool read already returned the post', async () => {
    const requests = await exercise([{ name: 'board_read' }, 'done'], 0);
    expect(requests[1]).toContain('peer-payload');
  });

  it('keeps format-only retries free of notices', async () => {
    await exercise(['ready to format', '{}', JSON.stringify(answer)], 1, 'two-stage');
  });
});
