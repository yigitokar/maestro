// Workflow tool surface (spec Seviye 2 "Tool yüzeyi", data flow steps 1-7, 3.4 nested workflow).
// run() returns a handle immediately; the script runs against one shared journal, scheduler, budget and
// isolation per run. Agent-level failures become null rows, script-level failures reject (null/throw table).

import { randomBytes } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeAtomicJson } from './atomic-json.js';
import { Budget, type BudgetLease } from './budget.js';
import type { RecordedCall } from './call-order.js';
import {
  type CodeState,
  codeStateId,
  findStaleAnswers,
  nameFiles,
  readCodeState,
  type StaleAnswers,
} from './code-state.js';
import { EMPTY_TOOL_REGISTRY, loadCustomTools, type ToolRegistry } from './custom-tools.js';
import { EVENT_LOG_PROMPT_CHARS, readEventLines } from './event-log.js';
import { Isolation, type WorktreeLease } from './isolation.js';
import { hashCall, Journal, makeKey, readEntries } from './journal.js';
import { BOARD_INSTRUCTIONS, checkBoard } from './message-board.js';
import { openObjects, unlistedRequirements } from './output-schema.js';
import { prepareReplaySeed, type ReplaySeed, type ReplaySpec, writeReplaySeed } from './replay.js';
import { RunContext } from './run-context.js';
import { errorText, locateRunError, runErrorText, scriptPosition } from './run-error.js';
import { acquireRunWriter } from './run-writer.js';
import { AnthropicRunner } from './runner.js';
import {
  type HostHooks,
  invalidCall,
  isFatalScriptError,
  KNOWN_META_KEYS,
  type ParsedScript,
  parseScript,
  runScript,
  unknownMetaKeys,
} from './runtime.js';
import { defaultConcurrency, Scheduler } from './scheduler.js';
import { resolveStateDir } from './state-dir.js';
import { systemPrompt } from './system-prompt.js';
import { buildTools } from './tools.js';
import type {
  AgentMessageReceipt,
  AgentOpts,
  AgentRunner,
  Entry,
  EntryStatus,
  LiveAgentStatus,
  RunResult,
  ToolDef,
  Usage,
  WorkflowMeta,
} from './types.js';
import { DEFAULT_MODEL, MegaswarmError } from './types.js';
import { addUsage, cacheReadRatio, hasCacheInfo, totalInput } from './usage.js';

export interface RunOptions {
  /** Exactly one of script | scriptPath | name; a resume or replay may omit all three to reuse the source script.js. */
  script?: string;
  scriptPath?: string;
  name?: string;
  args?: unknown;
  resumeFromRunId?: string;
  /**
   * Time-travel replay: forks upstream `'ok'` journal rows from `replayFrom.runId` (before
   * `replayFrom.from`) into a fresh runId without modifying the source run.
   */
  replayFrom?: ReplaySpec;
  /** Default: new AnthropicRunner(). */
  runner?: AgentRunner;
  /** Agents' working dir / git repo. Default process.cwd(). */
  cwd?: string;
  /** Default <cwd>/.megaswarm. Existing projects with only .maestro keep that directory. */
  stateDir?: string;
  /** Registry for `name` and workflow('<name>'). Default <stateDir>/workflows (<name>.js). */
  workflowsDir?: string;
  /** Custom tools a script may name in agent opts.tools, next to the built-ins and toolsDir's. */
  tools?: ToolDef[];
  /** Custom tool files (*.js, each default-exporting a ToolDef or an array). Default <stateDir>/tools. */
  toolsDir?: string;
  /** A shared Budget, a total in output tokens, or null/undefined for unbounded. */
  budget?: Budget | number | null;
  /** Semaphore size. Default defaultConcurrency(). */
  concurrency?: number;
  /** The "main session model" agents inherit. Default DEFAULT_MODEL. */
  model?: string;
  /** Default: generated, filesystem/branch safe (e.g. 20261025-150301-a1b2c3). */
  runId?: string;
  isolation?: { symlinkNodeModules?: boolean; worktreeRoot?: string };
  /** Attach a host observer only after setup succeeds. Its cleanup sees the final files under the writer lock. */
  onRunStart?(run: Pick<RunHandle, 'runId' | 'runDir'>): () => Promise<void>;
}

export interface RunHandle {
  runId: string;
  /** <stateDir>/runs/<runId>/ holding script.js, args.json, run.json, calls.json, journal.jsonl, events.jsonl, blobs/. */
  runDir: string;
  /** The script's return value; rejects on setup error, script throw or stop(). */
  promise: Promise<unknown>;
  /** Emits 'event' (WorkflowEvent) and each event under its own type name. */
  events: EventEmitter;
  /** Aborts every live agent (journaled as skipped), then the promise rejects with 'run_stopped'. */
  stop(reason?: string): void;
  /** Skips one live agent (spec Seviye 1 "kullanıcı ajanı canlı atlar"): agent() → null, row 'skipped'. */
  skip(agentId: number): boolean;
  /** Current agent snapshots, including queued agents and bounded public activity. */
  liveAgents(): LiveAgentStatus[];
  /** Queue steering for a runner that accepts it; null for unknown, settled or unsupported agents. */
  sendMessage(agentId: number, message: string): AgentMessageReceipt | null;
}

/** One script execution: the top run (depth 0) or a nested workflow() child (depth 1, "▸ name" group). */
interface Frame {
  depth: 0 | 1;
  group?: string;
  /** Last phase() title: the default phase of this frame's agents. */
  phase?: string;
}

interface LiveAgent {
  frame: Frame;
  prompt: string;
  opts: AgentOpts;
  tools: ToolDef[];
  hash: string;
  n: number;
  call: RecordedCall;
  lease: BudgetLease;
}

/** A runId or workflow name: one path component, never a path. */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Persisted outcome file inside `<runDir>/outcome.json`, readable across MCP sessions and CLI commands. */
export const OUTCOME_FILE = 'outcome.json';

export type PersistedOutcome = { ok: true; result: unknown } | { ok: false; error: string };

/** Reads `<runDir>/outcome.json` when a settled run persisted its final outcome; undefined otherwise. */
export async function readOutcome(runDir: string): Promise<PersistedOutcome | undefined> {
  try {
    const raw = JSON.parse(await readFile(path.join(runDir, OUTCOME_FILE), 'utf8'));
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return undefined;
    if (raw.ok) return { ok: true, result: 'result' in raw ? raw.result : null };
    if (typeof raw.error === 'string') return { ok: false, error: raw.error };
    return undefined;
  } catch {
    return undefined;
  }
}

/** Validate before touching the source. An in-place retry must never mix stub and provider
 * results, or unexpectedly turn an offline retry into a paid run. */
export async function checkRunMode(runDir: string, runner?: AgentRunner, seen = new Set<string>()) {
  seen.add(runDir);
  const saved = await readFile(path.join(runDir, 'run.json'), 'utf8')
    .then(JSON.parse)
    .catch(() => null);
  const dryRun = runner?.dryRun === true;
  let previous: boolean | undefined = saved?.dryRun;
  if (typeof previous !== 'boolean') {
    // Older run.json records only the most recent runner. Check for earlier attempts in the
    // other mode too, since their successful rows may still be in the journal.
    const [{ lines }, rows] = await Promise.all([readEventLines(runDir), readEntries(runDir)]).catch((e) => {
      throw new MegaswarmError(
        `Cannot verify the execution mode of ${path.basename(runDir)}. Start a new run. ${errorText(e)}`,
        'run_mode_mismatch',
      );
    });
    const modes = new Set<boolean>();
    if (typeof saved?.runner === 'string') modes.add(saved.runner === 'FakeRunner');
    for (const line of lines) {
      if (line.type === 'run_start' && typeof line.runner === 'string') {
        modes.add(line.dryRun ?? line.runner === 'FakeRunner');
      }
    }
    if (modes.size !== 1) {
      throw new MegaswarmError(
        'Cannot establish a single dry-run or live mode for this journal. Start a new run.',
        'run_mode_mismatch',
      );
    }
    previous = modes.has(true);
    // Before mode checks existed, a live replay could inherit rows from an offline source.
    // Trace only the runs that contributed rows. Never treat an unverified seed as live.
    for (const row of rows) {
      if (row.cachedFrom === undefined) continue;
      if (!SAFE_ID.test(row.cachedFrom))
        throw new MegaswarmError('Invalid replay source', 'run_mode_mismatch');
      const source = path.join(path.dirname(runDir), row.cachedFrom);
      if (!seen.has(source)) {
        try {
          await checkRunMode(source, runner, seen);
        } catch {
          throw new MegaswarmError(
            `Cannot verify that results copied from ${row.cachedFrom} used the same execution mode. Start a new run.`,
            'run_mode_mismatch',
          );
        }
      }
    }
  }
  if (previous !== dryRun) {
    throw new MegaswarmError(
      previous
        ? 'This is a dry run. Use --dry-run to resume or replay it, or start a new live run.'
        : 'This is a live run. Start a new run with --dry-run to simulate it offline.',
      'run_mode_mismatch',
    );
  }
  return saved as { model?: string; runner?: string; code?: Record<string, CodeState> } | null;
}

export interface ReplayOptions extends Omit<RunOptions, 'resumeFromRunId' | 'replayFrom'> {
  /** Source runId whose upstream `'ok'` journal rows seed this forked replay. */
  fromRunId: string;
  /** Node selector (`label`, `#index`, `key` prefix, or `phase:<title>`) to re-execute live from. */
  from?: string;
}

/** Convenience wrapper around `run({ replayFrom: { runId, from }, ... })`. */
export function replay(opts: ReplayOptions): RunHandle {
  const { fromRunId, from, ...rest } = opts;
  return run({ ...rest, replayFrom: { runId: fromRunId, ...(from !== undefined ? { from } : {}) } });
}

export function run(opts: RunOptions): RunHandle {
  const runId = opts.resumeFromRunId ?? opts.runId ?? generateRunId();
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const stateDir = resolveStateDir(cwd, opts.stateDir);
  const runDir = path.join(stateDir, 'runs', runId);
  const workflowsDir = path.resolve(cwd, opts.workflowsDir ?? path.join(stateDir, 'workflows'));
  const toolsDir = path.resolve(cwd, opts.toolsDir ?? path.join(stateDir, 'tools'));
  const ctx = new RunContext(runId);
  const { events, eventLog, emit, log: emitLog } = ctx;

  let journal: Journal | undefined;
  let runOpened = false;
  let closeObserver: (() => Promise<void>) | undefined;
  let releaseWriter: (() => Promise<void>) | undefined;
  let budget: Budget | undefined;
  let scheduler: Scheduler | undefined;
  let isolation: Isolation | undefined;
  let customTools: ToolRegistry = EMPTY_TOOL_REGISTRY;
  let runner: AgentRunner | undefined;
  /** What the code looks like in this attempt, for its rows, and which saved answers are about other code. */
  let codeId: string | undefined;
  let stale: StaleAnswers | undefined;
  let staleReused = false;
  const model = opts.model ?? DEFAULT_MODEL;
  const warned = new Set<string>();
  /** The files whose stack frames say where in the workflow an error came from. */
  const scriptFiles = new Set<string>([path.join(runDir, 'script.js')]);
  const startedAt = Date.now();
  const warnUnknownMetaKeys = (meta: WorkflowMeta, group?: string): void => {
    const extra = unknownMetaKeys(meta);
    if (extra.length > 0) {
      emitLog(
        `meta: unknown key${extra.length > 1 ? 's' : ''} ${extra.map((k) => `"${k}"`).join(', ')} ignored ` +
          `(known: ${[...KNOWN_META_KEYS].join(', ')})`,
        group,
      );
    }
  };
  /** Says it once per run: a script calls agent() in loops. */
  const warnOnce = (message: string, group: string | undefined): void => {
    if (warned.has(message)) return;
    warned.add(message);
    emitLog(message, group);
  };

  /** Failures that the log has already. */
  const told = new Set<unknown>();
  /**
   * Those of agents, which have a journal row each, with how many of these rows no slot stands for yet. Outside
   * git all writers fail with one and the same error.
   */
  const ofAgents = new Map<unknown, number>();
  /** Says a failure that no result shows. False when the run is over: then its log cannot take it. */
  const sayLost = (error: unknown, call: string | undefined, group: string | undefined): boolean => {
    if (told.has(error) || ofAgents.has(error) || ctx.halted) return true;
    if (ctx.closed) return false;
    told.add(error);
    const what = call ? `${call}() failed` : 'a promise of the script failed while nothing awaited it';
    const position = scriptPosition(error, scriptFiles);
    warnOnce(`${what}: ${errorText(error)}${position ? ` (at ${position})` : ''}`, group);
    return true;
  };

  /** What agent() accepts but cannot do as it is written; without a word it would look done. */
  function checkOpts(o: AgentOpts, given: AgentOpts | undefined, group: string | undefined): void {
    if (o.isolation !== undefined && o.isolation !== 'worktree')
      throw invalidCall(`agent(): opts.isolation must be 'worktree', got ${JSON.stringify(o.isolation)}`);
    if (o.effort != null && !EFFORTS.includes(o.effort)) {
      throw invalidCall(
        `agent(): opts.effort must be one of ${EFFORTS.join(', ')}, got ${JSON.stringify(o.effort)}`,
      );
    }
    for (const [name, value] of Object.entries(given ?? {})) {
      if (value === undefined || Object.hasOwn(AGENT_OPTIONS, name)) continue;
      const known = Object.keys(AGENT_OPTIONS).join(', ');
      warnOnce(`agent(): the option "${name}" does not exist and has no effect (known: ${known})`, group);
    }
    const missing = unlistedRequirements(o.schema).join(', ');
    if (missing) {
      const why = 'agents only return properties that the schema lists, so this is not asked for';
      warnOnce(`schema: ${why}: ${missing}`, group);
    }
    // `{}` satisfies a map, so nothing else shows that an agent could not fill it in.
    const open = openObjects(o.schema).join(', ');
    if (open) {
      warnOnce(
        'schema: agents only return properties that the schema lists, so no other key can come back in ' +
          `${open}. Ask for an array of { key, value } objects there instead`,
        group,
      );
    }
  }
  // ---------------------------------------------------------------------------------------------------
  // agent(): data flow steps 1-7

  function agentHook(frame: Frame, prompt: string, agentOpts?: AgentOpts): Promise<unknown> {
    // Steps 1-4 are synchronous on purpose: 16 simultaneous calls must all see each other's budget
    // reservation (spec 3.5), and n must follow script call order, not timing (spec 3.1).
    ctx.assertRunning();
    // Snapshot the opts: the agent behind key hash(p, o) runs with exactly that o, even if the script
    // mutates or reuses its opts object after the call (spec 3.1, no silent wrong cache).
    const o = snapshotOpts(agentOpts);
    checkOpts(o, agentOpts, frame.group);
    const tools = buildTools(o.tools, o.isolation === 'worktree', customTools);
    const writer = tools.some((t) => t.write);
    if (o.board !== undefined) {
      checkBoard(o.board, tools);
      if (opts.resumeFromRunId || opts.replayFrom) {
        warnOnce(
          `Board ${o.board} starts empty. Its agents run again and count toward the budget.`,
          frame.group,
        );
      }
    }
    // Peer inputs depend on timing. A fresh key also keeps this attempt's blobs separate on resume.
    const hash = hashCall(prompt, o.board === undefined ? o : { ...o, board: `${o.board}/${ctx.attemptId}` });
    const n = ctx.occurrences.next(hash);
    const key = makeKey(hash, n);

    let hit = journal!.get(key);
    // A writer's branch may have moved since this prompt last ran. Reserve the branch that was
    // actually returned (which can have a previous label), and only if it still has the same tip.
    if (hit && writer && !getIsolation().claimCachedWriter(hit)) {
      emitLog(`agent ${o.label ?? key}: cached writer commit cannot be verified, rerunning`, frame.group);
      hit = undefined;
    }
    // Step 2: hits skip the cap, budget, worktree and slot. Both paths record the call
    // synchronously, before agent_start is emitted or parallel work can finish.
    const fields = withDefined({
      key,
      label: o.label,
      phase: o.phase ?? frame.phase,
      group: frame.group,
      board: o.board,
    });
    if (hit) {
      if (hit.messages?.some((message) => message.status === 'delivered')) {
        emitLog(
          `agent ${o.label ?? key}: reusing cached result with live steering recorded in the journal`,
          frame.group,
        );
      }
      const old = hit.code !== undefined && stale?.states.has(hit.code) === true;
      if (old && !staleReused) {
        staleReused = true;
        const files = nameFiles(stale!.files);
        emitLog(
          `the code changed since earlier answers of this run were recorded${files && ` (${files})`}; ` +
            'they are reused as they are. Start a new run to redo them',
        );
      }
      const call = ctx.recordCall(fields);
      emit({ type: 'agent_start', runId, ...call });
      recordPrompt(call.id, prompt, o, tools);
      const end = { ...call, status: 'ok' as const, cached: true, usage: hit.usage };
      emit({ type: 'agent_end', runId, ...end, ...(old ? { stale: true as const } : {}) });
      return Promise.resolve(copyValue(hit.result));
    }

    // Step 3: the cap is checked first but only consumed once the budget admits the call.
    if (scheduler!.admitted() >= scheduler!.maxAgents) scheduler!.admit(); // throws agent_cap
    const lease = budget!.enter();
    scheduler!.admit();
    const call = ctx.recordCall(fields);
    return ctx.track(liveAgent({ frame, prompt, opts: o, tools, hash, n, call, lease }));
  }

  async function liveAgent(a: LiveAgent): Promise<unknown> {
    const { frame, opts: o, lease, call } = a;
    const { id, key } = call;
    const writer = a.tools.some((t) => t.write);
    const isolated = o.isolation === 'worktree';
    const base = { runId, ...call };
    const name = o.label ?? key;
    let runnerLog: string | undefined;
    const { control, signal, abortText, board } = ctx.register(call, lease.signal);
    if (board) a.tools.push(...board.tools);
    emit({ type: 'agent_start', ...base });
    if (o.board)
      emit(withDefined({ type: 'board_join', runId, board: o.board, agentId: id, label: o.label }));
    emit({ type: 'agent_status', runId, agent: control.snapshot() });
    recordPrompt(id, a.prompt, o, a.tools);

    const turnUsage: Usage = { input_tokens: 0, output_tokens: 0 };
    let res: RunResult | undefined;
    /** Goes on into the script, after the agent is on record like any other that failed. */
    let thrown: { error: unknown } | undefined;
    let status: EntryStatus = 'null';
    let result: unknown = null;
    let error: string | undefined;
    let raw: string | undefined;
    let worktree: Entry['worktree'];
    let handoff: Entry['writer'];
    let wt: WorktreeLease | undefined;
    // Step 4: worktree under the isolation mutex; no slot is held meanwhile (spec 3.4).
    if (isolated && !signal.aborted) {
      try {
        wt = await getIsolation().open({
          key,
          label: o.label,
          hash: a.hash,
          n: a.n,
          writer,
          preserveTip: !!board,
        });
      } catch (e) {
        thrown = { error: e };
      }
    }
    try {
      const agentCwd = wt?.path ?? cwd;
      if (signal.aborted) {
        thrown = undefined;
        status = 'skipped';
        error = abortText();
      } else if (thrown) {
        error = errorText(thrown.error);
      } else {
        try {
          // Step 5-6: the slot covers only the live runner call.
          res = await scheduler!.withSlot(() => {
            eventLog.record({ type: 'agent_running', id });
            control.running();
            return getRunner().run({
              prompt: a.prompt,
              ...(o.pdfs?.length ? { pdfs: o.pdfs } : {}),
              system: systemPrompt({ cwd: agentCwd, writer }) + (board ? `\n\n${BOARD_INSTRUCTIONS}` : ''),
              ...(board ? { board: o.board, boardNotices: board.notices } : {}),
              tools: a.tools,
              schema: o.schema,
              model: o.model ?? model,
              effort: o.effort,
              cwd: agentCwd,
              signal,
              isolated,
              onUsage: (u) => {
                addUsage(turnUsage, u);
                addUsage(ctx.liveUsage, u);
                control.usage(u);
                lease.report(finite(u.output_tokens));
              },
              log: (m) => {
                runnerLog = m;
                emitLog(`agent ${name}: ${m}`, frame.group, { agentId: id });
              },
              onProgress: (progress) => control.progress(progress),
              registerMessageHandler: (handler) => control.register(handler),
            });
          }, signal);
          status = res.status;
          result = res.status === 'ok' ? (res.result ?? null) : null;
          if (res.raw !== undefined) raw = res.raw;
          if (res.error !== undefined) error = res.error;
          if (status === 'skipped' && signal.aborted) error = abortText();
        } catch (e) {
          if (signal.aborted) {
            // Aborted while queued for a slot (or the runner surfaced the abort as a throw).
            status = 'skipped';
            error = abortText();
          } else {
            // A configuration error of the runner is for parallel() or pipeline() to pass on.
            if (e instanceof MegaswarmError && isFatalScriptError(e)) thrown = { error: e };
            status = 'null';
            error = errorText(e);
          }
        }
      }
    } finally {
      try {
        await ctx.unregister(id);
        if (wt) {
          const close = await wt.close(status === 'ok');
          if (writer && status === 'ok') {
            // spec 3.6: the hand-off is the branch, verified from git; the agent never names it.
            if (close.branchName && close.commitSha) {
              const branchName = close.branchName;
              handoff = { branchName, commitSha: close.commitSha };
              result = isPlainObject(result) ? { ...result, branchName } : { result, branchName };
            } else {
              status = 'null';
              result = null;
              error = close.noHandoffReason ?? 'no handoff';
            }
          }
          if (close.dirty) worktree = close.dirty;
        }
      } finally {
        lease.release(status === 'ok');
      }
    }

    // The journal is not where people look first. Runners that log their own reason are not repeated.
    if (status === 'null' && error !== undefined && error !== runnerLog)
      emitLog(`agent ${name} failed: ${error}`, frame.group, { agentId: id });

    const usage = res?.usage ?? turnUsage;
    // What the runner says it sent; a runner-level override makes it differ from the requested model.
    // Recorded for audit and pricing only: it never enters the key, so a resume still finds the row.
    // Null ("a model I cannot name") is kept apart from undefined ("no report"): only the second may be
    // priced as the requested model. A custom runner's value is unchecked, hence the type test.
    const sentModel =
      res?.model === null
        ? null
        : typeof res?.model === 'string' && res.model.trim() !== ''
          ? res.model
          : undefined;
    const entry: Entry = withDefined({
      index: id,
      hash: a.hash,
      n: a.n,
      board: o.board,
      key,
      label: o.label,
      phase: call.phase,
      result: status === 'ok' ? (result ?? null) : null,
      usage,
      model: sentModel,
      status,
      raw,
      error,
      failureInput:
        status === 'ok'
          ? undefined
          : {
              prompt: a.prompt,
              options: o,
              // Not the run's default when the runner says that it does not know the model: Codex would
              // look like Claude.
              model: sentModel ?? o.model ?? (sentModel === null ? undefined : model),
              tools: a.tools.map((t) => t.name),
            },
      worktree,
      writer: handoff,
      code: codeId,
      trace: res?.trace,
      messages: control.messages(),
    });
    // Step 7: write first, return second; otherwise an interruption re-runs the agent.
    try {
      await journal!.append(entry);
    } catch (e) {
      // Not an agent-level failure: the run fails loudly instead of continuing half-recorded.
      emitLog(`agent ${name} not journaled, the run fails: ${errorText(e)}`, frame.group);
      // The tokens were spent although the row is lost, so the event still says on which model.
      emit(
        withDefined({ type: 'agent_end', ...base, status: 'null', cached: false, usage, model: sentModel }),
      );
      ctx.fail(e);
      throw e;
    }
    emit(withDefined({ type: 'agent_end', ...base, status, cached: false, usage, model: sentModel }));
    ctx.throwIfStopped();
    if (thrown) {
      ofAgents.set(thrown.error, (ofAgents.get(thrown.error) ?? 0) + 1);
      throw thrown.error;
    }
    return status === 'ok' ? copyValue(entry.result) : null;
  }

  /** What the agent was asked, for the viewer only (the journal keys on a hash of it). */
  function recordPrompt(id: number, prompt: string, o: AgentOpts, tools: ToolDef[]): void {
    const truncated = prompt.length > EVENT_LOG_PROMPT_CHARS;
    eventLog.record(
      withDefined({
        type: 'agent_prompt' as const,
        id,
        prompt: truncated ? prompt.slice(0, EVENT_LOG_PROMPT_CHARS) : prompt,
        truncated: truncated ? (true as const) : undefined,
        model: o.model,
        effort: o.effort,
        isolation: o.isolation,
        board: o.board,
        tools: tools.map((t) => t.name),
        schema: o.schema !== undefined,
      }),
    );
  }

  function getRunner(): AgentRunner {
    runner ??= opts.runner ?? new AnthropicRunner();
    return runner;
  }

  function getIsolation(): Isolation {
    isolation ??= new Isolation({
      repoDir: cwd,
      runId,
      worktreeRoot: opts.isolation?.worktreeRoot,
      symlinkNodeModules: opts.isolation?.symlinkNodeModules,
      log: (m) => emitLog(m),
      live: true,
    });
    return isolation;
  }

  // ---------------------------------------------------------------------------------------------------
  // Host hooks per frame

  function hooksFor(frame: Frame): HostHooks {
    return {
      agent: (prompt, agentOpts) => agentHook(frame, prompt, agentOpts),
      log: (message) => emitLog(message, frame.group),
      onPhase: (title) => {
        frame.phase = title;
        emit(withDefined({ type: 'phase', runId, title, group: frame.group }));
      },
      workflow: (ref, wfArgs) => workflowHook(frame, ref, wfArgs),
      budget: budget!.view(),
      checkItems: (count, where) => scheduler!.checkItems(count, where),
      // spec Seviye 1: the script hears how many items dropped; Seviye 4 "No silent caps".
      onSwallowed: (where, index, err) => {
        // The slot of an agent that failed is null, like that of any other agent without a result. Further
        // slots with the same error waited for that agent, and are lost too.
        const agents = ofAgents.get(err) ?? 0;
        if (agents > 0) return void ofAgents.set(err, agents - 1);
        told.add(err);
        const error = errorText(err);
        emitLog(`${where} ${where === 'parallel' ? 'slot' : 'item'} ${index} null: ${error}`, frame.group, {
          dropped: { where, index, error },
        });
      },
      onWarning: (message) => warnOnce(message, frame.group),
      onLost: (error, call) => sayLost(error, call, frame.group),
    };
  }

  /** spec 3.4: one nesting level; the child shares journal, counter, scheduler, budget, abort and events. */
  async function workflowHook(frame: Frame, ref: string | { scriptPath: string }, wfArgs: unknown) {
    if (frame.depth >= 1) {
      throw new MegaswarmError(
        'nested_workflow: workflow() may only be called from the top-level script',
        'nested_workflow',
      );
    }
    ctx.assertRunning();
    const { source, file } = await resolveRef(ref);
    ctx.assertRunning();
    const parsed = parseScript(source);
    warnUnknownMetaKeys(parsed.meta, parsed.meta.name);
    if (parsed.meta.maxAgents !== undefined) {
      emitLog(
        `workflow ${parsed.meta.name}: meta.maxAgents ${parsed.meta.maxAgents} ignored; ` +
          `the run's shared cap of ${scheduler!.maxAgents} applies`,
        parsed.meta.name,
      );
    }
    const child: Frame = { depth: 1, group: parsed.meta.name };
    scriptFiles.add(file);
    return runScript(parsed, wfArgs, hooksFor(child), { filename: file });
  }

  async function resolveRef(ref: unknown): Promise<{ source: string; file: string }> {
    let file: string;
    if (typeof ref === 'string') {
      if (!SAFE_ID.test(ref)) throw new Error(`workflow(): invalid workflow name "${ref}"`);
      file = path.join(workflowsDir, `${ref}.js`);
    } else if (ref !== null && typeof ref === 'object' && typeof (ref as any).scriptPath === 'string') {
      file = path.resolve(cwd, (ref as { scriptPath: string }).scriptPath);
    } else {
      throw new TypeError('workflow(ref): ref must be a workflow name or { scriptPath }');
    }
    try {
      return { source: await readFile(file, 'utf8'), file };
    } catch (e) {
      const unknown = typeof ref === 'string' && (e as NodeJS.ErrnoException).code === 'ENOENT';
      const why = unknown ? await unknownWorkflow(ref, workflowsDir) : `cannot read ${file}: ${errorText(e)}`;
      throw new Error(`workflow(): ${why}`);
    }
  }

  // ---------------------------------------------------------------------------------------------------
  // Setup, execution, teardown

  async function main(): Promise<unknown> {
    // Let the caller attach listeners before the first event.
    await Promise.resolve();
    ctx.assertRunning();
    if (!SAFE_ID.test(runId)) throw new Error(`invalid runId "${runId}"`);
    if (opts.resumeFromRunId !== undefined && opts.replayFrom !== undefined) {
      throw new Error('pass either resumeFromRunId or replayFrom, not both');
    }
    if (
      opts.resumeFromRunId !== undefined &&
      opts.runId !== undefined &&
      opts.runId !== opts.resumeFromRunId
    ) {
      throw new Error(`runId ${opts.runId} conflicts with resumeFromRunId ${opts.resumeFromRunId}`);
    }
    const resume = opts.resumeFromRunId !== undefined;
    const replaySpec = opts.replayFrom;
    if (replaySpec !== undefined) {
      if (!SAFE_ID.test(replaySpec.runId)) throw new Error(`invalid replayFrom.runId "${replaySpec.runId}"`);
      if (replaySpec.runId === runId) {
        throw new Error(`replay runId "${runId}" must differ from source runId "${replaySpec.runId}"`);
      }
      if (!existsSync(path.join(stateDir, 'runs', replaySpec.runId))) {
        throw new Error(`no run ${replaySpec.runId} under ${path.dirname(runDir)}`);
      }
    }
    const given = [opts.script, opts.scriptPath, opts.name].filter((v) => v !== undefined).length;
    if (given > 1) throw new Error('pass exactly one of script, scriptPath or name');
    if (given === 0 && !resume && replaySpec === undefined)
      throw new Error('pass one of script, scriptPath or name');
    if (resume && !existsSync(runDir)) throw new Error(`no run ${runId} under ${path.dirname(runDir)}`);
    if (!resume && existsSync(runDir)) {
      throw new Error(`run ${runId} already exists at ${runDir}; pass resumeFromRunId to resume it`);
    }

    // A resume must own the run before reading its previous settings, script or arguments.
    if (resume) releaseWriter = await acquireRunWriter(runDir);
    const sourceRunDir = replaySpec !== undefined ? path.join(stateDir, 'runs', replaySpec.runId) : runDir;
    const before = resume || replaySpec !== undefined ? await checkRunMode(sourceRunDir, opts.runner) : null;
    let replaySeed: ReplaySeed | undefined;
    if (replaySpec !== undefined) {
      // Validate source run and `--from` selector before creating the new run directory.
      replaySeed = await prepareReplaySeed(sourceRunDir, replaySpec.runId, replaySpec.from);
    }

    // Resolve and parse before touching the run dir: a broken script never replaces a good script.js.
    const scriptFile = path.join(runDir, 'script.js');
    const argsFile = path.join(runDir, 'args.json');
    const sourceScriptFile = path.join(sourceRunDir, 'script.js');
    const sourceArgsFile = path.join(sourceRunDir, 'args.json');
    let source: string;
    if (opts.script !== undefined) source = opts.script;
    else if (opts.scriptPath !== undefined)
      source = await readFile(path.resolve(cwd, opts.scriptPath), 'utf8');
    else if (opts.name !== undefined) source = (await resolveRef(opts.name)).source;
    else source = await readFile(sourceScriptFile, 'utf8');
    const parsed: ParsedScript = parseScript(source);

    let args: unknown = opts.args;
    if (args === undefined && (resume || replaySpec !== undefined) && existsSync(sourceArgsFile))
      args = JSON.parse(await readFile(sourceArgsFile, 'utf8'));
    args = normalizeArgs(args);
    // Before the run dir too: agent() picks tools synchronously, and a bad tool file fails the start.
    ctx.assertRunning();
    const [loadedTools, code] = await ctx.waitFor(
      Promise.all([loadCustomTools({ tools: opts.tools, toolsDir }), readCodeState(cwd, stateDir)]),
    );
    customTools = loadedTools;
    codeId = code && codeStateId(code);
    ctx.assertRunning();
    if (customTools.size > 0) emitLog(`custom tools: ${[...customTools.keys()].join(', ')}`);
    ctx.assertRunning();

    const reserveTarget = async () => {
      ctx.assertRunning();
      releaseWriter = await acquireRunWriter(runDir, 'new');
    };
    if (replaySeed) await writeReplaySeed(runDir, replaySeed, reserveTarget);
    else if (!resume) await reserveTarget();

    // spec 3.1: if the journal cannot be written the run does not start.
    journal = await Journal.open(runDir, { log: (m) => emitLog(m) });
    try {
      if (before) {
        const rows = journal.entries();
        await getIsolation().reserve(rows);
        stale = await findStaleAnswers({
          cwd,
          stateDir,
          rows,
          saved: before.code,
          now: code,
          script: source,
        });
      }
      if (resume) ctx.assertRunning();
      // The cache key covers the prompt and the agent's own opts, not the run's default model or its
      // runner (changing the key would orphan every existing journal). So a resume that changes either
      // says so: its cache hits were produced by the earlier configuration.
      const configFile = path.join(runDir, 'run.json');
      const config = withDefined({
        attemptId: ctx.attemptId,
        model,
        runner: getRunner().constructor.name,
        dryRun: getRunner().dryRun === true,
        code: code || before?.code ? { ...before?.code, ...(code && { [codeId!]: code }) } : undefined,
        replayedFrom: replaySeed
          ? withDefined({
              runId: replaySeed.sourceRunId,
              from: replaySeed.from,
              seededAgents: replaySeed.seededRows.length,
              invalidatedAgents: replaySeed.invalidatedCount,
            })
          : undefined,
      });
      // Invalidate any previous call order before replacing the inputs on a resume.
      await writeAtomicJson(configFile, config);
      if (resume) {
        for (const k of ['model', 'runner'] as const) {
          if (typeof before?.[k] === 'string' && before[k] !== config[k]) {
            emitLog(
              `resume changes the ${k} from ${before[k]} to ${config[k]}: journaled results came from ` +
                `${before[k]} and are reused as they are; start a new run to redo them`,
            );
          }
        }
      }
      runOpened = true;
      if (resume) await rm(path.join(runDir, OUTCOME_FILE), { force: true }).catch(() => {});
      const replayedFromMeta = replaySeed
        ? withDefined({ runId: replaySeed.sourceRunId, from: replaySeed.from })
        : undefined;
      await eventLog.open(runDir, {
        t: startedAt,
        line: withDefined({
          type: 'run_start' as const,
          resume,
          replayedFrom: replayedFromMeta,
          name: parsed.meta.name,
          description: parsed.meta.description,
          phases: (parsed.meta.phases ?? []).map((ph) => ph.title),
          runner: getRunner().constructor.name,
          dryRun: getRunner().dryRun === true,
          model,
          concurrency: opts.concurrency ?? defaultConcurrency(),
          budget: opts.budget instanceof Budget ? opts.budget.total : (opts.budget ?? null),
          changed: stale && { files: stale.files.slice(0, 5), total: stale.files.length },
        }),
      });
      if (replaySeed) {
        const targetDesc = replaySeed.target
          ? ` from ${replaySeed.target.label ?? `#${replaySeed.target.id}`}`
          : '';
        emitLog(
          `replay: forked from ${replaySeed.sourceRunId}${targetDesc} ` +
            `(seeded ${replaySeed.seededRows.length} cached agent${replaySeed.seededRows.length === 1 ? '' : 's'}, ` +
            `invalidated ${replaySeed.invalidatedCount})`,
        );
      }
      warnUnknownMetaKeys(parsed.meta);
      await writeFile(scriptFile, source);
      await writeFile(argsFile, `${JSON.stringify(args)}\n`);
      scheduler = new Scheduler({
        concurrency: opts.concurrency ?? defaultConcurrency(),
        maxAgents: parsed.meta.maxAgents,
      });
      // spec 3.5 aşım payı: max_tokens_per_turn is the largest max_tokens the runner actually sends.
      const maxReq = getRunner().maxRequestTokens;
      budget =
        opts.budget instanceof Budget
          ? opts.budget
          : new Budget({
              total: opts.budget ?? null,
              concurrency: scheduler.concurrency,
              maxTokensPerTurn: typeof maxReq === 'number' ? maxReq : undefined,
            });
      const offTick = budget.onTick((t) => emit({ type: 'budget_tick', runId, ...t }));
      try {
        if (budget.total !== null) {
          // spec 3.5 aşım payı: the accepted overrun ceiling is written to the log.
          emitLog(`budget: total ${budget.total}, overrun ceiling ${budget.overrunCeiling()}`);
        }
        ctx.assertRunning();
        try {
          closeObserver = opts.onRunStart?.({ runId, runDir });
        } catch (error) {
          emitLog(`Could not attach run observer: ${errorText(error)}`);
        }
        const top: Frame = { depth: 0 };
        try {
          // A script can be awaiting a promise unrelated to an agent. Let stop() release that
          // wait, but always drain agents and close the journal here, after synchronous hooks return.
          return await ctx.waitFor(runScript(parsed, args, hooksFor(top), { filename: scriptFile }));
        } finally {
          await ctx.drain(runDir);
          if (hasCacheInfo(ctx.liveUsage)) emitLog(cacheLine(ctx.liveUsage));
        }
      } finally {
        offTick();
      }
    } finally {
      await journal.close();
    }
  }

  // A result JSON cannot hold (a BigInt, a cycle) gets no outcome file.
  const writeOutcome = async (ok: boolean, v: unknown): Promise<void> => {
    if (!runOpened) return;
    const finalPath = path.join(runDir, OUTCOME_FILE);
    const tmpPath = `${finalPath}.${process.pid}.tmp`;
    try {
      const outcome: PersistedOutcome = ok
        ? { ok: true, result: copyValue(v) }
        : { ok: false, error: runErrorText(v) };
      await writeFile(tmpPath, `${JSON.stringify(outcome, null, 2)}\n`);
      await rename(tmpPath, finalPath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  };
  const finish = async (ok: boolean, v: unknown) => {
    const failure = ctx.settle();
    if (failure) {
      ok = false;
      v = failure;
    }
    if (!ok) locateRunError(v, scriptFiles);
    eventLog.record(withDefined({ type: 'run_end' as const, ok, error: ok ? undefined : runErrorText(v) }));
    // Settle once outcome.json and events.jsonl are on disk: a resume or reader right after sees both.
    await Promise.all([writeOutcome(ok, v), eventLog.close()]);
    try {
      await closeObserver?.();
    } catch {
      // Host observers cannot change the outcome of a run.
    }
    if (!ok) throw v;
    return v;
  };
  const promise = main()
    .then(
      (v) => finish(true, v),
      (e) => finish(false, e),
    )
    .finally(async () => {
      await isolation?.release();
      await releaseWriter?.();
    });
  promise.catch(() => {});

  return {
    runId,
    runDir,
    promise,
    events,
    stop: (reason) => ctx.stop(reason),
    skip: (id) => ctx.skip(id),
    liveAgents: () => ctx.liveAgents(),
    sendMessage: (id, message) => ctx.sendMessage(id, message),
  };
}

// -----------------------------------------------------------------------------------------------------
// helpers

function generateRunId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(3).toString('hex')}`
  );
}

/** args are JSON (a tool-call parameter); undefined becomes null so a resume sees the same value. */
function normalizeArgs(args: unknown): unknown {
  return args === undefined ? null : JSON.parse(JSON.stringify(args));
}

const EFFORTS: ReadonlyArray<NonNullable<AgentOpts['effort']>> = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGENT_OPTIONS: Readonly<Record<keyof AgentOpts, true>> = {
  label: true,
  phase: true,
  schema: true,
  model: true,
  effort: true,
  isolation: true,
  tools: true,
  pdfs: true,
  board: true,
};

/** Why a saved workflow was not found, with the names that exist: the caller can only guess them otherwise. */
export async function unknownWorkflow(name: string, dir: string): Promise<string> {
  const files = await readdir(dir).catch(() => [] as string[]);
  const names = files.filter((file) => file.endsWith('.js')).map((file) => file.slice(0, -3));
  const saved = names.length > 0 ? `Saved there: ${names.sort().join(', ')}` : 'No workflow is saved there';
  return `unknown workflow "${name}" (looked for ${name}.js in ${dir}). ${saved}`;
}

/** A host-realm deep copy of agent opts; same drop-undefined semantics as canonicalJSON. */
function snapshotOpts(o: AgentOpts | undefined): AgentOpts {
  if (o === undefined || o === null) return {};
  const json = JSON.stringify(o);
  return json === undefined ? {} : (JSON.parse(json) as AgentOpts);
}

/** A fresh copy of a result, identical to what a resume reads back from the journal. */
function copyValue(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  const json = JSON.stringify(v);
  return json === undefined ? null : JSON.parse(json);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Run-end summary: total input against what the prompt cache served. */
function cacheLine(u: Usage): string {
  const pct = Math.round((cacheReadRatio(u) ?? 0) * 100);
  const n = (v: number | undefined) => (v ?? 0).toLocaleString('en-US');
  return (
    `cache: ${n(totalInput(u))} input tokens, ${n(u.cache_read_input_tokens)} read from cache (${pct}%), ` +
    `${n(u.cache_creation_input_tokens)} written, ${n(u.input_tokens)} uncached; ${n(u.output_tokens)} output`
  );
}

function finite(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Drops undefined properties so events and rows carry only the fields that apply. */
function withDefined<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}
