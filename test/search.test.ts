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
    expect(await grep('verifyToken', { glob: 'dist/**/*.js' })).toContain('dist/bundle.js:1:');
    expect(await grep('verifyToken', { glob: 'none/*.js' })).toBe('No matches.');
    expect(await grep('verifyToken', { path: '.megaswarm/worktrees/r' })).toContain('src/auth.ts:1:');
    expect(await glob('dist/**')).toBe('dist/bundle.js');
  });

  it('are found by their exact name, and a directory says how to list it', async () => {
    expect(await glob('src/types.gen.ts')).toBe('src/types.gen.ts');
    expect(await glob('dist/bundle.js')).toBe('dist/bundle.js');
    expect(await glob('src/auth.js')).toBe('No files matched.');
    expect(await glob('src')).toBe('No files matched. src is a directory: use "src/**".');
  });

  it('are searched when the glob is their exact name', async () => {
    await write({ '.env.gen.ts': 'KEY=1\n', 'src/.env.gen.ts': 'KEY=2\n' });
    expect(await grep('onlyIn', { glob: 'src/types.gen.ts' })).toBe('src/types.gen.ts:1:onlyInGenerated');
    expect(await grep('KEY', { glob: '.env.gen.ts' })).toBe('.env.gen.ts:1:KEY=1');
    expect(await grep('KEY', { path: 'src', glob: '.env.gen.ts' })).toBe('src/.env.gen.ts:1:KEY=2');
    // It was searched, so it is not among what was not.
    expect(await grep('none', { path: 'src', glob: 'src/types.gen.ts' })).toBe(
      'No matches.\nNot searched because git ignores it: 1 file. Name a path to search it anyway.',
    );
  });

  it('are searched when the glob names their directory below the path', async () => {
    await write({ 'packages/api/dist/out.js': 'built()\n' });
    expect(await grep('verifyToken', { path: '.', glob: 'dist/**' })).toContain('dist/bundle.js:1:');
    expect(await grep('built', { path: 'packages/api', glob: 'dist/*.js' })).toBe(
      'packages/api/dist/out.js:1:built()',
    );
    expect(await grep('built', { path: 'packages', glob: 'packages/api/dist/**' })).toBe(
      'packages/api/dist/out.js:1:built()',
    );
  });

  it('are all there is when the working directory itself is ignored', async () => {
    expect(await grep('verifyToken', {}, path.join(dir, 'dist'))).toContain('bundle.js:1:');
  });
});

describe('a glob', () => {
  beforeEach(async () => {
    await repo({ 'AGENTS.md': 'rules\n', 'packages/api/src/x.ts': 'needle\n', 'src/a.ts': 'needle\n' });
    await fs.symlink('AGENTS.md', path.join(dir, 'CLAUDE.md'));
  });

  it.each([
    ['./src/**/*.ts', 'src/a.ts'],
    ['src//*.ts', 'src/a.ts'],
    ['packages/../src/*.ts', 'src/a.ts'],
    ['./src/a.ts', 'src/a.ts'],
    ['ROOT/src/*.ts', 'src/a.ts'],
    ['ROOT/src/a.ts', 'src/a.ts'],
  ])('finds the same files however it is written: %s', async (pattern, file) => {
    const written = pattern.replace('ROOT', dir);
    expect(await glob(written)).toBe(file);
    expect(await grep('needle', { glob: written })).toBe(`${file}:1:needle`);
  });

  it('that names a symlink to a file finds it', async () => {
    expect(await glob('CLAUDE.md')).toBe('CLAUDE.md');
    expect(await grep('rules', { glob: 'CLAUDE.md' })).toBe('CLAUDE.md:1:rules');
  });

  it('may be meant from the path that is given with it', async () => {
    const found = 'packages/api/src/x.ts:1:needle';
    expect(await grep('needle', { path: 'packages/api', glob: 'src/**/*.ts' })).toBe(found);
    expect(await grep('needle', { path: 'packages/api', glob: 'packages/*/src/*.ts' })).toBe(found);
    expect(await grep('needle', { path: 'packages/api', glob: 'src/x.ts' })).toBe(found);
    expect(await grep('needle', { path: 'packages/api', glob: 'lib/**' })).toBe('No matches.');
  });

  it('that leads out of the given path says where to search instead', async () => {
    await repo({ 'packages/web/src/y.ts': 'needle\n', 'src/deep/z.ts': 'needle\n', 'z.ts': 'needle\n' });
    const search = (where: string, glob: string) => grep('needle', { path: where, glob });
    const instead = (base: string, given: string) =>
      `No matches.\nThe glob leads to ${base}, which is not in ${given}. Give path "${base}" to search there.`;
    for (const pattern of ['../web/**', './../web/src/y.ts', 'packages/web/**'])
      expect(await search('packages/api', pattern)).toMatch(/^No matches\.\n.* Give path "packages\/web/);
    expect(await search('packages/api', '../web/**')).toBe(instead('packages/web', 'packages/api'));
    expect(await search('src', '../z.ts')).toBe(instead('.', 'src'));
    expect(await search('packages/api', '../api/src/*.ts')).toBe('packages/api/src/x.ts:1:needle');
    expect(await search('packages/api', '../none/**')).toBe('No matches.');
  });

  it('that names a directory says how to search in it', async () => {
    for (const name of ['src', 'src/', './src'])
      expect(await grep('needle', { glob: name })).toBe('No matches.\nsrc is a directory: use "src/**".');
    expect(await glob('src/')).toBe('No files matched. src is a directory: use "src/**".');
    for (const name of ['.', './', dir, `${dir}/`]) {
      expect(await glob(name)).toBe('No files matched. . is a directory: use "**".');
      expect(await grep('needle', { glob: name })).toBe('No matches.\n. is a directory: use "**".');
    }
  });

  it('that leads out of the working directory is refused', async () => {
    for (const pattern of ['../**', '/src/*.ts', '../x.ts', `${dir}-other/*.ts`]) {
      await expect(glob(pattern)).rejects.toThrow('path is outside the working directory');
      await expect(grep('needle', { glob: pattern })).rejects.toThrow('outside the working directory');
      const above = pattern.replace(/^\.\.\//, '../../');
      await expect(grep('needle', { path: 'src', glob: above })).rejects.toThrow('outside the working');
    }
  });
});

describe('the state directory', () => {
  const own = {
    '.megaswarm/workflows/audit.js': 'needle\n',
    '.megaswarm/tools/find.js': 'needle\n',
    '.maestro/login.yaml': 'needle\n',
  };
  const written = {
    '.megaswarm/runs/r/script.js': 'needle\n',
    '.megaswarm/worktrees/r/w/src/a.ts': 'needle\n',
    '.megaswarm/evals/e.json': 'needle\n',
    '.maestro/runs/r/script.js': 'needle\n',
  };
  const found = Object.keys(own).sort();

  it.each(['in a repository', 'without git'])(
    '%s has the files of its owner and not those of runs',
    async (where) => {
      if (where === 'in a repository') await repo(own);
      else await write(own);
      await write(written);
      expect(await grep('needle')).toBe(found.map((file) => `${file}:1:needle`).join('\n'));
      expect(await glob('**/*.{js,yaml,ts,json}')).toBe(found.join('\n'));
      expect(await grep('needle', { path: '.megaswarm' })).toBe(
        '.megaswarm/tools/find.js:1:needle\n.megaswarm/workflows/audit.js:1:needle',
      );
      expect(await grep('needle', { path: '.megaswarm/runs' })).toBe('.megaswarm/runs/r/script.js:1:needle');
    },
  );

  it('is named as ignored only when it has more than runs', async () => {
    await repo({ '.gitignore': '.megaswarm/\n', 'a.ts': 'x\n' });
    await write({ '.megaswarm/runs/r/script.js': 'needle\n' });
    expect(await grep('needle')).toBe('No matches.');
    await write({ '.megaswarm/workflows/audit.js': 'needle\n' });
    expect(await grep('needle')).toContain('Not searched because git ignores it: .megaswarm/. Name a path');
    expect(await grep('needle', { path: '.megaswarm' })).toBe('.megaswarm/workflows/audit.js:1:needle');
  });
});

it('says that the list of files was cut, also when nothing matched', async () => {
  await repo({ 'src/real.ts': 'needle\n' });
  // Longer than what is read of `git ls-files`, without creating the files.
  const blob = git(dir, 'rev-parse', 'HEAD:src/real.ts').trim();
  const deep = Array(4).fill('d'.repeat(240)).join('/');
  const index = Array.from({ length: 11_500 }, (_, i) => `100644 ${blob}\tapp/${deep}/f${i}.txt\n`);
  execFileSync('git', ['update-index', '--index-info'], { cwd: dir, input: index.join('') });
  const more = 'There are more files than could be listed; start the pattern with a directory to narrow it.';
  expect(await glob('**/real.ts')).toBe(`No files matched.\n${more}`);
  expect(await glob('src/*.ts')).toBe('src/real.ts');
  expect(await grep('needle')).toBe(
    'No matches.\nThere are more files than could be listed; 0 were searched. Narrow path or glob.',
  );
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
