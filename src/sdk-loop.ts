// One policy for the Anthropic and Gemini SDK conversations. Each provider owns its wire history.
// A turn is charged before its tools can run. Formatting never enters the tool loop again.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { childGitEnv } from './git-env.js';
import { stripSyntheticNulls, toStrictToolInputSchema, validateValue } from './output-schema.js';
import { checkPdfInputs } from './pdf-input.js';
import {
  type EntryStatus,
  type JSONSchema,
  LIMITS,
  MegaswarmError,
  type RunRequest,
  type RunResult,
  type ToolDef,
  type TraceToolCall,
  type Usage,
} from './types.js';
import { addUsage } from './usage.js';

const execFileAsync = promisify(execFile);

export const CONTINUE_MESSAGE =
  'Continue: your previous reply was cut off by the output limit. Continue exactly where you ' +
  'stopped, without repeating what you already wrote.';
export const SCHEMA_MESSAGE = 'Return your findings in the required schema.';

/** Sent once when an isolated writer ends its turn with uncommitted changes in the worktree. */
export const COMMIT_REMINDER_MESSAGE =
  'Uncommitted changes remain in the working tree (`git status --porcelain` is non-empty). ' +
  'Commit your finished work with `git_commit` (or revert temporary edits) before ending your turn; ' +
  'uncommitted changes are not handed off.';

/** Synthetic strict tool used by `structuredMode: 'submit-tool'` so the transcript cache stays intact. */
export const SUBMIT_RESULT_TOOL_NAME = '__megaswarm_submit_result';

export const SUBMIT_SYSTEM_INSTRUCTION = `When you have your final answer, call \`${SUBMIT_RESULT_TOOL_NAME}\` with an input matching its schema.`;
export const SUBMIT_REMINDER_MESSAGE = `Call \`${SUBMIT_RESULT_TOOL_NAME}\` now with your final structured findings.`;

/**
 * How an SDK runner obtains a schema-validated result:
 * - `'two-stage'` (default): a tool loop followed by a tool-free formatting request.
 * - `'submit-tool'`: adds a strict `__megaswarm_submit_result` tool in Stage 1 so every turn shares the same
 *   tools and system instructions, preserving the prompt cache.
 * - `'single-stage'`: requests structured output directly on Stage 1 turns, falling back to one Stage 2
 *   retry only if client-side validation fails.
 */
export type StructuredMode = 'two-stage' | 'submit-tool' | 'single-stage';

/** Thrown internally to unwind when the run's signal fires. */
export class Aborted extends Error {}

/** Trace limits: input summary per tool call, final text per agent. */
const TRACE_INPUT_CHARS = 200;
const TRACE_TEXT_CHARS = 2_000;

type TurnUsage = Partial<Record<keyof Usage, number | null>> | null | undefined;

/** Per-run bookkeeping: summed usage, turn count, onUsage per turn (spec 3.2 invariant), trace. */
export class RunState {
  usage: Usage = { input_tokens: 0, output_tokens: 0 };
  turns = 0;
  readonly toolCalls: TraceToolCall[] = [];
  /** Last non-empty assistant text of stage 1 (the final text once the loop ends). */
  finalText = '';
  constructor(private readonly req: RunRequest) {}

  turn(u: TurnUsage): void {
    const usage: Usage = { input_tokens: 0, output_tokens: 0 };
    addUsage(usage, u);
    this.turns++;
    addUsage(this.usage, usage);
    this.req.onUsage(usage); // immediately, per turn
    this.req.onProgress?.({ activity: 'model', summary: 'Model response received', turns: this.turns });
    if (this.req.signal.aborted) throw new Aborted();
  }

  done(result: unknown, status: EntryStatus, extra: { raw?: string; error?: string } = {}): RunResult {
    const out: RunResult = {
      result,
      status,
      usage: { ...this.usage },
      turns: this.turns,
      trace: { toolCalls: this.toolCalls.slice(), finalText: this.finalText.slice(0, TRACE_TEXT_CHARS) },
      // Every request of this run carries req.model unchanged, so it is the model that ran.
      model: this.req.model,
    };
    if (extra.raw !== undefined) out.raw = extra.raw;
    if (extra.error !== undefined) out.error = extra.error;
    return out;
  }

  /** Records a tool call before it runs (call order); `ok` turns true once it returns. */
  toolCall(tool: string, input: unknown): TraceToolCall {
    let summary: string;
    try {
      summary = JSON.stringify(input) ?? String(input);
    } catch {
      summary = String(input);
    }
    const call = { tool, inputSummary: summary.slice(0, TRACE_INPUT_CHARS), ok: false };
    this.toolCalls.push(call);
    return call;
  }

  fail(error: string): RunResult {
    this.req.log(error);
    return this.done(null, 'null', { error });
  }
}

/** Follow-ups wait for a model boundary; finishing a run must settle every delivery promise. */
export class LiveMessages {
  private readonly pending: Array<{ text: string; resolve(): void; reject(error: Error): void }> = [];
  private closed = false;
  private readonly unregister: (() => void) | undefined;

  constructor(private readonly req: RunRequest) {
    this.unregister = req.registerMessageHandler?.((text) => {
      if (this.closed || req.signal.aborted)
        return Promise.reject(new Error('Agent is no longer accepting messages'));
      const delivery = new Promise<void>((resolve, reject) => this.pending.push({ text, resolve, reject }));
      // The host normally handles rejection immediately, but an external caller may attach later.
      delivery.catch(() => {});
      return delivery;
    });
  }

  get enabled(): boolean {
    return this.req.registerMessageHandler !== undefined;
  }

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  appendTo(
    messages: { push(message: { role: 'user'; content: string }): unknown },
    apply?: () => void,
  ): boolean {
    return this.deliver((text) => messages.push({ role: 'user', content: text }), apply);
  }

  deliver(append: (text: string) => void, apply?: () => void): boolean {
    if (!this.hasPending) return false;
    if (this.req.signal.aborted) throw new Aborted();
    const batch = this.pending.splice(0);
    try {
      for (const item of batch) append(item.text);
      apply?.();
    } catch (error) {
      for (const item of batch) item.reject(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    for (const item of batch) item.resolve();
    this.req.onProgress?.({
      activity: 'message',
      summary: 'Follow-up instruction added to the model context',
    });
    return true;
  }

  close(): void {
    this.closed = true;
    this.unregister?.();
    for (const item of this.pending.splice(0)) {
      item.reject(new Error('Agent finished before the follow-up could be delivered'));
    }
  }
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Aborted());
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Aborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function hasUncommittedChanges(
  cwd: string,
  signal: AbortSignal,
  timeout?: number,
): Promise<boolean> {
  if (signal.aborted) throw new Aborted();
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd,
      env: childGitEnv(),
      timeout,
      signal,
      encoding: 'utf8',
    });
    return stdout.trim().length > 0;
  } catch (e) {
    if (signal.aborted || (e as { name?: unknown })?.name === 'AbortError') throw new Aborted();
    // Non-git directories (e.g. unit tests without git init) have no git commit hand-off.
    return false;
  }
}

// A truncated schema reply can be retried with a raised cap. Reserve for that largest request.
export function sdkRequestLimit(maxTokens: number): number {
  return Math.max(maxTokens, Math.min(2 * maxTokens, LIMITS.maxTokensPerTurnRaised));
}

interface SdkLimits {
  maxTurns: number;
  maxTokens: number;
  maxRequestTokens: number;
  retryDelayMs: number;
  structuredMode: StructuredMode;
}

interface SdkTurn {
  text: string;
  stop: string;
  truncated?: boolean;
  tools?: boolean;
  failure?: { error: string; message: string };
}

export interface SdkSession {
  append(text: string): void;
  /** Run native SDK turns until completion, a tool boundary, or the remaining cap. */
  respond(remaining: number): Promise<SdkTurn>;
  /** Only read the stage-one transcript. Nothing generated here is appended to it. */
  format(
    maxTokens: number,
    instructions: readonly string[],
  ): Promise<
    SdkTurn & {
      usage: TurnUsage;
      parsed: unknown;
    }
  >;
}

export interface SdkContext {
  mode: StructuredMode;
  system: string;
  tools: (Pick<ToolDef, 'name' | 'inputSchema' | 'description'> & { run(input: unknown): Promise<string> })[];
  record(text: string, usage: TurnUsage, tools: boolean): void;
  // Anthropic can advance more than one turn inside the SDK. Stop at this tool boundary to
  // deliver steering or accept a submission before sending another request.
  pauseAfterTools(): boolean;
  unknownTool(name: string, input: unknown): void;
}

interface Provider {
  supportsPdf: boolean;
  gitTimeout?: number;
  isAbortError(e: unknown, signal: AbortSignal): boolean;
  isTransient(e: unknown): boolean;
  errorText(e: unknown): string;
  open(context: SdkContext): SdkSession;
}

// Only SDK request failures can be retried. A tool, usage observer or live-message handler
// can throw an equally transient-looking error after a billable turn has already completed.
class RequestFailure extends Error {}

export function requestFailed(cause: unknown): never {
  throw new RequestFailure('SDK request failed', { cause });
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseErrors(schema: JSONSchema, value: unknown, stop: string): string[] {
  return value == null ? [`no parsable structured output (${stop})`] : validateValue(schema, value);
}

export async function runSdkAgent(
  req: RunRequest,
  limits: SdkLimits,
  provider: Provider,
): Promise<RunResult> {
  const writers = req.tools.filter((t) => t.write).map((t) => t.name);
  if (writers.length && !req.isolated) {
    throw new MegaswarmError(
      `write tools (${writers.join(', ')}) require isolation: 'worktree'`,
      'write_tool_without_isolation',
    );
  }
  const st = new RunState(req);
  let inbox: LiveMessages | undefined;
  try {
    if (req.signal.aborted) throw new Aborted();
    checkPdfInputs(req.pdfs, provider.supportsPdf);
    inbox = new LiveMessages(req);
    return await runLoop(req, limits, provider, st, inbox, writers.length > 0);
  } catch (e) {
    if (provider.isAbortError(e, req.signal)) return st.done(null, 'skipped', { error: 'aborted' });
    return st.fail(provider.errorText(e));
  } finally {
    inbox?.close();
  }
}

function bindTools(req: RunRequest, st: RunState): SdkContext['tools'] {
  const { cwd, signal } = req;
  return req.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    async run(input) {
      const call = st.toolCall(tool.name, input);
      req.onProgress?.({
        activity: 'tool',
        summary: `Running ${tool.name}`,
        tool: tool.name,
        turns: st.turns,
      });
      try {
        const result = await tool.run(input, { cwd, signal });
        call.ok = true;
        return result;
      } finally {
        req.onProgress?.({
          activity: 'tool',
          summary: `${tool.name} ${call.ok ? 'completed' : 'failed'}`,
          tool: tool.name,
          turns: st.turns,
        });
      }
    },
  }));
}

async function runLoop(
  req: RunRequest,
  limits: SdkLimits,
  provider: Provider,
  st: RunState,
  inbox: LiveMessages,
  hasWriters: boolean,
): Promise<RunResult> {
  const { maxTurns, retryDelayMs } = limits;
  const { schema, signal, cwd } = req;
  const mode = schema ? limits.structuredMode : 'two-stage';
  // An empty prefix still means we owe the model a continuation, even before the first token.
  let carry: string | undefined;
  let continued = false;
  let commitReminded = false;
  let submitReminded = false;
  let submitted: { value: unknown } | undefined;
  const dirtyWriter = () =>
    hasWriters && !commitReminded && hasUncommittedChanges(cwd, signal, provider.gitTimeout);
  const waiting = () =>
    req.onProgress?.({ activity: 'model', summary: 'Waiting for model response', turns: st.turns });
  const tools = bindTools(req, st);
  if (mode === 'submit-tool' && schema) {
    tools.push({
      name: SUBMIT_RESULT_TOOL_NAME,
      description: 'Submit the final structured return value of this task.',
      inputSchema: toStrictToolInputSchema(schema),
      async run(input) {
        if (await dirtyWriter()) {
          commitReminded = true;
          req.log('writer called submit tool with uncommitted changes; prompting once to commit');
          throw new Error(COMMIT_REMINDER_MESSAGE);
        }
        const value = stripSyntheticNulls(schema, input);
        const errors = validateValue(schema, value);
        if (errors.length) {
          req.log(`submit tool validation failed: ${errors.slice(0, 5).join('; ')}`);
          throw new Error(
            `Output failed schema validation: ${errors.join('; ')}. Fix and call ${SUBMIT_RESULT_TOOL_NAME} again.`,
          );
        }
        submitted = { value };
        return 'Submitted.';
      },
    });
  }
  const session = provider.open({
    mode,
    tools,
    system: mode === 'submit-tool' ? `${req.system}\n\n${SUBMIT_SYSTEM_INSTRUCTION}` : req.system,
    record(text, usage, hasTools) {
      if (text !== '') st.finalText = (carry ?? '') + text;
      st.turn(usage);
      if (hasTools) carry = undefined;
    },
    pauseAfterTools() {
      if (submitted !== undefined || inbox.hasPending || (!submitReminded && req.boardNotices?.pending()))
        return true;
      if (inbox.enabled && st.turns < maxTurns) waiting();
      return false;
    },
    unknownTool: (name, input) => st.toolCall(name, input),
  });

  // Each successful SDK turn resets the retry allowance. The SDK may advance several turns per
  // respond() and has already appended completed tool calls to its local history on failure.
  async function request<T>(stage: 'tools' | 'format', send: () => Promise<T>): Promise<T> {
    let retriedAt = -1;
    for (;;) {
      if (signal.aborted) throw new Aborted();
      try {
        return await send();
      } catch (failure) {
        if (!(failure instanceof RequestFailure)) throw failure;
        const e = failure.cause;
        if (stage === 'tools' && st.turns >= maxTurns) throw e;
        if (st.turns === retriedAt || provider.isAbortError(e, signal) || !provider.isTransient(e)) throw e;
        retriedAt = st.turns;
        req.log(`${provider.errorText(e)}; retrying once in ${retryDelayMs} ms`);
        await sleep(retryDelayMs, signal);
      }
    }
  }

  const cap = `turn cap: ${maxTurns} turns used`;
  const invalid = (raw: string) => {
    const error = 'schema parse failed twice';
    req.log(error);
    return st.done(null, 'null', { raw, error });
  };
  while (st.turns < maxTurns) {
    waiting();
    const reply = await request('tools', () => {
      if (inbox.deliver(session.append)) {
        carry = undefined;
        submitReminded = false;
        submitted = undefined;
      }
      // Leave the hint unread while the model owes a continuation or a structured submission.
      const notice = carry === undefined && !submitReminded ? req.boardNotices?.take() : undefined;
      if (notice) session.append(notice);
      return session.respond(maxTurns - st.turns);
    });
    if (signal.aborted) throw new Aborted();
    if (reply.failure) return st.fail(reply.failure.message);
    if (reply.tools) {
      if (submitted && !inbox.hasPending) return st.done(submitted.value, 'ok');
      if (st.turns >= maxTurns) return st.fail(`turn cap: agent still calling tools after ${maxTurns} turns`);
      continue;
    }
    if (reply.truncated) {
      if (continued) return st.fail('max_tokens reached again after one continuation');
      continued = true;
      carry = reply.text;
      session.append(CONTINUE_MESSAGE);
      continue;
    }
    if (inbox.hasPending && st.turns < maxTurns) continue;
    if (await dirtyWriter()) {
      commitReminded = true;
      if (st.turns >= maxTurns) return st.fail(`${cap} with uncommitted changes`);
      req.log('writer ended turn with uncommitted changes; prompting once to commit');
      session.append(COMMIT_REMINDER_MESSAGE);
      continue;
    }
    const text = (carry ?? '') + reply.text;
    if (text !== '') st.finalText = text;
    if (!schema) return st.done(text, 'ok');

    if (mode !== 'two-stage') {
      const value = parseJson(text);
      const errors = parseErrors(schema, value, reply.stop);
      if (!errors.length) return st.done(value, 'ok');
      if (mode === 'submit-tool') {
        if (submitReminded) return invalid(text);
        if (st.turns >= maxTurns) return st.fail(cap);
        submitReminded = true;
        req.log(`agent ended turn without calling ${SUBMIT_RESULT_TOOL_NAME}; prompting once`);
        session.append(SUBMIT_REMINDER_MESSAGE);
        continue;
      }
      req.log(`schema parse attempt 1: ${errors.slice(0, 5).join('; ')}`);
    }

    // Stage two is formatting only. Retrying it cannot re-enter tools or append a failed answer.
    const instructions = [SCHEMA_MESSAGE];
    let maxTokens = limits.maxTokens;
    for (let attempt = mode === 'single-stage' ? 2 : 1; ; attempt++) {
      req.onProgress?.({ activity: 'model', summary: 'Formatting structured result', turns: st.turns });
      const response = await request('format', () => {
        inbox.deliver((message) => instructions.push(message));
        return session.format(maxTokens, instructions);
      });
      st.turn(response.usage);
      if (response.failure) {
        req.log(response.failure.message);
        return st.done(null, 'null', { raw: response.text, error: response.failure.error });
      }
      const errors = parseErrors(schema, response.parsed, response.stop);
      if (!errors.length) return st.done(response.parsed, 'ok');
      req.log(`schema parse attempt ${attempt}: ${errors.slice(0, 5).join('; ')}`);
      if (attempt === 2) return invalid(response.text);
      if (response.truncated && limits.maxRequestTokens > maxTokens) {
        maxTokens = limits.maxRequestTokens;
        req.log(`schema parse attempt ${attempt} cut by max_tokens; retrying with max_tokens ${maxTokens}`);
      }
    }
  }
  return st.fail(cap);
}
