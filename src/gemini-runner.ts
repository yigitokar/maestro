// GeminiRunner: runs one agent end to end over the official @google/genai Interactions API.
// Client-side step history preserves thought signatures and keeps repo code off server-side retention
// by default (`store: false`). Supports built-in and custom tools, all three structured output modes
// (`two-stage`, `submit-tool`, `single-stage`), live follow-up messages, per-turn usage with prompt cache
// accounting, worktree commit reminders, and runner-level transient retries.

import { ApiError, GoogleGenAI, type GoogleGenAIRequestOptions, type Interactions } from '@google/genai';
import { isClaudeModel } from './models.js';
import { toStructuredOutputSchema } from './output-schema.js';
import {
  Aborted,
  MAX_RETRY_MS,
  parseJson,
  requestFailed,
  runSdkAgent,
  type SdkContext,
  type SdkSession,
  type StructuredMode,
  sdkRequestLimit,
} from './sdk-loop.js';
import {
  type AgentRunner,
  type Effort,
  type JSONSchema,
  LIMITS,
  type RunRequest,
  type RunResult,
  type Usage,
} from './types.js';

/** Default Gemini model when `--runner gemini` is used without `--model` (or given Megaswarm's Claude default). */
export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

/** Structural client interface so callers and tests can inject a mock without subclassing GoogleGenAI. */
export interface GeminiInteractionsClient {
  interactions: {
    create(
      params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
      options?: GoogleGenAIRequestOptions,
    ): Promise<GeminiInteractionResponse>;
  };
}

export type GeminiInteractionResponse = {
  id?: string;
  status?: Interactions.Interaction['status'];
  steps?: Interactions.Step[];
  output_text?: string | null;
  usage?: Interactions.Usage;
  errors?: Interactions.Error[];
};

export interface GeminiRunnerOptions {
  /** Pre-built `@google/genai` `GoogleGenAI` client (or compatible mock). */
  client?: GeminiInteractionsClient;
  /** Gemini API key. Defaults to `GEMINI_API_KEY` or `GOOGLE_API_KEY`. */
  apiKey?: string;
  /** Overrides the workflow model for every agent handled by this runner. */
  model?: string;
  /** Optional API version override (defaults to the SDK's stable `v1`). */
  apiVersion?: string;
  maxTurns?: number;
  maxTokens?: number;
  /** The first wait before a failed request is sent again. Default 5 seconds; it doubles from there. */
  retryDelayMs?: number;
  /** How long a request that keeps failing for a passing reason is tried again. Default 3 minutes. */
  maxRetryMs?: number;
  structuredMode?: StructuredMode;
  /** Whether to store interactions server-side. Defaults to `false` so client-side history stays self-contained. */
  store?: boolean;
}

function finite(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Maps Megaswarm `Effort` to Gemini `ThinkingLevel` (`minimal | low | medium | high`). */
export function toGeminiThinkingLevel(effort: Effort | undefined): Interactions.ThinkingLevel | undefined {
  if (effort === undefined) return undefined;
  if (effort === 'low' || effort === 'medium' || effort === 'high') return effort;
  // `xhigh` and `max` map to Gemini's highest thinking tier.
  return 'high';
}

/**
 * Resolves the model ID to send to the Gemini API. Strips an optional `google/` prefix; when no
 * runner-level override was set and the request carries Megaswarm's default Claude ID, falls back to
 * `DEFAULT_GEMINI_MODEL`.
 */
export function resolveGeminiModel(requestModel: string, override?: string): string {
  const raw = (override ?? requestModel).trim();
  const stripped = raw.replace(/^google\//i, '');
  if (!override && (!stripped || isClaudeModel(stripped))) {
    return DEFAULT_GEMINI_MODEL;
  }
  return stripped || DEFAULT_GEMINI_MODEL;
}

/** Converts Gemini Interactions usage to Megaswarm's `Usage` contract (uncached input + cache_read + total output). */
export function geminiUsageOf(u: Interactions.Usage | undefined): Usage {
  const totalIn = finite(u?.total_input_tokens);
  const cached = finite(u?.total_cached_tokens);
  const usage: Usage = {
    input_tokens: Math.max(0, totalIn - cached),
    // Thought tokens are generated output tokens billed against max_output_tokens.
    output_tokens: finite(u?.total_output_tokens) + finite(u?.total_thought_tokens),
  };
  if (typeof u?.total_cached_tokens === 'number') {
    usage.cache_read_input_tokens = cached;
  }
  return usage;
}

/** Extracts concatenated text from a Gemini Interaction response (`output_text` or trailing `model_output` steps). */
function textOf(response: GeminiInteractionResponse): string {
  if (typeof response.output_text === 'string') return response.output_text;
  const steps = response.steps ?? [];
  const parts: string[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (step.type !== 'model_output') {
      if (parts.length > 0) break;
      continue;
    }
    const content = step.content ?? [];
    const stepText = content
      .filter(
        (c): c is Extract<typeof c, { type: 'text' }> => c.type === 'text' && typeof c.text === 'string',
      )
      .map((c) => c.text)
      .join('');
    if (stepText) parts.unshift(stepText);
  }
  return parts.join('');
}

function functionCallsOf(steps: Interactions.Step[] | undefined): Interactions.FunctionCallStep[] {
  return (steps ?? []).filter((s): s is Interactions.FunctionCallStep => s.type === 'function_call');
}

function errorStatus(e: unknown): number | undefined {
  if (e instanceof ApiError) return e.status;
  if (e && typeof e === 'object') {
    const status =
      (e as { status?: unknown; statusCode?: unknown }).status ?? (e as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function isAbortError(e: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || e instanceof Aborted) return true;
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'APIUserAbortError')) return true;
  return false;
}

/** 429, 5xx, and transient connection/network failures: retried by the runner. */
function isTransient(e: unknown): boolean {
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'APIUserAbortError')) return false;
  const status = errorStatus(e);
  if (status !== undefined) return status === 429 || status >= 500;
  if (e instanceof Error) {
    if (e.name === 'APIConnectionError' || e.name === 'ConnectionError' || e.name === 'FetchError') {
      return true;
    }
    if (/\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network)\b/i.test(e.message)) return true;
  }
  return false;
}

function errorText(e: unknown): string {
  const status = errorStatus(e);
  const msg = e instanceof Error ? e.message : String(e);
  if (status === 400) return `400 bad request: ${msg}`;
  if (status !== undefined) return `API error ${status}: ${msg}`;
  return `error: ${msg}`;
}

function userStep(text: string): Interactions.UserInputStep {
  return { type: 'user_input', content: [{ type: 'text', text }] };
}

/** The opening turn: each PDF as its own document block, in the order given, then the prompt. */
function firstUserStep(prompt: string, pdfs: readonly string[] | undefined): Interactions.UserInputStep {
  const documents: Interactions.DocumentContent[] = (pdfs ?? []).map((data) => ({
    type: 'document',
    mime_type: 'application/pdf',
    data,
  }));
  return { type: 'user_input', content: [...documents, { type: 'text', text: prompt }] };
}

function responseFormatFor(schema: JSONSchema): Interactions.TextResponseFormat {
  return {
    type: 'text',
    mime_type: 'application/json',
    schema: toStructuredOutputSchema(schema),
  };
}

export class GeminiRunner implements AgentRunner {
  #client: GeminiInteractionsClient | undefined;
  readonly #explicitApiKey: string | undefined;
  readonly #hasExplicitApiKey: boolean;
  readonly #apiVersion: string | undefined;
  readonly #modelOverride: string | undefined;
  readonly maxTurns: number;
  readonly maxTokens: number;
  readonly maxRequestTokens: number;
  readonly retryDelayMs: number;
  readonly maxRetryMs: number;
  readonly structuredMode: StructuredMode;
  readonly store: boolean;

  constructor(opts: GeminiRunnerOptions = {}) {
    this.#client = opts.client;
    this.#hasExplicitApiKey = opts.apiKey !== undefined;
    this.#explicitApiKey = opts.apiKey?.trim();
    this.#apiVersion = opts.apiVersion;
    this.#modelOverride = opts.model?.trim() || undefined;
    this.maxTurns = opts.maxTurns ?? LIMITS.maxTurns;
    this.maxTokens = opts.maxTokens ?? LIMITS.maxTokensPerTurn;
    this.maxRequestTokens = sdkRequestLimit(this.maxTokens);
    this.retryDelayMs = opts.retryDelayMs ?? 5_000;
    this.maxRetryMs = opts.maxRetryMs ?? MAX_RETRY_MS;
    this.structuredMode = opts.structuredMode ?? 'two-stage';
    this.store = opts.store ?? false;
  }

  private resolvedApiKey(): string {
    if (this.#hasExplicitApiKey) return this.#explicitApiKey ?? '';
    return (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? '').trim();
  }

  /** Lazily instantiated so MCP servers and dry runs can start without credentials. */
  get client(): GeminiInteractionsClient {
    if (this.#client) return this.#client;
    const apiKey = this.resolvedApiKey();
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY (or GOOGLE_API_KEY) is missing or blank. Set it or pass apiKey to GeminiRunner; use --dry-run for offline runs.',
      );
    }
    this.#client = new GoogleGenAI({
      apiKey,
      ...(this.#apiVersion ? { apiVersion: this.#apiVersion } : {}),
    });
    return this.#client;
  }

  async run(req: RunRequest): Promise<RunResult> {
    const key = this.resolvedApiKey();
    const redact = (text: string) => (key ? text.replaceAll(key, '[REDACTED]') : text);
    const resolved = {
      ...req,
      model: resolveGeminiModel(req.model, this.#modelOverride),
      log: (text: string) => req.log(redact(text)),
    };
    const result = await runSdkAgent(resolved, this, {
      supportsPdf: true,
      gitTimeout: 10_000,
      isAbortError,
      isTransient,
      errorText,
      open: (ctx) => this.#session(resolved, ctx),
    });
    if (result.error !== undefined) result.error = redact(result.error);
    return result;
  }

  #session(req: RunRequest, ctx: SdkContext): SdkSession {
    const client = this.client;
    const thinkingLevel = toGeminiThinkingLevel(req.effort);
    const tools: Interactions.Tool[] = ctx.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));
    const toolMap = new Map(ctx.tools.map((t) => [t.name, t]));
    const history: Interactions.Step[] = [firstUserStep(req.prompt, req.pdfs)];
    const base = {
      model: req.model,
      system_instruction: ctx.system,
      ...(tools.length ? { tools } : {}),
      store: this.store,
    };
    const config = thinkingLevel ? { thinking_level: thinkingLevel } : {};
    const toTurn = (response: GeminiInteractionResponse) => {
      const status = response.status;
      const failed = status === 'failed' || status === 'cancelled' || status === 'budget_exceeded';
      const details = response.errors
        ?.map((err) => [err.code, err.message].filter(Boolean).join(': '))
        .filter(Boolean)
        .join('; ');
      return {
        text: textOf(response),
        stop: `status: ${status ?? 'unknown'}`,
        truncated: status === 'incomplete',
        failure: failed
          ? {
              error: `interaction ${status}`,
              message: `interaction ${status}${details ? `: ${details}` : ''}`,
            }
          : undefined,
      };
    };
    return {
      append: (text) => history.push(userStep(text)),
      respond: async (_turns, maxTokens) => {
        const response = await client.interactions
          .create(
            {
              ...base,
              input: [...history],
              generation_config: { ...config, max_output_tokens: maxTokens },
              ...(ctx.mode === 'single-stage' && req.schema
                ? { response_format: responseFormatFor(req.schema) }
                : {}),
            },
            { signal: req.signal },
          )
          .catch(requestFailed);
        const turn = toTurn(response);
        const calls = functionCallsOf(response.steps);
        ctx.record(turn.text, geminiUsageOf(response.usage), calls.length > 0);
        if (turn.failure) return turn;
        // Keep signed steps verbatim, including the prefix of a reply that needs continuation.
        history.push(...(response.steps ?? []));
        for (const call of calls) {
          if (req.signal.aborted) throw new Aborted();
          const result = { type: 'function_result' as const, call_id: call.id, name: call.name };
          const tool = toolMap.get(call.name);
          if (!tool) {
            ctx.unknownTool(call.name, call.arguments);
            history.push({ ...result, result: `unknown tool: ${call.name}`, is_error: true });
            continue;
          }
          try {
            history.push({ ...result, result: await tool.run(call.arguments) });
          } catch (err) {
            if (isAbortError(err, req.signal)) throw err;
            history.push({
              ...result,
              result: err instanceof Error ? err.message : String(err),
              is_error: true,
            });
          }
        }
        return { ...turn, tools: calls.length > 0 };
      },
      format: async (maxTokens, instructions) => {
        const response = await client.interactions
          .create(
            {
              ...base,
              input: [...history, ...instructions.map(userStep)],
              generation_config: {
                ...config,
                max_output_tokens: maxTokens,
                ...(tools.length ? { tool_choice: 'none' } : {}),
              },
              response_format: responseFormatFor(req.schema!),
            },
            { signal: req.signal },
          )
          .catch(requestFailed);
        const turn = toTurn(response);
        return { ...turn, usage: geminiUsageOf(response.usage), parsed: parseJson(turn.text) };
      },
    };
  }
}
