import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { AgentControl } from './agent-control.js';
import { type RecordedCall, writeCallOrder } from './call-order.js';
import { EventLog } from './event-log.js';
import { Occurrences } from './journal.js';
import { MessageBoard } from './message-board.js';
import {
  type AgentMessageReceipt,
  type DroppedSlot,
  type LiveAgentStatus,
  MegaswarmError,
  type Usage,
  type WorkflowEvent,
} from './types.js';

/** One invocation of run(), shared by its top-level and nested scripts. Never shared across resumes. */
export class RunContext {
  readonly attemptId = randomUUID();
  readonly occurrences = new Occurrences();
  readonly liveUsage: Usage = { input_tokens: 0, output_tokens: 0 };
  readonly events = new EventEmitter().setMaxListeners(0);
  readonly eventLog = new EventLog((message) => this.log(message));
  private readonly calls: RecordedCall[] = [];
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly boards = new Map<string, MessageBoard>();
  private readonly agents = new Map<
    number,
    { control: AgentControl; skip: AbortController; board?: ReturnType<MessageBoard['join']> }
  >();
  private readonly controller = new AbortController();
  private stopped?: { error: MegaswarmError; agentError: string };
  private fatal?: Error;
  private finished = false;
  private settled = false;

  // Also wake a script blocked on a promise unrelated to its agents. A journal failure must
  // terminate the run even when a parallel slot or a script catches the original rejection.
  private readonly interrupted = new Promise<void>((resolve) => {
    this.controller.signal.addEventListener('abort', () => resolve(), { once: true });
  });

  constructor(readonly runId: string) {}

  waitFor<T>(task: Promise<T>): Promise<T> {
    return Promise.race([
      task,
      this.interrupted.then(() => {
        throw this.controller.signal.reason;
      }),
    ]);
  }

  readonly emit = (event: WorkflowEvent): void => {
    if (this.settled) return;
    this.eventLog.record(event);
    try {
      this.events.emit('event', event);
      this.events.emit(event.type, event);
    } catch {
      // A throwing observer must not break the run.
    }
  };

  readonly log = (
    message: string,
    group?: string,
    about?: { agentId: number } | { dropped: DroppedSlot },
  ): void => {
    this.emit({ type: 'log', runId: this.runId, message, ...(group !== undefined && { group }), ...about });
  };

  /** Allocate an id only after admission. Cache hits get ids even though they write no journal row. */
  recordCall(fields: Omit<RecordedCall, 'id'>): RecordedCall {
    const call = { id: this.calls.length, ...fields };
    this.calls.push(call);
    return call;
  }

  track(promise: Promise<unknown>): Promise<unknown> {
    this.inflight.add(promise);
    const forget = () => this.inflight.delete(promise);
    promise.then(forget, forget);
    return promise;
  }

  private joinBoard(name: string, call: RecordedCall, signal: AbortSignal) {
    let board = this.boards.get(name);
    if (!board) {
      board = new MessageBoard((event) => this.emit({ ...event, runId: this.runId, board: name }));
      this.boards.set(name, board);
    }
    return board.join(call.id, call.label, signal);
  }

  register(call: RecordedCall, budget: AbortSignal) {
    const { id, label, phase, group } = call;
    const skip = new AbortController();
    const signal = AbortSignal.any([budget, this.controller.signal, skip.signal]);
    const control = new AgentControl(
      { id, label, phase, group, ...(call.board && { board: call.board }) },
      signal,
      (agent) => this.emit({ type: 'agent_status', runId: this.runId, agent }),
      (message) => this.emit({ type: 'agent_message', runId: this.runId, agentId: id, message }),
    );
    const board = call.board === undefined ? undefined : this.joinBoard(call.board, call, signal);
    this.agents.set(id, { control, skip, board });
    const abortText = (): string => {
      if (budget.aborted) return 'budget exceeded while running';
      if (skip.signal.aborted) return 'skipped by user';
      if (this.fatal) return `run failed: ${this.fatal.message}`;
      if (this.stopped) return this.stopped.agentError;
      return 'run finished';
    };
    return { control, signal, abortText, board };
  }

  async unregister(id: number): Promise<void> {
    const agent = this.agents.get(id);
    agent?.board?.close();
    await agent?.control.finish();
    this.agents.delete(id);
  }

  skip(id: number): boolean {
    const agent = this.agents.get(id);
    if (!agent || agent.skip.signal.aborted) return false;
    agent.skip.abort(new Error('skipped by user'));
    return true;
  }

  liveAgents(): LiveAgentStatus[] {
    return Array.from(this.agents.values(), ({ control }) => control.snapshot());
  }

  sendMessage(id: number, message: string): AgentMessageReceipt | null {
    if (!Number.isSafeInteger(id) || id < 0) throw new Error('agentId must be a non-negative integer');
    if (this.controller.signal.aborted || this.finished || this.settled) return null;
    return this.agents.get(id)?.control.send(message) ?? null;
  }

  stop(reason?: string): void {
    if (this.stopped || this.settled) return;
    const suffix = reason ? `: ${reason}` : '';
    const error = new MegaswarmError(`run ${this.runId} stopped${suffix}`, 'run_stopped');
    this.stopped = { error, agentError: `run stopped${suffix}` };
    this.controller.abort(error);
  }

  fail(error: unknown): void {
    if (this.fatal) return;
    this.fatal = error instanceof Error ? error : new Error(String(error));
    this.controller.abort(this.fatal);
  }

  /** The run was stopped or cannot go on. That rejects everything it has open, and its end says so. */
  get halted(): boolean {
    return this.stopped !== undefined || this.fatal !== undefined;
  }

  /** Nothing is recorded any more. */
  get closed(): boolean {
    return this.settled;
  }

  throwIfStopped(): void {
    if (this.stopped) throw this.stopped.error;
  }

  assertRunning(): void {
    if (this.fatal) throw this.fatal;
    this.throwIfStopped();
    if (this.finished || this.settled)
      throw new MegaswarmError('run has finished: the script ended before this call', 'run_stopped');
  }

  /** Stop admitting calls before cancelling abandoned work. Publish only after all appends settle. */
  async drain(runDir: string): Promise<void> {
    this.finished = true;
    if (this.inflight.size) this.controller.abort();
    while (this.inflight.size) await Promise.allSettled(this.inflight);
    try {
      await writeCallOrder(runDir, this.attemptId, this.calls);
    } catch (error) {
      // Replay will reject a missing or stale record. The journal still supports normal resume.
      this.log(`Cannot save call order for replay --from: ${String(error)}`);
    } finally {
      this.calls.length = 0;
    }
  }

  /** The first journal error takes precedence over a successful or swallowed script result. */
  settle(): Error | undefined {
    this.settled = true;
    this.boards.clear();
    return this.fatal ?? this.stopped?.error;
  }
}
