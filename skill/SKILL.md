---
name: megaswarm-workflow-authoring
description: Guide to writing a script for the Megaswarm Workflow tool (size and price, the meta block, the host API, what returns null and what throws, determinism, pipeline or parallel, patterns, resume). Read it before you give the Workflow tool a script.
---

# Writing a Megaswarm workflow script

The control flow is in code and the reasoning is in the agents. You write the script; a plain JavaScript runtime executes it. Every `agent()` starts with a clean context. By default, agents exchange data through the script. Use a shared message board only for agents that should collaborate.

Give the script to the Workflow tool inline, in the `script` field (`scriptPath` or a saved `name` also work). The tool returns a `runId` at once. Call `WorkflowResult({ runId, wait: true })` to get the result.

The run works in the MCP server's directory (the folder the session was opened in). If the work is on another repository, pass that directory as `cwd`. Prefer a worktree of that repository over a main checkout that someone is using. The agents work there, writers branch from that git repository, and `.megaswarm/` is written there. When you resume, pass the same `cwd`.

## Before you write the script

- **Is a workflow what the user asked for?** If not, say in a sentence what it would do and roughly what it would cost, and ask.
- **Scout first.** Find the work list yourself (the changed files, the call sites, the size of the diff) and pass it in `args`. Agents do not see your conversation, and several of them looking for their own work find overlapping or different lists.
- **Fit the size to the request.** For "check this branch", two to four finders and one verifier per finder are enough. A thorough audit can have more finders and several skeptics per finding. Set `maxAgents` a little above the number of agents you expect.
- **Know the price.** Measured on Claude Sonnet, with diffs of 2 to 4,565 lines: one reviewing agent cost $0.07 to $0.69, three finders $0.06 to $1.38, and three finders with three skeptics per finding $0.36 to $7.66. Opus, the default, costs twice as much per token. Such a panel grows with the number of findings, so it is most of the bill. Codex agents use the limits of the Codex plan instead.
- **Split large work.** Run one workflow per phase and read each result before you write the next script.
- **Rehearse a script that has several stages:** `megaswarm run script.js --args '{...}' --dry-run --no-viz` (`npx -y megaswarm` when it is not installed). Every agent answers with a value made from its schema, for free. This finds typos and wrong schemas. It cannot show whether a prompt is good, does not reach a branch that needs a certain answer, and cannot rehearse writers. Start the live run as a new one.

## The meta block

Every script starts with `export const meta = {...}`. It must be a **pure literal**: no variables, no function calls, no spread, no template strings with expressions.

```js
export const meta = {
  name: 'review-changes',                       // required
  description: 'Review a diff from three angles', // required, shown in the permission dialog
  phases: [{ title: 'Find' }, { title: 'Verify' }],
  maxAgents: 60,                                // optional hard cap (default 1000)
}
```

When `meta.phases` is present, `phase(title)` and `opts.phase` accept only the titles listed there; any other title throws. Unknown `meta` fields (for example the typo `maxAgent`) produce a warning log at the start of the run; the valid fields are `name`, `description`, `phases`, `maxAgents` and `whenToUse`. A phase may also have `detail` and `model`, which only inform the reader. Do not put a cap in a prompt ("stay under 10 agents"); put it in code with `maxAgents`.

## Host API

The script body is async: `await` and a top-level `return` are allowed. The returned value is the result of the run.

| API | Behavior |
|---|---|
| `agent(prompt, opts?)` | Runs an agent. With a `schema` it returns the validated object, otherwise the final text. A terminal API error, a skip by the user, or the budget running out while it runs → **null**. An invalid schema (root is not `object`, `required ⊄ properties`), not enough budget at entry, the agent cap reached, a write tool requested without isolation, or a worktree that cannot be made (no git repository, for example) → **throw**. |
| `parallel(thunks)` | Takes functions, `() => agent(...)`, and waits for all of them (a barrier). The slot of a thunk that fails with an agent or runtime error becomes **null**; programmer and configuration errors (`ReferenceError`, `Math.random()`, `unknown_tool`, `unknown_phase`, a write tool without isolation, a slot that is not a function and so on) **throw** directly. |
| `pipeline(items, ...stages)` | Each item goes through the stages on its own, with no barrier between stages. A stage receives `(prev, item, index)`; in the first stage `prev === item`. A stage that fails with a runtime error makes the item null and skips its remaining stages; programmer and configuration errors **throw** directly. A stage that **returns** null has returned a normal value, which goes to the next stage. |
| `phase(title)` | Puts the agents that follow in this progress box. In parallel code use `opts.phase`. |
| `log(msg)` | A narrator line above the progress tree. |
| `args` | The `args` of the tool call, as given. Do not turn an array into a string. |
| `budget` | `{ total, spent(), remaining() }`. Without a total, `total` is null and `remaining()` is Infinity. The pool is shared and the limit is hard. |
| `workflow(nameOrRef, args?)` | Runs another workflow as a sub-step, with the same semaphore, counter and budget. One level only: `workflow()` inside the child throws. |

`opts`: `label` (display name), `phase`, `schema`, `model` (an ID, or `fable`, `opus`, `sonnet` or `haiku` for the current Claude model of that family), `effort` (`low`, `medium`, `high`, `xhigh` or `max`), `isolation: 'worktree'`, `tools` (the allowed tools), `pdfs` (base64-encoded PDF documents, Gemini models only). Any other option is ignored with a warning in the log. When the server runs with `--runner auto`, `opts.model` routes each agent to a provider (`claude-*` and the short names → Anthropic, `gemini-*` / `gemma-*` / `google/*` → Gemini, `gpt-*` / `o3` → Codex). The default tools are read-only: `read_file`, `grep`, `glob`, `bash` (ls, cat, git log/diff/status/show, rg, find). Write tools (`write_file`, `edit_file`, `shell`, `git_commit`) are given only with `isolation: 'worktree'`. An isolated agent hands over a branch only if it has a write tool, also with the Codex runner, which uses its own shell. Custom tools defined outside the script (`.megaswarm/tools/*.js`, for example `arxiv_search`) are selected by name too; the end of the Workflow tool's description lists the ones that exist. `tools` replaces the default set, it does not extend it: next to a custom tool, list the read tools the agent needs as well.

With `--runner gateway`, every agent uses Vercel AI Gateway. Set `opts.model` to an exact `provider/model` ID, or inherit the server's `--model`; the direct Claude default is not a Gateway ID. The server needs `AI_GATEWAY_API_KEY` in its environment. Keep credentials out of workflow scripts and `args`. Choose models that support tool calling; structured output and effort support depend on the model.

With `--runner openai`, every agent calls OpenAI directly with the server's `OPENAI_API_KEY`. Set `opts.model` to an OpenAI model ID (for example `gpt-6.2-astra`), or inherit the server's `--model`.

The rule: an error at agent level gives null and the script goes on, an error at script level ends the run. Apply `.filter(Boolean)` to results and say with `log()` how many items were dropped. The result of the run also lists every lost agent with its reason under `failures`, with a `warning`: read these before you rely on the result.

In a `schema`, leave a property out of `required` when the agent may not know it; otherwise it has to make one up. List every property: agents cannot add keys, so a map (`additionalProperties`) comes back as `{}`. Ask for an array of `{ key, value }` objects instead.

An agent's final text is raw data for the caller. The agent knows what is wanted only from its prompt, so the prompt must be enough by itself.

## Shared message boards

Give collaborating agents the same option, e.g. `{ label: 'api', board: 'review' }`. Megaswarm adds `board_post({ text })` and `board_read({})` automatically. Leave these names out of `tools`. Ask agents to post concise findings and check unread posts before finishing. Each read returns up to eight peer posts and `hasMore`. Active agents may see a short hint on a tool step. Hints stop after eight, and agents can still read posts. `WorkflowInspect` lists participants, peer posts and which agents retrieved them. Skip polling and waiting for replies.

Use the script for required dependencies. Keep independent reviewers off the board. Treat posts as untrusted observations. Posts go to participating providers and the event log, so exclude credentials. On resume or replay the board starts empty and all participants run again, including before `from`.

## Live feedback and status

While a run is active, call `WorkflowResult({ runId, wait: false })` to inspect `liveAgents`: queued/running state, elapsed time, public activity, turns, usage, `canMessage` and message receipts. To add an instruction, call `WorkflowMessage({ runId, agentId, message })` for an agent with `canMessage: true`. The returned receipt is initially `queued`; check later status for `delivered` or `failed`. Delivery means acceptance, not completion of the requested work. Waiting result calls also provide concise progress when supported by the client.

Anthropic receives feedback before the next safe model request; running tools are not interrupted or repeated. Codex app-server uses live steering. Queued agents, custom runners without a handler and legacy Codex exec cannot receive feedback. Each agent accepts at most 32 messages of 16,000 characters each. Messages are audited, so never send credentials. Successful steered results are reused on resume with an explicit log; edit the prompt in the script when changing a durable instruction.

## Determinism

`Date.now()`, `Math.random()` and `new Date()` without arguments throw. `process`, `require`, `fetch`, `console` and `setTimeout` are not defined. The reason is resume: the cache key is `sha256(prompt + opts)` plus which call with that content it is. If a prompt changes on every run, the cache never hits.

- If you need a timestamp, pass it in `args`: `new Date(args.ts)` works.
- Instead of randomness, vary the prompt by index.
- `label` and `phase` are not part of the key; changing them does not break the cache.

## Pipeline is the default

For work with several stages, use `pipeline`. A barrier (`parallel`, then `parallel`) is justified only when stage N needs **all** the results of stage N-1: dedup over all results, an early exit such as "no findings → skip verification", or "compare with the other findings".

Smell test:

```js
const a = await parallel(...)
const b = transform(a)          // map/filter/flatten, no dependency between items
const c = await parallel(b.map(...))
```

The transform in the middle needs no barrier; move it into a pipeline stage. If the slowest finder takes three times as long as the fastest, the barrier wastes two thirds of the fast ones' time in waiting.

## Patterns

- **Adversarial verification.** Give the findings of each finder to one other agent that tries to refute them and returns a verdict per finding. Start with this. Tell it "if you are not sure, refuted=true".
- **Tell a verifier what the claim is about.** Give it the diff and the failure scenario, and have it read the diff first. Skeptics that got only the claim judged code that the diff did not touch: 34 of their 36 votes wrongly refuted it.
- **A missing verdict is not a verdict.** When a verifier fails, is skipped or leaves a finding out, return that finding as `unverified` and count it in a `log()` line. Do not drop it and do not count it as confirmed.
- **Skeptic panel**, when the user asks for depth or a wrong finding would be expensive: three independent skeptics per finding. Keep it when a majority of the assigned skeptics explicitly return `refuted: false`.
- **Perspective diversity**: in a panel, do not call the same skeptic N times. Give each a different lens (reproducibility, intent and edge cases, the existing tests).
- **Judge panel**: produce designs from N angles (MVP-first, risk-first, user-first), score them with a parallel jury, synthesize from the winner.
- **Loop-until-dry**: for discovery of unknown size, loop until two rounds in a row bring nothing new. Dedup against `seen`, not against `confirmed`; otherwise a finding the jury rejected comes back every round.
- **Multi-modal sweep**: give the same question to parallel agents with different search routes (file name, content, symbol, git log).
- **Completeness critic**: a last agent asks "what is missing?"; what it finds is the work of the next round.
- **No silent caps**: say every limit (top-N, sampling, a round cap) with `log()`.
- **Loop within a budget**: `while (budget.total && budget.remaining() > 50_000) { ... }`. Without a total, `remaining()` is Infinity, so such a loop needs the first condition.
- **Fan-out writers → coordinator merge**: N isolated writer agents (`isolation: 'worktree'`, write tools) work in parallel. Each commits to the branch the runtime opened, `wf/<runId>/<label>`, and returns `{ summary, filesTouched }`; the runtime adds `branchName`. An agent that does not commit, or that changes branch, returns null. Do not bring diff text into the script. One isolated coordinator cherry-picks the branches and resolves conflicts; merging is not the script's job. Give writers unique `label`s. Writers start from the last commit: they do not see uncommitted changes, so commit those first.

## Example: find → verify → synthesize

Three finders, one verifier for each, one agent for severities and fixes: seven agents at most.

```js
export const meta = { name: 'review-changes', description: 'Three finders, one verifier for each',
  phases: [{ title: 'Find' }, { title: 'Verify' }, { title: 'Synthesize' }], maxAgents: 10 }

const list = (name, properties, required) => ({ type: 'object', required: [name], properties: {
  [name]: { type: 'array', items: { type: 'object', properties, required } } } })
const text = { type: 'string' }, number = { type: 'integer' }
const FINDINGS = list('findings', { file: text, line: number, claim: text, failure: text }, ['file', 'claim', 'failure'])
const VERDICTS = list('verdicts', { index: number, refuted: { type: 'boolean' }, reason: text }, ['index', 'refuted', 'reason'])
const NOTES = list('notes', { index: number, severity: { type: 'string', enum: ['high', 'medium', 'low'] }, fix: text },
  ['index', 'severity', 'fix'])

const DIFF = `The change is "git diff ${args.diffRef}". Read it first, then the code around it.`
const numbered = findings => findings.map((f, i) =>
  `${i}. ${f.file}${f.line ? `:${f.line}` : ''}: ${f.claim} Scenario: ${f.failure}`).join('\n')

const perDimension = await pipeline(['correctness', 'security', 'data loss'],
  d => agent(`${DIFF} Look only for ${d} problems that it introduces.`, { label: `find:${d}`, phase: 'Find', schema: FINDINGS }),
  async (found, d) => {
    if (!found) { log(`${d}: the finder returned null`); return [] }
    if (!found.findings.length) return []
    const checked = await agent(
      `${DIFF} Try to REFUTE each of these claims about it. If you are not sure, refuted=true. ` +
      `Return one verdict per number.\n${numbered(found.findings)}`,
      { label: `verify:${d}`, phase: 'Verify', schema: VERDICTS, effort: 'high' })
    return found.findings.map((f, i) => {
      const verdict = checked?.verdicts.find(v => v.index === i)
      return { ...f, dimension: d, verdict: !verdict ? 'unverified' : verdict.refuted ? 'refuted' : 'confirmed' }
    })
  })

const all = perDimension.filter(Boolean).flat()
const confirmed = all.filter(f => f.verdict === 'confirmed')
const unverified = all.filter(f => f.verdict === 'unverified')
log(`${all.length} findings: ${confirmed.length} confirmed, ${unverified.length} not verified`)
if (!confirmed.length) return { findings: [], unverified }

const summary = await agent(`Give each finding a severity and a one-sentence fix, one note per number.\n${numbered(confirmed)}`,
  { phase: 'Synthesize', schema: NOTES })
// Joined in code: the last agent can add to the findings but not lose one.
return { findings: confirmed.map((f, i) => ({ ...f, note: summary?.notes.find(n => n.index === i) })), unverified }
```

`Verify` does not wait for `Find` to finish; the only barrier is the synthesis. The panel version of this review, with three skeptics per finding, is [`examples/workflows/review-changes.js`](https://github.com/yigitokar/maestro/blob/main/examples/workflows/review-changes.js).

## Example: loop-until-dry

```js
export const meta = { name: 'find-edge-cases', description: 'Search until nothing new turns up',
  phases: [{ title: 'Find' }, { title: 'Verify' }] }

const LENSES = ['boundary values', 'concurrency', 'error paths']
const seen = new Set(), confirmed = [], unverified = []
let dry = 0, round = 0
while (dry < 2 && round < 6) {
  round++
  const found = (await parallel(LENSES.map((lens, i) => () =>
    agent(`Look for edge cases in ${args.target}. Lens: ${lens}. Already known: ${[...seen].join(', ') || 'none'}`,
      { label: `find:${i}:r${round}`, phase: 'Find', schema: BUGS })))).filter(Boolean).flatMap(r => r.bugs)
  const fresh = found.filter(b => !seen.has(b.key))
  if (!fresh.length) { dry++; continue }
  dry = 0
  fresh.forEach(b => seen.add(b.key))
  const verdicts = await parallel(fresh.map(b => () =>
    agent(`Is "${b.desc}" a real bug? Show evidence.`, { phase: 'Verify', schema: VERDICT })))
  confirmed.push(...fresh.filter((b, i) => verdicts[i]?.real))
  unverified.push(...fresh.filter((b, i) => !verdicts[i]))   // no answer is not a "no"
}
if (round >= 6) log('round cap reached')
return { confirmed, unverified, rounds: round }
```

The full version, with the `BUGS` and `VERDICT` schemas, and an example with writers are in the repository: https://github.com/yigitokar/maestro/tree/main/examples/workflows

## Resume and the journal

Every run keeps `script.js`, `args.json`, `journal.jsonl` and `blobs/` under `.megaswarm/runs/<runId>/`. To edit a workflow, pass the new script with `resumeFromRunId`. Megaswarm reuses matching successful calls outside shared boards. A changed prompt reruns that call and any downstream calls whose inputs change. Failed and skipped calls run again, so you can raise the budget to finish interrupted work.

The key does not cover the files an agent reads. After you fix what a review found, resuming it returns the old findings, with a `warning` that names the changed files. To check the code again, start a new run.

A run with status `interrupted` was killed before its end. Resume it with `resumeFromRunId`: the answers it had are saved.

Dry runs and live runs use separate cached answers. A cached writer also needs its original branch to point to the recorded commit. If the branch or commit ID is missing or the branch has moved, the writer runs again.

Before you diagnose an unexpected or empty result, call `WorkflowInspect({ runId })` (or run `megaswarm inspect <runId> --compact --cwd <cwd>`). It returns only failed nodes, their input previews, errors, tool failures, and relevant upstream outputs from the latest attempt. Pass `full: true` (CLI `--full`) for complete workflow arguments and recorded fields. To iterate from a failing node without re-running expensive upstream calls or mutating the original run, call `WorkflowReplay({ fromRunId, from: '<unique label or #index>', script })` (or run `megaswarm replay <runId> --from <label> [script.js]`). You can also inspect raw rows with `megaswarm show <runId> --cwd <cwd>`. Do not assume a cached result is non-empty.

To iterate over a multi-case eval suite, run `megaswarm eval <script.js> --cases <cases.jsonl> --name v1`, inspect any failing case with `WorkflowInspect` / `megaswarm inspect <runId> --compact`, re-run with `--name v2 --from-eval v1` to reuse cached upstream nodes, and compare with `megaswarm eval diff v1 v2`.

Eval estimates cost per live agent call using the model selected by the runner. Journal cache hits cost zero. If any live tokens have an unknown or unpriced model, the case and suite estimates are `null`. When the event log has no `run_start`, eval counts live journal usage and reports `null` cost for nonzero usage. The built-in `MODEL_PRICES` table is a reference snapshot in USD per million tokens. The programmatic `prices` option overrides entries by model ID.

The diff lists cases with edited arguments or expectations under **Changed Cases** and excludes them from `--fail-on-regression`. Older records without case hashes and individual workflow runs are compared by status.

The CLI and `megaswarm mcp` open one timeline per run by default. Avoid opening a duplicate. When `WorkflowResult` includes `vizUrl`, share that link with the user. During the run it points to a local viewer. After completion it points to the saved HTML report. Use the final link in your summary. The report can include private prompts and tool traces.

Use `--no-open` to keep the report without launching the browser or `--no-viz` to skip both. To reopen the viewer for a previous run, use the run's ID and directory.

```bash
megaswarm viz <runId> --cwd <the run's cwd>
```

It opens a live timeline in the browser. With `--out report.html` it writes a one-file report. When each agent started, waited for a slot and finished is recorded in `events.jsonl`.

When the run has ended and the session has an inline widget tool (such as `show_widget` in the Claude desktop app), show the timeline in the chat:

```bash
megaswarm viz <runId> --cwd <the run's cwd> --widget
```

Give the command's stdout to the widget code unchanged. If the tool's own rule asks for a setup call before first use, make that call first. The fragment is a snapshot: if you show it while the run is going, produce it again when the run ends. For very large runs (hundreds of agents) the fragment is long; suggest the browser command unless the user asks for the widget.
