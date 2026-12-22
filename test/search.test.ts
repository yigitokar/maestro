// An agent reads "No matches" as "it does not exist". These tests hold grep, glob and `rg` to that: what
// exists is found, and what was not searched is said.

import { execFile, execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProcess } from '../src/run-process.js';
import { searchFiles } from '../src/search.js';
import { buildTools } from '../src/tools.js';

let dir: string;
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'megaswarm-search-')));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );

async function write(files: Record<string, string>, root = dir): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
}

async function repo(files: Record<string, string>, root = dir): Promise<void> {
  await write(files, root);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
}

const tools = new Map(buildTools(undefined, false).map((t) => [t.name, t]));
const use = (name: string, input: Record<string, unknown>, cwd = dir) =>
  tools.get(name)!.run(input, { cwd, signal: new AbortController().signal });
const grep = (pattern: string, where: { path?: string; glob?: string } = {}, cwd = dir) =>
  use('grep', { pattern, path: where.path ?? null, glob: where.glob ?? null }, cwd);
const glob = (pattern: string, cwd = dir) => use('glob', { pattern }, cwd);

it('rg without a path searches the working directory, not an empty stdin', async () => {
  await repo({ 'src/auth.ts': 'export function verifyToken() {}\n' });
  expect(await use('bash', { command: 'rg verifyToken' })).toContain(
    'src/auth.ts:export function verifyToken',
  );
  expect(await use('bash', { command: 'rg -n verifyToken' })).toContain('src/auth.ts:1:');
  expect(await use('bash', { command: 'rg nothingLikeThis' })).toBe('No matches.');
});

describe('files git ignores', () => {
  beforeEach(async () => {
    await repo({ '.gitignore': 'dist/\n*.gen.ts\n.megaswarm\n', 'src/auth.ts': 'verifyToken()\n' });
    await write({
      'dist/bundle.js': 'verifyToken()\n'.repeat(300),
      '.megaswarm/worktrees/r/w/src/auth.ts': 'verifyToken()\n'.repeat(300),
      'src/types.gen.ts': 'onlyInGenerated\n',
    });
  });

  it('do not push the source out of the results', async () => {
    expect(await grep('verifyToken')).toBe('src/auth.ts:1:verifyToken()');
    expect(await glob('**/*.{ts,js}')).toBe('src/auth.ts');
  });

  it('are named when nothing else matches', async () => {
    expect(await grep('onlyInGenerated')).toBe(
      'No matches.\nNot searched because git ignores it: dist/ and 1 file. Name a path to search it anyway.',
    );
    expect(await grep('onlyInGenerated', { path: 'src' })).toContain('ignores it: 1 file.');
    expect(await glob('**/*.css')).toMatch(
      /^No files matched\.\nNot searched because git ignores it: dist\//,
    );
  });

  it('are searched when the agent names them', async () => {
    expect(await grep('onlyInGenerated', { path: 'src/types.gen.ts' })).toBe(
      'src/types.gen.ts:1:onlyInGenerated',
    );
    expect(await grep('verifyToken', { path: 'dist' })).toContain('dist/bundle.js:1:');
    expect(await grep('verifyToken', { path: '.megaswarm/worktrees/r' })).toContain('src/auth.ts:1:');
    expect(await glob('dist/**')).toBe('dist/bundle.js');
  });

  it('are all there is when the working directory itself is ignored', async () => {
    expect(await grep('verifyToken', {}, path.join(dir, 'dist'))).toContain('bundle.js:1:');
  });
});

it('finds new files, and code in a nested repository and in a submodule', async () => {
  await repo({ 'a.ts': 'needle a\n' });
  await repo({ 'lib/n.ts': 'needle nested\n' }, path.join(dir, 'vendor', 'three.js'));
  const upstream = path.join(dir, '..', `${path.basename(dir)}-upstream`);
  await repo({ 's.ts': 'needle sub\n' }, upstream);
  try {
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'sub.d');
    await write({ 'new.ts': 'needle new\n' });
    expect((await grep('needle')).split('\n')).toEqual([
      'a.ts:1:needle a',
      'new.ts:1:needle new',
      'sub.d/s.ts:1:needle sub',
      'vendor/three.js/lib/n.ts:1:needle nested',
    ]);
    expect(await glob('**/n.ts')).toBe('vendor/three.js/lib/n.ts');
  } finally {
    await fs.rm(upstream, { recursive: true, force: true });
  }
});

it('leaves out deleted files and never follows a symlink out of the directory', async () => {
  const outside = path.join(dir, '..', `${path.basename(dir)}-secret.txt`);
  await fs.writeFile(outside, 'needle outside\n');
  try {
    await repo({ 'gone.ts': 'needle\n', 'kept.ts': 'needle\n' });
    await fs.rm(path.join(dir, 'gone.ts'));
    await fs.symlink(outside, path.join(dir, 'link.ts'));
    expect(await grep('needle')).toBe('kept.ts:1:needle');
    expect(await glob('*.ts')).toBe('kept.ts');
  } finally {
    await fs.rm(outside, { force: true });
  }
});

it('works outside a repository, and in the right one when the environment names another', async () => {
  await write({ 'plain.txt': 'needle\n', 'node_modules/p/i.js': 'needle\n' });
  expect(await grep('needle')).toBe('plain.txt:1:needle');
  const other = path.join(dir, 'other');
  await repo({ 'x.txt': 'needle in other\n' }, other);
  vi.stubEnv('GIT_DIR', path.join(other, '.git'));
  vi.stubEnv('GIT_WORK_TREE', other);
  expect((await grep('needle')).split('\n')).toEqual(['other/x.txt:1:needle in other', 'plain.txt:1:needle']);
});

it('says which files were too large, and searches one that is named', async () => {
  await repo({ 'package-lock.json': `${'x'.repeat(3 * 1024 * 1024)}\nneedle\n`, 'a.txt': 'needle\n' });
  const note = 'Not searched because over 2 MB: package-lock.json. Name a file in path to search it.';
  expect(await grep('needle')).toBe(`a.txt:1:needle\n${note}`);
  expect(await grep('absent')).toBe(`No matches.\n${note}`);
  expect(await grep('needle', { path: 'package-lock.json' })).toBe('package-lock.json:2:needle');
});

it('says that a named binary file was not searched', async () => {
  await repo({ 'logo.png': 'PNG\0needle' });
  expect(await grep('needle', { path: 'logo.png' })).toBe(
    'No matches.\nlogo.png is a binary file and was not searched.',
  );
});

it('stops a pattern that backtracks forever without blocking the process', async () => {
  await write({ 'a.txt': `${'a'.repeat(60)}!\n` });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  const request = {
    root: dir,
    files: ['a.txt'],
    pattern: '^(a+)+$',
    matchCap: 9,
    lineCap: 99,
    sizeCap: 1e6,
  };
  try {
    await expect(searchFiles(request, { timeout: 300 })).rejects.toThrow(
      /longer than 0\.3 s.*simpler pattern/,
    );
    expect(ticks).toBeGreaterThan(5);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(searchFiles(request, { timeout: 20_000, signal: controller.signal })).rejects.toThrow(
      'aborted',
    );
  } finally {
    clearInterval(timer);
  }
});

describe('runProcess', () => {
  const node = (code: string, opts: { timeout?: number; signal?: AbortSignal } = {}) =>
    runProcess(process.execPath, ['-e', code], {
      cwd: dir,
      timeout: opts.timeout ?? 20_000,
      signal: opts.signal,
    });

  it('returns the exit code and both streams', async () => {
    expect(
      await node("process.stdout.write('é');process.stderr.write('err');process.exitCode = 3"),
    ).toMatchObject({ code: 3, stdout: 'é', stderr: 'err', timedOut: false, truncated: false });
  });

  it('stops at the timeout, also when a background child keeps the output open', async () => {
    const started = Date.now();
    const command = 'echo first; sleep 8 & exec sleep 8';
    const res = await runProcess('bash', ['-c', command], { cwd: dir, timeout: 300 });
    expect(res).toMatchObject({ stdout: 'first\n', timedOut: true });
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it('is not late when only a background process is left', async () => {
    const command = 'echo built; (sleep 8 &); echo started';
    const res = await runProcess('bash', ['-c', command], { cwd: dir, timeout: 300 });
    expect(res).toMatchObject({ code: 0, stdout: 'built\nstarted\n', timedOut: false });
    const failed = await runProcess('bash', ['-c', '(sleep 8 &); exit 3'], { cwd: dir, timeout: 300 });
    expect(failed).toMatchObject({ code: 3, timedOut: false });
  });

  /** Runs `code` in a process of its own, which has runProcess and ends when nothing keeps it. */
  const alone = (code: string, prefix = '') => {
    const module = fileURLToPath(new URL('../src/run-process.ts', import.meta.url));
    const source = `import fs from 'node:fs';\nimport { runProcess } from ${JSON.stringify(module)};\n${code}`;
    const args = ['-c', `${prefix}exec "$0" --input-type=module -e "$1"`, process.execPath, source];
    return promisify(execFile)('bash', args, { cwd: dir, timeout: 20_000 });
  };

  it('does not keep the process alive for what an aborted command leaves behind', async () => {
    const started = Date.now();
    const { stdout } = await alone(`
      const signal = AbortSignal.timeout(300);
      const opts = { cwd: '.', timeout: 60_000, signal };
      await runProcess('bash', ['-c', 'sleep 8; echo'], opts).catch((e) => console.log(e.message));`);
    expect(stdout).toBe('aborted\n');
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it('only rejects when no more files can be opened', async () => {
    const { stdout } = await alone(
      `
      console.log('start'); // stdout is opened at its first use
      const held = [];
      try { for (;;) held.push(fs.openSync('/dev/null', 'r')); } catch {}
      await runProcess('true', [], { cwd: '.', timeout: 9_000 }).catch((e) => console.log(e.message));
      for (const fd of held) fs.closeSync(fd);
      console.log((await runProcess('echo', ['on'], { cwd: '.', timeout: 9_000 })).stdout);`,
      'ulimit -n 100; ',
    );
    expect(stdout).toMatch(/^start\ncannot run true: spawn .*EMFILE\non\n/);
  });

  it('keeps the beginning of an endless output', async () => {
    const res = await node("const s = 'x'.repeat(1 << 20); for (;;) require('fs').writeSync(1, s)");
    expect(res).toMatchObject({ code: 0, truncated: true, timedOut: false });
    expect(res.stdout).toHaveLength(10 * 1024 * 1024);
  });

  it('rejects on abort and for an unknown program', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(node('setInterval(() => {}, 1000)', { signal: controller.signal })).rejects.toThrow(
      'aborted',
    );
    await expect(runProcess('no-such-program-x', [], { cwd: dir, timeout: 1000 })).rejects.toThrow(
      'command not found: no-such-program-x',
    );
  });
});
