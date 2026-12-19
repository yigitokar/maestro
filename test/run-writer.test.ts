import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { acquireRunWriter } from '../src/run-writer.js';

it('protects a live writer in another process and lets only one contender reclaim its abandoned lock', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-writer-'));
  const lock = path.join(dir, '.writer');
  try {
    const owner = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const closed = once(owner, 'close');
    try {
      await once(owner, 'spawn');
      const marker = `${owner.pid}-${randomUUID()}`;
      await mkdir(path.join(lock, marker), { recursive: true });
      await expect(acquireRunWriter(dir)).rejects.toMatchObject({ code: 'run_busy' });
      expect(await readdir(lock)).toEqual([marker]);
    } finally {
      owner.stdin.end();
      await closed;
    }

    const results = await Promise.allSettled(Array.from({ length: 4 }, () => acquireRunWriter(dir)));
    const winners = results.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'run_busy' });
    }
    expect(await readdir(lock)).toEqual([expect.stringMatching(`^${process.pid}-`)]);
    await winners[0]!.value();
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
