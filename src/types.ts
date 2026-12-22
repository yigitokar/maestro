// Shared contracts between components. Every component imports its cross-component
// types from here so the parallel implementations line up. See docs/spec.md, Levels 1 and 3.

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A JSON Schema object as written by script authors (plain data, no zod). */
export type JSONSchema = { [key: string]: unknown };

export interface Usage {
  /** Uncached input only (API semantics): total input = input + cache_creation + cache_read. */
  input_tokens: number;
  output_tokens: number;
  /** Prompt-cache reads, present when the API reported them (the real API always does). */
  cache_read_input_tokens?: number;
  /** Prompt-cache writes, present when the API reported them. */
  cache_creation_input_tokens?: number;
}

/** Public activity only: never include internal reasoning or complete tool output. */
export interface AgentProgress {
  activity: 'model' | 'tool' | 'message' | 'status';
  summary: string;
  tool?: string;
  turns?: number;
}

/** One immutable, host-attributed post. IDs start at one within each board. */
export interface BoardPost {
  id: number;
  agentId: number;
  label?: string;
  text: string;
}

/** Recorded activity. A read means the tool returned those IDs, not that a model acted on them. */
export type BoardActivity =
  | { type: 'board_join'; agentId: number; label?: string }
  | { type: 'board_post'; post: BoardPost }
  | { type: 'board_read'; agentId: number; postIds: number[]; hasMore: boolean }
  | { type: 'board_notice'; agentId: number; status: 'issued' | 'limit_reached'; remaining: number };

export interface AgentMessageReceipt {
  id: number;
  status: 'queued' | 'delivered' | 'failed';
  queuedAt: number;
  deliveredAt?: number;
  error?: string;
}

/** A snapshot of an agent that has not settled yet. Times are epoch milliseconds. */
export interface LiveAgentStatus {
  id: number;
  label?: string;
  phase?: string;
  group?: string;
  board?: string;
  state: 'queued' | 'running';
  startedAt: number;
  runningAt?: number;
  updatedAt: number;
  elapsedMs: number;
  turns: number;
  usage: Usage;
  progress?: AgentProgress;
  canMessage: boolean;
  messages: AgentMessageReceipt[];
}

/** One tool call of an agent, for the journal trace. */
export interface TraceToolCall {
  tool: string;
  /** First 200 characters of the JSON input. */
  inputSummary: string;
  /** False when the tool threw (the agent saw a tool_result with is_error). */
  ok: boolean;
}

/** What an agent did, kept for audit (`megaswarm show`): why did it return what it returned? */
export interface Trace {
  toolCalls: TraceToolCall[];
  /** First 2,000 characters of the final text; with a schema, the last assistant text before stage 2. */
  finalText: string;
}

/** Journal status. Only 'ok' is a cache hit (spec 3.1). */
export type EntryStatus = 'ok' | 'null' | 'skipped';

/** One journal row (spec 3.1). Extra fields are audit-only and never affect the key. */
export interface Entry {
  index: number;
  hash: string;
  n: number;
  key: string;
  /** For a seeded row, the run that incurred its token usage. */
  cachedFrom?: string;
  /** Board participants always execute live, even upstream of a replay cut. */
  board?: string;
  /** Successful worktree handoff verified by the host. Older rows lack the commit and must rerun. */
  writer?: { branchName: string; commitSha: string };
  /** What the code looked like when the attempt began: a key of `code` in run.json. Absent in older rows. */
  code?: string;
  label?: string;
  phase?: string;
  /** Inline result, or `{ blob: key }` when `blob` is true (result > 64 KB lives in blobs/<key>.json). */
  result: unknown | null;
  /** True when `result` is a `{ blob: key }` reference (disambiguates from a real `{ blob }` result). */
  blob?: true;
  usage: Usage;
  /**
   * The model the runner reported sending for this call (`RunResult.model`): null when it could not name
   * the model, absent when it reported nothing.
   */
  model?: string | null;
  status: EntryStatus;
  /** Raw final text when schema parsing failed twice (spec 3.2). */
  raw?: string;
  /** Error message / reason for a null or skipped row, for audit. */
  error?: string;
  /** Full workflow call captured for a failed/skipped agent. Older journals have only the event preview. */
  failureInput?: {
    prompt: string;
    options: AgentOpts;
    /** The model the runner reported sending, otherwise the requested one. Absent when neither is known. */
    model?: string;
    tools: string[];
  };
  /** Large failure inputs live in blobs/<key>.input.json. */
  failureInputBlob?: true;
  /** Dirty worktree left behind by a writer (spec 3.6), for audit and `megaswarm gc`. */
  worktree?: { path: string; diffStat: string };
  /** Audit-only trace of the live run; `{ blob: key }` when `traceBlob` (over 64 KB, blobs/<key>.trace.json). */
  trace?: Trace | { blob: string };
  traceBlob?: true;
  /** Live steering is recorded for audit; resumed cache hits explicitly report its reuse. */
  messages?: Array<AgentMessageReceipt & { text: string }>;
}

/** Options accepted by the script-facing `agent()` (spec Level 1). */
export interface AgentOpts {
  /** Ordered inline PDF documents for Gemini, encoded as base64 without a data URI prefix. */
  pdfs?: string[];
  label?: string;
  phase?: string;
  schema?: JSONSchema;
  model?: string;
  effort?: Effort;
  isolation?: 'worktree';
  tools?: string[];
  /** Opt into board_post and board_read with peers using the same name in this run attempt. */
  board?: string;
}

/** Context handed to a tool implementation. */
export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
}

/**
 * A runner-side tool. `inputSchema` must be strict: root `type: 'object'`,
 * `additionalProperties: false` on every object, `required` listing every property.
 * Throwing from `run` produces a `tool_result` with `is_error: true`; the agent continues.
 */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  /**
   * True for tools that can mutate the working tree (write_file, edit_file, shell, git_commit). Custom
   * tools must set it explicitly: only write tools get the isolation guard.
   */
  write: boolean;
  run(input: any, ctx: ToolContext): Promise<string>;
}

export interface RunRequest {
  prompt: string;
  /** Ordered base64 PDF documents sent before the prompt. Only the Gemini runner accepts them. */
  pdfs?: AgentOpts['pdfs'];
  /** Return contract + project CLAUDE.md (+ commit instruction for writers). */
  system: string;
  tools: ToolDef[];
  /** Set when the host supplies the two shared board tools. */
  board?: string;
  /** Pull an advisory hint only when already starting a tool-capable turn. Never wakes the model. */
  boardNotices?: { pending(): boolean; take(): string | undefined };
  schema?: JSONSchema;
  model: string;
  effort?: Effort;
  /** Worktree path when isolated, otherwise the run's cwd. */
  cwd: string;
  signal: AbortSignal;
  /** True when the agent runs in an isolation worktree; write tools are only legal then. */
  isolated: boolean;
  /** Called after EVERY model turn with that turn's usage, immediately (spec 3.2 invariant). */
  onUsage(usage: Usage): void;
  /** Diagnostic log line ("turn cap", refusal category, 400 text, ...). */
  log(message: string): void;
  /** Report bounded public activity to the host. Optional for existing/custom runners. */
  onProgress?(progress: AgentProgress): void;
  /** Register live steering; resolve each message only when accepted by the runner/model context. */
  registerMessageHandler?(handler: (message: string) => Promise<void>): () => void;
}

export interface RunResult {
  /** Validated object when schema given, final text otherwise; null on failure. */
  result: unknown | null;
  status: EntryStatus;
  usage: Usage;
  turns: number;
  raw?: string;
  error?: string;
  /** Tool calls and final text of this run, journaled as audit (absent from runners that do not trace). */
  trace?: Trace;
  /**
   * The model ID this runner sent to its provider. It can differ from `RunRequest.model`: a runner-level
   * override, a default put in place of another provider's ID. The run records it with the call and
   * `megaswarm eval` prices the call at it.
   *
   * `null` says the call ran on a model this runner cannot name (CodexRunner on the Codex configuration
   * default); such a call gets no cost estimate. Unset says nothing, and the call is priced from the
   * requested model. So a runner that may send another model than the requested one must not leave it
   * unset.
   */
  model?: string | null;
}

/**
 * Spec 3.2. Implementations: AnthropicRunner (src/runner.ts), CodexRunner (src/codex-runner.ts),
 * FakeRunner (src/testing/fake-runner.ts).
 */
export interface AgentRunner {
  /** Mark simulated runs so they cannot share saved answers with live runs. */
  readonly dryRun?: boolean;
  /** Largest output token limit on one request, including retries. Used to report budget overrun. */
  readonly maxRequestTokens?: number;
  run(req: RunRequest): Promise<RunResult>;
}

/** The script-facing budget view (spec Level 1). */
export interface BudgetView {
  readonly total: number | null;
  spent(): number;
  remaining(): number;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  /** `model` is for the reader only: agents take their model from their own options. */
  phases?: Array<{ title: string; detail?: string; model?: string }>;
  maxAgents?: number;
  whenToUse?: string;
}

/** A parallel()/pipeline() slot that is null because its code threw, not because an agent returned null. */
export interface DroppedSlot {
  where: 'parallel' | 'pipeline';
  index: number;
  error: string;
}

/** Observability events (spec 3.7). */
export type WorkflowEvent =
  | (BoardActivity & { runId: string; board: string })
  | { type: 'agent_status'; runId: string; agent: LiveAgentStatus }
  | { type: 'agent_message'; runId: string; agentId: number; message: AgentMessageReceipt & { text: string } }
  | {
      type: 'agent_start';
      runId: string;
      id: number;
      key: string;
      label?: string;
      phase?: string;
      board?: string;
      /** Name of the nested workflow this agent belongs to ("▸ name" group). */
      group?: string;
    }
  | {
      type: 'agent_end';
      runId: string;
      id: number;
      key: string;
      label?: string;
      phase?: string;
      group?: string;
      board?: string;
      status: EntryStatus;
      cached: boolean;
      usage: Usage;
      /**
       * The model the runner reported sending (`RunResult.model`); null when it could not name the model.
       * Absent on a cache hit, which sends nothing, and when the runner reported nothing.
       */
      model?: string | null;
      /** A cache hit whose agent saw other code than there is now. */
      stale?: true;
    }
  | { type: 'phase'; runId: string; title: string; group?: string }
  | {
      type: 'log';
      runId: string;
      message: string;
      group?: string;
      /** The agent this line is about: a diagnostic of its runner, or why it failed. */
      agentId?: number;
      /** Set when code in a parallel()/pipeline() slot threw and the slot became null. */
      dropped?: DroppedSlot;
    }
  | { type: 'budget_tick'; runId: string; spent: number; total: number | null; remaining: number };

/** Hard limits from the spec. */
export const LIMITS = {
  /** Lifetime agent cap when meta.maxAgents is absent (spec 3.4). */
  defaultMaxAgents: 1000,
  /** Items per single parallel()/pipeline() call (spec 3.4). */
  maxItemsPerCall: 4096,
  /** Upper bound on the semaphore size; actual = min(16, cpus - 2), at least 1. */
  maxConcurrency: 16,
  /** Default model-turn cap for the tool loop (spec 3.2). */
  maxTurns: 40,
  /** Results above this many bytes go to blobs/ (spec 3.1). */
  blobThresholdBytes: 64 * 1024,
  /** Floor for the budget entry reservation (spec 3.5). */
  reserveFloor: 5000,
  /** Default max_tokens of one runner request (spec 3.2 "max_tokens sınırlıdır"). */
  maxTokensPerTurn: 16_000,
  /**
   * Cap for the raised max_tokens of the stage-2 retry after a max_tokens-truncated structured reply
   * (spec 3.2). The largest single request of the default runner, hence the budget's default
   * max_tokens_per_turn in the overrun ceiling (spec 3.5 aşım payı).
   */
  maxTokensPerTurnRaised: 32_000,
} as const;

export const DEFAULT_MODEL = 'claude-opus-5-5';

/** Script-level errors (thrown into the script; never silently null). */
export class MegaswarmError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'schema_invalid'
      | 'budget_exceeded'
      | 'agent_cap'
      | 'item_limit'
      | 'write_tool_without_isolation'
      | 'unknown_tool'
      | 'tool_invalid'
      | 'unknown_phase'
      | 'meta_invalid'
      | 'determinism'
      | 'nested_workflow'
      | 'run_stopped'
      | 'run_busy'
      | 'run_mode_mismatch'
      | 'journal_unwritable'
      | 'duplicate_writer_branch',
  ) {
    super(message);
    this.name = 'MegaswarmError';
  }
}
