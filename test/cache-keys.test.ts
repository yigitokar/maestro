// The journal key of a call must never change by accident: a new key orphans every journal already on
// disk, so a resume would pay for finished agents again. These literals were recorded with 1.8.0.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { readEntries } from '../src/journal.js';
import { FakeRunner } from '../src/testing/fake-runner.js';
import { run } from '../src/workflow.js';

const SCRIPT = `export const meta = { name: 'pins', description: 'd', phases: [{ title: 'Find' }] };
const S = { type: 'object', properties: { file: { type: 'string' }, line: { type: 'integer' } }, required: ['file'] };
await agent('plain');
await agent('labelled', { label: 'a', phase: 'Find' });
await agent('alias', { model: 'haiku' });
await agent('full id', { model: 'claude-sonnet-5-6', effort: 'high' });
await agent('schema', { schema: S, tools: ['read_file', 'grep'] });
await agent('typo', { efort: 'high' });
await agent('map', { schema: { type: 'object', properties: { m: { type: 'object', additionalProperties: { type: 'string' } } } } });
return null;`;

const KEYS = {
  plain: '9de7748103097cea4622c1811891a5ea552e23b1cdc3ab5404bb19aadf676e1c:0',
  labelled: '341a0dc931f05c3a8f61b3778544217941e9ab284f01c5c2ee37beb2d8b867a7:0',
  'model alias': '8d10f72d35bca1d90e91176c39020a8ca65ba88ac724f828a88ee3aab2996c8b:0',
  'full model id and effort': '79376fb586c7fe3e55234b81bd9b7e02442a12a0b57db0e057bf34034c584be8:0',
  'schema and tools': '3bf43d79af244a7991c5bc5d08fb3863d7fd52d0a08c766f95e79ea2920b06f4:0',
  'unknown option': 'beec2ce571bf2427f14bacc2986fb85eb57e134114b06ff7260f578e46420cdd:0',
  'map field': 'ec577a1e52df623d90fd518b57d7d3094a5a1511881751ab9d173623a4f4fccf:0',
};

it('agent() calls keep the journal keys of 1.8.0', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-keys-'));
  try {
    const handle = run({ cwd, script: SCRIPT, runner: new FakeRunner() });
    await handle.promise;
    const keys = (await readEntries(handle.runDir)).map((row) => row.key);
    expect(Object.fromEntries(Object.keys(KEYS).map((name, i) => [name, keys[i]]))).toEqual(KEYS);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
