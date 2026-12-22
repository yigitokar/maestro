---
title: "Runs, resume and budget"
description: "What a run leaves on disk, how resume works, budgets, and watching a run."
icon: "clock-rotate-left"
---

## What a run leaves on disk

Every run gets an id such as `20261025-150301-a1b2c3` and a directory `.megaswarm/runs/<runId>/` in the directory it ran in.

| File | Contents |
|---|---|
| `script.js` | The script as it ran. |
| `args.json` | The arguments. |
| `run.json` | The run's model, runner, `dryRun` flag and latest `attemptId`, and under `code` what the code looked like in each attempt: the commit and the files that differed from it. |
| `calls.json` | The attempt ID, call count and ordered list of agent IDs, cache keys, labels, phases and groups. Includes cache hits. |
| `journal.jsonl` | Each executed call adds a line with its key, status, result, token usage, trace and live message audit. Cache hits reuse existing lines. `model` is the model ID the runner reported sending, which differs from the requested one when the runner has its own model setting; it is `null` when the runner could not name the model and absent when it reported nothing. Failed and skipped calls also store `failureInput` with the full prompt, options, tool names and the model: the reported ID, else the requested one, or none when the runner does not know which one it used. |
| `blobs/` | Results, traces and failure inputs larger than 64 KB, one file each. A row with `failureInputBlob: true` stores its input in `blobs/<key>.input.json`. |
| `events.jsonl` | Timestamped events used for the timeline and compatibility checks on older runs. `megaswarm eval` prices a live call using the model on its `agent_end` event. |
| `outcome.json` | The final result or error, written when the run ends. |
| `viz.html` or `discussion.html` | Standalone timeline saved by default for CLI and MCP runs. It includes prompts, results and tool traces. Keep it private. |

Add `.megaswarm/` to your `.gitignore`.

## Existing project directories

Megaswarm uses `.megaswarm/` for new projects. If a project already has a `.maestro/` directory and no `.megaswarm/`, Megaswarm keeps using that directory. This preserves the project's runs, tools, registered workflows and `discuss.json` profile. Keep the directory ignored by Git. Leave it in place while it contains active Git worktrees.

If both directories exist, Megaswarm uses `.megaswarm/`. To access runs in the older directory, specify `--state-dir .maestro` on the CLI or `stateDir: '.maestro'` in the library. The discussion profile and Git worktree root follow the project directory independently of `--state-dir`.

## Resume

```bash
megaswarm run review.js --resume <runId>
```

Resume runs the script again from the top. Megaswarm looks up each `agent()` call by its prompt, its options (without `label` and `phase`) and how many times the same call has occurred. A matching `ok` result is eligible for reuse.

**Shared boards start empty on each attempt.** Megaswarm adds the attempt ID to the cache key of every [board participant](/megaswarm/agents-and-tools#shared-message-boards). They run again and use budget on resume and replay, even before a replay's `--from` node. The event log retains prior posts for inspection. Agents without a board keep their normal cache behavior.

For example, if five researchers share a board and the synthesis step fails, replaying from synthesis runs all five researchers again. Budget for those calls even when every researcher succeeded. Megaswarm logs a reminder once per board on resume and replay.

Only one attempt can write to a local run directory at a time. If a resume reports that the run is already running, wait for the active attempt to finish or stop it first. Megaswarm releases the `.writer/` lock after the outcome and event log close. A later attempt can reclaim a lock left by a process that has exited. Keep the run directory on one host because ownership is checked against local process IDs.

**Keep the original execution mode.** Include `--dry-run` when resuming or replaying a dry run. To switch between dry and live execution, start a new run. Megaswarm rejects a mode change before starting agents or modifying the saved run. For older runs, it checks the recorded runner, earlier attempts and the sources of replayed answers. Start a new run if the old journal mixes modes or its origin can't be verified.

**A reused answer can be about old code.** The files an agent reads are not part of the key. If you fix a bug and resume the review that found it, the reviewer's old answer comes back and still reports the bug. In a git repository Megaswarm records what the code looked like for each answer. When it reuses one and the files have changed since, it logs a warning with their names, and the run's `warning` says how many answers are affected. Committing the same content is not a change, and neither is editing the workflow script. To check the code again, start a new run. Ignored files are not compared, and answers saved before version 1.9 have no record, so there is no warning for them.

**Writer results depend on Git.** Megaswarm records the branch and commit ID when a writer finishes. A cached writer keeps that branch even if its label changes. If the branch has moved, disappeared or lacks a recorded commit ID, the writer runs again and counts toward the new attempt's budget.

When a stale result requires resetting the same branch, Megaswarm saves its previous tip under `refs/megaswarm/saved/` if it differs from the new base. The log gives the exact ref. List these refs with `git for-each-ref refs/megaswarm/saved` and recover one with `git branch recovered <saved-ref>`. These refs survive `megaswarm gc`.

### When to resume

- **Edit and rerun.** Change one prompt, and only that agent and the agents that depend on its answer run again.
- **Continue after a stop.** Agents that were running when the run stopped are recorded as `skipped` and run on resume.
- **Continue after a crash.** When the process is killed, answers that had arrived are already on disk. The run is listed as `interrupted`, with the command that resumes it.
- **Raise the budget.** Agents that failed (`null`) or were skipped for lack of budget run again. Resume with a larger `--budget` to finish them.

Without a script argument, `--resume <runId>` reuses the stored `script.js` and `args.json`. The CLI's retry command repeats the execution flags you supplied, including the runner and budget. When writing your own command, specify those flags again.

The key includes an agent's own `model` option. Changing the run's default model (`--model`) or switching between live providers preserves eligible cached answers. Megaswarm logs a warning when those settings change.

Successful results produced after live messages are also reused, with an explicit log that steering was involved. Messages and delivery receipts stay in the journal and event log. Edit the workflow prompt when changing a durable instruction; sending a live message does not rewrite the script.

Answers are matched by content, so a script must be deterministic. See [Writing workflows](/megaswarm/workflows).

## Time-travel replay

```bash
megaswarm replay <runId> --from <node> [edited.js]
```

Unlike `--resume` (which updates `<runId>` in place and reuses eligible `ok` calls), `replay` creates a **new** `runId` seeded only with the upstream `ok` cache entries that ran before `<node>` (selected by unique label, unique key prefix, `#index` or `index`, or `phase:<title>` for the first node in that phase). `<node>` and everything after it execute live even when their prompts have not changed, and the original run stays untouched so both runs can be inspected or diffed side by side.

Megaswarm numbers calls from zero in the order the script invokes them, even when parallel agents finish in a different order. If a resume calls `summarize` and then `search`, both from cache, `--from '#1'` reruns `search`. The order of earlier journal entries does not affect that choice.

Every start or resume writes a fresh `attemptId` to `run.json`. Megaswarm publishes `calls.json` once all agents settle. If the file is missing, incomplete or belongs to a different attempt, `--from` stops before creating a fork. Wait for the source run to finish or resume it in the same mode to rebuild the record. Replaying without `--from` does not require this file.

If another attempt starts while a targeted replay is reading the source files, Megaswarm checks the attempt ID again before starting any agents. Retry the replay once the source run has finished.

For runs saved before attempt IDs, `--from` requires a complete final attempt in `events.jsonl` with matching agent starts and ends. If the log is unavailable, resume the run first.

## Agent statuses

| Status | Meaning | On resume |
|---|---|---|
| `ok` | The agent returned a result. | Reused if the call matches, has no board and any writer commit still checks out |
| `null` | The agent failed: an API error, an answer that did not fit the schema, a writer that did not commit. | Runs again |
| `skipped` | The agent did not finish: the run was stopped, the user skipped it, or the budget ran out. | Runs again |

## Budget

```bash
megaswarm run review.js --budget 500k
```

A budget is a number of **output tokens** for the whole run. It accepts `20000`, `500k` or `1.5m`.

- Before an agent starts, a share of the budget is reserved for it. If the remaining budget cannot cover the reservation, `agent()` throws.
- If the budget runs out while agents are running, they are stopped and return `null`.
- A run can exceed its budget by a bounded amount: at most the concurrency times the largest single request.

A script can read the budget and adapt:

```js
if (budget.remaining() < 50_000) log('low on budget, skipping the deep pass')
```

`meta.maxAgents` is the other limit: a cap on how many agents a run may start, 1000 by default.

## Concurrency

At most N agents run at once. N defaults to the number of CPUs minus two, at most 16 and at least 1. Set it with `--concurrency`.

An agent holds its slot for as long as it is running, including while its tools execute. Waiting agents show as queued.

The MCP `WorkflowResult.liveAgents` and library `handle.liveAgents()` show queued/running state, elapsed time, public activity, turns and tokens. `canMessage` reports whether the active runner accepts follow-up instructions. Message receipts distinguish `queued`, `delivered` and `failed`; see [MCP controls](/megaswarm/claude-code#workflowmessage).

## Looking at runs

```bash
megaswarm runs --limit 10
```

Lists runs from newest to oldest with status, duration, agent counts and token usage. A run without a result is `running` while the process that started it is alive, and `interrupted` once that process is gone. A replay counts seeded agents, but their tokens are charged only to the run that originally executed them.

```bash
megaswarm show <runId>
```

Lists a run's agents, outcome and latest recorded live activity. Select a live agent by label or numeric id. This reads files, so activity may be stale after a process dies. For a completed agent, its label selects the trace, result, error and message audit.

```bash
megaswarm show <runId> find:security
```

### The timeline

The CLI and MCP server open the timeline automatically for each run, resume and replay. The live server closes when the run ends. You can keep using the open tab or open the saved report later. Use `--no-open` to suppress the browser launch or `--no-viz` to skip the viewer and report.

To reopen the viewer from the journal and event log, run the following command.

```bash
megaswarm viz <runId>
```

The timeline shows when each agent ran and what it returned.

- Each phase is a lane, each agent a bar. The thin line before a bar is the time the agent waited for a slot.
- Colors show running, done, null, skipped and reused from cache.
- Clicking a bar shows the prompt, result, error, tool calls and tokens.
- For shared boards, click a dot on the bar to jump to the post in **Board**. Nearby posts can share a marker. Click a sender or participant to inspect the agent. **Read by** lists agents whose `board_read` call returned the post. It does not imply agreement or action. **Output & log** shows the original result and logs.
- The header shows agent counts, duration, tokens, cache ratio and budget. A run that lost agents or slots is marked `done, degraded`, with what is missing and the first reason. A run whose process is gone is marked `interrupted`.
- For a resumed run you can switch between attempts.

The page reads the run's files once a second, so it follows a run that is still going, including one started by another process. The standalone `megaswarm viz` server listens on `127.0.0.1` only and stops with Ctrl-C.

| Flag | Effect |
|---|---|
| `--out report.html` | Writes one self-contained HTML file instead of starting a server. It opens offline and can be shared. |
| `--port <n>` | Uses a fixed port. |
| `--no-open` | Does not open the browser. |
| `--widget` | Prints a snapshot as an HTML fragment for a chat interface's inline widget. |

## Cleaning up

Agents that write leave git worktrees and `wf/*` branches behind.

```bash
megaswarm gc
```

Lists dirty worktrees and branches, and says which branches are merged. A branch counts as merged if it is an ancestor of `HEAD` or all its commits have been cherry-picked.

```bash
megaswarm gc --delete
```

Deletes clean worktrees and merged branches. Worktrees with uncommitted work and unmerged branches are deleted only with `--delete --force`.

Both are safe while a workflow is going. The worktrees and branches of a run whose process is alive are listed as in use and are never deleted, not even with `--force`. If they are still listed after that process was killed, another program has taken its process ID: delete the files in `.git/megaswarm/in-use/` and try again.
