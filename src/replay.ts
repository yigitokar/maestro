// Time-travel replay (`megaswarm replay <runId> --from <node>` & MCP `WorkflowReplay`).
// Forks a previous run's upstream `'ok'` journal entries (and their blobs) into a brand-new runId,
// invalidating the target node and everything at/after it in execution order while leaving the
// original run directory completely untouched for diffing and audit.

import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { type RecordedCall, readCallOrder } from './call-order.js';
import { type EventLogLine, readEventLines } from './event-log.js';
import { blobFileName, readEntries, resolveBlobFile } from './journal.js';
import type { Entry } from './types.js';

export interface ReplaySpec {
  /** Source runId whose upstream `'ok'` journal rows seed the new run (source run is never mutated). */
  runId: string;
  /**
   * Node selector to start live re-execution from: exact `label`, `#<index>` / `<index>`,
   * `phase:<title>`, or key prefix. When omitted, all `'ok'` rows are forked into the new run.
   */
  from?: string;
}

export interface TimelineNode extends RecordedCall {
  pos: number;
}

export interface ReplaySeed {
  sourceRunId: string;
  sourceRunDir: string;
  /** Targeted forks remember the selected attempt. null denotes a legacy source. */
  sourceAttemptId?: string | null;
  from?: string;
  /** Matched target node when `from` was specified. */
  target?: TimelineNode;
  /** Ordered `'ok'` journal rows copied into the forked run's journal. */
  seededRows: Entry[];
  /** Number of invalidated calls, including upstream board participants. */
  invalidatedCount: number;
}

/**
 * Best-effort timeline for display and untargeted forks. Never use this to decide a replay cut.
 * Prefers `events.jsonl` (exact last-attempt call order including cache hits), falling back
 * to deduplicated `journal.jsonl` rows when no event log exists.
 */
export function buildTimeline(rows: Entry[], events: EventLogLine[]): TimelineNode[] {
  let lastStartIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'run_start') {
      lastStartIdx = i;
      break;
    }
  }
  const fromEvents: TimelineNode[] = [];
  if (lastStartIdx >= 0) {
    for (let i = lastStartIdx + 1; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.type === 'agent_start') {
        fromEvents.push({
          pos: fromEvents.length,
          id: ev.id,
          key: ev.key,
          ...(ev.label !== undefined ? { label: ev.label } : {}),
          ...(ev.phase !== undefined ? { phase: ev.phase } : {}),
          ...(ev.group !== undefined ? { group: ev.group } : {}),
        });
      }
    }
  }
  if (fromEvents.length > 0) return fromEvents;

  // Fallback when events.jsonl is absent or has no agent_start lines: latest row per key in journal order.
  const byKey = new Map<string, Entry>();
  const order: string[] = [];
  for (const row of rows) {
    if (!byKey.has(row.key)) order.push(row.key);
    byKey.set(row.key, row);
  }
  return order.map((key, pos) => {
    const row = byKey.get(key)!;
    return {
      pos,
      id: row.index,
      key: row.key,
      ...(row.label !== undefined ? { label: row.label } : {}),
      ...(row.phase !== undefined ? { phase: row.phase } : {}),
    };
  });
}

/**
 * Resolves a `--from <node>` selector against a run's execution timeline.
 * Resolution order: `phase:<title>`, `#<index>`, unique label, bare index, unique key prefix.
 */
export function resolveReplayTarget(timeline: TimelineNode[], selector: string): TimelineNode | undefined {
  const trimmed = selector.trim();
  if (!trimmed) return undefined;

  if (/^phase:/i.test(trimmed)) {
    const wanted = trimmed.slice(6).trim();
    if (!wanted) return undefined;
    const exact = timeline.find((n) => n.phase === wanted);
    if (exact) return exact;
    const lower = wanted.toLowerCase();
    return timeline.find((n) => n.phase?.toLowerCase() === lower);
  }

  function uniqueMatch(matches: TimelineNode[]): TimelineNode | undefined {
    if (matches.length > 1) {
      const indices = matches.map((node) => `#${node.id}`).join(', ');
      throw new Error(`replay: node "${trimmed}" is ambiguous. Pass one of ${indices} with --from.`);
    }
    return matches[0];
  }

  if (/^#\d+$/.test(trimmed)) return timeline.find((n) => n.id === Number(trimmed.slice(1)));

  const byLabel = uniqueMatch(timeline.filter((n) => n.label === trimmed));
  if (byLabel) return byLabel;

  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed);
    const byId = timeline.find((n) => n.id === idx);
    if (byId) return byId;
  }

  return uniqueMatch(timeline.filter((n) => n.key.startsWith(trimmed)));
}

function describeAvailableNodes(timeline: TimelineNode[]): string {
  if (timeline.length === 0) return '(run has no recorded agents)';
  const sample = timeline
    .slice(0, 12)
    .map((n) => (n.label ? `${n.label} (#${n.id})` : `#${n.id} (${n.key.slice(0, 10)})`));
  const suffix = timeline.length > 12 ? `, +${timeline.length - 12} more` : '';
  return `available: ${sample.join(', ')}${suffix}`;
}

/**
 * Computes which `'ok'` journal rows from `sourceRunDir` should seed a forked replay run.
 * Pure read — makes no filesystem mutations, so an invalid `--from` fails cleanly before
 * the new run directory is created.
 */
export async function prepareReplaySeed(
  sourceRunDir: string,
  sourceRunId: string,
  from?: string,
): Promise<ReplaySeed> {
  if (!existsSync(sourceRunDir)) {
    throw new Error(`no run ${sourceRunId} under ${path.dirname(sourceRunDir)}`);
  }
  const trimmedFrom = from?.trim();
  // A completed order is published after the last append. Reading rows first could
  // combine an earlier journal snapshot with a just-finished resume's new order.
  const order = trimmedFrom ? await readCallOrder(sourceRunDir) : undefined;
  const rows = order
    ? await readEntries(sourceRunDir)
    : await readEntries(sourceRunDir).catch(() => [] as Entry[]);
  const timeline = order
    ? order.calls.map((call, pos) => ({ ...call, pos }))
    : buildTimeline(rows, (await readEventLines(sourceRunDir)).lines);

  const latestOk = new Map<string, Entry>();
  for (const row of rows) {
    if (row.status === 'ok') latestOk.set(row.key, row);
  }

  let cutPos = timeline.length;
  let target: TimelineNode | undefined;
  if (trimmedFrom) {
    target = resolveReplayTarget(timeline, trimmedFrom);
    if (!target) {
      throw new Error(
        `replay: node "${trimmedFrom}" not found in run ${sourceRunId} (${describeAvailableNodes(timeline)})`,
      );
    }
    cutPos = target.pos;
  }

  const invalidatedKeys = new Set(timeline.slice(cutPos).map((n) => n.key));
  const seededRows: Entry[] = [];
  let invalidatedCount = timeline.length - cutPos;
  const seen = new Set<string>();
  for (const node of timeline.slice(0, cutPos)) {
    if (invalidatedKeys.has(node.key) || seen.has(node.key)) continue;
    const okRow = latestOk.get(node.key);
    if (!okRow) continue;
    seen.add(node.key);
    // A later agent may have influenced an earlier peer through the board.
    if (okRow.board !== undefined) {
      invalidatedCount++;
      continue;
    }
    seededRows.push(structuredClone(okRow));
  }

  return {
    sourceRunId,
    sourceRunDir,
    ...(order ? { from: trimmedFrom, sourceAttemptId: order.attemptId } : {}),
    ...(target ? { target } : {}),
    seededRows,
    invalidatedCount,
  };
}

// A resume replaces run.json before changing its script, args or cached results. Check
// the version again after reading those inputs so a cut never spans two attempts.
async function assertReplaySource(seed: ReplaySeed): Promise<void> {
  if (seed.sourceAttemptId === undefined) return;
  const meta = JSON.parse(await readFile(path.join(seed.sourceRunDir, 'run.json'), 'utf8'));
  const current = 'attemptId' in meta ? meta.attemptId : null;
  if (current !== seed.sourceAttemptId) {
    throw new Error('replay: source run changed during replay. Wait for it to finish and retry.');
  }
}

async function stageReplayBlobs(dstBlobs: string, seed: ReplaySeed): Promise<void> {
  const srcBlobs = path.join(seed.sourceRunDir, 'blobs');
  for (const row of seed.seededRows) {
    if (row.blob === true) {
      const src = resolveBlobFile(srcBlobs, row.key, '.json');
      if (existsSync(src)) {
        await copyFile(src, path.join(dstBlobs, blobFileName(row.key, '.json')));
      }
    }
    if (row.traceBlob === true) {
      const src = resolveBlobFile(srcBlobs, row.key, '.trace.json');
      if (existsSync(src)) {
        await copyFile(src, path.join(dstBlobs, blobFileName(row.key, '.trace.json')));
      }
    }
  }
}

/**
 * Copy all source data before reserving the fork. If a resume changed the source
 * while copying large blobs, the caller can retry with the same target ID.
 */
export async function writeReplaySeed(
  targetRunDir: string,
  seed: ReplaySeed,
  reserveTarget?: () => Promise<void>,
): Promise<void> {
  const dstBlobs = path.join(targetRunDir, 'blobs');
  let staged: string | undefined;
  try {
    if (seed.seededRows.some((row) => row.blob || row.traceBlob)) {
      const parent = path.dirname(targetRunDir);
      await mkdir(parent, { recursive: true });
      staged = await mkdtemp(path.join(parent, '.replay-'));
      await stageReplayBlobs(staged, seed);
    }
    await assertReplaySource(seed);
    await reserveTarget?.();
    await mkdir(dstBlobs, { recursive: true });
    if (staged) {
      for (const file of await readdir(staged)) {
        await rename(path.join(staged, file), path.join(dstBlobs, file));
      }
    }
  } finally {
    if (staged) await rm(staged, { recursive: true, force: true });
  }

  if (!seed.seededRows.length) return;
  const lines = seed.seededRows.map((row) =>
    JSON.stringify({ ...row, cachedFrom: row.cachedFrom ?? seed.sourceRunId }),
  );
  const fh = await open(path.join(targetRunDir, 'journal.jsonl'), 'w');
  try {
    await fh.writeFile(`${lines.join('\n')}\n`, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}
