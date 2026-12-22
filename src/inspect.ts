// Compact, agent-friendly failure inspection (`megaswarm inspect --compact` & MCP `WorkflowInspect`).
// Reads <runDir>/{journal.jsonl, events.jsonl, args.json, run.json, calls.json, outcome.json} and distills a
// bounded diagnostic report containing only failed/selected steps, their input/output previews, and
// relevant upstream state needed to identify the root cause without bloating an agent's context window.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type BoardHistory, recordBoardEvent } from './board-history.js';
import { readCallOrder } from './call-order.js';
import { nameFiles } from './code-state.js';
import type { EventLogLine } from './event-log.js';
import { readEntries, readFailureInput, readResultBlob, readTrace } from './journal.js';
import { modelLabel } from './models.js';
import { runOwner } from './run-writer.js';
import type { DroppedSlot, Entry, EntryStatus, LiveAgentStatus, TraceToolCall, Usage } from './types.js';
import { DEFAULT_MODEL } from './types.js';
import { addUsage, cacheReadRatio, totalInput } from './usage.js';
import { readEventLines } from './viz.js';
import { type PersistedOutcome, readOutcome } from './workflow.js';

export interface InspectOptions {
  /** Compact mode (strictly minimal failure-focused output). Default false for library, true for MCP. */
  compact?: boolean;
  /** Include complete workflow args and recorded prompt, schema and output fields. */
  full?: boolean;
  /** Optional selector: agent label, `#<index>`, or key prefix. */
  selector?: string;
  /** Override max characters for prompt/text/raw fields. */
  maxFieldChars?: number;
  /** Override max upstream nodes included. */
  maxUpstream?: number;
}

export interface InspectedNodeInput {
  prompt?: string;
  promptTruncated?: boolean;
  promptLength?: number;
  /** Event previews can omit the prompt tail and schema definition. */
  source?: 'journal' | 'event-preview';
  model?: string;
  effort?: string;
  isolation?: 'worktree';
  tools?: string[];
  schema?: string | boolean;
}

export interface InspectedNode {
  index: number;
  key: string;
  label?: string;
  phase?: string;
  group?: string;
  board?: string;
  status: EntryStatus;
  error?: string;
  /** The model the runner reported for this call; null when it does not know (see `RunResult.model`). */
  model?: string | null;
  usage: Usage;
  input?: InspectedNodeInput;
  resultPreview?: string;
  resultTruncated?: boolean;
  finalText?: string;
  raw?: string;
  totalToolCalls: number;
  failedToolCalls: TraceToolCall[];
  recentToolCalls: TraceToolCall[];
  worktree?: { path: string; diffStat: string };
  messages?: Array<{ id: number; status: string; text: string; error?: string }>;
}

export interface UpstreamSummary {
  index: number;
  key: string;
  label?: string;
  phase?: string;
  reason: 'referenced-in-prompt' | 'preceding-step';
  resultPreview: string;
  resultTruncated: boolean;
}

export interface RunOverviewItem {
  index: number;
  key: string;
  label?: string;
  phase?: string;
  board?: string;
  status: EntryStatus;
  cached?: boolean;
  error?: string;
}

export interface InspectedBoard extends BoardHistory {
  totalPosts: number;
  posts: Array<BoardHistory['posts'][number] & { truncated?: true }>;
}

/** Agents, or parallel()/pipeline() slots, that were lost for the same reason. */
export interface RunFailure {
  /** The error of the first one. Errors that differ only in numbers and request ids are one reason. */
  reason: string;
  count: number;
  /** Up to 8 agents (label, or `#index` without one) or slots ("parallel slot 3"). */
  where: string[];
}

/** `interrupted`: the run has no end and the process that ran it is gone. A resume finishes it. */
export type RunStatus = 'done' | 'failed' | 'running' | 'interrupted';

export interface InspectReport {
  runId: string;
  name?: string;
  status: RunStatus;
  /** True when the outcome is ok but an agent ended null or skipped, or a slot was dropped. */
  degraded: boolean;
  /**
   * What a reader who sees only the result has to know: that it is incomplete (`degraded`), that it rests on
   * answers from before the code changed, or that the run did not get to its end and how to finish it.
   */
  warning?: string;
  compact: boolean;
  full?: boolean;
  /** The model for agents that name none. Absent when the runner puts its own default in its place. */
  model?: string;
  /** The models that the runner reported for the agents of the latest attempt, if it did. */
  models?: string[];
  runner?: string;
  dryRun?: boolean;
  replayedFrom?: { runId: string; from?: string };
  outcome?: PersistedOutcome & { resultTruncated?: true };
  firstFailureReplaySelector?: string;
  argsPreview?: string;
  argsTruncated?: boolean;
  stats: {
    totalAgents: number;
    ok: number;
    null: number;
    skipped: number;
    journalCacheHits: number;
    /** Those of `journalCacheHits` whose agent saw other code than this attempt started with. */
    staleCacheHits: number;
    liveCalls: number;
    inputTokens: number;
    outputTokens: number;
    promptCacheRatio: number | null;
    /** parallel()/pipeline() slots of the latest attempt that are null because their code threw. */
    droppedSlots: number;
    /** Wall-clock time of the latest attempt; absent while it has no end. */
    durationMs?: number;
  };
  /** Why agents and slots of the latest attempt were lost, most frequent first (at most 5 reasons). */
  failures: RunFailure[];
  /**
   * The latest log() lines and run-level notices of the latest attempt, oldest first. Lines about one
   * agent or slot are left out (`failures` has their reasons) unless `full` is set.
   */
  logs: string[];
  /** Earlier log lines that did not fit in `logs`. */
  omittedLogs?: number;
  /** Selected nodes (failed nodes by default in compact mode, or the explicitly targeted node). */
  nodes: InspectedNode[];
  /** Relevant completed upstream nodes feeding into the failing/selected step(s). */
  upstream: UpstreamSummary[];
  /** Full node list (omitted in compact mode unless healthy with no failures). */
  overview?: RunOverviewItem[];
  /** Boards for the selected calls, or the latest attempt if no calls were selected. */
  boards?: InspectedBoard[];
  /** Latest recorded live agents if the run is still running or exited abruptly. */
  liveAgents?: LiveAgentStatus[];
}

interface PromptMeta extends InspectedNodeInput {
  group?: string;
}

function truncateText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)}…`, truncated: true };
}

function previewField(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const kept = Math.max(0, Math.floor(limit));
  let head = Math.ceil(kept / 2);
  let tail = text.length - (kept - head);
  // Move each cut inward when the preceding unit starts a surrogate pair.
  if ((text.codePointAt(head - 1) ?? 0) > 0xffff) head--;
  if ((text.codePointAt(tail - 1) ?? 0) > 0xffff) tail++;
  return {
    text: `${text.slice(0, head)}… [${tail - head} characters omitted; --full shows them] …${text.slice(tail)}`,
    truncated: true,
  };
}

const MAX_FAILURE_REASONS = 5;
const MAX_FAILURE_PLACES = 8;
const FAILURE_REASON_CHARS = 400;

/** Log lines written before the `dropped` field existed name the slot only in their text. */
function droppedSlot(ev: Extract<EventLogLine, { type: 'log' }>): DroppedSlot | undefined {
  if (ev.dropped) return ev.dropped;
  const old = /^(parallel|pipeline) (?:slot|item) (\d+) null: ([\s\S]*)$/.exec(ev.message);
  return old
    ? { where: old[1] as DroppedSlot['where'], index: Number(old[2]), error: old[3] as string }
    : undefined;
}

function groupFailures(lost: Array<{ reason: string; where: string }>): RunFailure[] {
  const groups = new Map<string, RunFailure>();
  for (const { reason, where } of lost) {
    const key = reason
      .replace(/\breq_\w+/g, 'req')
      .replace(/\b[0-9a-f]{8}[0-9a-f-]{8,}\b/gi, 'id')
      .replace(/\d+/g, '0');
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { reason: truncateText(reason, FAILURE_REASON_CHARS).text, count: 1, where: [where] });
    } else {
      group.count++;
      if (group.where.length < MAX_FAILURE_PLACES) group.where.push(where);
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, MAX_FAILURE_REASONS);
}

/** A result with holes looks like a result without findings, so say in words that something is missing. */
function degradedWarning(stats: InspectReport['stats'], failures: RunFailure[]): string {
  const lostAgents = stats.null + stats.skipped;
  const slots =
    stats.droppedSlots > 0
      ? `${stats.droppedSlots} parallel()/pipeline() ${stats.droppedSlots === 1 ? 'slot was' : 'slots were'} dropped`
      : undefined;
  const reason = failures[0] ? ` Most common reason: ${failures[0].reason}` : '';
  if (stats.totalAgents === 0) return `No agent ran: ${slots}.${reason}`;
  if (stats.ok === 0) return `No agent succeeded (0 of ${stats.totalAgents}).${reason}`;
  const parts = [
    ...(lostAgents > 0
      ? [`${lostAgents} of ${stats.totalAgents} agents ${lostAgents === 1 ? 'has' : 'have'} no result`]
      : []),
    ...(slots ? [slots] : []),
  ];
  return `The result may be incomplete: ${parts.join(' and ')}.${reason}`;
}

/** A review that is resumed after the bugs were fixed still reports them. */
function staleWarning(count: number, cached: number, changed?: { files: string[]; total: number }): string {
  const files = changed ? nameFiles(changed.files, changed.total) : '';
  return (
    `${count} of ${cached} reused ${cached === 1 ? 'answer' : 'answers'} ${count === 1 ? 'was' : 'were'} recorded ` +
    `before the code changed${files && ` (${files})`} and may be out of date. Start a new run to redo them.`
  );
}

const RUNNER_FLAGS: Record<string, string> = {
  CodexRunner: 'codex',
  GeminiRunner: 'gemini',
  GatewayRunner: 'gateway',
  OpenAIRunner: 'openai',
  RoutingRunner: 'auto',
};

/** The flags that keep a resume or replay on the provider and model of the run. Without them it is Claude. */
function executionFlags(run: { runner?: string; model?: string; dryRun?: boolean }): string {
  if (run.dryRun ?? run.runner === 'FakeRunner') return ' --dry-run';
  const runner = RUNNER_FLAGS[run.runner ?? ''];
  const model = run.model && run.model !== DEFAULT_MODEL && /^[\w./:@-]+$/.test(run.model) ? run.model : '';
  return `${runner ? ` --runner ${runner}` : ''}${model && ` --model ${model}`}`;
}

/** How to go on with a run that has no end. */
export function resumeCommand(
  runId: string,
  run: { runner?: string; model?: string; dryRun?: boolean },
): string {
  return `megaswarm run --resume ${runId}${executionFlags(run)}`;
}

/** The status of a run without an end: only its lock tells whether somebody is still working on it. */
export async function openRunStatus(runDir: string): Promise<RunStatus> {
  if ((await runOwner(runDir))?.alive) return 'running';
  // It may have ended after the caller looked: the lock goes only once the outcome is on disk.
  const outcome = await readOutcome(runDir);
  return outcome ? (outcome.ok ? 'done' : 'failed') : 'interrupted';
}

function stringifyCompact(value: unknown): string {
  const s = JSON.stringify(value);
  return s === undefined ? 'null' : s;
}

async function resolveResult(runDir: string, row: Entry): Promise<unknown> {
  if (row.blob !== true) return row.result;
  try {
    return await readResultBlob(runDir, row.key);
  } catch {
    return '(result blob unreadable)';
  }
}

/**
 * Extracts prompt metadata, cache-hit counts, run metadata, and live-agent state from `events.jsonl`.
 * Pairs `agent_start` (id → key/group) with `agent_prompt` (id → prompt/opts) per attempt.
 */
function parseEventMetadata(events: EventLogLine[]) {
  let lastStartIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'run_start') {
      lastStartIdx = i;
      break;
    }
  }
  const firstStart = events.find(
    (e): e is Extract<EventLogLine, { type: 'run_start' }> => e.type === 'run_start',
  );
  const lastStart =
    lastStartIdx >= 0 ? (events[lastStartIdx] as Extract<EventLogLine, { type: 'run_start' }>) : undefined;
  const name = lastStart?.name ?? firstStart?.name;
  const model = lastStart?.model ?? firstStart?.model;
  const runner = lastStart?.runner ?? firstStart?.runner;

  let endEvent: Extract<EventLogLine, { type: 'run_end' }> | undefined;
  for (let i = events.length - 1; i > lastStartIdx; i--) {
    const e = events[i];
    if (e?.type === 'run_end') {
      endEvent = e;
      break;
    }
  }

  // Track prompts by key across attempts (latest attempt wins if a key ran again).
  const promptByKey = new Map<string, PromptMeta>();
  const currentIdToKey = new Map<number, { key: string; group?: string }>();
  const live = new Map<number, LiveAgentStatus>();
  let journalCacheHits = 0;
  let staleCacheHits = 0;
  let liveCalls = 0;
  const endedIds = new Set<number>();
  const starts = new Map<string, Extract<EventLogLine, { type: 'agent_start' }>>();
  const cachedInLastAttempt = new Set<string>();
  const logs: Array<{ text: string; about: 'run' | 'agent' | 'slot' }> = [];
  const dropped: DroppedSlot[] = [];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const inLastAttempt = i >= Math.max(0, lastStartIdx);
    if (ev.type === 'run_start') {
      currentIdToKey.clear();
      live.clear();
      if (inLastAttempt) {
        journalCacheHits = 0;
        staleCacheHits = 0;
        liveCalls = 0;
        cachedInLastAttempt.clear();
      }
    } else if (ev.type === 'run_end') {
      live.clear();
    } else if (ev.type === 'agent_start') {
      if (inLastAttempt) starts.set(ev.key, ev);
      currentIdToKey.set(ev.id, { key: ev.key, group: ev.group });
    } else if (ev.type === 'agent_prompt') {
      const ref = currentIdToKey.get(ev.id);
      if (ref) {
        promptByKey.set(ref.key, {
          prompt: ev.prompt,
          ...(ev.truncated ? { promptTruncated: true } : {}),
          ...(ev.model !== undefined ? { model: ev.model } : {}),
          ...(ev.effort !== undefined ? { effort: ev.effort } : {}),
          ...(ev.isolation !== undefined ? { isolation: ev.isolation } : {}),
          tools: ev.tools,
          schema: ev.schema,
          ...(ref.group !== undefined ? { group: ref.group } : {}),
        });
      }
    } else if (ev.type === 'agent_end') {
      live.delete(ev.id);
      if (inLastAttempt) {
        endedIds.add(ev.id);
        if (ev.cached) {
          journalCacheHits++;
          if (ev.stale) staleCacheHits++;
          cachedInLastAttempt.add(ev.key);
        } else {
          liveCalls++;
        }
      }
    } else if (ev.type === 'agent_status') {
      live.set(ev.agent.id, ev.agent);
    } else if (ev.type === 'log' && inLastAttempt) {
      const slot = droppedSlot(ev);
      if (slot) dropped.push(slot);
      logs.push({
        text: ev.group ? `[${ev.group}] ${ev.message}` : ev.message,
        about: slot ? 'slot' : ev.agentId !== undefined ? 'agent' : 'run',
      });
    }
  }

  return {
    name,
    model,
    runner,
    dryRun: lastStart?.dryRun ?? firstStart?.dryRun,
    lastStartIdx,
    endEvent,
    logs,
    dropped,
    durationMs: lastStart && endEvent ? Math.max(0, endEvent.t - lastStart.t) : undefined,
    promptByKey,
    liveAgents: [...live.values()],
    changed: lastStart?.changed,
    journalCacheHits,
    staleCacheHits,
    liveCalls,
    cachedInLastAttempt,
    starts,
    endedIds,
  };
}

/** Checks whether a candidate upstream output appears referenced inside any target prompt. */
function isReferencedInPrompts(candidate: Entry, resultText: string, targetPrompts: string[]): boolean {
  if (targetPrompts.length === 0) return false;
  // Look for meaningful fragments from the upstream result (e.g. a 16+ char snippet or distinct values).
  const trimmed = resultText.trim();
  if (trimmed.length >= 12) {
    const probe = trimmed.replace(/^"|"$/g, '').slice(0, 60);
    if (probe.length >= 12 && targetPrompts.some((p) => p.includes(probe))) return true;
  }
  // Also check string values inside a shallow JSON object/array result (like branchName, file paths, summaries).
  if (candidate.result && typeof candidate.result === 'object') {
    const strings: string[] = [];
    const visit = (v: unknown, depth: number) => {
      if (depth > 2 || strings.length >= 12) return;
      if (typeof v === 'string' && v.length >= 8) strings.push(v.slice(0, 60));
      else if (Array.isArray(v)) for (const item of v.slice(0, 6)) visit(item, depth + 1);
      else if (v && typeof v === 'object') {
        for (const val of Object.values(v as Record<string, unknown>).slice(0, 8)) visit(val, depth + 1);
      }
    };
    visit(candidate.result, 0);
    if (strings.some((s) => targetPrompts.some((p) => p.includes(s)))) return true;
  }
  return false;
}

/** Matches a node selector (`label`, `#<index>`, or key prefix) against the latest rows. */
export function selectRows(rows: Entry[], selector: string): Entry[] {
  const trimmed = selector.trim();
  if (/^#\d+$/.test(trimmed)) return rows.filter((r) => r.index === Number(trimmed.slice(1)));

  const byLabel = rows.filter((r) => r.label === trimmed);
  if (byLabel.length > 0) return byLabel;
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed);
    const byIdx = rows.filter((r) => r.index === idx);
    if (byIdx.length > 0) return byIdx;
  }
  return rows.filter((r) => r.key.startsWith(trimmed));
}

// Agent IDs and post IDs both restart on resume. A historical selector must follow its
// cache key back to its own attempt, even if the same board name appears again.
function inspectBoards(events: EventLogLine[], targets: Set<string>, limit: number, chars: number) {
  const result: InspectedBoard[] = [];
  let attempt = 0;
  const boards = new Map<string, BoardHistory>();
  const selected = new Set<string>();
  function finish() {
    for (const board of boards.values()) {
      if (targets.size && !selected.has(board.name)) continue;
      const posts = board.posts.slice(-limit).map((post) => {
        const cut = previewField(post.text, chars);
        return cut.truncated ? { ...post, text: cut.text, truncated: true as const } : post;
      });
      result.push({ ...board, totalPosts: board.posts.length, posts });
    }
    boards.clear();
    selected.clear();
  }
  for (const event of events) {
    if (event.type === 'run_start') {
      if (targets.size) finish();
      else boards.clear();
      attempt++;
      continue;
    }
    if (event.type === 'agent_start' && event.board && targets.has(event.key)) selected.add(event.board);
    recordBoardEvent(boards, event, attempt || 1);
  }
  finish();
  return result;
}

export async function inspectRun(
  runDir: string,
  runId: string,
  opts: InspectOptions = {},
): Promise<InspectReport> {
  if (!existsSync(runDir)) {
    throw new Error(`no run ${runId} in ${path.dirname(runDir)}`);
  }
  const compact = opts.compact ?? false;
  const maxFieldChars = opts.full ? Infinity : (opts.maxFieldChars ?? (compact ? 1_200 : 2_500));
  const maxUpstream = opts.maxUpstream ?? (compact ? 5 : 15);
  const upstreamPreviewChars = opts.full ? Infinity : compact ? 400 : 1_000;
  const recentToolsLimit = compact ? 5 : 20;

  const [rawRows, { lines: events }, outcome, runMeta, rawArgs] = await Promise.all([
    readEntries(runDir).catch(() => [] as Entry[]),
    readEventLines(runDir),
    readOutcome(runDir),
    readFile(path.join(runDir, 'run.json'), 'utf8')
      .then((s) => JSON.parse(s) as Record<string, unknown>)
      .catch(() => null),
    readFile(path.join(runDir, 'args.json'), 'utf8')
      .then((s) => s.trim())
      .catch(() => undefined),
  ]);

  const evMeta = parseEventMetadata(events);
  const rowsByKey = new Map(rawRows.map((row) => [row.key, row]));
  // Cache hits have no new row. Take their position and labels from this invocation.
  const latestRows =
    evMeta.lastStartIdx < 0
      ? [...rowsByKey.values()]
      : [...evMeta.starts.values()].flatMap((start) => {
          if (!evMeta.endedIds.has(start.id)) return [];
          const row = rowsByKey.get(start.key);
          return row ? [{ ...row, index: start.id, label: start.label, phase: start.phase }] : [];
        });

  const end = evMeta.endEvent ?? outcome;
  const status: RunStatus = end ? (end.ok ? 'done' : 'failed') : await openRunStatus(runDir);
  if (!end && (status === 'done' || status === 'failed')) return inspectRun(runDir, runId, opts);

  // Aggregate usage spent in this run across attempts (matching `megaswarm runs`).
  const totalUsage: Usage = { input_tokens: 0, output_tokens: 0 };
  for (const r of rawRows) {
    if (r.cachedFrom === undefined) addUsage(totalUsage, r.usage);
  }

  let okCount = 0;
  let nullCount = 0;
  let skippedCount = 0;
  for (const r of latestRows) {
    if (r.status === 'ok') okCount++;
    else if (r.status === 'null') nullCount++;
    else if (r.status === 'skipped') skippedCount++;
  }

  const failedRows = latestRows.filter((r) => r.status !== 'ok');
  const degraded = status === 'done' && (failedRows.length > 0 || evMeta.dropped.length > 0);
  const failures = groupFailures([
    ...failedRows.map((r) => ({
      reason: r.error ?? (r.status === 'skipped' ? 'skipped' : 'no reason recorded'),
      where: r.label ?? `#${r.index}`,
    })),
    ...evMeta.dropped.map((slot) => ({
      reason: slot.error,
      where: `${slot.where} ${slot.where === 'parallel' ? 'slot' : 'item'} ${slot.index}`,
    })),
  ]);
  const allLogs = evMeta.logs.filter((line) => opts.full || line.about === 'run');
  const logLimit = opts.full ? Infinity : compact ? 20 : 100;
  const logs = allLogs
    .slice(-logLimit)
    .map((line) => (opts.full ? line.text : truncateText(line.text, compact ? 300 : 1_000).text));

  let targetRows: Entry[];
  if (opts.selector !== undefined) {
    targetRows = selectRows(latestRows, opts.selector);
    if (targetRows.length === 0 && evMeta.lastStartIdx >= 0) {
      const historical = selectRows(
        rawRows.filter((row) => {
          const start = evMeta.starts.get(row.key);
          return !start || evMeta.endedIds.has(start.id);
        }),
        opts.selector,
      );
      targetRows = [...new Map(historical.map((row) => [row.key, row])).values()];
    }
    if (targetRows.length === 0) {
      throw new Error(`no agent matching "${opts.selector}" in run ${runId}`);
    }
  } else if (failedRows.length > 0) {
    targetRows = failedRows;
  } else {
    targetRows = [];
  }

  const targetPrompts: string[] = [];
  const nodes: InspectedNode[] = await Promise.all(
    targetRows.map(async (row): Promise<InspectedNode> => {
      const promptMeta = evMeta.promptByKey.get(row.key);
      const [trace, recorded] = await Promise.all([readTrace(runDir, row), readFailureInput(runDir, row)]);
      const allCalls = trace?.toolCalls ?? [];
      const failedToolCalls = allCalls.filter((c) => !c.ok);
      const recentToolCalls = allCalls.slice(-recentToolsLimit);

      let input: InspectedNodeInput | undefined;
      const prompt = recorded?.prompt ?? promptMeta?.prompt;
      if (prompt !== undefined) {
        targetPrompts.push(prompt);
        const cut = previewField(prompt, maxFieldChars);
        const eventTruncated = !recorded && promptMeta?.promptTruncated;
        const options = recorded?.options ?? promptMeta;
        input = {
          source: recorded ? 'journal' : 'event-preview',
          prompt: cut.text,
          ...(eventTruncated ? {} : { promptLength: prompt.length }),
          ...(cut.truncated || eventTruncated ? { promptTruncated: true } : {}),
          // Older rows have the run's default here although the runner did not know the model.
          model: row.model === null ? options?.model : (recorded?.model ?? promptMeta?.model),
          tools: recorded?.tools ?? promptMeta?.tools,
          effort: options?.effort,
          isolation: options?.isolation,
          schema: recorded
            ? recorded.options.schema === undefined
              ? undefined
              : previewField(stringifyCompact(recorded.options.schema), maxFieldChars).text
            : promptMeta?.schema,
        };
      }

      let resultPreview: string | undefined;
      let resultTruncated: boolean | undefined;
      if (row.result !== null && row.result !== undefined) {
        const resolved = await resolveResult(runDir, row);
        const cut = previewField(stringifyCompact(resolved), maxFieldChars);
        resultPreview = cut.text;
        if (cut.truncated) resultTruncated = true;
      }

      const finalText =
        trace?.finalText && trace.finalText.trim() !== ''
          ? previewField(trace.finalText, maxFieldChars).text
          : undefined;
      const raw = row.raw !== undefined ? previewField(row.raw, maxFieldChars).text : undefined;

      return {
        index: row.index,
        key: row.key,
        ...(row.label !== undefined ? { label: row.label } : {}),
        ...(row.phase !== undefined ? { phase: row.phase } : {}),
        ...(promptMeta?.group !== undefined ? { group: promptMeta.group } : {}),
        ...(row.board ? { board: row.board } : {}),
        status: row.status,
        ...(row.error !== undefined ? { error: row.error } : {}),
        ...(row.model !== undefined ? { model: row.model } : {}),
        usage: row.usage,
        ...(input ? { input } : {}),
        ...(resultPreview !== undefined ? { resultPreview } : {}),
        ...(resultTruncated ? { resultTruncated: true } : {}),
        ...(finalText !== undefined ? { finalText } : {}),
        ...(raw !== undefined ? { raw } : {}),
        totalToolCalls: allCalls.length,
        failedToolCalls,
        recentToolCalls,
        ...(row.worktree !== undefined ? { worktree: row.worktree } : {}),
        ...(row.messages?.length
          ? {
              messages: row.messages.map((m) => ({
                id: m.id,
                status: m.status,
                text: truncateText(m.text, 300).text,
                ...(m.error !== undefined ? { error: m.error } : {}),
              })),
            }
          : {}),
      };
    }),
  );

  // Build relevant upstream state: completed nodes before the earliest target node (or before a script throw).
  const targetKeys = new Set(targetRows.map((r) => r.key));
  const earliestTargetPos =
    targetRows.length > 0
      ? Math.min(...targetRows.map((r) => latestRows.findIndex((x) => x.key === r.key)))
      : status === 'failed'
        ? latestRows.length
        : -1;

  const upstream: UpstreamSummary[] = [];
  if (earliestTargetPos > 0 && maxUpstream > 0) {
    const candidates = latestRows
      .slice(0, earliestTargetPos)
      .filter((r) => r.status === 'ok' && !targetKeys.has(r.key));
    const resolvedCandidates = await Promise.all(
      candidates.map(async (row, pos) => {
        const resolved = await resolveResult(runDir, row);
        const text = stringifyCompact(resolved);
        const referenced = isReferencedInPrompts(row, text, targetPrompts);
        return { row, pos, text, referenced };
      }),
    );

    // Referenced nodes first (most relevant), then most recent preceding nodes; preserve execution order in output.
    const referenced = resolvedCandidates.filter((c) => c.referenced);
    const unreferenced = resolvedCandidates.filter((c) => !c.referenced);
    const remaining = maxUpstream - referenced.length;
    const chosen = [
      ...referenced.slice(-maxUpstream),
      ...(remaining > 0 ? unreferenced.slice(-remaining) : []),
    ].sort((a, b) => a.pos - b.pos);

    for (const c of chosen) {
      const cut = previewField(c.text, upstreamPreviewChars);
      upstream.push({
        index: c.row.index,
        key: c.row.key,
        ...(c.row.label !== undefined ? { label: c.row.label } : {}),
        ...(c.row.phase !== undefined ? { phase: c.row.phase } : {}),
        reason: c.referenced ? 'referenced-in-prompt' : 'preceding-step',
        resultPreview: cut.text,
        resultTruncated: cut.truncated,
      });
    }
  }

  let argsPreview: string | undefined;
  let argsTruncated: boolean | undefined;
  if (rawArgs !== undefined && rawArgs !== '' && rawArgs !== 'null') {
    const cut = previewField(rawArgs, opts.full ? Infinity : compact ? 500 : 1_500);
    argsPreview = cut.text;
    if (cut.truncated) argsTruncated = true;
  }

  const replayedFrom =
    runMeta && typeof runMeta.replayedFrom === 'object' && runMeta.replayedFrom !== null
      ? (runMeta.replayedFrom as { runId: string; from?: string })
      : undefined;

  const overview: RunOverviewItem[] | undefined =
    !compact || (failedRows.length === 0 && opts.selector === undefined)
      ? latestRows.map((r) => ({
          index: r.index,
          key: r.key,
          ...(r.label !== undefined ? { label: r.label } : {}),
          ...(r.phase !== undefined ? { phase: r.phase } : {}),
          status: r.status,
          ...(r.board ? { board: r.board } : {}),
          ...(evMeta.cachedInLastAttempt.has(r.key) ? { cached: true } : {}),
          ...(r.error !== undefined ? { error: r.error } : {}),
        }))
      : undefined;

  const boards = inspectBoards(
    events,
    targetKeys,
    opts.full ? Infinity : compact ? 5 : 20,
    opts.full ? Infinity : Math.min(maxFieldChars, compact ? 200 : 500),
  );
  let firstFailureReplaySelector: string | undefined;
  const failed = targetRows.find((row) => row.status !== 'ok');
  if (failed) {
    // An incomplete run can still be inspected. Only recommend a cut that replay can verify.
    const { calls: timeline } = await readCallOrder(runDir).catch(() => ({ calls: [] }));
    const node = timeline.find((n) => n.id === failed.index && n.key === failed.key);
    if (node) {
      const label = node.label;
      const usableLabel =
        label &&
        label.trim() === label &&
        !/^(?:phase:|#\d+$)/i.test(label) &&
        timeline.filter((n) => n.label === label).length === 1;
      firstFailureReplaySelector = usableLabel ? label : `#${node.id}`;
    }
  }

  let reportOutcome: InspectReport['outcome'] = outcome;
  if (outcome?.ok && !opts.full) {
    const cut = previewField(
      stringifyCompact(outcome.result),
      Math.min(maxFieldChars, compact ? 400 : 1_200),
    );
    if (cut.truncated) reportOutcome = { ok: true, result: cut.text, resultTruncated: true };
  }

  const stats: InspectReport['stats'] = {
    totalAgents: evMeta.lastStartIdx >= 0 ? evMeta.starts.size : latestRows.length,
    ok: okCount,
    null: nullCount,
    skipped: skippedCount,
    journalCacheHits: evMeta.journalCacheHits,
    staleCacheHits: evMeta.staleCacheHits,
    liveCalls: evMeta.liveCalls,
    inputTokens: totalInput(totalUsage),
    outputTokens: totalUsage.output_tokens,
    promptCacheRatio: cacheReadRatio(totalUsage),
    droppedSlots: evMeta.dropped.length,
    ...(evMeta.durationMs !== undefined ? { durationMs: evMeta.durationMs } : {}),
  };

  const model = typeof runMeta?.model === 'string' ? runMeta.model : evMeta.model;
  const runner = typeof runMeta?.runner === 'string' ? runMeta.runner : evMeta.runner;
  const dryRun = typeof runMeta?.dryRun === 'boolean' ? runMeta.dryRun : evMeta.dryRun;
  const models = [...new Set(latestRows.flatMap((row) => row.model ?? []))];
  const { staleCacheHits, journalCacheHits } = stats;
  const unfinished =
    status === 'interrupted'
      ? 'The process that ran this run is gone and left no result.'
      : outcome?.ok === false && outcome.error.startsWith(`run ${runId} stopped`)
        ? 'The run was stopped before it finished.'
        : undefined;
  const saved = new Set(rawRows.filter((row) => row.status === 'ok').map((row) => row.key)).size;
  const warnings = [
    ...(unfinished
      ? [
          `${unfinished} ${saved} ${saved === 1 ? 'answer is' : 'answers are'} saved. To finish it, resume it in ` +
            `the same directory: Workflow({ resumeFromRunId: "${runId}" }) or ` +
            `\`${resumeCommand(runId, { runner, model, dryRun })}\`.`,
        ]
      : []),
    ...(degraded ? [degradedWarning(stats, failures)] : []),
    ...(staleCacheHits > 0 ? [staleWarning(staleCacheHits, journalCacheHits, evMeta.changed)] : []),
  ];

  return {
    ...(firstFailureReplaySelector !== undefined ? { firstFailureReplaySelector } : {}),
    runId,
    ...(evMeta.name !== undefined ? { name: evMeta.name } : {}),
    status,
    degraded,
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
    compact,
    ...(opts.full ? { full: true } : {}),
    ...(model !== undefined && modelLabel(runner, model) === model ? { model } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(runner !== undefined ? { runner } : {}),
    dryRun,
    ...(replayedFrom ? { replayedFrom } : {}),
    ...(reportOutcome !== undefined ? { outcome: reportOutcome } : {}),
    ...(argsPreview !== undefined ? { argsPreview } : {}),
    ...(argsTruncated ? { argsTruncated: true } : {}),
    stats,
    failures,
    logs,
    ...(allLogs.length > logs.length ? { omittedLogs: allLogs.length - logs.length } : {}),
    nodes,
    upstream,
    ...(overview ? { overview } : {}),
    ...(boards.length ? { boards } : {}),
    ...(evMeta.liveAgents.length > 0 ? { liveAgents: evMeta.liveAgents } : {}),
  };
}

export type RunSummary = Pick<
  InspectReport,
  'status' | 'degraded' | 'warning' | 'stats' | 'failures' | 'logs'
>;

/**
 * What a reader needs beside a run's result to know whether to trust it, or what became of a run without
 * one. Undefined when the run left no readable files: a missing summary must never hide the result itself.
 */
export async function summarizeRun(runDir: string, runId: string): Promise<RunSummary | undefined> {
  try {
    const report = await inspectRun(runDir, runId, { compact: true, maxUpstream: 0 });
    const { status, degraded, warning, stats, failures, logs } = report;
    return { status, degraded, ...(warning !== undefined ? { warning } : {}), stats, failures, logs };
  } catch {
    return undefined;
  }
}

/** Renders an `InspectReport` as minimal, high-signal Markdown suited for coding-agent context windows. */
export function formatInspectMarkdown(report: InspectReport): string {
  const n = (v: number) => v.toLocaleString('en-US');
  const lines: string[] = [];

  const title = report.name ? `${report.runId} (${report.name})` : report.runId;
  const badge = report.degraded ? `${report.status}, degraded` : report.status;
  lines.push(`# Run ${title} — ${badge}`);

  const metaParts: string[] = [];
  if (report.runner) metaParts.push(`runner: \`${report.runner}\``);
  const own = modelLabel(report.runner, DEFAULT_MODEL);
  const models = report.models ?? (report.model ? [report.model] : own && own !== DEFAULT_MODEL ? [own] : []);
  if (models.length > 0)
    metaParts.push(`${models.length > 1 ? 'models' : 'model'}: ${models.map((m) => `\`${m}\``).join(', ')}`);
  metaParts.push(
    `agents: ${report.stats.totalAgents} (${report.stats.ok} ok, ${report.stats.null} null, ${report.stats.skipped} skipped)`,
  );
  if (report.stats.journalCacheHits > 0) {
    metaParts.push(`journal cache hits: ${report.stats.journalCacheHits}`);
  }
  const cachePct =
    report.stats.promptCacheRatio === null
      ? ''
      : ` (${Math.round(report.stats.promptCacheRatio * 100)}% prompt-cached)`;
  metaParts.push(`tokens: ${n(report.stats.inputTokens)} in${cachePct}, ${n(report.stats.outputTokens)} out`);
  if (report.replayedFrom) {
    metaParts.push(
      `replayed from: \`${report.replayedFrom.runId}\`${report.replayedFrom.from ? ` (--from ${report.replayedFrom.from})` : ''}`,
    );
  }
  lines.push(`- ${metaParts.join(' · ')}`);

  if (report.warning) lines.push(`- **warning:** ${report.warning}`);
  if (report.outcome) {
    if (report.outcome.ok) {
      const preview = report.outcome.resultTruncated
        ? String(report.outcome.result)
        : stringifyCompact(report.outcome.result);
      lines.push(`- outcome: \`ok\` — \`${preview}\``);
    } else {
      lines.push(`- outcome: \`failed\` — ${report.outcome.error}`);
    }
  }

  if (report.argsPreview !== undefined) {
    lines.push(`- args: \`${report.argsPreview}\``);
  }

  for (const board of report.boards ?? []) {
    lines.push('', `## Board \`${board.name}\` · attempt ${board.attempt}`);
    for (const member of board.members) {
      const limit = member.noticeLimitReached ? ' (notice limit reached)' : '';
      const label = member.label ? ` ${member.label}` : '';
      const checks = `${member.reads} ${member.reads === 1 ? 'check' : 'checks'}`;
      const hints = `${member.notices} ${member.notices === 1 ? 'notice' : 'notices'}`;
      lines.push(`- #${member.agentId}${label} · ${checks} · ${hints}${limit}`);
    }
    if (!board.totalPosts) continue;
    lines.push(
      '',
      `Untrusted peer posts (last ${board.posts.length} of ${board.totalPosts}). Readers are agents whose board_read returned the post.`,
      '',
    );
    for (const post of board.posts) {
      const label = post.label ? ` (${post.label.replace(/\s+/g, ' ')})` : '';
      const readers = post.readBy.map((id) => `#${id}`).join(', ') || 'none';
      lines.push(
        `    Post ${post.id} by #${post.agentId}${label} · readers ${readers} · ${JSON.stringify(post.text)}`,
      );
    }
  }

  if (report.liveAgents && report.liveAgents.length > 0) {
    lines.push('', '## Active / Stale Live Agents');
    for (const a of report.liveAgents) {
      const name = a.label ?? `#${a.id}`;
      const activity = a.progress?.summary ? ` — ${a.progress.summary}` : '';
      lines.push(`- \`#${a.id} ${name}\` [${a.state}, ${a.turns} turns]${activity}`);
    }
  }

  // One failed agent is described in full below; anything more is easier to read by reason first.
  if (report.stats.droppedSlots > 0 || report.failures.reduce((sum, f) => sum + f.count, 0) > 1) {
    lines.push('', '## Why agents and slots were lost');
    for (const f of report.failures) {
      const more = f.count > f.where.length ? `, +${f.count - f.where.length} more` : '';
      lines.push(`- ${f.count} × ${f.reason} (${f.where.join(', ')}${more})`);
    }
  }

  if (report.logs.length > 0) {
    const total = report.logs.length + (report.omittedLogs ?? 0);
    lines.push('', `## Log (${report.omittedLogs ? `last ${report.logs.length} of ${total}` : total})`);
    for (const line of report.logs) lines.push(`- ${line.replace(/\s*\n\s*/g, ' ')}`);
  }

  if (report.nodes.length > 0) {
    const heading = report.nodes.every((node) => node.status !== 'ok')
      ? `## Failed Nodes (${report.nodes.length})`
      : `## Inspected Nodes (${report.nodes.length})`;
    lines.push('', heading);
    for (const node of report.nodes) {
      const id = node.label
        ? `\`${node.label}\` (#${node.index})`
        : `#${node.index} (\`${node.key.slice(0, 12)}\`)`;
      const phasePart = node.phase ? ` · phase \`${node.phase}\`` : '';
      const groupPart = node.group ? ` · workflow \`${node.group}\`` : '';
      lines.push('', `### ${id} [${node.status}]${phasePart}${groupPart}`);
      if (node.error) lines.push(`- **error:** ${node.error}`);

      const specParts: string[] = [];
      if (node.board) specParts.push(`board=\`${node.board}\``);
      const model = modelLabel(report.runner, node.input?.model, node.model);
      if (model) specParts.push(`model=\`${model}\``);
      if (node.input?.effort) specParts.push(`effort=\`${node.input.effort}\``);
      if (node.input?.isolation) specParts.push(`isolation=\`${node.input.isolation}\``);
      if (node.input?.schema === true) specParts.push('schema present (definition unavailable)');
      if (node.input?.tools?.length) specParts.push(`tools=[${node.input.tools.join(', ')}]`);
      specParts.push(`tokens=${n(totalInput(node.usage))} in / ${n(node.usage.output_tokens)} out`);
      lines.push(`- **meta:** ${specParts.join(', ')}`);

      if (typeof node.input?.schema === 'string') {
        let fenceLength = 3;
        for (const match of node.input.schema.matchAll(/`+/g)) {
          fenceLength = Math.max(fenceLength, match[0].length + 1);
        }
        const fence = '`'.repeat(fenceLength);
        lines.push('- **schema:**', `${fence}json`, node.input.schema, fence);
      }
      if (node.input?.prompt !== undefined) {
        const length =
          node.input.promptLength === undefined
            ? 'total length unknown'
            : `${node.input.promptLength} characters`;
        const source = node.input.source === 'event-preview' ? ', event preview' : '';
        lines.push(`- **input prompt (${length}${source}):**`, '```text', node.input.prompt, '```');
      }
      if (node.failedToolCalls.length > 0) {
        lines.push(`- **failed tool calls (${node.failedToolCalls.length} of ${node.totalToolCalls}):**`);
        for (const c of node.failedToolCalls) {
          lines.push(`  - ✗ \`${c.tool}\` ${c.inputSummary}`);
        }
      } else if (node.recentToolCalls.length > 0) {
        lines.push(`- **recent tool calls (${node.recentToolCalls.length} of ${node.totalToolCalls}):**`);
        for (const c of node.recentToolCalls) {
          lines.push(`  - ${c.ok ? '✓' : '✗'} \`${c.tool}\` ${c.inputSummary}`);
        }
      }
      if (node.resultPreview !== undefined) {
        lines.push('- **output result:**', '```json', node.resultPreview, '```');
      }
      if (node.raw !== undefined) {
        lines.push('- **raw unparsed output:**', '```text', node.raw, '```');
      } else if (node.finalText !== undefined) {
        lines.push('- **final text:**', '```text', node.finalText, '```');
      }
      if (node.worktree) {
        lines.push(`- **dirty worktree:** \`${node.worktree.path}\``);
        if (node.worktree.diffStat.trim()) {
          lines.push('```text', node.worktree.diffStat.trim(), '```');
        }
      }
    }
  } else if (report.status === 'failed' && report.stats.droppedSlots === 0) {
    lines.push('', '## Failure Summary');
    lines.push('No individual agent failed; the workflow script threw directly.');
  }

  if (report.upstream.length > 0) {
    lines.push('', `## Relevant Upstream State (${report.upstream.length})`);
    for (const u of report.upstream) {
      const id = u.label ? `\`${u.label}\` (#${u.index})` : `#${u.index}`;
      const phasePart = u.phase ? ` [${u.phase}]` : '';
      const why = u.reason === 'referenced-in-prompt' ? 'referenced in failing prompt' : 'preceding step';
      lines.push(`- ${id}${phasePart} (${why}): \`${u.resultPreview}\``);
    }
  }

  if (report.overview && report.overview.length > 0) {
    lines.push('', `## Agents (${report.overview.length})`);
    for (const item of report.overview) {
      const id = item.label ?? item.key.slice(0, 12);
      const cached = item.cached ? ' [CACHE HIT]' : '';
      const phase = item.phase ? ` (${item.phase})` : '';
      const err = item.error ? ` — ${item.error}` : '';
      lines.push(`- #${item.index} \`${id}\`${phase} [${item.status}]${cached}${err}`);
    }
  }

  if (report.firstFailureReplaySelector !== undefined) {
    const value = report.firstFailureReplaySelector;
    const selector = /^[\w.:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
    const command = `megaswarm replay ${report.runId} --from ${selector}${executionFlags(report)}`;
    lines.push('', `> Replay from first failure: \`${command}\``);
  }

  return `${lines.join('\n')}\n`;
}
