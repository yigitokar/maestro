// AnthropicRunner (spec 3.2): runs one agent end to end over @anthropic-ai/sdk. Stage 1 is the SDK
// tool runner (client.beta.messages.toolRunner); stage 2, only when a schema is given, appends
// "return your findings in the schema" to the same transcript and calls client.beta.messages.parse
// with output_config.format. Agent-level failures become null (null/throw table); only the
// write-tool-without-isolation configuration error throws.

import Anthropic from '@anthropic-ai/sdk';
import { betaJSONSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/beta/json-schema';
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { CLAUDE_SIGN_IN } from './claude-auth.js';
import { resolveClaudeModel } from './models.js';
import { toStructuredOutputSchema } from './output-schema.js';
import {
  Aborted,
  MAX_RETRY_MS,
  parseJson,
  requestFailed,
  retryAfterMs,
  runSdkAgent,
  type SdkContext,
  type SdkSession,
  type StructuredMode,
  sdkRequestLimit,
} from './sdk-loop.js';
import { type AgentRunner, type JSONSchema, LIMITS, type RunRequest, type RunResult } from './types.js';

export {
  stripSyntheticNulls,
  toStrictToolInputSchema,
  toStructuredOutputSchema,
  validateValue,
} from './output-schema.js';
export {
  Aborted,
  COMMIT_REMINDER_MESSAGE,
  CONTINUE_MESSAGE,
  hasUncommittedChanges,
  LiveMessages,
  RunState,
  SCHEMA_MESSAGE,
  type StructuredMode,
  SUBMIT_REMINDER_MESSAGE,
  SUBMIT_RESULT_TOOL_NAME,
  SUBMIT_SYSTEM_INSTRUCTION,
  sleep,
} from './sdk-loop.js';

export {
  RETURN_CONTRACT,
  systemPrompt,
  WRITER_COMMIT_INSTRUCTION,
  WRITER_INSTRUCTION,
} from './system-prompt.js';

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type BetaTool = Anthropic.Beta.Messages.BetaTool;
type BetaTextBlockParam = Anthropic.Beta.Messages.BetaTextBlockParam;

/** Prompt-cache breakpoint (5-minute TTL; agents of one run reuse each other's prefix well within it). */
const EPHEMERAL = { type: 'ephemeral' } as const;

/**
 * The system prompt as one text block carrying an explicit cache breakpoint. Tools render before system,
 * so the breakpoint caches tools + system: the stable prefix shared by every agent with the same tool
 * list and CLAUDE.md. Volatile content (the prompt with its args, the transcript) comes after it.
 */
export function cachedSystem(system: string): BetaTextBlockParam[] {
  return [{ type: 'text', text: system, cache_control: EPHEMERAL }];
}

export interface AnthropicRunnerOptions {
  client?: Anthropic;
  maxTurns?: number;
  maxTokens?: number;
  /** The first wait before a failed request is sent again. Default 5 seconds; it doubles from there. */
  retryDelayMs?: number;
  /** How long a request that keeps failing for a passing reason is tried again. Default 3 minutes. */
  maxRetryMs?: number;
  structuredMode?: StructuredMode;
}

function textOf(message: { content: Array<{ type: string }> } | undefined): string {
  if (!message) return '';
  return message.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

// Wrap iterator failures only. An exception in the loop body belongs to Megaswarm or the caller.
async function* sdkMessages(runner: AsyncIterable<BetaMessage>) {
  try {
    yield* runner;
  } catch (e) {
    requestFailed(e);
  }
}

function isAbortError(e: unknown, signal: AbortSignal): boolean {
  return signal.aborted || e instanceof Anthropic.APIUserAbortError || e instanceof Aborted;
}

/** The SDK does not export the class of the errors from getting or renewing a token, only their name. */
function isSignInError(e: unknown): e is Error & { statusCode: number | null } {
  return e instanceof Anthropic.AnthropicError && e.name === 'WorkloadIdentityError';
}

/** 429, 5xx (incl. 529) and connection errors: retried by the SDK, then with longer waits by the runner. */
function isTransient(e: unknown): boolean {
  if (e instanceof Anthropic.APIUserAbortError) return false;
  if (e instanceof Anthropic.APIConnectionError) return true;
  if (e instanceof Anthropic.APIError) {
    const status = e.status as number | undefined;
    return status === 429 || (typeof status === 'number' && status >= 500);
  }
  // Renewing a sign-in fails with an error of its own. Without a status, only the text tells a lost
  // connection from a missing file.
  if (isSignInError(e)) {
    if (e.statusCode === null) return /failed to reach token endpoint/i.test(e.message);
    return e.statusCode === 429 || e.statusCode >= 500;
  }
  return false;
}

function errorText(e: unknown): string {
  if (e instanceof Anthropic.BadRequestError) return `400 bad request: ${e.message}`;
  if (e instanceof Anthropic.APIError && e.status !== undefined) return `API error ${e.status}: ${e.message}`;
  const text = `error: ${e instanceof Error ? e.message : String(e)}`;
  if (text.startsWith('error: Could not resolve authentication method'))
    return `error: Could not resolve authentication method: no Claude credentials. ${CLAUDE_SIGN_IN}.`;
  // Not for a failed token exchange of workload identity federation, which has no one to sign in.
  const signIn = isSignInError(e) && /^(User OAuth|Access token|Credentials file)/.test(e.message);
  if (signIn && !isTransient(e)) return `${text}. ${CLAUDE_SIGN_IN}.`;
  return text;
}

const isToolUse = (b: { type: string }) => b.type === 'tool_use' || b.type === 'server_tool_use';

/**
 * A transcript cut off by max_tokens may end in an incomplete tool_use, or in a reply without any content:
 * the API accepts neither, so both are dropped before continuing. The reply ends before its first tool call,
 * not only without the calls: a thinking block that followed one is tied to it, and alone it is a 400.
 */
function withoutDanglingToolUse(messages: MessageParam[]): MessageParam[] {
  const last = messages[messages.length - 1];
  if (last?.role !== 'assistant' || typeof last.content === 'string') return messages;
  const call = last.content.findIndex(isToolUse);
  if (call < 0 && last.content.length > 0) return messages;
  const content = last.content.slice(0, Math.max(call, 0));
  const head = messages.slice(0, -1);
  return content.length > 0 ? [...head, { ...last, content }] : head;
}

function buildOutputFormat(schema: JSONSchema) {
  const base = betaJSONSchemaOutputFormat(toStructuredOutputSchema(schema) as { type: 'object' }, {
    transform: false,
  });
  // Invalid JSON must not throw (the SDK's parse would lose the response): treat it as null.
  return {
    ...base,
    parse: parseJson,
  };
}

export class AnthropicRunner implements AgentRunner {
  #client: Anthropic | undefined;
  readonly #ownClient: boolean;
  readonly maxTurns: number;
  readonly maxTokens: number;
  /** Largest max_tokens of any single request: the raised stage-2 retry (spec 3.5 max_tokens_per_turn). */
  readonly maxRequestTokens: number;
  readonly retryDelayMs: number;
  readonly maxRetryMs: number;
  readonly structuredMode: StructuredMode;

  constructor(opts: AnthropicRunnerOptions = {}) {
    this.#client = opts.client;
    this.#ownClient = opts.client === undefined;
    this.maxTurns = opts.maxTurns ?? LIMITS.maxTurns;
    this.maxTokens = opts.maxTokens ?? LIMITS.maxTokensPerTurn;
    this.maxRequestTokens = sdkRequestLimit(this.maxTokens);
    this.retryDelayMs = opts.retryDelayMs ?? 5_000;
    this.maxRetryMs = opts.maxRetryMs ?? MAX_RETRY_MS;
    this.structuredMode = opts.structuredMode ?? 'two-stage';
  }

  /** Default client built lazily: SDK default maxRetries (2) is the spec's "SDK retry". */
  get client(): Anthropic {
    this.#client ??= new Anthropic();
    return this.#client;
  }

  async run(request: RunRequest): Promise<RunResult> {
    const req = { ...request, model: resolveClaudeModel(request.model) };
    return runSdkAgent(req, this, {
      supportsPdf: false,
      isAbortError,
      isTransient,
      retryAfter: (e) => (e instanceof Anthropic.APIError ? retryAfterMs(e.headers) : undefined),
      errorText: (e) => {
        // The SDK looks for a sign-in once per client. When there was none, the next agent gets a new
        // client, so an MCP server does not have to be restarted after signing in.
        if (this.#ownClient && !(e instanceof Anthropic.APIError)) this.#client = undefined;
        return errorText(e);
      },
      open: (ctx) => this.#session(req, ctx),
    });
  }

  #session(req: RunRequest, ctx: SdkContext): SdkSession {
    const client = this.client;
    const format = req.schema ? buildOutputFormat(req.schema) : undefined;
    const apiTools: BetaTool[] = ctx.tools.map((t) => ({
      type: 'custom',
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as BetaTool['input_schema'],
      strict: true,
    }));
    const runnable: BetaRunnableTool<any>[] = ctx.tools.map((tool, i) => ({
      ...apiTools[i]!,
      run: tool.run,
      parse: (input: unknown) => input,
    }));
    const outputConfig =
      ctx.mode === 'single-stage' && format
        ? { output_config: { format, ...(req.effort ? { effort: req.effort } : {}) } }
        : req.effort
          ? { output_config: { effort: req.effort } }
          : {};
    const user = (content: string): MessageParam => ({ role: 'user', content });
    let messages: MessageParam[] = [user(req.prompt)];
    // By the SDK's estimate a request above 21,333 tokens can take more than ten minutes. It then refuses to
    // send it without streaming, unless the request has a timeout of its own.
    const options = (maxTokens: number) => {
      const timeout = Math.ceil((3_600_000 * maxTokens) / 128_000);
      return timeout > 600_000 ? { signal: req.signal, timeout } : { signal: req.signal };
    };
    const failureOf = (message: BetaMessage) => {
      const d = message.stop_details;
      switch (message.stop_reason) {
        case 'refusal':
          return {
            error: 'refusal',
            message: `refusal (category: ${d?.category ?? 'none'})${d?.explanation ? `: ${d.explanation}` : ''}`,
          };
        case 'model_context_window_exceeded': {
          const error = 'context window full: the reply was cut off and cannot be continued';
          return { error, message: error };
        }
        default:
          return undefined;
      }
    };
    const toTurn = (message: BetaMessage) => ({
      text: textOf(message),
      stop: `stop: ${message.stop_reason}`,
      truncated: message.stop_reason === 'max_tokens',
      cutTool: message.stop_reason === 'max_tokens' && message.content.some(isToolUse),
      tools: message.stop_reason === 'tool_use',
      // Models after Claude 5.5 end like this; the SDK's types do not have it yet.
      discarded: (message.stop_reason as string | null) === 'schema_enforcement_failed',
      failure: failureOf(message),
    });

    return {
      append: (text) => messages.push(user(text)),
      respond: async (turns, maxTokens) => {
        const runner = client.beta.messages.toolRunner(
          {
            model: req.model,
            max_tokens: maxTokens,
            system: cachedSystem(ctx.system),
            messages,
            tools: runnable,
            // Automatic breakpoint follows the transcript, in addition to the shared system prefix.
            cache_control: EPHEMERAL,
            max_iterations: turns,
            thread: false,
            ...outputConfig,
          },
          options(maxTokens),
        );
        let last: BetaMessage | undefined;
        try {
          for await (const message of sdkMessages(runner)) {
            last = message;
            const tools = message.stop_reason === 'tool_use';
            ctx.record(textOf(message), message.usage, tools);
            if (tools && (req.registerMessageHandler || req.boardNotices || ctx.mode === 'submit-tool')) {
              // The SDK memoizes this result. If steering or submission stops iteration at this
              // yield, the SDK has not yet added either the reply or its tool results to params.
              const result = await runner.generateToolResponse();
              if (ctx.pauseAfterTools()) {
                messages = [
                  ...runner.params.messages,
                  { role: 'assistant', content: message.content },
                  ...(result ? [result] : []),
                ];
                return toTurn(message);
              }
            }
          }
        } catch (e) {
          messages = [...runner.params.messages];
          throw e;
        }
        if (!last) throw new Error('tool loop produced no message');
        messages = [...runner.params.messages];
        const turn = toTurn(last);
        if (turn.truncated) messages = withoutDanglingToolUse(messages);
        if (turn.discarded && messages.at(-1)?.role === 'assistant') messages.pop();
        return turn;
      },
      format: async (maxTokens, instructions) => {
        const response = await client.beta.messages
          .parse(
            {
              model: req.model,
              max_tokens: maxTokens,
              // Only the shared system breakpoint. Changing tool choice and format misses the
              // transcript cache, so an automatic write would pay the premium for a one-off request.
              system: cachedSystem(ctx.system),
              messages: [...messages, ...instructions.map(user)],
              // History with tool_use blocks needs definitions even when calls are disabled.
              ...(apiTools.length ? { tools: apiTools, tool_choice: { type: 'none' as const } } : {}),
              output_config: { format: format!, ...(req.effort ? { effort: req.effort } : {}) },
            },
            options(maxTokens),
          )
          .catch(requestFailed);
        return { ...toTurn(response), usage: response.usage, parsed: response.parsed_output };
      },
    };
  }
}
