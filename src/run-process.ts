import { spawn } from 'node:child_process';

const MAX_BUFFER = 10 * 1024 * 1024; // characters kept of each stream

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** A stream outgrew the buffer: the process was stopped and the output is its beginning. */
  truncated: boolean;
}

/**
 * Runs a program without a shell and without stdin. Not execFile: its stdin is always a pipe, and rg
 * without a path searches that (empty) pipe instead of the directory, so it answers "no matches" for
 * everything. An abort or a program that cannot start rejects; any exit code resolves.
 */
export function runProcess(
  file: string,
  args: string[],
  opts: { cwd: string; timeout: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      signal: opts.signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = { stdout: '', stderr: '' };
    let timedOut = false;
    let truncated = false;
    // A background process that the command left behind can hold the streams open, and this process would
    // live as long as that one.
    const closeStreams = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const stop = () => {
      closeStreams();
      child.kill('SIGTERM');
    };
    const timer = setTimeout(() => {
      // After its exit the command was in time, and only such a background process is left.
      timedOut = child.exitCode === null && child.signalCode === null;
      stop();
    }, opts.timeout);
    // Before the streams are used: where too many files are open there are none, only this event.
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      closeStreams();
      if (error.name === 'AbortError') reject(new Error('aborted'));
      else if (error.code === 'ENOENT') reject(new Error(`command not found: ${file}`));
      else reject(new Error(`cannot run ${file}: ${error.message}`));
    });
    if (!child.stdout) return;
    for (const name of ['stdout', 'stderr'] as const) {
      child[name].setEncoding('utf8');
      child[name].on('data', (chunk: string) => {
        if (truncated) return;
        const room = MAX_BUFFER - out[name].length;
        out[name] += chunk.length > room ? chunk.slice(0, room) : chunk;
        if (chunk.length > room) {
          truncated = true;
          stop();
        }
      });
    }
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ...out, code: truncated ? 0 : (code ?? 1), timedOut, truncated });
    });
  });
}
