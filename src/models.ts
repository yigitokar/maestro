// Which model a name stands for. Scripts name Claude models; Codex and Gemini put their own in place of one.

/** The short names of Claude Code's own Workflow tool. Each stands for the current model of its family. */
const CLAUDE_FAMILIES: Readonly<Record<string, string>> = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
};

/**
 * The model ID that a short name stands for; every other name stays as it is. Only what is sent changes:
 * the cache key keeps the name in the script, so a new model behind a name does not orphan old answers.
 */
export function resolveClaudeModel(model: string): string {
  const name = model.trim().toLowerCase();
  return Object.hasOwn(CLAUDE_FAMILIES, name) ? CLAUDE_FAMILIES[name]! : model;
}

/** A Claude model: an ID, with or without a provider in front of it, or a short name. */
export function isClaudeModel(model: string): boolean {
  return /^(?:claude-|anthropic\/|(?:fable|opus|sonnet|haiku)$)/i.test(model.trim());
}

/**
 * The model to show for an agent or a run. A model that a runner reported is the one that ran. Without a
 * report only the requested one is known, and Codex and Gemini run their own default in place of a Claude
 * model. The standalone viewer embeds both functions as source, so they use nothing else from this file.
 */
export function modelLabel(
  runner: string | undefined,
  requested: string | undefined,
  reported?: string | null,
): string | undefined {
  if (reported) return reported;
  const own =
    runner === 'CodexRunner' || (reported === null && runner === 'RoutingRunner')
      ? 'Codex default'
      : runner === 'GeminiRunner'
        ? 'Gemini default'
        : undefined;
  if (own && (reported === null || (requested !== undefined && isClaudeModel(requested)))) return own;
  return reported === null ? undefined : requested;
}
