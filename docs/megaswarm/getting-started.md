---
title: "Getting started"
description: "Install Megaswarm, write a first workflow, run it and resume it."
icon: "rocket"
---

## Requirements

- Node.js 22.18 or newer.
- For agents on Claude: a [browser sign-in](/megaswarm/runners#sign-in) to the Claude Console, or an `ANTHROPIC_API_KEY` in the environment.
- For agents on Codex: the Codex CLI, installed and signed in. No Anthropic account is needed. See [Runners](/megaswarm/runners).

## Install

Try the CLI with `npx megaswarm --help` or install it globally.

```bash
npm install -g megaswarm
megaswarm --help
```

To work from [source](https://github.com/yigitokar/maestro), run `npm ci` and `npm run build` in the repository, then use `node bin/megaswarm`.

If you used Maestro, switch your scripts to `megaswarm`. In MCP configurations, replace `npx -y maestro-workflows` with `npx -y megaswarm` and keep the runner flags. For Node projects, follow the [library instructions](/megaswarm/library). See [existing project directories](/megaswarm/runs#existing-project-directories) for how to keep using saved runs.

## A first workflow

Save this as `review.js`. It looks for problems in a change from two angles, then asks two skeptics to try to refute each finding. Both skeptics must return `refuted: false` for a finding to pass. A failed or skipped skeptic leaves the finding unconfirmed.

```js
export const meta = {
  name: 'quick-review',
  description: 'Review a diff from two angles and have two skeptics vote on each finding',
  phases: [{ title: 'Find' }, { title: 'Verify' }],
  maxAgents: 40,
}

const FINDINGS = { type: 'object', required: ['findings'], properties: { findings: { type: 'array', items: {
  type: 'object', required: ['file', 'claim'], properties: { file: { type: 'string' }, claim: { type: 'string' } } } } } }
const VERDICT = { type: 'object', required: ['refuted'], properties: { refuted: { type: 'boolean' } } }

const perAngle = await pipeline(
  ['correctness', 'security'],
  angle => agent(`Look only for ${angle} problems in the change \`git diff ${args.diffRef}\`.`,
    { label: `find:${angle}`, phase: 'Find', schema: FINDINGS }),
  async (found, angle) => {
    if (!found) { log(`${angle}: the finder returned nothing`); return [] }
    return parallel(found.findings.map(f => async () => {
      const votes = await parallel([0, 1].map(i => () =>
        agent(`Try to refute this claim about the change \`git diff ${args.diffRef}\`: ${f.claim} (${f.file}). ` +
          `Read the diff first. If you are not sure, set refuted=true. View: ${['how to reproduce it', 'intent and edge cases'][i]}.`,
          { label: `verify:${f.file}#${i}`, phase: 'Verify', schema: VERDICT, effort: 'high' })))
      const approvals = votes.filter(v => v?.refuted === false).length
      return approvals === 2 ? { ...f, angle } : null
    }))
  })

const confirmed = perAngle.flat().filter(Boolean)
log(`${confirmed.length} findings confirmed`)
return confirmed
```

A script starts with `export const meta` and ends with a top-level `return`. Everything between is ordinary JavaScript plus the functions Megaswarm provides. [Writing workflows](/megaswarm/workflows) describes them.

## Try it without spending anything

`--dry-run` replaces every agent with a fake that answers from the schema. Nothing goes to the network.

```bash
megaswarm run review.js --args '{"diffRef":"main...HEAD"}' --dry-run
```

A dry run opens the saved timeline in your browser. A live run opens the timeline while agents work. Use `--no-open` to skip opening the browser or `--no-viz` to skip the viewer and report.

Progress is printed to stderr as a tree of phases and agents. The script's return value is printed to stdout as JSON.

## Run it for real

```bash
megaswarm run review.js --args '{"diffRef":"main...HEAD"}' --budget 300k
```

Agents run in the current directory and can read it. `--budget 300k` stops the run from spending more than about 300,000 output tokens. See [Runs, resume and budget](/megaswarm/runs).

Megaswarm writes its state under `.megaswarm/` in the directory you run it in. Add `.megaswarm/` to that repository's `.gitignore`.

## Change the script and run again cheaply

Megaswarm prints a run ID when it starts. Use the ID from the live run to reuse successful calls and set a budget for the new attempt.

```bash
megaswarm run review.js --resume <runId> --budget 300k
```

Megaswarm reruns changed calls, calls whose inputs changed as a result, and any failed or skipped calls. To resume a dry run offline, include `--dry-run` again. Dry runs and live runs use separate cached answers.

## Look at a run

```bash
megaswarm runs
```

```bash
megaswarm show <runId>
```

```bash
megaswarm viz <runId>
```

`runs` lists the runs in this directory, `show` prints one run's agents and outcome, and `viz` reopens the timeline of the run in the browser.

## Next

- [Writing workflows](/megaswarm/workflows) for the full script API.
- [Claude Code](/megaswarm/claude-code) to let Claude write and start workflows for you.
- The `examples/` directory: `review-changes`, `find-edge-cases` and `fanout-writers`, each runnable with `node examples/<name>.js --dry-run`.
