// Whether the Claude runner has anything to authenticate with. The SDK finds and renews the credentials
// itself; this only looks ahead, so that a run without any stops before its first agent.

import { existsSync } from 'node:fs';
import { loadConfig } from '@anthropic-ai/sdk/lib/credentials';

export const CLAUDE_SIGN_IN = 'Sign in with `ant auth login` or set ANTHROPIC_API_KEY';

/**
 * True for an API key, a token, workload identity federation, or the browser sign-in that Anthropic's
 * `ant auth login` keeps on this machine. Sends nothing and never opens the file that holds the tokens.
 * Throws when ANTHROPIC_PROFILE names a profile that does not exist, or when a profile cannot be read.
 */
export async function hasClaudeCredentials(env: Record<string, string | undefined>): Promise<boolean> {
  if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()) return true;
  const config = await loadConfig();
  if (config?.authentication.type !== 'user_oauth') return config !== null;
  // Signing out can leave the profile and take only its tokens. The SDK does not document the module that
  // knows where they are: without it, the agents report a sign-in that is gone.
  const sdk = await import('@anthropic-ai/sdk/core/credentials').catch(() => null);
  if (!sdk) return true;
  const tokens = await sdk.getCredentialsPath(config);
  return tokens !== null && existsSync(tokens);
}
