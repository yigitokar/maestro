import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Without these a machine that is signed in to the Claude API would send real, billed requests from
    // tests that expect to find no credentials.
    env: {
      ANTHROPIC_CONFIG_DIR: '/nonexistent/megaswarm-tests',
      ANTHROPIC_PROFILE: '',
      ANTHROPIC_FEDERATION_RULE_ID: '',
      ANTHROPIC_IDENTITY_TOKEN: '',
      ANTHROPIC_IDENTITY_TOKEN_FILE: '',
    },
  },
});
