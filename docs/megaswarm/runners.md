---
title: "Runners"
description: "Run agents on Claude, Codex, Gemini, OpenAI, or models through Vercel AI Gateway."
icon: "server"
---

A runner is what executes one agent. Choose one with `--runner` or the `runner` option of `run()`.

| Runner | Agents run on | Needs |
|---|---|---|
| `anthropic` (default) | The Claude API | A [browser sign-in](#sign-in) or `ANTHROPIC_API_KEY` |
| `codex` | The Codex CLI, one process per agent | Codex CLI installed and signed in |
| `gemini` | The Google Gemini Interactions API (`@google/genai`) | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) |
| `gateway` | Models through Vercel AI Gateway | `AI_GATEWAY_API_KEY` and a `provider/model` ID |
| `openai` | OpenAI models, directly through the Responses API | `OPENAI_API_KEY` and an OpenAI model ID |
| `auto` | Direct Claude, Gemini, or Codex, chosen per agent by its model | Whatever the models in the script need |

`--dry-run` overrides every runner with a fake that answers from the schema and needs no API key.

## Claude

```bash
megaswarm run review.js --model claude-sonnet-5-5
```

The run's model defaults to `claude-opus-5-5`. Set it with `--model`, or per agent with `opts.model`.

The short names `fable`, `opus`, `sonnet` and `haiku` stand for the current model of each family: `claude-fable-5-2`, `claude-opus-5-6`, `claude-sonnet-5-6` and `claude-haiku-5-5`. A later version of Megaswarm can move a name to a newer model. Answers that were saved under a name are still reused then; use a full ID when the exact model matters. The models behind `fable` and `opus` require 30-day data retention. An organization without it gets an error for them and can use `claude-opus-5-5`.

### Sign in

You do not have to create an API key. Install [`ant`](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart), Anthropic's command line tool, and sign in once:

```bash
ant auth login
```

A browser tab opens where you sign in to the Claude Console and choose a workspace. Megaswarm then finds the sign-in by itself and renews it while it runs. After some weeks it ends, and the agents' error tells you to sign in again.

- **Cost.** The agents are billed to your Console organization at API prices, as with a key. The Console is separate from claude.ai: a Claude subscription does not pay for the agents. Max, Ultra and Team plans do include [monthly API credits](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers) that you can claim for your organization.
- **What is used first.** `ANTHROPIC_API_KEY`, then `ANTHROPIC_AUTH_TOKEN`, then the profile that `ANTHROPIC_PROFILE` names, then workload identity federation, then the sign-in.
- **Where it is kept.** In a file in your home folder, not in the environment. An agent with the `shell` tool can read files in your home folder, and so also this one.
- **Claude Code.** It keeps a login of its own. When Claude Code says that login is about to expire or has ended, run `/login` there before you go on. Otherwise it can switch to this sign-in without asking, which sends the conversation to your Console organization and bills it.

### Limits

Limits for one agent: at most 40 model turns, and 16,000 output tokens per request.

- **Turns.** Shortly before the last one the agent is told to finish with what it has, a writer to commit first. An agent that still calls tools on its last turn returns `null`.
- **Long replies.** A reply cut off by the token limit is continued once, with a limit of 32,000. If that is cut off too, the agent returns `null`, and the text is kept in the journal as `raw`. A reply cut off by a full context window also gives `null`.
- **Overload.** A 429, 5xx or connection error is tried again with growing waits, at least as long as the server asks and for up to 3 minutes in all. The agent keeps the turns it finished, and its concurrency slot. In library calls, `retryDelayMs` sets the first wait and `maxRetryMs` the total.

Prompt caching is on. The system prompt and tool definitions are cached across agents, and each agent's transcript is cached across its turns.

Live follow-up instructions are added before the next safe model request. A tool already in progress is allowed to finish; its result stays in order and the tool is not repeated. Undelivered messages fail when the agent ends or is cancelled. Public activity reports model turns and tool execution without exposing internal reasoning.

### How a structured answer is obtained

When an agent has a `schema`, the runner has three ways to get the answer. Choose with `--structured-mode` or `new AnthropicRunner({ structuredMode })`.

| Mode | How it works |
|---|---|
| `two-stage` (default) | The agent works and answers in prose. A second request then asks for the answer in the schema. |
| `submit-tool` | The agent gets one more tool, `__megaswarm_submit_result`, and hands in its answer by calling it. There is no second request. |
| `single-stage` | The schema is applied to the agent's own requests. There is no second request, but everything the agent writes must fit the schema. |

`two-stage` pays for the agent's whole transcript a second time, uncached. In a small measurement on one review task the other two modes cost about 30% less. The default has not changed because answer quality has not been compared yet; the measurement is in the project's [decision notes](https://github.com/yigitokar/maestro/blob/main/docs/decisions.md) (in Turkish).

## Codex

```bash
megaswarm run review.js --runner codex --concurrency 4
```

Each agent is its own Codex process, so memory use grows with `--concurrency`. Normal workflow calls use `codex app-server`, which accepts live instructions through `turn/steer` and reports tool activity and token usage. The app-server is an experimental part of the Codex CLI. If the installed CLI does not have it, Megaswarm says so in the log and runs the agents with `codex exec`; they work as before but cannot receive live messages (`canMessage: false`). A delivered message means Codex accepted it for the active turn; a message racing with completion can fail.

Direct `CodexRunner.run()` calls without the host message hook use legacy `codex exec`. The `ignoreUserConfig` and exec-only `extraArgs` options also retain that transport. These calls still report available activity but cannot accept messages (`canMessage: false`).

How Codex agents differ from Claude agents:

- **Model.** The order is: the model given to `new CodexRunner({ model })`, then the run's or agent's model, then your Codex configuration's default. A Claude model, by ID or by short name, is never sent to Codex, so Megaswarm's default model does not override your Codex default. Reports show the model that the app-server names, or `Codex default` when Codex does not say which one it used (`codex exec`).
- **Effort.** `low`, `medium`, `high` and `xhigh` pass through. `max` is sent as `xhigh`. Without an effort, your Codex default applies.
- **Tools.** Codex uses its own shell tools in place of Megaswarm's built-ins. A read-only agent runs in Codex's `read-only` sandbox, an isolated agent in `workspace-write`.
- **Your own tools.** Custom tools are served to Codex through a temporary MCP server named `megaswarm_tools`, and Codex calls them without asking for approval. The tool code runs in Megaswarm's process. Turn this off with `new CodexRunner({ customToolsMcp: false })`.
- **Commits.** A Codex agent does not commit: its sandbox keeps `.git` read-only. After a successful isolated agent that was given a write tool, the runner commits the changes itself with your git identity and a message that starts with `megaswarm(codex): `. A failed agent is not committed, and its worktree is kept.
- **Isolated agents without a write tool.** Codex can change files in the worktree whatever `tools` says, but only a write tool (`edit_file`, for example) gives the agent a branch. Without one, its changes stay uncommitted in the worktree, which is kept, and the run log says where.
- **Structured answers.** There is one attempt, with no second try. Codex has to answer with every property of the schema, so an optional one may be `null` instead; Megaswarm takes those nulls out before your script sees the answer.
- **Limits.** The per-turn and per-request limits of the Claude runner do not apply. App-server cumulative token updates are reported as deltas; legacy exec reports usage on turn completion, which can cover several model calls.
- **Clean subagents ("dry mode").** By default, each Codex agent runs with the MCP servers of your Codex configuration switched off and with ambient Codex features disabled (`plugins`, `apps`, `browser_use`, `computer_use`, `image_generation`, `in_app_browser`, `skill_search`, `multi_agent`, and related plugin/skill flags) via `-c features.<name>=false`. This keeps startup fast, keeps your MCP servers out of the agents, and stops Codex from spawning nested agents outside Megaswarm's budget. The servers are switched off by name (`-c mcp_servers.<name>.enabled=false`), because Codex merges `-c mcp_servers={}` into your configuration and removes nothing. The runner reads the names from `codex mcp list --json` once and reuses them for a few minutes; that delays the first agent by a couple of seconds. If the list cannot be read, the agents run with your servers and the run log says so. A server whose name contains a dot or `=` cannot be switched off this way and stays on, which the run log also says. Megaswarm's own `megaswarm_tools` bridge stays on. Pass `minimal: false` to `new CodexRunner({ minimal: false })` to inherit your full Codex MCP and feature configuration.
- **Configuration.** The rest of your Codex configuration file is read as usual: model, providers, sandbox and approval settings. Pass `ignoreUserConfig: true` to the runner to skip the file; your MCP servers are then not listed, since none are loaded.

An agent's result requires a completed turn and valid final output. App-server is closed deliberately after completion; legacy exec additionally requires a successful process exit and no subsequent failure. Public progress is not a final answer. Stopping a run also stops the processes Codex started.

## Vercel AI Gateway

Set `AI_GATEWAY_API_KEY` in the process environment, then select a model:

```bash
megaswarm run review.js --runner gateway --model openai/gpt-5.4
megaswarm mcp --runner gateway --model openai/gpt-5.4
```

Use the exact `provider/model` ID from the [live catalog](https://ai-gateway.vercel.sh/v1/models). Gateway has no implicit model default: set `--model` or provide `opts.model` on every agent. Direct Claude model names are not converted to Gateway IDs.

The workflow default and per-agent selection work together:

```js
export const meta = { name: 'gateway-review', description: 'Review with two models' }

const findings = await agent('Review src/journal.ts.')
return agent(`Verify these findings: ${findings}`, { model: 'anthropic/claude-sonnet-4.6' })
```

Run this with `--model openai/gpt-5.4`: the first agent inherits that model and the second uses Claude through the same Gateway key. In library calls, set the default with `run({ model, runner: new GatewayRunner() })`. An explicit `new GatewayRunner({ apiKey })` overrides the environment key.

The runner reuses the existing SDK and tool loop through Gateway's [Anthropic-compatible Messages API](https://vercel.com/docs/ai-gateway/sdks-and-apis/anthropic-messages-api). Usage accounting, aborts, retries, worktree isolation, and turn limits follow the Claude runner. The budget still counts output tokens, not Gateway spending.

Schema answers default to `submit-tool`, which returns the result through a schema-validated tool call. Override it with `--structured-mode` or `new GatewayRunner({ structuredMode })`. Choose a language model that supports tool calling; support for native structured outputs and `effort` varies by model.

When using the MCP server from Codex, make `AI_GATEWAY_API_KEY` available in Codex's environment and register it:

```bash
codex mcp add megaswarm -- megaswarm mcp --runner gateway --model openai/gpt-5.4
```

The host remains Codex, while workflow agents are billed through Gateway. Gateway mode sends every agent to Gateway; `auto` routes only between direct Claude, Gemini and Codex.

## Gemini

Set `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), then run with `--runner gemini`:

```bash
megaswarm run review.js --runner gemini --model gemini-4-hydrogen
megaswarm mcp --runner gemini --model gemini-4-carbon
```

`GeminiRunner` uses the official `@google/genai` Interactions API with client-side step history (`store: false` by default), preserving thought signatures across turns while keeping repo contents off remote retention.

- **Model.** Defaults to `gemini-4-hydrogen` when `--model` is omitted (Megaswarm's Claude default is ignored, like Codex). Supports `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`, `gemma-4-31b-it`, and strips an optional `google/` prefix.
- **Effort.** `low`, `medium` and `high` map directly to Gemini `thinking_level`; `xhigh` and `max` map to `high`.
- **Structured answers.** Supports `two-stage` (default), `submit-tool`, and `single-stage` via `--structured-mode` or `new GeminiRunner({ structuredMode })`.
- **PDF input.** A node's `pdfs` option sends PDF documents inline. See [PDF documents](#pdf-documents).
- **Tools, isolation, live messages, usage.** Built-in read/write tools, custom `.megaswarm/tools/*.js`, worktree commit reminders, live follow-up instructions (`canMessage: true`), and per-turn cached input and thought token accounting all follow the Claude runner.

### PDF documents

A Gemini node can read PDF documents directly through its `pdfs` option: an array of base64-encoded PDF files, without a `data:` prefix. Each one goes to Gemini as its own `application/pdf` document block, in the order given, before the prompt text.

To compare two PDFs, encode their bytes into a JSON argument file. The file can hold documents too large for a shell argument.

```bash
node --input-type=module -e 'import { readFileSync } from "node:fs";
  console.log(JSON.stringify({ pdfs: process.argv.slice(1).map(p => readFileSync(p).toString("base64")) }))' \
  original.pdf revised.pdf > reports.json
megaswarm run compare.js --runner auto --args-file reports.json
```

```js
export const meta = { name: 'compare', description: 'Compare two editions of a report' }

return agent('List the material changes from the first report to the second.', {
  label: 'compare-pdfs', model: 'gemini-4-hydrogen', pdfs: args.pdfs, tools: [],
})
```

- **Cache.** The documents' contents and order are part of the cache key, so replacing a PDF makes that node run again on resume.
- **Storage.** Like any workflow argument, the documents are saved in the run directory's `args.json`. The journal keys on a hash of them, and a failed node keeps its full call, documents included, for `megaswarm inspect`.
- **Other runners.** Claude, Codex, Vercel AI Gateway and OpenAI nodes fail with `PDF inputs require the Gemini runner`. With `--runner auto`, give the node a `gemini-*` model.
- **Validation.** `agent()` throws at the call site when `pdfs` is not an array of base64 strings, for example when it is given a file path.

## OpenAI

Set `OPENAI_API_KEY` in the process environment, then select a model:

```bash
megaswarm run review.js --runner openai --model gpt-6.2-astra
megaswarm mcp --runner openai --model gpt-6.2-astra
```

Agents call the [OpenAI Responses API](https://platform.openai.com/docs/api-reference/responses) with your key and are billed to your OpenAI account. No Vercel account and no Codex CLI are involved, and agents use Megaswarm's own tools, the same as Claude agents.

The model has no default: set `--model` or `opts.model` on every agent. A Gateway-style ID such as `openai/gpt-6.2-astra` is accepted and sent as `gpt-6.2-astra`. A Claude or other provider's model is rejected. In library calls, use `run({ model, runner: new OpenAIRunner() })`; `new OpenAIRunner({ apiKey })` overrides the environment key, and `baseURL` points it at another server that speaks the Responses API.

How OpenAI agents differ from Claude agents:

- **Requests.** Each request carries the whole transcript and is sent with `store: false`, so OpenAI keeps no conversation state. Reasoning items come back encrypted and are passed back on the next turn. If a model refuses that, the runner stops asking for them.
- **Caching.** OpenAI caches repeated prefixes on its own. Cached tokens are reported as `cache_read_input_tokens`.
- **Effort.** Every value, `low` through `max`, is sent unchanged as `reasoning.effort`. Which values a model accepts depends on the model; check its page in OpenAI's model list.
- **Structured answers.** The default is `submit-tool`, as with Gateway. `two-stage` and `single-stage` use OpenAI's strict JSON schema output. Every mode checks the answer against your original schema.
- **Retries.** As for Claude, except that a 429 for an exhausted quota is not tried again. `maxRetries` limits the number of tries (default 8).

Limits, live follow-up messages, the writer's commit reminder and the one continuation after the output limit work as for Claude.

## Claude, Gemini and Codex in one run

```bash
megaswarm run review.js --runner auto
```

With `auto`, each agent goes to a runner by its model name:

- `claude-*`, `anthropic/*` and the short names `fable`, `opus`, `sonnet` and `haiku` go to Claude.
- `gemini-*`, `gemma-*` and `google/*` go to Gemini.
- Everything else goes to Codex. Use a model name your Codex account accepts.

```js
const context = await agent('Summarize the full repository layout.', { model: 'gemini-4-hydrogen', label: 'ingest' })
const findings = await agent(`Find bugs using this map:\n${context}`, { model: '<a-codex-model>', schema: FINDINGS })
const verdict = await agent(`Judge these findings: ${JSON.stringify(findings)}`, { model: 'claude-opus-5-5' })
```

All three runners share one journal, one concurrency limit, one budget and one worktree pool.

In a library you can supply your own rule:

```ts
import { RoutingRunner, run } from 'megaswarm';

const runner = new RoutingRunner({
  route: (model) => (model.startsWith('gemini-') ? 'gemini' : model.startsWith('claude-') ? 'anthropic' : 'codex'),
});
await run({ scriptPath: 'review.js', runner }).promise;
```
