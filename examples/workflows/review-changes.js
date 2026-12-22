export const meta = {
  name: 'review-changes',
  description: 'Review a diff from three angles, three skeptics vote on every finding',
  phases: [{ title: 'Find' }, { title: 'Verify' }, { title: 'Synthesize' }],
}

// Find → adversarial verify → synthesize. The three votes per finding are most of the bill. For a quick check
// give all findings of a finder to one verifier, as the first example in skill/SKILL.md does.
// args: { diffRef: string, skepticEffort?: 'low'|'medium'|'high'|'xhigh'|'max' }  e.g. { "diffRef": "main...HEAD" }
// skepticEffort: the effort of the skeptics, default 'high'.
// Returns { findings, unverified? }. unverified: findings that lost too many votes to failed agents to decide.

const FINDINGS = {
  type: 'object',
  properties: {
    findings: { type: 'array', items: {
      type: 'object',
      properties: {
        file: { type: 'string' }, line: { type: 'integer' },
        claim: { type: 'string' }, failure: { type: 'string' },
      },
      required: ['file', 'line', 'claim', 'failure'],
    } },
  },
  required: ['findings'],
}
const VERDICT = {
  type: 'object',
  properties: { refuted: { type: 'boolean' }, reason: { type: 'string' } },
  required: ['refuted', 'reason'],
}
const NOTES = {
  type: 'object',
  properties: {
    notes: { type: 'array', items: {
      type: 'object',
      properties: {
        index: { type: 'integer' }, severity: { type: 'string', enum: ['high', 'medium', 'low'] }, fix: { type: 'string' },
      },
      required: ['index', 'severity', 'fix'],
    } },
  },
  required: ['notes'],
}

const DIFF = `Diff: ${args.diffRef}. Read the change with "git diff ${args.diffRef}", and read the code around the files it touches.`
const DIMENSIONS = [
  { key: 'correctness', prompt: `${DIFF} Look only for logic errors: wrong condition, boundary value, null/undefined, ordering, wrong return value.` },
  { key: 'security',    prompt: `${DIFF} Look only for security problems: injection, authorization bypass, secret leak, untrusted input that is not validated.` },
  { key: 'data-loss',   prompt: `${DIFF} Look only for data loss and irreversible operations: delete, overwrite, migration, a write that stops halfway.` },
]

const perDimension = await pipeline(
  DIMENSIONS,
  d => agent(d.prompt, { label: `find:${d.key}`, phase: 'Find', schema: FINDINGS }),
  async (found, d) => {
    if (!found) { log(`${d.key}: finder returned null`); return [] }
    return parallel(found.findings.map(f => async () => {
      const votes = await parallel([0, 1, 2].map(i => () =>
        agent(`Try to REFUTE this claim: ${f.claim} (${f.file}:${f.line}). Scenario: ${f.failure}. ` +
              `The claim is about this change: "git diff ${args.diffRef}". Read the diff first, then the code in the working tree; ` +
              `the claim describes the state the diff brings. If you are not sure, refuted=true. ` +
              `Perspective ${i}: ${['reproducibility','intent and edge cases','existing tests'][i]}.`,
          { label: `verify:${f.file}:${f.line}#${i}`, phase: 'Verify', schema: VERDICT, effort: args.skepticEffort ?? 'high' })))
      const count = refuted => votes.filter(v => v?.refuted === refuted).length
      const verdict = count(false) >= 2 ? 'confirmed' : count(true) >= 2 ? 'refuted' : 'unverified'
      return { verdict, finding: { ...f, dimension: d.key } }
    }))
  },
)

const judged = perDimension.filter(Boolean).flat().filter(Boolean)
const withVerdict = verdict => judged.filter(j => j.verdict === verdict).map(j => j.finding)
const confirmed = withVerdict('confirmed')
const unverified = withVerdict('unverified')
log(`${confirmed.length} findings passed the vote`)
if (unverified.length) log(`${unverified.length} findings got too few votes to decide`)
const open = unverified.length ? { unverified } : {}
if (!confirmed.length) return { findings: [], ...open }

const summary = await agent(
  `These findings are verified. Give each a severity and a one-sentence fix, one note per index:\n` +
  JSON.stringify(confirmed.map((f, index) => ({ index, ...f }))),
  { phase: 'Synthesize', schema: NOTES })
if (!summary) log('severities and fixes are missing: the synthesis returned null')

// The last agent adds to the findings. It does not hand them back, so it cannot lose one.
const ORDER = ['unknown', 'high', 'medium', 'low']
const findings = confirmed
  .map((f, i) => {
    const note = summary?.notes.find(n => n.index === i)
    return { ...f, severity: note?.severity ?? 'unknown', fix: note?.fix ?? '' }
  })
  .sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity))
return { findings, ...open }
