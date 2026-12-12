// Each attempt records invocation order, including calls served from the cache. Journal rows only
// exist for live calls and may arrive in completion order. The event log is best-effort telemetry.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomicJson } from './atomic-json.js';
import { EVENT_LOG_FILE, type EventLogLine } from './event-log.js';
import type { WorkflowEvent } from './types.js';

export type RecordedCall = Omit<Extract<WorkflowEvent, { type: 'agent_start' }>, 'type' | 'runId'>;
const FILE = 'calls.json';

// Persist only selectors and cache keys, even when handed a full event.
function selectors({ id, key, label, phase, group }: RecordedCall): RecordedCall {
  // Plain JS workflows can pass null for an absent label. Keep that call selectable by index.
  return { id, key, label: typeof label === 'string' ? label : undefined, phase, group };
}

/** Publish once, after the attempt drains. A stale file cannot match the new run.json attempt ID. */
export async function writeCallOrder(
  runDir: string,
  attemptId: string,
  calls: readonly RecordedCall[],
): Promise<void> {
  await writeAtomicJson(join(runDir, FILE), { attemptId, count: calls.length, calls: calls.map(selectors) });
}

function validOrder(calls: RecordedCall[], count: number): boolean {
  if (!Array.isArray(calls) || count !== calls.length) return false;
  const keys = new Set<string>();
  for (const [i, call] of calls.entries()) {
    if (
      !call ||
      call.id !== i ||
      typeof call.key !== 'string' ||
      !/^[a-f0-9]{64}:\d+$/.test(call.key) ||
      keys.has(call.key)
    )
      return false;
    if (
      [call.label, call.phase, call.group].some((field) => field !== undefined && typeof field !== 'string')
    )
      return false;
    keys.add(call.key);
  }
  return true;
}

/** Pre-attempt-ID runs can only use a complete last event sequence with matching starts and ends. */
async function legacyOrder(
  runDir: string,
  meta: { runner: string; model: string; dryRun?: boolean },
): Promise<RecordedCall[] | undefined> {
  // The viewer skips malformed lines, which could turn a torn resume into a valid-looking older
  // attempt. Read backwards strictly through the latest run_start, ignoring older attempts.
  const log = await readFile(join(runDir, EVENT_LOG_FILE), 'utf8');
  if (!log.endsWith('\n')) return;
  const lines = log.slice(0, -1).split('\n');
  const last = lines.pop();
  if (!last || JSON.parse(last).type !== 'run_end') return;

  const calls: RecordedCall[] = [];
  const pending = new Map<number, string>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const ev = JSON.parse(lines[i]!) as EventLogLine;
    if (ev.type === 'run_end') return;
    if (ev.type === 'run_start') {
      if (ev.runner !== meta.runner || ev.model !== meta.model || ev.dryRun !== meta.dryRun) return;
      calls.reverse();
      return pending.size === 0 && validOrder(calls, calls.length) ? calls : undefined;
    }
    if (ev.type === 'agent_end') {
      if (pending.has(ev.id)) return;
      pending.set(ev.id, ev.key);
    }
    if (ev.type === 'agent_start') {
      if (pending.get(ev.id) !== ev.key || !pending.delete(ev.id)) return;
      calls.push(selectors(ev));
    }
  }
}

/** Resolve targeted replay only from a complete record for this attempt. */
export async function readCallOrder(
  runDir: string,
): Promise<{ attemptId: string | null; calls: RecordedCall[] }> {
  try {
    const raw = await readFile(join(runDir, FILE), 'utf8').catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return undefined;
    });
    const meta = JSON.parse(await readFile(join(runDir, 'run.json'), 'utf8'));
    if (raw === undefined && !('attemptId' in meta)) {
      const legacy = await legacyOrder(runDir, meta);
      if (legacy) return { attemptId: null, calls: legacy };
    } else if (raw !== undefined && typeof meta.attemptId === 'string' && meta.attemptId) {
      const { attemptId, calls, count } = JSON.parse(raw);
      if (attemptId === meta.attemptId && validOrder(calls, count))
        return { attemptId, calls: calls.map(selectors) };
    }
  } catch (cause) {
    throw new Error(
      'replay: cannot read the latest call order for --from. Wait for the source run to finish or resume it to rebuild the record.',
      {
        cause,
      },
    );
  }
  throw new Error(
    'replay: missing, incomplete or stale call order for --from. Wait for the source run to finish or resume it to rebuild the record.',
  );
}
