// Mixed-model runner: routes each agent() call to AnthropicRunner, GeminiRunner or CodexRunner based on
// req.model (or a caller-supplied route function), so one workflow script can pair e.g. Gemini ingestion,
// Codex finders and a Claude Opus judge under one shared journal, scheduler, budget and worktree pool.

import { CodexRunner, type CodexRunnerOptions } from './codex-runner.js';
import { GeminiRunner, type GeminiRunnerOptions } from './gemini-runner.js';
import { isClaudeModel } from './models.js';
import { AnthropicRunner, type AnthropicRunnerOptions } from './runner.js';
import { sdkRequestLimit } from './sdk-loop.js';
import type { AgentRunner, RunRequest, RunResult } from './types.js';

type Provider = 'anthropic' | 'codex' | 'gemini';
export type RouteTarget = Provider | AgentRunner;

export interface RoutingRunnerOptions {
  /** Pre-built runner or options for `AnthropicRunner` (built lazily on first `anthropic` route). */
  anthropic?: AgentRunner | AnthropicRunnerOptions;
  /** Pre-built runner or options for `CodexRunner` (built lazily on first `codex` route). */
  codex?: AgentRunner | CodexRunnerOptions;
  /** Pre-built runner or options for `GeminiRunner` (built lazily on first `gemini` route). */
  gemini?: AgentRunner | GeminiRunnerOptions;
  /**
   * Custom model router. Default: `claude-*` / `anthropic/*` / short names such as `opus` → `'anthropic'`,
   * `gemini-*` / `gemma-*` / `google/*` → `'gemini'`, everything else → `'codex'`.
   */
  route?: (model: string, req: RunRequest) => RouteTarget;
}

function isAgentRunner(v: unknown): v is AgentRunner {
  return v !== null && typeof v === 'object' && typeof (v as { run?: unknown }).run === 'function';
}

export function defaultModelRoute(model: string): Provider {
  if (isClaudeModel(model)) return 'anthropic';
  if (/^(?:gemini-|gemma-|google\/)/i.test(model.trim())) return 'gemini';
  return 'codex';
}

function lazyRunner<T>(
  Runner: new (options?: T) => AgentRunner,
  config?: T | AgentRunner,
): () => AgentRunner {
  if (isAgentRunner(config)) return () => config;
  let instance: AgentRunner | undefined;
  return () => (instance ??= new Runner(config));
}

export class RoutingRunner implements AgentRunner {
  readonly #providers: Record<Provider, () => AgentRunner>;
  readonly #route: (model: string, req: RunRequest) => RouteTarget;
  readonly maxRequestTokens: number | undefined;

  constructor(opts: RoutingRunnerOptions = {}) {
    this.#providers = {
      anthropic: lazyRunner(AnthropicRunner, opts.anthropic),
      codex: lazyRunner(CodexRunner, opts.codex),
      gemini: lazyRunner(GeminiRunner, opts.gemini),
    };
    this.#route = opts.route ?? defaultModelRoute;
    // An injected runner reports its own limit. Options give us the same bound without
    // constructing a provider or loading credentials for a route we may never use.
    for (const config of [opts.anthropic, opts.codex, opts.gemini]) {
      if (!config) continue;
      const limit = isAgentRunner(config)
        ? config.maxRequestTokens
        : 'maxTokens' in config && config.maxTokens !== undefined
          ? sdkRequestLimit(config.maxTokens)
          : undefined;
      if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
        this.maxRequestTokens = Math.max(this.maxRequestTokens ?? 0, limit);
      }
    }
  }

  resolveRunner(req: RunRequest): AgentRunner {
    const target = this.#route(req.model, req);
    return typeof target === 'string' ? this.#providers[target]() : target;
  }

  run(req: RunRequest): Promise<RunResult> {
    return this.resolveRunner(req).run(req);
  }
}
