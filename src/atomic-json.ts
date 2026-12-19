import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

/** Publish complete JSON by renaming a flushed sibling file on the same filesystem. */
export async function writeAtomicJson(file: string, value: unknown): Promise<void> {
  return writeAtomicFile(file, `${JSON.stringify(value)}\n`);
}

export async function writeAtomicFile(file: string, contents: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, contents, { flush: true, flag: 'wx' });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}
