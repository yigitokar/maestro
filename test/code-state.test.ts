// A resume reuses answers about code that may have changed since. These tests fix what counts as a change, and
// where the run says that it reused such an answer.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeStateId, findStaleAnswers, nameFiles, readCodeState } from '../src/code-state.js';
import { inspectRun, summarizeRun } from '../src/inspect.js';
import { handleWorkflowReplayCall, handleWorkflowToolCall } from '../src/tool.js';
import type { AgentRunner, Entry, RunRequest } from '../src/types.js';
import { type RunOptions, run } from '../src/workflow.js';

const dirs: string[] = [];
async function tempDir(name: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `megaswarm-${name}-`)));
  dirs.push(dir);
  return dir;
}

/** A repository of its own for one test. Starting git is the slow part of this file, so tests run together. */
function helpersFor(repo: string) {
  const stateDir = path.join(repo, '.megaswarm');
  const git = (...args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile('git', args, { cwd: repo }, (error, stdout) =>
        error ? reject(error) : resolve(stdout.trim()),
      );
    });
  const write = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), content);
  };
  const commit = async (message = 'c') => {
    await git('add', '-A');
    await git('commit', '-q', '-m', message);
  };
  /** Names the files that changed between now and after `change`; false when nothing did. */
  async function changesOf(
    change: () => unknown,
    opts: { cwd?: string; state?: string; script?: string } = {},
  ) {
    const cwd = opts.cwd ?? repo;
    const state = opts.state ?? stateDir;
    const before = (await readCodeState(cwd, state))!;
    await change();
    const now = (await readCodeState(cwd, state))!;
    const id = codeStateId(before);
    const rows = [{ key: 'k', status: 'ok', code: id } as Entry];
    const script = opts.script ?? '';
    const stale = await findStaleAnswers({
      cwd,
      stateDir: state,
      rows,
      saved: { [id]: before },
      now,
      script,
    });
    return stale ? stale.files : false;
  }
  async function go(opts: Partial<RunOptions>) {
    const handle = run({ cwd: repo, runner: new Reader(), ...opts });
    const logs: string[] = [];
    handle.events.on('event', (e) => e.type === 'log' && logs.push(e.message));
    const result = await handle.promise;
    return { runId: handle.runId, runDir: handle.runDir, result, logs };
  }
  return { repo, stateDir, git, write, commit, changesOf, go };
}

let template: string;
beforeAll(async () => {
  template = await tempDir('code-template');
  const { git, write, commit } = helpersFor(template);
  await git('init', '-q', '--template=');
  for (const [key, value] of [
    ['user.name', 'T'],
    ['user.email', 't@example.com'],
    ['commit.gpgsign', 'false'],
  ])
    await git('config', key!, value!);
  await write('a.txt', 'one\n');
  await write('src/b.txt', 'two\n');
  await commit();
});
afterAll(() => Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true }))));

async function newRepo() {
  const repo = await tempDir('code');
  await fs.cp(template, repo, { recursive: true });
  return helpersFor(repo);
}

describe('what counts as a change of the code', () => {
  it.concurrent('nothing, and what git leaves alone', async () => {
    const { repo, write, commit, changesOf } = await newRepo();
    expect(await changesOf(() => {})).toBe(false);
    expect(await changesOf(() => fs.utimes(path.join(repo, 'a.txt'), 1, 1))).toBe(false);
    await write('.gitignore', 'build/\n');
    await commit();
    expect(await changesOf(() => write('build/out.js', 'x'))).toBe(false);
  });

  it.concurrent('an edit, a new file and a deletion, by name', async () => {
    const { repo, write, changesOf } = await newRepo();
    const changed = await changesOf(async () => {
      await write('a.txt', 'changed\n');
      await write('new dir/ü "q".txt', 'x');
      await fs.rm(path.join(repo, 'src/b.txt'));
    });
    expect(changed).toEqual(['a.txt', 'new dir/ü "q".txt', 'src/b.txt']);
  });

  it.concurrent('not the line endings that a commit changes', async () => {
    const { git, write, commit, changesOf } = await newRepo();
    // This one is in the repository with CRLF, and then git leaves it alone.
    await write('old.txt', 'one\r\n');
    await commit();
    await git('config', 'core.autocrlf', 'true');
    await git('config', 'core.safecrlf', 'false');
    for (const file of ['a.txt', 'old.txt', 'new.txt']) await write(file, 'draft\r\nof two lines\r\n');
    expect(await changesOf(() => commit())).toBe(false);
    expect(await changesOf(() => write('a.txt', 'other\r\n'))).toEqual(['a.txt']);
    // The script that runs now is no change either.
    const script = 'export const meta = {};\r\n';
    expect(await changesOf(() => write('w.js', script), { script })).toBe(false);
  });

  it.concurrent('not the line endings that git writes when it brings a file back', async () => {
    const { repo, git, write, commit, changesOf } = await newRepo();
    await git('config', 'core.autocrlf', 'true');
    await git('config', 'core.safecrlf', 'false');
    const stash = async () => {
      await git('stash', '-q');
      await git('stash', 'pop', '-q');
    };
    const leave = async () => {
      await commit();
      await git('checkout', '-q', '--detach', 'HEAD~1');
      await git('checkout', '-q', '-');
    };
    for (const bringBack of [stash, leave]) {
      await write('a.txt', `${bringBack.name}\nof two lines\n`);
      expect(await changesOf(bringBack)).toBe(false);
      const now = await fs.readFile(path.join(repo, 'a.txt'), 'utf8');
      expect(now).toBe(`${bringBack.name}\r\nof two lines\r\n`);
    }
    // The commit has other line endings than the file, and is taken back.
    expect(await changesOf(() => git('reset', '-q', 'HEAD~1'))).toBe(false);
    expect(await changesOf(() => write('a.txt', 'leave\r\nof one line\r\n'))).toEqual(['a.txt']);
    // A large file is not read again to find that out.
    await write('a.txt', 'one of many lines\n'.repeat(60_000));
    expect(await changesOf(stash)).toEqual(['a.txt']);
  });

  it.concurrent('does not run the filters of the user, and what they store is no change', async () => {
    const { repo, git, write, commit, changesOf, stateDir } = await newRepo();
    await write('.gitattributes', '*.nb filter=strip\n');
    await write('big.nb', 'cells\n');
    await commit();
    await git('config', 'filter.strip.clean', 'echo ran >> .git/filtered; echo pointer');
    await write('big.nb', 'cells\nand their output\n');
    await readCodeState(repo, stateDir);
    await expect(fs.access(path.join(repo, '.git/filtered'))).rejects.toThrow('ENOENT');
    expect(await changesOf(() => commit())).toBe(false);
    expect(await git('show', 'HEAD:big.nb')).toBe('pointer');
  });

  it.concurrent('a draft that was put away, but not one that git ignores since', async () => {
    const { repo, git, write, changesOf } = await newRepo();
    await write('a.txt', 'draft\n');
    await write('notes.txt', 'n\n');
    expect(await changesOf(() => write('.gitignore', 'notes.txt\n'))).toEqual(['.gitignore']);
    expect(await changesOf(() => git('stash', '-q'))).toEqual(['a.txt']);
    expect(await changesOf(() => git('stash', 'pop', '-q'))).toEqual(['a.txt']);
    expect(await changesOf(() => fs.rm(path.join(repo, 'notes.txt')))).toBe(false);
  });

  it.concurrent('another edit of a file that was already changed, but not the way back', async () => {
    const { write, changesOf } = await newRepo();
    await write('a.txt', 'draft\n');
    expect(await changesOf(() => write('a.txt', 'other draft\n'))).toEqual(['a.txt']);
    expect(
      await changesOf(async () => {
        await write('a.txt', 'x');
        await write('a.txt', 'other draft\n');
      }),
    ).toBe(false);
  });

  it.concurrent('the content of commits, not the commits: committing what was there is no change', async () => {
    const { repo, git, write, commit, changesOf } = await newRepo();
    await write('a.txt', 'draft\n');
    await write('new.txt', 'n\n');
    await fs.rm(path.join(repo, 'src/b.txt'));
    expect(await changesOf(() => commit())).toBe(false);
    expect(await changesOf(() => git('commit', '-q', '--allow-empty', '-m', 'empty'))).toBe(false);
    expect(await changesOf(() => git('reset', '-q', 'HEAD~2'))).toBe(false);
    const changed = await changesOf(async () => {
      await write('a.txt', 'committed\n');
      await commit();
      await write('new.txt', 'dirty\n');
    });
    expect(changed).toEqual(['a.txt', 'new.txt']);
    expect(await changesOf(() => git('checkout', '-q', '-f', 'HEAD~1'))).toEqual([
      'a.txt',
      'new.txt',
      'src/b.txt',
    ]);
  });

  it.concurrent('only what is under the directory of the run', async () => {
    const { repo, write, commit, changesOf } = await newRepo();
    const cwd = path.join(repo, 'src');
    expect(await changesOf(() => write('a.txt', 'x'), { cwd })).toBe(false);
    expect(await changesOf(() => write('src/b.txt', 'x'), { cwd })).toEqual(['b.txt']);
    expect(
      await changesOf(
        async () => {
          await write('src/c.txt', 'x');
          await write('a.txt', 'y');
          await commit();
        },
        { cwd },
      ),
    ).toEqual(['c.txt']);
  });

  it.concurrent('not the files of Megaswarm, wherever they are, nor the worktrees of the repository', async () => {
    const { repo, git, write, changesOf } = await newRepo();
    const state = path.join(repo, 'state');
    const changed = await changesOf(
      async () => {
        await write('.megaswarm/runs/r1/journal.jsonl', 'x');
        await write('state/runs/r1/journal.jsonl', 'x');
        await write('state/workflows/w.js', 'x');
        await git('worktree', 'add', '-q', '-b', 'side', path.join(repo, 'trees/side'));
        await write('trees/side/a.txt', 'agent work');
      },
      { state },
    );
    expect(changed).toEqual(['state/workflows/w.js']);
  });

  it.concurrent('not the script that is about to run', async () => {
    const { repo, git, write, commit, changesOf } = await newRepo();
    const script = 'export const meta = {}';
    const edit = async () => {
      await write('flows/review.js', script);
      await write('a.txt', 'x');
    };
    expect(await changesOf(edit, { script })).toEqual(['a.txt']);
    await git('checkout', '-q', '-f');
    await fs.rm(path.join(repo, 'flows'), { recursive: true });
    expect(
      await changesOf(
        async () => {
          await write('flows/review.js', script);
          await commit();
        },
        { script },
      ),
    ).toBe(false);
  });

  it.concurrent('works before the first commit', async () => {
    const { repo, stateDir, git, write, commit, changesOf } = await newRepo();
    await git('update-ref', '-d', 'HEAD');
    expect((await readCodeState(repo, stateDir))!.head).toBeNull();
    expect(await changesOf(() => write('a.txt', 'x'))).toEqual(['a.txt']);
    expect(await changesOf(() => commit())).toBe(false);
  });

  it.concurrent('a submodule that moves to another commit', async () => {
    const { repo, git, commit, changesOf } = await newRepo();
    const lib = await tempDir('sub');
    await fs.cp(template, lib, { recursive: true });
    try {
      await helpersFor(lib).git('commit', '-q', '--allow-empty', '-m', 'two');
      await git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'lib');
      await commit();
      expect(await changesOf(() => {})).toBe(false);
      const move = () => helpersFor(path.join(repo, 'lib')).git('checkout', '-q', 'HEAD~1');
      expect(await changesOf(move)).toEqual(['lib']);
      expect(await changesOf(() => commit())).toBe(false);
    } finally {
      await fs.rm(lib, { recursive: true, force: true });
    }
  });

  it.concurrent('very many files: a change is still seen, only not named', async () => {
    const { repo, write, changesOf } = await newRepo();
    await fs.mkdir(path.join(repo, 'many'));
    await Promise.all(Array.from({ length: 2_100 }, (_, i) => write(`many/${i}`, String(i))));
    expect(await changesOf(() => {})).toBe(false);
    expect(await changesOf(() => write('many/7', 'changed'))).toEqual([]);
  });

  it.concurrent('says nothing outside a git repository, or for rows without a state', async () => {
    const { repo, stateDir } = await newRepo();
    const dir = await tempDir('nogit');
    expect(await readCodeState(dir, path.join(dir, '.megaswarm'))).toBeUndefined();
    await fs.rm(dir, { recursive: true });
    const now = await readCodeState(repo, stateDir);
    const rows = [{ key: 'k', status: 'ok' } as Entry];
    const opts = { cwd: repo, stateDir, rows, saved: undefined, now, script: '' };
    expect(await findStaleAnswers(opts)).toBeUndefined();
  });

  it.concurrent('leaves the index alone, so it cannot disturb a git command of the user', async () => {
    const { repo, stateDir } = await newRepo();
    await fs.utimes(path.join(repo, 'a.txt'), 1, 1);
    const index = path.join(repo, '.git/index');
    const before = await fs.readFile(index);
    await readCodeState(repo, stateDir);
    expect(await fs.readFile(index)).toEqual(before);
  });
});

it('names at most five files', () => {
  expect(nameFiles([])).toBe('');
  expect(nameFiles(['a', 'b'])).toBe('a, b');
  expect(nameFiles(['a', 'b', 'c', 'd', 'e', 'f'])).toBe('a, b, c, d, e and 1 more file');
  expect(nameFiles(['a', 'b'], 9)).toBe('a, b and 7 more files');
});

// ---- runs -----------------------------------------------------------------------------------------------

/** Answers with the content of a.txt, so a reused answer can be told from a new one. */
class Reader implements AgentRunner {
  prompts: string[] = [];
  async run(req: RunRequest) {
    this.prompts.push(req.prompt);
    const result = `${req.prompt}: ${(await fs.readFile(path.join(req.cwd, 'a.txt'), 'utf8')).trim()}`;
    return { status: 'ok' as const, result, turns: 1, usage: { input_tokens: 1, output_tokens: 1 } };
  }
}

const script = (...prompts: string[]) =>
  `export const meta = { name: 'review', description: 'd' };
const out = [];
for (const p of ${JSON.stringify(prompts)}) out.push(await agent(p, { label: p }));
return out;`;

const readRunJson = async (runDir: string) =>
  JSON.parse(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'));

describe('a resume after the code changed', () => {
  it.concurrent('says once which files changed, and counts the reused answers in the summary', async () => {
    const { write, go } = await newRepo();
    const first = await go({ script: script('bugs', 'style') });
    await write('a.txt', 'fixed\n');
    const second = await go({ resumeFromRunId: first.runId, script: script('bugs', 'style', 'new') });
    expect(second.result).toEqual(['bugs: one', 'style: one', 'new: fixed']);
    expect(second.logs.filter((line) => line.includes('the code changed'))).toEqual([
      'the code changed since earlier answers of this run were recorded (a.txt); they are reused as they are. ' +
        'Start a new run to redo them',
    ]);
    const summary = await summarizeRun(second.runDir, second.runId);
    expect(summary).toMatchObject({ status: 'done', degraded: false, stats: { staleCacheHits: 2 } });
    expect(summary!.warning).toBe(
      '2 of 2 reused answers were recorded before the code changed (a.txt) and may be out of date. ' +
        'Start a new run to redo them.',
    );

    // The state belongs to each answer: only the first two are about the old code.
    const third = await go({ resumeFromRunId: first.runId });
    expect(third.result).toEqual(second.result);
    expect((await summarizeRun(third.runDir, third.runId))!.warning).toMatch(/^2 of 3 reused answers were/);
    await write('a.txt', 'one\n');
    const fourth = await go({ resumeFromRunId: first.runId });
    expect((await summarizeRun(fourth.runDir, fourth.runId))!.warning).toMatch(/^1 of 3 reused answers was/);
  });

  it.concurrent('is silent when nothing changed, also with writers and a state directory that git sees', async () => {
    const { git, go } = await newRepo();
    const writer = `export const meta = { name: 'w', description: 'd' };
return [await agent('read'), await agent('write', { label: 'w', isolation: 'worktree', tools: ['write_file', 'git_commit'] })];`;
    class Writer extends Reader {
      override async run(req: RunRequest) {
        if (req.isolated) {
          await fs.writeFile(path.join(req.cwd, 'made.txt'), 'x');
          await helpersFor(req.cwd).commit('made');
        }
        return super.run(req);
      }
    }
    for (const source of [script('bugs'), writer]) {
      const first = await go({ script: source, runner: new Writer() });
      // The first writer makes git ignore the directory.
      if (source !== writer) expect(await git('status', '--porcelain')).toBe('?? .megaswarm/');
      const second = await go({ resumeFromRunId: first.runId, runner: new Writer() });
      expect(second.result).toEqual(first.result);
      expect(second.logs.join('\n')).not.toContain('the code changed');
      expect(await summarizeRun(second.runDir, second.runId)).not.toHaveProperty('warning');
    }
  });

  it.concurrent('is silent when no old answer is reused, and for journals from before this was recorded', async () => {
    const { write, go } = await newRepo();
    const first = await go({ script: script('bugs') });
    await write('a.txt', 'fixed\n');
    const changed = await go({ resumeFromRunId: first.runId, script: script('other') });
    expect(changed.logs).toEqual([]);

    const journal = path.join(first.runDir, 'journal.jsonl');
    const rows = (await fs.readFile(journal, 'utf8')).trim().split('\n');
    const old = rows.map((row) => JSON.stringify({ ...JSON.parse(row), code: undefined }));
    await fs.writeFile(journal, `${old.join('\n')}\n`);
    const legacy = await go({ resumeFromRunId: first.runId, script: script('bugs') });
    expect(legacy.result).toEqual(['bugs: one']);
    expect(legacy.logs).toEqual([]);
  });

  it.concurrent('keeps the states with a replay', async () => {
    const { write, go } = await newRepo();
    const first = await go({ script: script('bugs', 'style') });
    await write('a.txt', 'fixed\n');
    const fork = await go({ replayFrom: { runId: first.runId, from: 'style' } });
    expect(fork.result).toEqual(['bugs: one', 'style: fixed']);
    expect(fork.logs.join('\n')).toContain('(a.txt)');
    expect(Object.keys((await readRunJson(fork.runDir)).code)).toHaveLength(2);
    const again = await go({ resumeFromRunId: fork.runId });
    expect((await inspectRun(again.runDir, again.runId)).stats).toMatchObject({
      journalCacheHits: 2,
      staleCacheHits: 1,
    });
  });
});

describe('the Workflow tool', () => {
  const settled = () => {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => {
      done = resolve;
    });
    return { promise, onComplete: () => done() };
  };

  it.concurrent('answers a resume and a replay with the warning while they can still be stopped', async () => {
    const { repo, git, write, go } = await newRepo();
    const first = await go({ script: script('bugs', 'style') });
    const call = async (input: object, tool = handleWorkflowToolCall) => {
      const end = settled();
      const res = await tool(input, { cwd: repo, runner: new Reader(), onComplete: end.onComplete });
      await end.promise;
      return res;
    };
    expect(await call({ resumeFromRunId: first.runId })).not.toHaveProperty('warning');
    await write('a.txt', 'fixed\n');
    const warning =
      '2 saved answers were recorded before the code changed (a.txt). Those whose prompt is the same are ' +
      'reused as they are. To redo them, stop this run and start a new one.';
    expect(await call({ resumeFromRunId: first.runId })).toMatchObject({ status: 'started', warning });
    expect(await call({ fromRunId: first.runId }, handleWorkflowReplayCall as never)).toMatchObject({
      status: 'started',
      warning,
    });
    // A workflow script in the repository is edited in order to resume.
    await git('checkout', '-q', '--', 'a.txt');
    await write('review.js', script('bugs', 'style', 'more'));
    const edited = await call({ resumeFromRunId: first.runId, scriptPath: 'review.js' });
    expect(edited).toMatchObject({ status: 'started' });
    expect(edited).not.toHaveProperty('warning');
  });
});
