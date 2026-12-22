---
title: "Library"
description: "Call Megaswarm from your own Node program or agent harness."
icon: "book"
---

Megaswarm is an ES module for Node.js 22.18 or later. Install it in your project with npm.

```bash
npm install megaswarm
```

## Running a workflow

```ts
import { attachTerminalProgress, run } from 'megaswarm';

const handle = run({ scriptPath: 'review.js', args: { diffRef: 'main...HEAD' }, budget: 300_000 });
const detach = attachTerminalProgress(handle);   // progress tree on stderr
const result = await handle.promise;             // the script's return value
detach();
```

`run()` returns at once with a handle:

| Field | Meaning |
|---|---|
| `runId` | The run's id. |
| `runDir` | The run's directory. |
| `promise` | Resolves with the script's return value. Rejects on a setup error, a throw in the script, or `stop()`. |
| `events` | An `EventEmitter`. |
| `stop(reason?)` | Stops every running agent. The promise rejects with code `run_stopped`. |
| `skip(agentId)` | Skips one running agent. Its `agent()` call returns `null`. |
| `liveAgents()` | Returns snapshots of queued/running agents: activity, elapsed time, turns, usage, `canMessage` and message receipts. |
| `sendMessage(agentId, message)` | Returns a queued receipt, or `null` when unavailable. Invalid or excessive messages throw. |

While `handle.promise` is pending, choose an agent from `handle.liveAgents()` with `canMessage: true` and send a follow-up:

```ts
const agent = handle.liveAgents().find((agent) => agent.canMessage);
if (agent) {
  const receipt = handle.sendMessage(agent.id, 'Also check cancellation.');
  // Later snapshots report receipt.id as delivered or failed.
}
```

Each agent accepts at most 32 messages of up to 16,000 characters. Messages are audited; a queued receipt is not a delivery guarantee. See [MCP controls](/megaswarm/claude-code#workflowmessage) for delivery and resume semantics.

### Options

| Option | Meaning | Default |
|---|---|---|
| `script`, `scriptPath`, `name` | Exactly one: the script text, a file, or a workflow saved in `workflowsDir`. | |
| `args` | The script's `args`. | |
| `resumeFromRunId` | Resume this run. The script may then be left out. A concurrent resume of the same local run rejects with `run_busy`. Wait for the active handle’s promise to settle before retrying. | |
| `runner` | The runner. | `new AnthropicRunner()` |
| `cwd` | The agents' working directory and git repository. | `process.cwd()` |
| `stateDir` | Where runs are stored. | `<cwd>/.megaswarm` |
| `workflowsDir` | Where `name` and `workflow('<name>')` are looked up. | `<stateDir>/workflows` |
| `tools` | Custom tools, as objects. | |
| `toolsDir` | A directory of custom tool files. | `<stateDir>/tools` |
| `budget` | A number of output tokens, a shared `Budget`, or `null` for no limit. | `null` |
| `concurrency` | How many agents may run at once. | CPUs minus 2, at most 16 |
| `model` | The run's model. | `claude-opus-5-5` |
| `runId` | An id of your choice. | Generated |

### Events

Every event is emitted under its own type name and under `'event'`.

```ts
handle.events.on('agent_end', (e) => console.error(e.label, e.status, e.usage.output_tokens));
```

| Event | When |
|---|---|
| `agent_start` | An agent starts. Carries `id`, `key`, `label`, `phase` and optional `board`. |
| `agent_status` | A live snapshot changes. Carries `agent`, including public activity and usage. |
| `board_join` | An agent joins a board. Carries `board`, `agentId` and optional `label`. |
| `board_read` | A read returns. Carries `board`, `agentId`, `postIds` (possibly empty) and `hasMore`. |
| `board_notice` | The runner takes a hint. Carries `board`, `agentId`, `remaining` and `status` (`issued` or `limit_reached`). A hint can go unread. |
| `board_post` | A participant publishes to a [shared board](/megaswarm/agents-and-tools#shared-message-boards). Carries `board` and `post` with `id`, `agentId`, optional `label` and `text`. |
| `agent_message` | A message is queued, delivered or failed. Carries `agentId` and the receipt plus message text. |
| `agent_end` | An agent ends. Adds `status`, `cached` and `usage`, and for a live call `model`: the model ID the runner reported sending, `null` when it could not name the model, absent when it reported nothing. |
| `phase` | The script calls `phase()`. |
| `log` | The script calls `log()`, or Megaswarm reports something. |
| `budget_tick` | Budget use changes. Carries `spent`, `total`, `remaining`. |

Custom runners receive the board tools in `req.tools`. To support hints, call `req.boardNotices?.take()` immediately before an already scheduled tool-capable request. A returned string contains only a fixed hint. Get peer text through `board_read`. Keep hints separate from `registerMessageHandler` and skip them during final formatting.

## Runners

```ts
import { AnthropicRunner, CodexRunner, FakeRunner, GatewayRunner, GeminiRunner, OpenAIRunner, RoutingRunner, run } from 'megaswarm';

await run({ scriptPath: 'review.js', runner: new CodexRunner() }).promise;
```

- `AnthropicRunner({ client?, maxTurns?, maxTokens?, retryDelayMs?, maxRetryMs?, structuredMode? })`: `retryDelayMs` (default 5,000) is the first wait after a 429, 5xx or connection error, `maxRetryMs` (default 180,000) the time after which the agent gives up. The Gemini, Gateway and OpenAI runners take both too.
- `CodexRunner({ model?, ignoreUserConfig?, customToolsMcp?, minimal? })`: `minimal` (default `true`) runs agents without your Codex MCP servers and ambient features. See [Runners](/megaswarm/runners#codex).
- `GeminiRunner({ apiKey?, model?, maxTurns?, maxTokens?, structuredMode?, store? })`: uses `GEMINI_API_KEY` or `GOOGLE_API_KEY` unless `apiKey` is supplied; `model` overrides the workflow model for every agent it runs.
- `GatewayRunner({ apiKey?, maxTurns?, maxTokens?, structuredMode? })`: uses `AI_GATEWAY_API_KEY` unless `apiKey` is supplied; defaults to `submit-tool` for schema answers.
- `OpenAIRunner({ apiKey?, baseURL?, maxTurns?, maxTokens?, maxRetries?, structuredMode? })`: calls the OpenAI Responses API with `OPENAI_API_KEY` unless `apiKey` is supplied; defaults to `submit-tool` for schema answers.
- `RoutingRunner({ anthropic?, codex?, gemini?, route? })`
- `FakeRunner`, for tests and dry runs: it answers from the schema and never touches the network.

Megaswarm records `runner.dryRun` when a run starts. `FakeRunner` sets it to `true`. Set it on any custom runner that simulates responses. Other runners default to live mode. Resuming or replaying a run in a different mode rejects with `run_mode_mismatch` before any agent starts.

A runner of your own is any object with `run(req): Promise<RunResult>`. If it can send a model other than `req.model` (its own setting, a default, a mapping), return the ID it really sent as `RunResult.model`, or `null` when it cannot name that model. Megaswarm records the value with the call. `megaswarm eval` prices the call at a reported ID and gives no estimate for `null`. A runner that leaves the field unset is priced at the requested model. The built-in runners report it; `CodexRunner` returns `null` when your Codex configuration picks the model, because it does not learn which one that is.

A custom runner can expose a positive `maxRequestTokens` bound for budget estimates. `RoutingRunner` uses the largest declared bound among its configured runners without initializing unused providers.

Gateway models use exact `provider/model` IDs. Set a workflow default; individual agents can override it with `opts.model`:

```ts
await run({
  scriptPath: 'review.js',
  runner: new GatewayRunner(),
  model: 'openai/gpt-5.4',
}).promise;
```

See [Runners](/megaswarm/runners) for model capabilities and CLI/MCP setup.

## Giving the Workflow tool to your own agent

If you run your own agent loop on the Claude API, you can hand it the same `Workflow` tool Claude Code gets.

```ts
import Anthropic from '@anthropic-ai/sdk';
import { handleWorkflowToolCall, megaswarmToolDefinition, toToolResultBlock } from 'megaswarm';

const client = new Anthropic();
const tools = [megaswarmToolDefinition() /* , your other tools */];

// When the model calls the Workflow tool:
const res = await handleWorkflowToolCall(toolUse.input, {
  cwd: repoDir,
  budget: 500_000,
  onComplete: (runId, outcome) => queueForModel(runId, outcome),   // give the result to the model on a later turn
});
messages.push({ role: 'user', content: [toToolResultBlock(toolUse.id, res)] });
```

- `megaswarmToolDefinition()` returns the tool definition. Its description tells the model when a workflow is worth starting and when it is not.
- `handleWorkflowToolCall()` validates the call, starts the run in the background and returns at once. A bad call returns `{ is_error: true, content }`; it does not throw.
- The result arrives through `onComplete` as `{ ok: true, result }` or `{ ok: false, error }`.
- `onStart(runId, runDir)` is called when the run exists and can be stopped, before the call returns. Before a resume starts, the call reads files and asks git what changed. If your user left in that time, `onStart` is the place to stop the run.
- A script can leave behind a promise of its own, such as `agent(...).then(...)`, that fails while nothing awaits it. Node ends a process for that. The CLI and the MCP server log it in the run and go on. In your own process you need an `unhandledRejection` handler for that.

Runs started this way are controlled by id:

```ts
import { liveWorkflowAgents, sendWorkflowAgentMessage, skipWorkflowAgent, stopWorkflowRun } from 'megaswarm';

liveWorkflowAgents(runId);        // live snapshots, or null once the run has ended
sendWorkflowAgentMessage(runId, id, 'Focus on cancellation.'); // queued receipt, or null if unavailable
skipWorkflowAgent(runId, id);     // that agent() returns null, the run goes on
stopWorkflowRun(runId, 'enough'); // running agents are recorded as skipped, onComplete gets ok: false
```

These helpers return `false` or `null` for an unknown or finished run. Invalid or excessive messages throw.

Custom runners can report public activity with `req.onProgress?.(...)` and register a message handler with `req.registerMessageHandler?.(handler)`. The handler resolves when it accepts an instruction, rejects delivery failures, and unregisters when the runner ends. Without a registered handler, `canMessage` stays false.

### One budget for several runs

To make your main loop's workflows share one pool, create a `Budget` and pass the same instance to every call:

```ts
import { Budget } from 'megaswarm';

const budget = new Budget({ total: 2_000_000 });
await handleWorkflowToolCall(input, { budget });
```

## Reading runs

```ts
import { readEntries, readOutcome, readTrace } from 'megaswarm';

const rows = await readEntries(runDir);     // the journal's rows
const outcome = await readOutcome(runDir);  // { ok, result } or { ok: false, error }; undefined while running
```

## Replaying a run

`replay()` forks an earlier run into a new run. Eligible calls before the chosen node reuse the source journal. The chosen node, later agents and all board participants run live. The source run directory is not changed, so the two runs can be compared.

```ts
import { replay } from 'megaswarm';

const handle = replay({ fromRunId: '20261120-101500-a1b2c3', from: 'judge', scriptPath: 'review.js' });
const result = await handle.promise;
```

`replay()` takes the same options as `run()`, except `resumeFromRunId`, and returns the same handle. It adds:

| Option | Meaning |
|---|---|
| `fromRunId` | The source run. It must be stored under the same `stateDir`. Required. |
| `from` | The node to run live from. Without it, Megaswarm copies eligible `ok` calls. Board participants always run again. |

`from` selects a node of the source run's last attempt, in this order:

- `phase:<title>`: the first agent in that phase,
- `#<index>`: the agent with that index,
- a label, when exactly one agent has it,
- a bare index,
- a key prefix, when exactly one agent matches.

When you supply `from`, Megaswarm checks the [call order of the last attempt](/megaswarm/runs#time-travel-replay) before creating the fork. A missing or stale record rejects the replay. Resume the source run to rebuild it.

An ambiguous label or key prefix fails and lists the indexes to use instead. A selector that matches nothing fails and lists some of the available nodes. Both fail before the new run directory is created.

Without `script`, `scriptPath` or `name`, the source run's `script.js` is reused, and without `args`, its `args.json`. Pass an edited script to change a prompt or the graph while reusing eligible calls before `from`. An agent whose prompt or options changed in the edited script no longer matches its cached answer and runs live. The new run must have its own id: a `runId` equal to `fromRunId` fails.

`replay(opts)` is a wrapper around `run({ ...opts, replayFrom: { runId, from } })`. `run()` accepts `replayFrom` directly, but not together with `resumeFromRunId`.

The new run records its source in `run.json` (`replayedFrom`: source run, `from`, seeded and invalidated agent counts) and in its first `run_start` event. Seeded agents count as cache hits, and their tokens stay charged to the run that first executed them. See [`megaswarm replay`](/megaswarm/cli#megaswarm-replay) for the command.

### From a tool call

`handleWorkflowReplayCall(input, ctx)` is the replay counterpart of `handleWorkflowToolCall()`, with the input of the [`WorkflowReplay`](/megaswarm/claude-code#workflowreplay) tool and the same context:

```ts
import { handleWorkflowReplayCall } from 'megaswarm';

const res = await handleWorkflowReplayCall(
  { fromRunId, from: 'judge' },
  { cwd: repoDir, onComplete: (runId, outcome) => queueForModel(runId, outcome) },
);
// { runId, forkedFrom, from, seededAgents, invalidatedAgents, scriptPath, status: 'started' }
```

It validates the input and the source run, starts the replay in the background, and returns at once. A bad input or an unknown node returns `{ is_error: true, content }` and does not throw. `args` may be a JSON string, as the tool sends it, or a value. The new run is controlled by id like any tool-started run: `liveWorkflowAgents`, `sendWorkflowAgentMessage`, `skipWorkflowAgent` and `stopWorkflowRun` all work on it.

## Evaluating a workflow

`runEval()` runs one workflow across a set of cases, grades each result and saves the record as `<stateDir>/evals/<evalId>/eval.json`. Each case is its own run.

```ts
import { formatEvalSummary, runEval } from 'megaswarm';

const record = await runEval({
  scriptPath: 'classify.js',
  casesPath: 'cases.jsonl',
  evalId: 'v1',
  caseConcurrency: 4,
});
console.log(formatEvalSummary(record));
```

| Option | Meaning | Default |
|---|---|---|
| `script`, `scriptPath` | Exactly one: the workflow's text or file. | |
| `cases`, `casesPath` | Exactly one: an array of cases, or a `.json` or `.jsonl` file. | |
| `grader`, `graderPath` | A grader function, or an ES module whose default export is one. | |
| `evalId` | The record's id. | `eval-<date>-<time>-<hex>` |
| `fromEvalId` | Replay each case from its run in this earlier eval, matched by case id. | |
| `fromNode` | With `fromEvalId`, the node each replay runs live from. | |
| `only` | Run only these case ids. | |
| `limit` | Run at most this many cases. | |
| `caseConcurrency` | How many cases run at once. | `1` |
| `concurrency`, `budget`, `runner`, `model`, `cwd`, `stateDir`, `toolsDir` | Passed to each case's `run()`. The budget is per case. | As for `run()` |
| `prices` | USD prices per million tokens, keyed by model ID. Replaces `MODEL_PRICES`. | `MODEL_PRICES` |
| `onCaseComplete(result, index, total)` | Called as each case settles. | |

A case is `{ id, args?, expect?, expected?, tags?, description? }`. A `.json` file holds an array of cases or `{ "cases": [...] }`; a `.jsonl` file holds one case per line. A case without an `id` is named `case-<n>`, and duplicate ids fail.

A case is graded by the first of these that applies:

1. A grader. It gets `{ case, output, ok, error?, runId, runDir }` and returns a boolean or `{ pass, score?, reason? }`. A grader that throws marks the case `error`.
2. A failed run marks the case `error`.
3. `expect`, with any of `equals` (deep equality), `match` (recursive subset), `contains` and `notContains` (substrings of the JSON output), and `regex`.
4. `expected`, compared with deep equality.
5. Otherwise the case passes when the workflow returns anything but `null` or `undefined`.

Each case result has its `status` (`pass`, `fail` or `error`), `score`, `reason`, `runId`, tokens, journal cache hits and an estimated cost. A case that passes while some of its agents returned `null` or were skipped is marked `degraded`. The summary adds the pass rate, average score, token totals, cost and cache ratios. Costs are estimated from each call's recorded model, as described under [`megaswarm eval`](/megaswarm/cli#megaswarm-eval).

### Comparing two evals

```ts
import { diffEvalRuns, formatEvalDiff } from 'megaswarm';

const diff = await diffEvalRuns('.megaswarm', 'v1', 'v2');
console.log(formatEvalDiff(diff));
if (diff.cases.regressions.length > 0) process.exitCode = 1;
```

`diffEvalRuns(stateDir, a, b, prices?)` takes two eval ids or paths to `eval.json` files. When one side is not an eval, it is read as a workflow `runId` and compared as a one-case eval. The report has the score and pass-rate change, the cases that were fixed, regressed, still fail, were added or removed, and the token, cost, cache and duration changes. Cases whose arguments or expectations changed between the two evals are listed under `cases.changed` and not counted as fixed or regressed. `diffEvalRecords(a, b)` compares two records already in memory.

`readEvalRecord(stateDir, idOrPath)` reads one record, and `listEvalRecords(stateDir, limit?)` returns the stored records, newest first.

## Inspecting a run

`inspectRun()` builds the diagnostic report that [`megaswarm inspect`](/megaswarm/cli#megaswarm-inspect) and the [`WorkflowInspect`](/megaswarm/claude-code#workflowinspect) tool print:

```ts
import { formatInspectMarkdown, inspectRun } from 'megaswarm';

const report = await inspectRun(handle.runDir, handle.runId, { compact: true });
console.log(formatInspectMarkdown(report));
```

| Option | Meaning | Default |
|---|---|---|
| `compact` | Report only the failed agents and the upstream agents that fed them. | `false` |
| `full` | Do not shorten the recorded prompts, schemas, outputs and arguments. | `false` |
| `selector` | Report one agent: a label, `#<index>`, a bare index or a key prefix. | |
| `maxFieldChars` | The longest prompt, text or raw field, when `full` is off. | 1,200 compact, 2,500 otherwise |
| `maxUpstream` | How many upstream agents to include. | 5 compact, 15 otherwise |

The report has the run's status, the outcome, the source of a replay, and agent and token counts (`stats`). `models` lists the models that the runner reported for the agents, and `model` is the one asked for by default; it is absent when the runner uses its own default instead, as Codex does. The status is `done`, `failed`, `running`, or `interrupted` when the run has no outcome and the process that ran it is gone. `degraded` is true when the run succeeded but agents ended `null` or skipped, or slots of `parallel()` and `pipeline()` were dropped. `warning` says in words what a reader of the result has to know: what is missing, that reused answers are older than the code (`stats.staleCacheHits`), or how to finish a run that stopped early. `failures` groups the lost agents and slots by reason, and `logs` has the last `log()` lines. `summarizeRun()` returns these parts alone. `nodes` holds the selected agents: the failed ones by default, or the one `selector` names. Each has its status, error, usage, recorded input, result preview, final text and tool calls. `upstream` summarizes the completed agents that fed them. `firstFailureReplaySelector` names the node to pass to `replay()` as `from` to retry the first failure. A compact report leaves out the full agent list (`overview`) unless nothing failed. The library defaults to the long report; the tool defaults to compact. `inspectRun()` throws when the run directory does not exist.
