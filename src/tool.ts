// Tool adapter: the Workflow tool a harness hands to its main agent (Anthropic tool-use shape),
// plus the handler that starts a run and reports completion out of band. Policy (when to use the
// tool) lives in the description text; capability lives in the engine (spec Seviye 2, Policy row).

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { findStaleAnswers, nameFiles, readCodeState } from './code-state.js';
import { loadCustomTools } from './custom-tools.js';
import { readEntries } from './journal.js';
import { prepareReplaySeed } from './replay.js';
import { errorText, runErrorText } from './run-error.js';
import { parseScript } from './runtime.js';
import { resolveStateDir } from './state-dir.js';
import type { AgentMessageReceipt, LiveAgentStatus, ToolDef } from './types.js';
import { checkRunMode, type RunHandle, type RunOptions, run, SAFE_ID, unknownWorkflow } from './workflow.js';

export const WORKFLOW_TOOL_NAME = 'Workflow';

export const WORKFLOW_TOOL_DESCRIPTION = `Run a deterministic multi-agent workflow script. Control flow lives in the script; judgment lives in the agents it calls.

Use it only when the user asked for multi-agent orchestration, or when the work clearly needs it: a sweep too large for one context (a 400-file audit, a 60-call-site migration), or findings that must be adversarially verified by independent agents before you rely on them. Do not use it for a handful of tool calls, a single lookup, or anything you can finish yourself; every agent costs tokens. If the user did not ask for a workflow, first say in a sentence what it would do and roughly what it would cost, and ask.

The script is plain JavaScript (no TypeScript) and must start with a pure-literal meta block (no variables, calls, spreads or template interpolation):
  export const meta = { name: 'review-changes', description: 'one line', phases: [{ title: 'Find' }, { title: 'Verify' }], maxAgents: 60 }
The body may use top-level await and return; its return value is the run result. Globals: agent(prompt, opts) → value | null, parallel(thunks) (barrier; a thunk that fails at run time becomes null, a programming or configuration error rejects), pipeline(items, ...stages) (no barrier; the default for multi-stage work), phase(title), log(message), args, budget { total, spent(), remaining() }, workflow(nameOrRef, args) (one nesting level). parallel takes functions: () => agent(...), not agent(...). Date.now(), Math.random() and argless new Date() throw: they would break resume. Pass timestamps via args.
agent opts: label, phase, schema (JSON Schema with root type object; returns the validated object), model (an ID, or 'fable'|'opus'|'sonnet'|'haiku'), effort ('low'|'medium'|'high'|'xhigh'|'max'), isolation: 'worktree', tools, board. Give collaborators the same board name (e.g. board: 'review') for board_post and board_read. Leave it out for independent agents. Write tools (write_file, edit_file, shell, git_commit) require isolation: 'worktree'; a writer starts from the last commit (it does not see uncommitted changes), commits to the branch wf/<runId>/<label> that the runtime opens and gets branchName added to its result. tools may also name custom tools defined outside the script (.megaswarm/tools/*.js); when any exist, they are listed at the end of this description.

Give the script inline in "script" (preferred), or "scriptPath", or a registered "name" (.megaswarm/workflows/<name>.js): exactly one. "args" is the JSON-encoded value the script sees as args. The call returns a runId at once; the result arrives later. To edit and re-run cheaply, pass the edited script with "resumeFromRunId": eligible calls return their journaled results. Board participants always rerun with an empty board.

A run works in the server's working directory unless "cwd" names another one (absolute, or relative to the server's): agents work there, writers branch from its git repository, and the run is journaled under <cwd>/.megaswarm. Point it at the repository the work is about, ideally a worktree of it rather than a checkout someone is using. Resume with the same cwd.`;

/** Input as the model sends it. Under strict mode every field is present and absent ones are null. */
export interface WorkflowToolInput {
  script?: string | null;
  scriptPath?: string | null;
  name?: string | null;
  /** JSON-encoded args (strict schemas cannot express "any JSON"); a non-string value is taken as is. */
  args?: unknown;
  resumeFromRunId?: string | null;
  /** Directory of this run (agents' cwd, writers' git repo, .megaswarm); relative to ctx.cwd. */
  cwd?: string | null;
}

export type WorkflowOutcome = { ok: true; result: unknown } | { ok: false; error: string };

export interface WorkflowToolContext
  extends Omit<RunOptions, 'script' | 'scriptPath' | 'name' | 'args' | 'resumeFromRunId'> {
  /** Called once the run exists and can be stopped, before the tool call returns and before onComplete. */
  onStart?(runId: string, runDir: string): void;
  /** Called once when the run settles, so the harness can hand the result back to the model. */
  onComplete?(runId: string, outcome: WorkflowOutcome): void;
}

export type WorkflowToolResult =
  /** `warning`: saved answers that this run can reuse are about other code than there is now. */
  | { runId: string; scriptPath: string; status: 'started'; warning?: string }
  | { is_error: true; content: string };

export interface WorkflowReplayInput {
  fromRunId?: string | null;
  from?: string | null;
  script?: string | null;
  scriptPath?: string | null;
  args?: unknown;
  cwd?: string | null;
}

export type WorkflowReplayResult =
  | {
      runId: string;
      forkedFrom: string;
      from?: string;
      seededAgents: number;
      invalidatedAgents: number;
      scriptPath: string;
      status: 'started';
      warning?: string;
    }
  | { is_error: true; content: string };

/** Live status of a tool-started agent; id is shared by the skip and message controls. */
export type LiveWorkflowAgent = LiveAgentStatus;

// runId → handle of every tool-started run that has not settled yet, so a harness (or the MCP
// server) can produce the user rows of the spec Seviye 1 null/throw table: skip a live agent
// (agent() → null, row 'skipped') and stop the run (the script rejects, the journal stays).
const liveRuns = new Map<string, { handle: RunHandle }>();

/** Stops a run started through handleWorkflowToolCall; false when the runId is unknown or settled. */
export function stopWorkflowRun(runId: string, reason?: string): boolean {
  const entry = liveRuns.get(runId);
  if (!entry) return false;
  entry.handle.stop(reason ?? 'stopped by user');
  return true;
}

/** Skips one live agent of a tool-started run; false when the run or the live agent is unknown. */
export function skipWorkflowAgent(runId: string, agentId: number): boolean {
  return liveRuns.get(runId)?.handle.skip(agentId) ?? false;
}

/** Queues a message; null means the agent is not live or its runner cannot accept messages. */
export function sendWorkflowAgentMessage(
  runId: string,
  agentId: number,
  message: string,
): AgentMessageReceipt | null {
  return liveRuns.get(runId)?.handle.sendMessage(agentId, message) ?? null;
}

/** Live (started, not yet ended) agents of a tool-started run; null when the run is unknown or settled. */
export function liveWorkflowAgents(runId: string): LiveWorkflowAgent[] | null {
  const entry = liveRuns.get(runId);
  return entry ? entry.handle.liveAgents() : null;
}

const nullableString = (description: string) => ({ type: ['string', 'null'], description });

type CustomToolListing = Pick<ToolDef, 'name' | 'description' | 'write'>;

/**
 * The Workflow tool definition for `tools: [...]` (strict, additionalProperties false). `custom` are
 * the custom tools the runs will have, listed so the model writing a script knows their names;
 * `loadError` says why they could not be loaded (every run fails until that is fixed).
 */
export function megaswarmToolDefinition(
  custom: CustomToolListing[] = [],
  loadError?: string,
): Anthropic.Tool {
  let description = WORKFLOW_TOOL_DESCRIPTION;
  if (custom.length > 0) {
    const rows = custom.map((t) => {
      const summary = t.description.split('\n')[0]!.slice(0, 200);
      return `- ${t.name}${t.write ? ' (write tool: needs isolation)' : ''}: ${summary}`;
    });
    description += `\n\nCustom tools for agent opts.tools:\n${rows.join('\n')}`;
  }
  if (loadError !== undefined)
    description += `\n\nCustom tools failed to load, runs fail until fixed: ${loadError}`;
  return {
    name: WORKFLOW_TOOL_NAME,
    description,
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        script: nullableString('Inline workflow script source starting with export const meta = {...}.'),
        scriptPath: nullableString('Path to a workflow script file, relative to the working directory.'),
        name: nullableString('Name of a registered workflow in .megaswarm/workflows/<name>.js.'),
        args: nullableString('JSON-encoded value passed verbatim to the script as args.'),
        resumeFromRunId: nullableString('Resume an earlier run by ID. Board participants run again.'),
        cwd: nullableString(
          "Directory the run works in (absolute, or relative to the server's working directory); null for the server's own.",
        ),
      },
      required: ['script', 'scriptPath', 'name', 'args', 'resumeFromRunId', 'cwd'],
      additionalProperties: false,
    },
  } as Anthropic.Tool;
}

/** megaswarmToolDefinition with the custom tools a run started with `ctx` would load (same directories). */
export async function megaswarmToolDefinitionFor(
  ctx: Pick<RunOptions, 'cwd' | 'stateDir' | 'tools' | 'toolsDir'> = {},
): Promise<Anthropic.Tool> {
  const cwd = path.resolve(ctx.cwd ?? process.cwd());
  const stateDir = resolveStateDir(cwd, ctx.stateDir);
  const toolsDir = path.resolve(cwd, ctx.toolsDir ?? path.join(stateDir, 'tools'));
  try {
    const registry = await loadCustomTools({ tools: ctx.tools, toolsDir });
    return megaswarmToolDefinition([...registry.values()]);
  } catch (err) {
    return megaswarmToolDefinition([], errorText(err));
  }
}

function present(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/** From here on the run can be stopped by its id. onStart comes before anything of the run can settle. */
function register(handle: RunHandle, { onStart, onComplete }: WorkflowToolContext): void {
  const { runId, runDir } = handle;
  liveRuns.set(runId, { handle });
  // Unregistered before onComplete, so a stop from inside onComplete sees a settled run.
  const settled = (outcome: WorkflowOutcome) => {
    liveRuns.delete(runId);
    onComplete?.(runId, outcome);
  };
  handle.promise.then(
    (result) => settled({ ok: true, result }),
    (err) => settled({ ok: false, error: runErrorText(err) }),
  );
  onStart?.(runId, runDir);
}

/** The caller can still stop the run when it hears at the start that old answers are about old code. */
async function staleWarning(
  run: Omit<Parameters<typeof findStaleAnswers>[0], 'now'>,
): Promise<{ warning?: string }> {
  if (!run.rows.some((row) => row.code !== undefined)) return {};
  const stale = await findStaleAnswers({ ...run, now: await readCodeState(run.cwd, run.stateDir) });
  if (!stale) return {};
  const files = nameFiles(stale.files);
  return {
    warning:
      `${stale.count} saved ${stale.count === 1 ? 'answer was' : 'answers were'} recorded before the code changed` +
      `${files && ` (${files})`}. Those whose prompt is the same are reused as they are. To redo them, stop this ` +
      'run and start a new one.',
  };
}

/**
 * Starts the run and returns at once with its runId; the run continues in the background and
 * `ctx.onComplete` receives the outcome. Invalid input, a missing or impure meta block and syntax
 * errors come back as `{ is_error: true, content }` (a tool_result error), never as a throw.
 */
export async function handleWorkflowToolCall(
  input: unknown,
  ctx: WorkflowToolContext = {},
): Promise<WorkflowToolResult> {
  const fail = (content: string): WorkflowToolResult => ({ is_error: true, content });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('input must be an object');
  const inp = input as WorkflowToolInput;
  const sources = (['script', 'scriptPath', 'name'] as const).filter((k) => present(inp[k]));
  const resume = present(inp.resumeFromRunId) ? inp.resumeFromRunId : undefined;
  if (sources.length > 1)
    return fail(`give exactly one of script, scriptPath, name (got ${sources.join(', ')})`);
  if (sources.length === 0 && !resume) return fail('give exactly one of script, scriptPath, name');

  let args: unknown;
  if (typeof inp.args === 'string') {
    if (inp.args.trim() !== '') {
      try {
        args = JSON.parse(inp.args);
      } catch (err) {
        return fail(`args is not valid JSON: ${errorText(err)}`);
      }
    }
  } else if (inp.args !== null && inp.args !== undefined) {
    args = inp.args;
  }

  // A cwd in the input moves the whole run (agents, writers' repo, .megaswarm) to that directory; the
  // context's directories then resolve against it the way run() resolves them against its cwd.
  if (inp.cwd !== undefined && inp.cwd !== null && typeof inp.cwd !== 'string')
    return fail('cwd must be a string or null');
  const serverCwd = path.resolve(ctx.cwd ?? process.cwd());
  const cwd = present(inp.cwd) ? path.resolve(serverCwd, inp.cwd) : serverCwd;
  if (cwd !== serverCwd) {
    const stat = await fs.stat(cwd).catch(() => null);
    if (!stat?.isDirectory()) return fail(`cwd is not a directory: ${cwd}`);
  }
  const stateDir = resolveStateDir(cwd, ctx.stateDir);
  let script: string | undefined;
  let stale: { warning?: string } = {};
  try {
    if (present(inp.script)) script = inp.script;
    else if (present(inp.scriptPath)) script = await fs.readFile(path.resolve(cwd, inp.scriptPath), 'utf8');
    else if (present(inp.name)) {
      if (!SAFE_ID.test(inp.name)) return fail(`invalid workflow name: ${inp.name}`);
      const dir = path.resolve(cwd, ctx.workflowsDir ?? path.join(stateDir, 'workflows'));
      const file = path.join(dir, `${inp.name}.js`);
      if (!existsSync(file)) return fail(await unknownWorkflow(inp.name, dir));
      script = await fs.readFile(file, 'utf8');
    }
  } catch (err) {
    return fail(`cannot read workflow script: ${errorText(err)}`);
  }
  // A resume of a run that does not exist is input the handler can see now: is_error, not a
  // 'started' result whose scriptPath does not exist (spec Seviye 2 tool surface).
  if (resume !== undefined) {
    if (!SAFE_ID.test(resume)) return fail(`invalid resumeFromRunId "${resume}"`);
    const runsDir = path.join(stateDir, 'runs');
    const runDir = path.join(runsDir, resume);
    if (!existsSync(runDir)) return fail(`no run ${resume} under ${runsDir}`);
    let stored = script;
    if (stored === undefined) {
      // Validated here, not passed on: run() rereads the stored script.js itself (decision 10).
      try {
        stored = await fs.readFile(path.join(runDir, 'script.js'), 'utf8');
      } catch (err) {
        return fail(`run ${resume} has no stored script.js to resume: ${errorText(err)}`);
      }
      try {
        parseScript(stored);
      } catch (err) {
        return fail(`invalid stored workflow script: ${errorText(err)}`);
      }
    }
    try {
      const saved = await checkRunMode(runDir, ctx.runner);
      const rows = await readEntries(runDir).catch(() => []);
      stale = await staleWarning({ cwd, stateDir, rows, saved: saved?.code, script: stored });
    } catch (err) {
      return fail(errorText(err));
    }
    // No await between the registry check and registration, even when two resumes arrive together.
    if (liveRuns.has(resume)) return fail(`run ${resume} is still running; stop it before resuming`);
  }
  if (script !== undefined) {
    try {
      parseScript(script);
    } catch (err) {
      return fail(`invalid workflow script: ${errorText(err)}`);
    }
  }

  const { onStart, onComplete, ...runOpts } = ctx;
  let handle: ReturnType<typeof run>;
  try {
    handle = run({ ...runOpts, cwd, stateDir, script, args, resumeFromRunId: resume });
  } catch (err) {
    return fail(errorText(err));
  }
  register(handle, ctx);
  const scriptPath = path.join(handle.runDir, 'script.js');
  return { runId: handle.runId, scriptPath, status: 'started', ...stale };
}

/**
 * Starts a forked time-travel replay from an earlier run, seeding upstream `'ok'` journal rows
 * before `from` into a fresh `runId` without mutating the source run.
 */
export async function handleWorkflowReplayCall(
  input: unknown,
  ctx: WorkflowToolContext = {},
): Promise<WorkflowReplayResult> {
  const fail = (content: string): WorkflowReplayResult => ({ is_error: true, content });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('input must be an object');
  const inp = input as WorkflowReplayInput;
  const fromRunId = present(inp.fromRunId) ? inp.fromRunId : undefined;
  if (!fromRunId) return fail('fromRunId is required');
  if (!SAFE_ID.test(fromRunId)) return fail(`invalid fromRunId "${fromRunId}"`);
  if (inp.from !== undefined && inp.from !== null && typeof inp.from !== 'string') {
    return fail('from must be a string or null');
  }
  const from = present(inp.from) ? inp.from : undefined;

  const sources = (['script', 'scriptPath'] as const).filter((k) => present(inp[k]));
  if (sources.length > 1) return fail('give at most one of script or scriptPath');

  let args: unknown;
  if (typeof inp.args === 'string') {
    if (inp.args.trim() !== '') {
      try {
        args = JSON.parse(inp.args);
      } catch (err) {
        return fail(`args is not valid JSON: ${errorText(err)}`);
      }
    }
  } else if (inp.args !== null && inp.args !== undefined) {
    args = inp.args;
  }

  if (inp.cwd !== undefined && inp.cwd !== null && typeof inp.cwd !== 'string') {
    return fail('cwd must be a string or null');
  }
  const serverCwd = path.resolve(ctx.cwd ?? process.cwd());
  const cwd = present(inp.cwd) ? path.resolve(serverCwd, inp.cwd) : serverCwd;
  if (cwd !== serverCwd) {
    const stat = await fs.stat(cwd).catch(() => null);
    if (!stat?.isDirectory()) return fail(`cwd is not a directory: ${cwd}`);
  }
  const stateDir = resolveStateDir(cwd, ctx.stateDir);
  const sourceRunDir = path.join(stateDir, 'runs', fromRunId);

  let seed: Awaited<ReturnType<typeof prepareReplaySeed>>;
  let saved: Awaited<ReturnType<typeof checkRunMode>>;
  try {
    seed = await prepareReplaySeed(sourceRunDir, fromRunId, from);
    saved = await checkRunMode(sourceRunDir, ctx.runner);
  } catch (err) {
    return fail(errorText(err));
  }

  let script: string | undefined;
  let stored = '';
  try {
    if (present(inp.script)) script = inp.script;
    else if (present(inp.scriptPath)) script = await fs.readFile(path.resolve(cwd, inp.scriptPath), 'utf8');
    else {
      stored = await fs.readFile(path.join(sourceRunDir, 'script.js'), 'utf8');
      parseScript(stored);
    }
  } catch (err) {
    return fail(`cannot read or parse workflow script: ${errorText(err)}`);
  }
  if (script !== undefined) {
    try {
      parseScript(script);
    } catch (err) {
      return fail(`invalid workflow script: ${errorText(err)}`);
    }
  }

  const rows = seed.seededRows;
  const stale = await staleWarning({ cwd, stateDir, rows, saved: saved?.code, script: script ?? stored });
  const { onStart, onComplete, ...runOpts } = ctx;
  let handle: ReturnType<typeof run>;
  try {
    handle = run({
      ...runOpts,
      cwd,
      stateDir,
      script,
      args,
      replayFrom: { runId: fromRunId, ...(from !== undefined ? { from } : {}) },
    });
  } catch (err) {
    return fail(errorText(err));
  }
  register(handle, ctx);
  return {
    runId: handle.runId,
    forkedFrom: fromRunId,
    ...(seed.from !== undefined ? { from: seed.from } : {}),
    seededAgents: seed.seededRows.length,
    invalidatedAgents: seed.invalidatedCount,
    scriptPath: path.join(handle.runDir, 'script.js'),
    status: 'started',
    ...stale,
  };
}

/** Wraps a handler result as the tool_result block to send back to the model. */
export function toToolResultBlock(
  toolUseId: string,
  res: WorkflowToolResult,
): Anthropic.ToolResultBlockParam {
  if ('is_error' in res)
    return { type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: res.content };
  return { type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify(res) };
}
