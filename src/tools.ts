// Runner-side tools (spec 3.2, Açık soru 2): the read-only default set (read_file, grep, glob, bash
// read-only allowlist) and the write set for isolated agents (write_file, edit_file, shell, git_commit).
// Every input schema is strict: additionalProperties:false and every property in `required`.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ToolRegistry } from './custom-tools.js';
import { agentCommandEnv } from './git-env.js';
import { type ProcResult, runProcess } from './run-process.js';
import { type FileListing, ignoredNote, listFiles, searchFiles } from './search.js';
import { MegaswarmError, type ToolDef } from './types.js';

export const READ_TOOL_NAMES = ['read_file', 'grep', 'glob', 'bash'] as const;
export const WRITE_TOOL_NAMES = ['write_file', 'edit_file', 'shell', 'git_commit'] as const;

const OUTPUT_CAP = 100_000; // characters returned to the model per tool call
const LINE_CAP = 2_000; // characters per returned line
const READ_DEFAULT_LIMIT = 2_000; // lines
const GREP_MATCH_CAP = 200;
const GLOB_RESULT_CAP = 1_000;
const MB = 1024 * 1024;
const GREP_FILE_SIZE_CAP = 2 * MB;
/** A file the agent names in `path` is searched up to this size. */
const GREP_NAMED_FILE_SIZE_CAP = 100 * MB;
const GREP_TIMEOUT_MS = 30_000;
const BASH_TIMEOUT_MS = 30_000;
const SHELL_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------------------------
// Helpers

const nullableInt = { anyOf: [{ type: 'integer' }, { type: 'null' }] };
const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] };

function strictObject(properties: Record<string, unknown>) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function str(input: any, key: string): string {
  const v = input?.[key];
  if (typeof v !== 'string') throw new Error(`${key} must be a string`);
  return v;
}

function optStr(input: any, key: string): string | undefined {
  const v = input?.[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function optInt(input: any, key: string): number | undefined {
  const v = input?.[key];
  return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
}

/** Resolve `p` against cwd and refuse anything that escapes it. */
export function resolveInside(cwd: string, p: string): string {
  const root = path.resolve(cwd);
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`path is outside the working directory: ${p}`);
  }
  return abs;
}

function capOutput(text: string, cap = OUTPUT_CAP): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n... (truncated: output exceeded ${cap} characters)`;
}

function capLine(line: string): string {
  return line.length > LINE_CAP ? `${line.slice(0, LINE_CAP)}…` : line;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** Small glob → RegExp: `**`, `*`, `?`, `{a,b}`; everything else literal. Matches whole posix paths. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      re += '(?:';
      depth++;
    } else if (c === ',' && depth > 0) {
      re += '|';
    } else if (c === '}' && depth > 0) {
      re += ')';
      depth--;
    } else {
      re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    }
  }
  if (depth > 0) throw new Error(`unbalanced braces in glob: ${glob}`);
  return new RegExp(`^${re}$`);
}

function formatProc(r: ProcResult): string {
  let out = r.stdout;
  if (r.stderr.trim() !== '') out += `${out && !out.endsWith('\n') ? '\n' : ''}[stderr]\n${r.stderr}`;
  if (r.truncated) out += '\n... (truncated: output exceeded buffer)';
  return capOutput(out);
}

// ---------------------------------------------------------------------------------------------
// bash (read-only allowlist)

const SHELL_META = new Set([';', '|', '&', '>', '<', '`', '$', '(', ')', '\n', '\r']);

/** Minimal shell-words tokenizer: '…' and "…" quoting, backslash escapes; metacharacters outside quotes throw. */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let cur = '';
  let inWord = false;
  let i = 0;
  while (i < command.length) {
    const c = command[i]!;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) throw new Error('unterminated single quote');
      cur += command.slice(i + 1, end);
      inWord = true;
      i = end + 1;
    } else if (c === '"') {
      i++;
      let closed = false;
      while (i < command.length) {
        const d = command[i]!;
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === '\\' && i + 1 < command.length && '"\\$`\n'.includes(command[i + 1]!)) {
          cur += command[i + 1];
          i += 2;
          continue;
        }
        cur += d;
        i++;
      }
      if (!closed) throw new Error('unterminated double quote');
      inWord = true;
    } else if (c === '\\') {
      if (i + 1 >= command.length) throw new Error('trailing backslash');
      const next = command[i + 1]!;
      if (next === '\n') throw new Error('line continuation is not allowed');
      cur += next;
      inWord = true;
      i += 2;
    } else if (c === ' ' || c === '\t') {
      if (inWord) words.push(cur);
      cur = '';
      inWord = false;
      i++;
    } else if (SHELL_META.has(c)) {
      throw new Error(`shell metacharacter not allowed: ${JSON.stringify(c)}`);
    } else {
      cur += c;
      inWord = true;
      i++;
    }
  }
  if (inWord) words.push(cur);
  return words;
}

const FIND_FORBIDDEN = new Set([
  '-exec',
  '-execdir',
  '-delete',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);
/** rg flags that make ripgrep execute a program (--pre/--pre-glob preprocessors, --hostname-bin). */
const RG_FORBIDDEN = new Set(['--pre', '--pre-glob', '--hostname-bin']);
const GIT_SUBCOMMANDS = new Set(['log', 'diff', 'status', 'show']);

/** rg flags whose next argument is a pattern, not a path. */
const RG_PATTERN_FLAGS = new Set(['-e', '--regexp']);

/**
 * Like read_file, the read-only commands stay inside cwd: every argument that can name a path (and the
 * value of a `--flag=value`) is resolved against cwd and refused when it leaves it. `skip` holds the
 * indexes of arguments that are patterns. Symlinks are not followed, as in resolveInside.
 */
function confineArgs(args: string[], cwd: string, skip: ReadonlySet<number> = new Set()): void {
  for (const [i, a] of args.entries()) {
    if (skip.has(i)) continue;
    if (!a.startsWith('-')) resolveInside(cwd, a);
    else if (a.startsWith('--') && a.includes('=')) resolveInside(cwd, a.slice(a.indexOf('=') + 1));
  }
}

/** Indexes of rg's pattern arguments: the values of -e/--regexp, or else the first positional. */
function rgPatternArgs(args: string[]): Set<number> {
  const patterns = new Set<number>();
  for (const [i, a] of args.entries()) if (RG_PATTERN_FLAGS.has(a)) patterns.add(i + 1);
  if (patterns.size === 0 && !args.some((a) => a.startsWith('--regexp=') || a === '--files')) {
    const first = args.findIndex((a) => !a.startsWith('-'));
    if (first !== -1) patterns.add(first);
  }
  return patterns;
}

/** Validate a read-only command line; returns argv or throws "not allowed: …". */
export function checkReadOnlyCommand(command: string, cwd: string): string[] {
  const argv = shellWords(command.trim());
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error('empty command');
  switch (cmd) {
    case 'ls':
    case 'cat':
      confineArgs(args, cwd);
      return argv;
    case 'find':
      for (const a of args) if (FIND_FORBIDDEN.has(a)) throw new Error(`not allowed: find ${a}`);
      confineArgs(args, cwd);
      return argv;
    case 'rg':
      for (const a of args) {
        const flag = a.split('=')[0]!;
        if (RG_FORBIDDEN.has(flag)) throw new Error(`not allowed: rg ${flag}`);
      }
      confineArgs(args, cwd, rgPatternArgs(args));
      return argv;
    case 'git': {
      let i = 0;
      while (i < args.length && args[i]!.startsWith('-')) {
        const opt = args[i]!;
        if (opt === '--no-pager') {
          i++;
        } else if (opt === '-C') {
          const dir = args[i + 1];
          if (dir === undefined) throw new Error('not allowed: git -C without a directory');
          resolveInside(cwd, dir); // throws when outside cwd
          i += 2;
        } else {
          throw new Error(`not allowed: git option ${opt}`);
        }
      }
      const sub = args[i];
      if (!sub || !GIT_SUBCOMMANDS.has(sub)) {
        throw new Error(`not allowed: git ${sub ?? ''} (only log, diff, status, show)`.trim());
      }
      for (const a of args.slice(i + 1)) {
        if (a === '--ext-diff' || a === '--output' || a.startsWith('--output=')) {
          throw new Error(`not allowed: git ${sub} ${a.split('=')[0]}`);
        }
      }
      confineArgs(args.slice(i + 1), cwd);
      return argv;
    }
    default:
      throw new Error(`command not allowed: ${cmd} (allowed: ls, cat, git log|diff|status|show, rg, find)`);
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  const env = agentCommandEnv({ GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' });
  delete env.GIT_EXTERNAL_DIFF;
  return env;
}

// ---------------------------------------------------------------------------------------------
// Tool definitions

const readFileTool: ToolDef = {
  name: 'read_file',
  description:
    'Read a text file (path relative to the working directory). Returns numbered lines. ' +
    'offset is the 1-based first line (null = 1), limit the number of lines (null = 2000).',
  inputSchema: strictObject({ path: { type: 'string' }, offset: nullableInt, limit: nullableInt }),
  write: false,
  async run(input, ctx) {
    const abs = resolveInside(ctx.cwd, str(input, 'path'));
    const stat = await fs.stat(abs);
    if (stat.isDirectory()) throw new Error(`${str(input, 'path')} is a directory`);
    const text = await fs.readFile(abs, 'utf8');
    if (text === '') return '(empty file)';
    const lines = text.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const offset = Math.max(1, optInt(input, 'offset') ?? 1);
    const limit = Math.max(1, optInt(input, 'limit') ?? READ_DEFAULT_LIMIT);
    if (offset > lines.length) return `(offset ${offset} is past the end of the file: ${lines.length} lines)`;
    const end = Math.min(lines.length, offset - 1 + limit);
    let out = '';
    for (let n = offset; n <= end; n++) {
      const row = `${String(n).padStart(6)}\t${capLine(lines[n - 1]!)}\n`;
      if (out.length + row.length > OUTPUT_CAP) {
        return `${out}... (truncated at line ${n - 1} of ${lines.length}; use offset to read more)`;
      }
      out += row;
    }
    if (end < lines.length)
      out += `... (${lines.length - end} more lines; use offset ${end + 1} to continue)`;
    return out;
  },
};

/** "a, b and 3 more" */
function shortList(names: string[], max = 3): string {
  const more = names.length - max;
  return names.slice(0, max).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

const WILDCARD = /[*?{]/;

/** The directory a glob names before its first wildcard: "dist" for "dist/**\/*.js", '.' for "*.ts". */
function globBase(pattern: string): string {
  const parts = pattern.split('/').slice(0, -1);
  const wild = parts.findIndex((part) => WILDCARD.test(part));
  return (wild === -1 ? parts : parts.slice(0, wild)).join('/') || (pattern.startsWith('/') ? '/' : '.');
}

/** A glob as it is matched, from `root`: "./src//*.ts" and an absolute one inside `root` name files too. */
function plainGlob(pattern: string, root: string): string {
  const own = toPosix(root);
  const absolute = pattern === own || pattern.startsWith(`${own}/`);
  return path.posix.normalize(absolute ? pattern.slice(own.length + 1) : pattern);
}

const contains = (dir: string, abs: string) => {
  const rel = path.relative(dir, abs);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

const statOf = (abs: string) => fs.stat(abs).catch(() => undefined);

/**
 * What a glob without wildcards names. Such a file is found although git ignores it, and a symlink to a file
 * is one too. For a directory, `hint` says how to get at what is in it.
 */
async function namedByGlob(root: string, abs: string): Promise<{ file?: string; hint?: string }> {
  const stat = await statOf(abs);
  const rel = toPosix(path.relative(root, abs));
  if (stat?.isFile()) return { file: rel };
  if (!stat?.isDirectory()) return {};
  return { hint: `${rel || '.'} is a directory: use "${path.posix.join(rel, '**')}".` };
}

/** What a grep searches: `from`, when it is a file, or the files under it, as far as the glob lets them through. */
async function grepFiles(root: string, from: string, given: string | undefined, signal: AbortSignal) {
  const rel = toPosix(path.relative(root, from));
  let glob = plainGlob(given ?? '**', root);
  // A glob with a slash is read from the working directory. With a path it may be meant from there, and one
  // that starts with "../" always is.
  const above = rel === '' ? 0 : rel.length + 1;
  const out = above > 0 && glob.startsWith('../');
  if (out) glob = path.posix.join(rel, glob);
  const re = globToRegExp(glob);
  const keep = (file: string) => {
    if (out) return re.test(file);
    if (!glob.includes('/')) return re.test(path.posix.basename(file));
    return re.test(file) || re.test(file.slice(above));
  };
  const none: FileListing = { files: [], capped: false, byGit: false };
  if (!(await fs.stat(from)).isDirectory())
    return { ...none, files: keep(rel) ? [rel] : [], named: true, rel, start: from, hints: [] };

  // "dist/**" names a directory as well as path does, so what is in it is searched although git ignores it.
  const base = globBase(glob);
  const target = resolveInside(root, base);
  let start: string | undefined;
  for (const dir of out ? [target] : [target, path.resolve(from, base)]) {
    const inner = contains(from, dir) ? dir : !out && contains(dir, from) ? from : undefined;
    if (inner && (await statOf(inner))?.isDirectory()) start ??= inner;
  }
  if (!start) {
    const elsewhere = !contains(from, target) && (await statOf(target))?.isDirectory();
    const hint = `The glob leads to ${base}, which is not in ${rel}. Give path "${base}" to search there.`;
    return { ...none, named: false, rel, start: from, hints: elsewhere ? [hint] : [] };
  }
  const listing = await listFiles(root, start, keep, signal);
  const files = new Set(listing.files);
  const hints: string[] = [];
  if (!WILDCARD.test(glob))
    for (const abs of [path.resolve(root, glob), path.resolve(from, glob)]) {
      const { file, hint } = contains(from, abs) ? await namedByGlob(root, abs) : {};
      if (file) files.add(file);
      if (hint) hints.push(hint);
    }
  return { ...listing, files: [...files], named: false, rel, start, hints: [...new Set(hints)] };
}

const grepTool: ToolDef = {
  name: 'grep',
  description:
    'Search file contents with a JavaScript regular expression. path (null = working directory) may be a ' +
    'file or directory; glob (null = all files) filters file paths, e.g. "**/*.ts". Skips .git, ' +
    'node_modules, the runs, worktrees and evals in .megaswarm, files ignored by git and files over 2 MB; ' +
    'name one of them in path (or in glob, unless it is too large) to search it anyway. Returns ' +
    '"file:line:text" lines.',
  inputSchema: strictObject({ pattern: { type: 'string' }, path: nullableString, glob: nullableString }),
  write: false,
  async run(input, ctx) {
    const pattern = str(input, 'pattern');
    new RegExp(pattern); // a bad pattern is answered here, with the message of the engine
    const root = path.resolve(ctx.cwd);
    const from = resolveInside(root, optStr(input, 'path') ?? '.');
    const listing = await grepFiles(root, from, optStr(input, 'glob'), ctx.signal);
    const { named, rel } = listing;
    const sizeCap = named ? GREP_NAMED_FILE_SIZE_CAP : GREP_FILE_SIZE_CAP;
    const found = await searchFiles(
      { root, files: listing.files, pattern, matchCap: GREP_MATCH_CAP, lineCap: LINE_CAP, sizeCap },
      { timeout: GREP_TIMEOUT_MS, signal: ctx.signal },
    );

    const notes: string[] = [];
    if (found.truncated)
      notes.push(`... (truncated: more than ${GREP_MATCH_CAP} matches; narrow the pattern or path)`);
    if (found.big.length > 0) {
      notes.push(
        named
          ? `${rel} is over ${sizeCap / MB} MB and was not searched; use bash: rg -n PATTERN FILE`
          : `Not searched because over ${sizeCap / MB} MB: ${shortList(found.big)}. Name a file in path to search it.`,
      );
    }
    if (named && found.binary > 0) notes.push(`${rel} is a binary file and was not searched.`);
    if (found.unreadable > 0) notes.push(`${found.unreadable} files could not be read.`);
    if (listing.capped)
      notes.push(
        `There are more files than could be listed; ${listing.files.length} were searched. Narrow path or glob.`,
      );
    if (found.matches.length > 0) return [capOutput(found.matches.join('\n')), ...notes].join('\n');
    const ignored = listing.byGit ? await ignoredNote(root, listing.start, ctx.signal, listing.files) : '';
    return ['No matches.', ...listing.hints, ...notes, ...(ignored ? [ignored] : [])].join('\n');
  },
};

const globTool: ToolDef = {
  name: 'glob',
  description:
    'List files whose path (relative to the working directory) matches a glob: ** (any depth), * , ?, ' +
    '{a,b}. Skips .git, node_modules, the runs, worktrees and evals in .megaswarm and files ignored by ' +
    'git, unless the pattern starts with such a directory ("dist/**") or names one file (".env"). Sorted.',
  inputSchema: strictObject({ pattern: { type: 'string' } }),
  write: false,
  async run(input, ctx) {
    const root = path.resolve(ctx.cwd);
    const pattern = plainGlob(str(input, 'pattern'), root);
    const re = globToRegExp(pattern);
    if (!WILDCARD.test(pattern)) {
      const { file, hint } = await namedByGlob(root, resolveInside(root, pattern));
      return file ?? `No files matched.${hint ? ` ${hint}` : ''}`;
    }
    const start = resolveInside(root, globBase(pattern));
    if (!(await statOf(start))?.isDirectory()) return 'No files matched.';
    const listing = await listFiles(root, start, (rel) => re.test(rel), ctx.signal);
    const matches = listing.files.sort();
    const capped = listing.capped
      ? '\nThere are more files than could be listed; start the pattern with a directory to narrow it.'
      : '';
    if (matches.length === 0) {
      const ignored = listing.byGit ? await ignoredNote(root, start, ctx.signal) : '';
      return `No files matched.${capped}${ignored ? `\n${ignored}` : ''}`;
    }
    const shown = matches.slice(0, GLOB_RESULT_CAP);
    let out = shown.join('\n');
    if (matches.length > shown.length) {
      out += `\n... (truncated: ${matches.length} files matched, showing ${GLOB_RESULT_CAP})`;
    }
    return capOutput(out) + capped;
  },
};

const bashTool: ToolDef = {
  name: 'bash',
  description:
    'Run ONE read-only command without a shell: ls, cat, git log|diff|status|show, rg, find. Paths must stay ' +
    'inside the working directory. Quoting works; ' +
    'pipes, redirections, ;, &, $, backticks and subshells are rejected, as are find -exec/-delete, ' +
    'rg --pre/--hostname-bin and git -c/--output/--ext-diff.',
  inputSchema: strictObject({ command: { type: 'string' } }),
  write: false,
  async run(input, ctx) {
    const [cmd, ...args] = checkReadOnlyCommand(str(input, 'command'), ctx.cwd);
    const r = await runProcess(cmd!, args, {
      cwd: ctx.cwd,
      timeout: BASH_TIMEOUT_MS,
      signal: ctx.signal,
      env: cmd === 'git' ? gitEnv() : agentCommandEnv(),
    });
    if (r.timedOut) throw new Error(`command timed out after ${BASH_TIMEOUT_MS} ms`);
    if (cmd === 'rg' && r.code === 1 && r.stdout === '' && r.stderr === '') return 'No matches.';
    if (r.code !== 0) throw new Error(`exit code ${r.code}\n${formatProc(r)}`);
    return formatProc(r) || '(no output)';
  },
};

const writeFileTool: ToolDef = {
  name: 'write_file',
  description: 'Create or overwrite a file (path relative to the working directory) with content.',
  inputSchema: strictObject({ path: { type: 'string' }, content: { type: 'string' } }),
  write: true,
  async run(input, ctx) {
    const p = str(input, 'path');
    const abs = resolveInside(ctx.cwd, p);
    const content = str(input, 'content');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
    return `Wrote ${Buffer.byteLength(content)} bytes to ${p}`;
  },
};

const editFileTool: ToolDef = {
  name: 'edit_file',
  description: 'Replace old_string with new_string in a file. old_string must occur exactly once.',
  inputSchema: strictObject({
    path: { type: 'string' },
    old_string: { type: 'string' },
    new_string: { type: 'string' },
  }),
  write: true,
  async run(input, ctx) {
    const p = str(input, 'path');
    const abs = resolveInside(ctx.cwd, p);
    const oldS = str(input, 'old_string');
    const newS = str(input, 'new_string');
    if (oldS === '') throw new Error('old_string must not be empty');
    const text = await fs.readFile(abs, 'utf8');
    const count = text.split(oldS).length - 1;
    if (count === 0) throw new Error(`old_string not found in ${p}`);
    if (count > 1) throw new Error(`old_string occurs ${count} times in ${p}; it must be unique`);
    const idx = text.indexOf(oldS);
    await fs.writeFile(abs, text.slice(0, idx) + newS + text.slice(idx + oldS.length), 'utf8');
    return `Edited ${p}`;
  },
};

const shellTool: ToolDef = {
  name: 'shell',
  description: 'Run a bash command (bash -c) in the working directory. Returns stdout and stderr.',
  inputSchema: strictObject({ command: { type: 'string' } }),
  write: true,
  async run(input, ctx) {
    const r = await runProcess('bash', ['-c', str(input, 'command')], {
      cwd: ctx.cwd,
      timeout: SHELL_TIMEOUT_MS,
      signal: ctx.signal,
      // The command may run git: it must act on the worktree, not on a repo the parent's env names.
      env: agentCommandEnv(),
    });
    if (r.timedOut) throw new Error(`command timed out after ${SHELL_TIMEOUT_MS} ms\n${formatProc(r)}`);
    if (r.code !== 0) throw new Error(`exit code ${r.code}\n${formatProc(r)}`);
    return formatProc(r) || '(no output)';
  },
};

const gitCommitTool: ToolDef = {
  name: 'git_commit',
  description: 'Stage every change (git add -A) and commit it on the current branch with message.',
  inputSchema: strictObject({ message: { type: 'string' } }),
  write: true,
  async run(input, ctx) {
    const message = str(input, 'message');
    if (message.trim() === '') throw new Error('commit message must not be empty');
    const opts = { cwd: ctx.cwd, timeout: SHELL_TIMEOUT_MS, signal: ctx.signal, env: gitEnv() };
    const add = await runProcess('git', ['add', '-A'], opts);
    if (add.code !== 0) throw new Error(`git add failed\n${formatProc(add)}`);
    const status = await runProcess('git', ['status', '--porcelain'], opts);
    if (status.code !== 0) throw new Error(`git status failed\n${formatProc(status)}`);
    if (status.stdout.trim() === '') throw new Error('nothing to commit (working tree clean)');
    const commit = await runProcess('git', ['commit', '-m', message], opts);
    if (commit.code !== 0) throw new Error(`git commit failed\n${formatProc(commit)}`);
    return formatProc(commit);
  },
};

// A Map, not a plain object: inherited keys ('constructor', '__proto__', …) must not resolve to a tool.
const ALL_TOOLS: ReadonlyMap<string, ToolDef> = new Map(
  [readFileTool, grepTool, globTool, bashTool, writeFileTool, editFileTool, shellTool, gitCommitTool].map(
    (t) => [t.name, t],
  ),
);

/**
 * Tool set for one agent. undefined → the read-only default set. A name is a built-in or a custom tool
 * of `custom` (src/custom-tools.ts). Unknown name → 'unknown_tool'; a write tool without isolation →
 * 'write_tool_without_isolation' (spec 3.6: writer = isolated agent), custom write tools included.
 */
export function buildTools(
  names: string[] | undefined,
  isolated: boolean,
  custom: ToolRegistry = new Map(),
): ToolDef[] {
  const requested = names ?? [...READ_TOOL_NAMES];
  const out: ToolDef[] = [];
  const seen = new Set<string>();
  for (const name of requested) {
    const tool = ALL_TOOLS.get(name) ?? custom.get(name);
    if (!tool) {
      const known = [...READ_TOOL_NAMES, ...WRITE_TOOL_NAMES, ...custom.keys()];
      throw new MegaswarmError(`unknown tool "${name}" (known: ${known.join(', ')})`, 'unknown_tool');
    }
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(tool);
  }
  const writers = out.filter((t) => t.write).map((t) => t.name);
  if (writers.length > 0 && !isolated) {
    throw new MegaswarmError(
      `write tools (${writers.join(', ')}) require isolation: 'worktree'`,
      'write_tool_without_isolation',
    );
  }
  return out;
}
