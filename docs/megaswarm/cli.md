---
title: "Command line"
description: "Every megaswarm command and flag."
icon: "terminal"
---

After [installation](/megaswarm/getting-started#install), run `megaswarm --help` to list the commands. From a built checkout, use `node bin/megaswarm`.

## `megaswarm run`

Runs a workflow script.

```text
megaswarm run <script.js> [options]
megaswarm run --resume <runId> [options]
```

The script's return value goes to stdout as JSON. Progress goes to stderr. Ctrl-C stops the run and prints the command that resumes it.

The terminal progress tree updates live agent activity and token usage when attached to a TTY.

`run`, `run --resume`, `replay` and `discuss` open the [timeline](/megaswarm/runs#the-timeline) automatically. The live URL and saved report location go to stderr. When the run ends, the server stops and the tab keeps the final data. The report is saved in the run directory as `viz.html` or, for discussions, `discussion.html`. Dry runs and very short runs open the saved file directly. If the local port is unavailable, the command warns and still saves the report.

| Flag | Meaning |
|---|---|
| `--args <json>` | The script's `args`, as JSON. |
| `--args-file <file>` | The script's `args`, read from a JSON file. |
| `--resume <runId>` | Resume a run. Without a script, the stored script and arguments are reused. |
| `--budget <n>` | Output-token budget for the run: `20000`, `500k`, `1.5m`. |
| `--dry-run` | Use offline schema stubs. Include this flag again to resume or replay a dry run. Start a new run to switch modes. |
| `--viz` | Enable the live timeline and standalone report (default). |
| `--no-viz` | Skip the viewer and HTML report. The journal and event log are still recorded. |
| `--no-open` | Keep the viewer and report without launching a browser. |
| `--port <n>` | Bind the viewer to this port on `127.0.0.1`. By default the OS selects a free port. |
| `--cwd <dir>` | The directory agents work in. Default: the current directory. |
| `--state-dir <dir>` | Where runs are stored. New projects use `<cwd>/.megaswarm`. See [existing project directories](/megaswarm/runs#existing-project-directories). |
| `--tools-dir <dir>` | Where custom tools are loaded from. Default: `<state-dir>/tools`. |
| `--concurrency <n>` | How many agents may run at once. |
| `--model <model>` | The run's model, overridden by `agent(..., { model })`. Default: `claude-opus-5-5`. `fable`, `opus`, `sonnet` and `haiku` stand for the current Claude models. Gateway requires an explicit `provider/model`, and OpenAI an OpenAI model ID, here or on each agent. |
| `--runner <name>` | `anthropic` (default), `codex`, `gemini`, `gateway`, `openai` or `auto`. See [Runners](/megaswarm/runners). |
| `--structured-mode <mode>` | `two-stage`, `submit-tool` or `single-stage`. Defaults to `two-stage` for Anthropic/Gemini and `submit-tool` for Gateway and OpenAI. See [Runners](/megaswarm/runners). |

## `megaswarm discuss`

```bash
megaswarm discuss "Should retries share the original token budget?" --dry-run
megaswarm discuss "Should retries share the original token budget?" --budget 100k
megaswarm discuss "Should retries share the original token budget?" --models claude,neon,astra --json
```

Three models give independent proposals. Each questions the other two, receives the two questions addressed to it and explains whether it changed its position. The third model then reads the whole exchange in a fresh context. Its recommendation includes common ground, remaining disputes and a concrete next step. A complete discussion has ten agent calls across four phases. Each agent may make several provider requests.

| Seat | Default alias | Model ID | Connection |
|---|---|---|---|
| A | `neon` | `gemini-4-neon` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| B | `astra` | `gpt-6.3-astra` | Signed-in Codex CLI |
| C | `claude` | `claude-opus-5-5` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or a [browser sign-in](/megaswarm/runners#sign-in) |

Use `--models` with exactly three comma-separated aliases or model IDs. The order sets seats A, B and C. The default `--runner auto` routes each model individually. For `--runner gateway`, supply three explicit `provider/model` IDs and set `AI_GATEWAY_API_KEY`. The participants have read-only project access and receive each other's contributions. Only use providers you trust with the topic and relevant project context.

Progress previews go to stderr. The terminal report pairs each question with its answer. With `--json`, stdout contains `topic`, `panel`, `openings`, `challenges`, `replies` and `synthesis`. For example, `challenges.B.A` is B's question for A and `replies.A.answers.B` is A's response.

The command accepts `--budget`, `--concurrency`, `--cwd`, `--state-dir`, `--structured-mode` and `--dry-run`. The same viewer flags as `run` apply. A missing answer stops the workflow. Inspect the failed agent with `megaswarm inspect <runId> --compact` and resume with `megaswarm run --resume <runId> --runner auto`. Use the original runner and directory flags. Successful calls are reused and the resumed run prints JSON.

When the run finishes, the open browser tab keeps the timeline and agent details. Below the timeline, **Overview** shows the recommendation, next step, common ground and remaining disagreements. Select a model to compare its initial and final positions and read each challenge alongside its reply. Expand **Raw JSON and log** for the technical record.

Megaswarm also saves a standalone copy in `<state-dir>/runs/<runId>/discussion.html`. A dry run opens that file in the browser. To update a saved report without calling the models again, run `megaswarm viz <runId> --out discussion.html`. Keep the file private if the discussion involves private code.

### Project connections

In automatic mode, `megaswarm discuss` reads the optional file `<cwd>/.megaswarm/discuss.json`. This example sends Neon and Claude through Vercel AI Gateway and runs Astra on the desktop Codex CLI.

```json
{
  "codex": "desktop",
  "gateway": {
    "neon": "google/gemini-4-neon",
    "claude": "anthropic/claude-opus-5.5"
  }
}
```

Only aliases listed in `gateway` and their matching provider/model IDs use Gateway. Those requests share project context with Vercel and use the Gateway account's credits. The key comes from `AI_GATEWAY_API_KEY` in the shell, falling back to that one setting in `<cwd>/.env.local`. Keep secrets out of the JSON file. The normal direct connections apply to the remaining participants.

Omit `codex` to use the executable on your shell path. The `desktop` setting uses `CODEX_APP_RUNTIME_CLI_PATH` from the environment or the CLI bundled with ChatGPT in `/Applications` on macOS. This is useful when the standalone CLI is too old for a particular model. Keep the same profile when resuming a discussion.

## `megaswarm replay`

```text
megaswarm replay <runId> [--from <node>] [script.js] [options]
```

Time-travel replay: forks upstream `ok` cached agents from `<runId>` into a brand-new `runId` and re-executes live from `<node>` onward, leaving the original run directory untouched for comparison and audit. Select a node by unique label or unique key prefix, by index (`#index` or `index`), or by `phase:<title>` for the first node in that phase. Pass an edited `script.js` to reuse eligible upstream calls. [Board participants](/megaswarm/agents-and-tools#shared-message-boards) always run again, including before `--from`. Accepts the same viewer, runner, model, budget, args and directory flags as `megaswarm run`.

Call indexes start at zero. For example, `megaswarm replay <runId> --from '#1'` starts at the second call of the latest attempt, including calls served from cache. Quote the selector so the shell preserves the `#`. If Megaswarm cannot verify the [call order](/megaswarm/runs#time-travel-replay), wait for the run to finish or resume it first.

## `megaswarm runs`

Lists the runs stored in a directory, newest first. `megaswarm ls` is the same command.

```text
megaswarm runs [--limit <n>] [--cwd <dir>] [--state-dir <dir>]
```

Each line shows the run id, its status (`done`, `failed`, `running` or `interrupted`), the workflow name, the duration, agent counts and token usage. An interrupted run is one whose process was killed; the line below it is the command that resumes it. A replay counts seeded agents, but their tokens are charged only to the run that originally executed them.

## `megaswarm show`

```text
megaswarm show <runId> [label-or-live-id] [--compact] [--full] [--json] [--cwd <dir>] [--state-dir <dir>]
```

Without a label, lists the run's agents, outcome and latest recorded live activity. A live agent can be selected by label or numeric id. Recorded activity can be stale if its process died. For completed agents, a label or key prefix prints the trace, result, error and message audit. Passing `--compact`, `--full`, or `--json` delegates to `megaswarm inspect`.

## `megaswarm inspect`

```text
megaswarm inspect <runId> [label-or-key] [--compact] [--full] [--json] [--cwd <dir>] [--state-dir <dir>]
```

Produces a diagnostic summary designed for coding agents diagnosing failures without bloating their context window. With `--compact`, includes only failed (`null` / `skipped`) nodes with their prompt and schema previews, error, failed tool calls, raw/final text, and the most relevant upstream completed nodes (prioritizing upstream results referenced inside failing prompts). Pass `--full` for complete workflow arguments, recorded prompts, schemas and outputs. Markdown reports display recorded schemas in fenced JSON blocks. Older failures may have only an event preview. Agent counts and upstream state reflect the latest attempt, including cache hits. A label, `#index`, or key prefix selects from that attempt first, then from earlier rows if needed. Pass `--json` for structured output.

For shared boards the report lists members, read calls, automatic notices and recent posts with their readers. `--compact` shows up to five posts per relevant board, the default shows up to twenty and `--full` includes all posts. Selecting a historical key shows its own attempt.

Live instructions are sent through `WorkflowMessage` on the owning MCP connection or the library's `sendMessage` handle, not through a separate CLI process.

## `megaswarm eval`

```text
megaswarm eval <script.js> --cases <file.json|jsonl> [--grader <file.js>] [--name <evalId>]
             [--from-eval <evalId>] [--from <node>] [--only <id,...>] [--limit <n>]
             [--case-concurrency <n>] [--json] [run options]
megaswarm eval diff <run-a> <run-b> [--json] [--fail-on-regression] [--cwd <dir>] [--state-dir <dir>]
megaswarm eval ls [--limit <n>] [--json] [--cwd <dir>] [--state-dir <dir>]
```

Runs a workflow across a JSON or JSONL case dataset, grades each case via declarative `expect` rules (`equals`, `match`, `contains`, `notContains`, `regex`) or a custom ESM `--grader` module, and saves the eval record under `<state-dir>/evals/<evalId>/eval.json`.

Pass `--from-eval <prevEvalId>` (optionally paired with `--from <node>`) to time-travel replay every matching case from an earlier eval run so eligible upstream agents are served from cache. Compare any two eval runs—or two individual workflow `runId`s—with `megaswarm eval diff <run-a> <run-b>` to see score delta, fixed vs. regressed cases, token/cost delta, and `[CACHE HIT]` ratio.

Eval prices each live call at the model its runner reported sending, which the run records on the call's `agent_end` event. A model set on the runner itself (`new GeminiRunner({ model })`, `new CodexRunner({ model })`, a custom `route`) is therefore priced as what ran, not as what the workflow asked for. When the Codex configuration picks the model, the runner records the one that the Codex app-server names. `codex exec` does not name it; the runner then records `model: null`, and the call has no estimate. When no model was recorded at all, eval falls back to the requested model, resolved through default routing. That is the case for a custom runner that does not set `RunResult.model` and for runs recorded before the model was recorded. Journal cache hits cost zero. If any live tokens have an unknown or unpriced model, the case and suite estimates are `null`. Without a `run_start` event, eval uses live journal rows for token usage and reports `null` cost for nonzero usage. Case and suite costs are each rounded to six decimal places after summing. The summary and `eval ls` show the resolved default model or `(runner default)` when the runner chooses it internally. That label is worked out from the run's default model and the runner's class, not from the recorded calls, so it does not show a model set on the runner itself. The built-in `MODEL_PRICES` table is a reference snapshot in USD per million tokens. The programmatic `prices` option overrides entries by model ID.

The diff lists cases with edited arguments or expectations under **Changed Cases** and excludes them from `--fail-on-regression`. Changed cases that fail include the reason when available and an inspect command. Older records without case hashes and individual workflow runs are compared by status.

## `megaswarm viz`

```text
megaswarm viz <runId> [--port <n>] [--no-open] [--out <file.html>] [--widget] [--cwd <dir>] [--state-dir <dir>]
```

Reopens the timeline for a saved or active run. This standalone viewer follows the run until you press Ctrl-C. Shared boards add a **Board** tab. Select a dot on an agent bar to jump to a post. See [Runs, resume and budget](/megaswarm/runs).

## `megaswarm gc`

```text
megaswarm gc [--delete] [--force] [--cwd <dir>]
```

Lists the worktrees and `wf/*` branches that writing agents left behind. `--delete` removes clean worktrees and merged branches. `--force` also removes worktrees with uncommitted work and unmerged branches. What a run that is still going uses is listed separately and never removed.

## `megaswarm mcp`

```text
megaswarm mcp [--cwd <dir>] [--state-dir <dir>] [--tools-dir <dir>] [--budget <n>] [--concurrency <n>]
            [--model <model>] [--runner <name>] [--structured-mode <mode>] [--dry-run]
            [--no-viz] [--no-open] [--port <n>]
```

Serves Megaswarm as an MCP server over stdio. Each `Workflow` and `WorkflowReplay` opens its own timeline by default. `WorkflowResult` includes `vizUrl` when the live viewer or saved report is available in this session. The viewer flags apply to all runs on the connection. See [Claude Code](/megaswarm/claude-code).

Here `--budget` is one pool for the whole session: every run the server starts spends from it.

The server exits when its client disconnects or is gone. Runs in progress are stopped, and their journals stay for resume.

## Environment

| Variable | Used for |
|---|---|
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | The Claude runner. Not needed after a [browser sign-in](/megaswarm/runners#sign-in). |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | The Gemini runner (`--runner gemini` and Gemini models in `--runner auto`). |
| `AI_GATEWAY_API_KEY` | The Vercel AI Gateway runner (`--runner gateway`). |
| `OPENAI_API_KEY` | The OpenAI runner (`--runner openai`). |
| `CODEX_APP_RUNTIME_CLI_PATH` | The Codex CLI that `megaswarm discuss` uses when `.megaswarm/discuss.json` sets `"codex": "desktop"`. |

## Exit status

`megaswarm run` exits with 0 when the script returns, and with a non-zero status when the script fails, the run is stopped or the arguments are wrong.
