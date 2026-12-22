// Which model a name stands for. Scripts name Claude models; Codex and Gemini put their own in place of one.

/** A Claude model ID, with or without a provider in front of it. */
export function isClaudeModel(model: string): boolean {
  return /^(?:claude-|anthropic\/)/i.test(model.trim());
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
