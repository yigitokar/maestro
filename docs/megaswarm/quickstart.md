---
title: "Quickstart"
description: "The shortest path: connect Megaswarm to Claude Code, then ask for a workflow in plain words."
icon: "bolt"
---

Ask Claude Code to review a pull request or look for missing tests. Claude writes a workflow script and hands it to Megaswarm to run.

## Before you start

You need three things:

- [Claude Code](https://claude.com/claude-code), installed and working.
- The [Megaswarm CLI](/megaswarm/getting-started#install) on your PATH. Check with `megaswarm --help`.
- A [Claude Console](https://platform.claude.com) account. The agents Megaswarm starts are paid for with this account, not with your Claude plan.
- [`ant`](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart), Anthropic's command line tool, to sign in to that account. An API key works too.

No Console account, but a ChatGPT plan with the Codex CLI? That works too. See [No Console account? Use Codex](#no-console-account-use-codex).

## Step 1: Connect it to Claude Code

Run these in a terminal. The first one opens a browser tab where you sign in; see [Sign in](/megaswarm/runners#sign-in) for what it does. Claude Code keeps its own login: if it says that login is about to expire or has ended, run `/login` in Claude Code first. Otherwise it can switch to this sign-in without asking, which bills the conversation to your Console account.

```bash
ant auth login
claude mcp add --scope user megaswarm -- megaswarm mcp
```

If you have an API key, use this command instead of both. Put your own key in place of `sk-ant-...`.

```bash
claude mcp add --scope user megaswarm -e ANTHROPIC_API_KEY=sk-ant-... -- megaswarm mcp
```

The server also carries a short guide to writing workflows. Claude reads it by itself before it writes its first one, so there is nothing more to install.

Optional: Claude Code can also keep the guide as a skill, which it then sees in every project without asking the server.

```bash
mkdir -p ~/.claude/skills/megaswarm-workflow-authoring && curl -fsSL https://raw.githubusercontent.com/yigitokar/maestro/main/skill/SKILL.md -o ~/.claude/skills/megaswarm-workflow-authoring/SKILL.md
```

## Step 2: Ask

Close Claude Code and open it again, in the project you want to work on. Then ask for a workflow in plain words. Say the word **workflow**, so Claude knows you want several agents and not one answer.

Things you can type:

```text
Use a Megaswarm workflow to review the changes on this branch. Have other agents double-check every finding.
```

```text
Use a workflow to find edge cases in src/parser.ts that the tests do not cover.
```

```text
Use a workflow to check every file in src/ for missing error handling. Keep it under 300k tokens.
```

That is all. Claude writes the script, starts it, and tells you the result when it is done. You can keep working while it runs.

## What you will see

1. Claude says it started a run and gives you a run id, such as `20261114-222359-103d18`.
2. Agents work in the background. A small run takes a minute or two; a big one takes longer.
3. Claude reports what the agents found.

Megaswarm automatically opens a browser timeline with one bar per agent. To reopen it later, use the run ID in your project's folder.

```bash
megaswarm viz <runId>
```

## Good to know

- **It costs money.** Every agent uses tokens that are billed to your Console account. A review of a small change costs from a few tens of cents to a few dollars; a sweep over hundreds of files can cost much more. Tell Claude a limit, as in the third example above.
- **Agents only read by default.** They cannot change your files unless the workflow asks for agents that write, and those work on separate git branches, not in your checkout.
- **Megaswarm keeps its notes in a `.megaswarm/` folder** inside your project. Add `.megaswarm/` to that project's `.gitignore`.

## If nothing happens

- Type `/mcp` in Claude Code. `megaswarm` should be in the list and connected. If it is not, repeat Step 1 and restart Claude Code.
- Claude answered by itself and started no agents? Ask again and say "use a Megaswarm workflow".
- A run failed at once with a message about missing credentials or authentication? Run `ant auth login` again and start the run again. If you used an API key, it was missing or wrong: run `claude mcp remove megaswarm`, then repeat Step 1.

## No Console account? Use Codex

If you have the [Codex CLI](https://github.com/openai/codex) installed and signed in, the agents can run on your ChatGPT plan. Use this command in Step 1 in place of the ones above:

```bash
claude mcp add --scope user megaswarm -- megaswarm mcp --runner codex
```

## Next

- [Getting started](/megaswarm/getting-started): write and run a workflow yourself, without Claude Code.
- [Claude Code](/megaswarm/claude-code): everything the connection can do.
- [Runs, resume and budget](/megaswarm/runs): limits, costs and looking at past runs.
