import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { MegaswarmError } from './types.js';

function hasCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException).code ?? '');
}

// Remove only the observed owner's unique marker. Another contender may have already
// replaced the directory. rmdir cannot delete a new owner's nonempty claim.
async function release(directory: string, marker: string): Promise<void> {
  try {
    await rmdir(join(directory, marker));
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  await removeIfEmpty(directory);
}

async function removeIfEmpty(directory: string): Promise<void> {
  try {
    await rmdir(directory);
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) throw error;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM (or any other ambiguous result) is not evidence of a dead process.
    return !hasCode(error, 'ESRCH');
  }
}

/** Serialize local CLI and library writers through the final event and outcome writes. */
export async function acquireRunWriter(
  runDir: string,
  mode: 'new' | 'resume' = 'resume',
): Promise<() => Promise<void>> {
  try {
    if (mode === 'new') {
      await mkdir(dirname(runDir), { recursive: true });
      await mkdir(runDir);
    }
    return await claim(runDir);
  } catch (error) {
    if (error instanceof MegaswarmError) throw error;
    // Reserving the run directory is part of opening its journal (spec 3.1).
    throw new MegaswarmError(`journal unwritable at ${runDir}: ${String(error)}`, 'journal_unwritable');
  }
}

async function claim(runDir: string): Promise<() => Promise<void>> {
  const lock = join(runDir, '.writer');
  const marker = `${process.pid}-${randomUUID()}`;
  const candidate = await mkdtemp(join(runDir, '.writer-'));
  const busy = new MegaswarmError(`run ${basename(runDir)} is already running`, 'run_busy');
  try {
    // Publish a nonempty directory atomically. A crash cannot leave a lock with no PID.
    await mkdir(join(candidate, marker));
    for (let tries = 0; tries < 4; tries++) {
      try {
        await rename(candidate, lock);
        return () => release(lock, marker);
      } catch (error) {
        if (
          !hasCode(error, 'ENOTEMPTY', 'EEXIST') &&
          !(process.platform === 'win32' && hasCode(error, 'EPERM', 'EACCES'))
        )
          throw error;
      }
      const owners = await readdir(lock).catch((error) => {
        if (!hasCode(error, 'ENOENT')) throw error;
        return [];
      });
      if (!owners.length) {
        // A concurrent release removed its marker, or died between the two rmdir calls.
        await removeIfEmpty(lock);
        continue;
      }
      const owner = owners[0]!;
      const match = /^([1-9]\d*)-[0-9a-f-]{36}$/.exec(owner);
      if (owners.length !== 1 || !match || alive(Number(match[1]))) throw busy;
      await release(lock, owner);
    }
    throw busy;
  } catch (error) {
    await release(candidate, marker);
    throw error;
  }
}
