export const meta = {
  name: 'shared-board',
  description: 'Check the CLI against the documentation and share discrepancies while working.',
  maxAgents: 2,
}

const board = 'cli-review'
return await parallel([
  () => agent(
    'Read src/cli.ts. Use board_post to share specific replay flags and defaults with the docs reviewer. ' +
    'Check board_read before finishing. Report discrepancies with file and line references.',
    { label: 'cli', board },
  ),
  () => agent(
    'Read docs/maestro/cli.md. Post claims about replay options that need checking using board_post. ' +
    'Use board_read and verify the implementation yourself. Report discrepancies with file and line references.',
    { label: 'docs', board },
  ),
])
