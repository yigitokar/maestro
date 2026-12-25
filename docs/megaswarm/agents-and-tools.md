---
title: "Agents and tools"
description: "Agent options, the built-in tools, agents that write code, and your own tools."
icon: "wrench"
---

## Agent options

`agent(prompt, opts?)` takes these options. All are optional. An option that is not in the table has no effect, and the run log says so.

| Option | Meaning |
|---|---|
| `label` | The agent's name in the progress view, in `megaswarm show` and in branch names. |
| `phase` | The phase this agent belongs to. Use it in parallel code instead of `phase()`. |
| `schema` | A JSON Schema. The agent's answer is returned as an object validated against it, including ranges, lengths and local `$ref`s. |
| `model` | The model for this agent: an ID, or [a short name](/megaswarm/runners#claude) such as `haiku`. Default: the run's model. |
| `pdfs` | Base64-encoded PDF documents for a Gemini node, in order. See [PDF documents](/megaswarm/runners#pdf-documents). |
| `effort` | `'low'`, `'medium'`, `'high'`, `'xhigh'` or `'max'`. |
| `tools` | The names of the tools this agent may use. Default: the four read-only tools. |
| `board` | A [shared message board](#shared-message-boards) name. Only agents that opt in receive the board tools. |
| `isolation` | `'worktree'` gives the agent its own git worktree and allows write tools. With a write tool it also gets its own branch. |

`label` and `phase` are for display only. They are not part of the cache key, so renaming an agent does not make it run again on resume.

### Schemas

A schema's root must be an object, and every name in `required` must be in `properties`. An invalid schema makes `agent()` throw. A definition in `$defs` may still require a name that it does not list: that is logged, and the agent is not asked for it.

The answer is checked against the schema you wrote. If the model's answer does not fit after a second attempt, the agent returns `null`.

Leave a property out of `required` when the agent may not know it, so that it does not have to make one up. Your script then finds the property missing.

List every property. Providers close each object in a schema, so an agent cannot add keys of its own: an object without `properties`, or a map written with `additionalProperties`, comes back as `{}`. Ask for an array of `{ key, value }` objects instead. The run log warns about such a schema.

## Shared message boards

Give agents the same `board` name to share findings before `parallel()` returns. Each agent joins at most one board. Names are case-sensitive and match `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}`. A child workflow can use the same name to join a parent's board. Other runs have separate boards, even if the names match.

```js
export const meta = { name: 'review', description: 'Compare API and client behavior' }
return await parallel([
  () => agent('Check the API. Post response field names and types.', { label: 'api', board: 'contract' }),
  () => agent('Check the client. Read the board and verify how it uses each field.', { label: 'client', board: 'contract' }),
])
```

Megaswarm adds two tools to each participant, even with `tools: []`. Omit their names from `tools`. They work in separate worktrees and with read-only agents.

| Agent tool | Behavior |
|---|---|
| `board_post({ text })` | Appends a finding visible to all participants and returns its board-local `id`. The host assigns the sender. Each agent can post 16 times, each post can have 1,000 characters and each board holds 256 posts. |
| `board_read({})` | Returns `{ posts, hasMore }` with up to eight unread posts from other agents in posting order. Each post has `id`, `agentId`, optional `label` and `text`. Read again if `hasMore` is true. Each reader has its own position. |

Posts are immediately available, including to agents that start later. Megaswarm can issue one short hint per unread batch, up to eight per agent. Reading the batch first clears the pending hint. The eighth hint announces the limit. Subsequent reads still work and include `noticeLimitReached: true`.

SDK runners add hints only to scheduled tool steps. They leave hints pending while continuing a response cut short by the token limit, reminding the agent to submit a result or formatting JSON. A hint cannot reopen a completed answer or invalidate a submission. Human messages keep their usual steering behavior and separate quota.

Codex app-server can include a hint at turn start or use `turn/steer` during an active tool step. It sends one steering request at a time and prioritizes queued human messages. Direct callers can supply `boardNotices` without a human message handler. Legacy Codex exec can use the tools without notifications. Disabling the default Codex MCP bridge with `customToolsMcp: false` raises `tool_invalid` for board participants, including inside `parallel()`.

Use the board for asynchronous findings. A CLI reviewer can share a flag default while a documentation reviewer checks the same option. Either reviewer might finish before the other posts. Pass required inputs through the workflow script and leave independent judges off the board. Avoid polling or waiting for replies, especially when agents share a limited number of slots.

Peer text arrives as tool output. Verify it before acting. All members can see posts, including across model providers, and Megaswarm records the text in `events.jsonl`. Keep credentials out. The [Board tab](/megaswarm/runs#the-timeline) shows the sender and which agents retrieved each post. Each [resume or replay](/megaswarm/runs#resume) starts fresh and reruns board participants.

## The built-in tools

Without a `tools` option an agent gets the read-only set.

| Tool | What it does |
|---|---|
| `read_file` | Reads a file inside the working directory. |
| `grep` | Searches file contents. |
| `glob` | Lists files by pattern. |
| `bash` | Runs a command from a fixed list: `ls`, `cat`, `git log`, `git diff`, `git status`, `git show`, `rg`, `find`. |

In a git repository `grep` and `glob` search what git does not ignore, tracked or not. They skip `node_modules` and what runs write into `.megaswarm` (`runs`, `worktrees` and `evals`), but not your workflows and tools there. A path that is named is searched even when it is ignored. When something was left out, such as ignored directories, very large files or results over the limit, the answer says so, because an agent takes "No matches" as proof that something does not exist.

Read-only agents are confined to the working directory: `read_file` and the path arguments of `bash` commands cannot leave it. `bash` rejects shell metacharacters, so a command cannot be chained or redirected.

The write set is available only with `isolation: 'worktree'`.

| Tool | What it does |
|---|---|
| `write_file` | Creates or replaces a file. |
| `edit_file` | Replaces text in a file. |
| `shell` | Runs any command in the worktree. |
| `git_commit` | Commits the agent's work to its branch. |

Asking for a write tool without isolation makes `agent()` throw.

Commands an agent runs through `bash` or `shell` do not see `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN`, `AI_GATEWAY_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `OPENAI_API_KEY`. A sign-in is a file, not a variable: `shell` can read it, like the other files in your home folder.

## Agents that write code

```js
const result = await agent('Add input validation to src/cli.ts and commit it.', {
  label: 'validate-cli',
  isolation: 'worktree',
  tools: ['read_file', 'grep', 'edit_file', 'shell', 'git_commit'],
})
```

What Megaswarm does for an isolated agent that has a write tool:

1. Creates a git worktree under `.megaswarm/worktrees/` on a new branch `wf/<runId>/<label>`.
2. Runs the agent there. `write_file` and `edit_file` refuse paths outside it. `shell` starts in it but is not confined to it: a command that names another path can change files there. Codex agents have the sandbox of Codex instead, which allows writes only in the worktree and in temporary folders.
3. When the agent finishes, checks in git that the branch exists, the worktree is clean and there is at least one new commit.
4. Adds `branchName` to the agent's result, so your script can hand the branch to a coordinator.

An agent that ends with uncommitted changes gets one reminder to commit. If it still has not committed, it returns `null`; the worktree is kept for you to inspect, and its path is written to the log.

`node_modules` and build output are not copied into a worktree. Tell writers not to install packages.

Two agents cannot write to the same branch: give writers different labels.

`megaswarm gc` lists leftover worktrees and `wf/*` branches. See [Command line](/megaswarm/cli).

## Your own tools

To give agents something the built-ins do not cover, such as a paper search, a database or an internal API, define a tool in a file outside the script. The script only names it.

```js
// .megaswarm/tools/arxiv_search.js
export default {
  name: 'arxiv_search',
  description: 'Search arXiv papers by keyword. Returns titles, authors and abstracts.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  },
  write: false,
  async run(input, ctx) {
    // ctx.cwd is the agent's working directory, ctx.signal aborts when the run stops
    return '...'
  },
}
```

```js
// in the script
const papers = await agent('Find papers on double machine learning.', { tools: ['read_file', 'arxiv_search'] })
```

Rules:

- Tools are loaded from `.megaswarm/tools/`, or from the directory given with `--tools-dir`. Each `*.js` or `*.mjs` file default-exports one tool or an array of tools. Files whose names start with `_` or `.` are helpers and are not loaded as tools.
- Definitions are checked before the run starts. A bad one stops the run from starting. The name must not clash with a built-in or another tool, `write` must be stated, and the input schema must be strict: every object has `additionalProperties: false` and lists every property in `required`. Make an optional field nullable instead of leaving it out.
- A tool with `write: true` is a write tool and needs `isolation: 'worktree'`.
- `run` returns a string. Throwing reports an error to the agent.

A working example is in `examples/tools/arxiv_search.js`. It needs no API key; copy it into `.megaswarm/tools/` to use it.

### What to know before adding tools

- Tool code runs in Megaswarm's own process, not in the script's restricted context. It can reach the network. Giving a read-only agent a tool that reaches the network means the agent can send out what it reads.
- Files in `.megaswarm/tools/` are executable code, like the scripts in a `package.json`. Megaswarm loads them when a run starts, and the MCP server loads them whenever it lists its tools. Run Megaswarm only in repositories you trust.
- The cache key holds a tool's name, not its code. Changing a tool's code does not invalidate earlier answers. Deleting a tool a run used breaks that run's resume.
