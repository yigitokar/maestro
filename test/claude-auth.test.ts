// The browser sign-in of Anthropic's `ant auth login`, as the profile it leaves on disk. Every request goes
// to a stubbed fetch, and the tokens are made up.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasClaudeCredentials } from '../src/claude-auth.js';
import { main } from '../src/cli.js';
import { AnthropicRunner } from '../src/runner.js';
import type { RunRequest } from '../src/types.js';

const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
const SCRIPT = `export const meta = { name: 'auth-demo', description: 'd' };
return await agent('say hi', { label: 'hi' });`;

let dir: string;
let config: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-auth-'));
  config = path.join(dir, 'anthropic');
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'])
    vi.stubEnv(name, undefined);
  vi.stubEnv('ANTHROPIC_CONFIG_DIR', config);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

/** What `ant auth login` writes. Without tokens: what is left after signing out. */
async function signIn(tokens?: { access_token: string; expires_at: number; refresh_token?: string }) {
  await mkdir(path.join(config, 'configs'), { recursive: true });
  await mkdir(path.join(config, 'credentials'), { recursive: true });
  await writeFile(
    path.join(config, 'configs', 'default.json'),
    JSON.stringify({ version: '1.0', authentication: { type: 'user_oauth', client_id: 'test-client' } }),
  );
  if (tokens)
    await writeFile(
      path.join(config, 'credentials', 'default.json'),
      JSON.stringify({ version: '1.0', type: 'oauth_token', ...tokens }),
      { mode: 0o600 },
    );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const hi = () =>
  json({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'text', text: 'hi' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 1 },
  });

/** Answers model requests with "hi" and token renewals with `renew`; records who asked for what. */
function api(renew: () => Response = () => json({ error: 'invalid_grant' }, 400)) {
  const calls: { path: string; authorization: string | null; key: string | null }[] = [];
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const { pathname } = new URL(String(url));
    calls.push({
      path: pathname,
      authorization: headers.get('authorization'),
      key: headers.get('x-api-key'),
    });
    return pathname === '/v1/oauth/token' ? renew() : hi();
  });
  return calls;
}

async function run(env: Record<string, string | undefined> = {}) {
  let stdout = '';
  let stderr = '';
  await writeFile(path.join(dir, 'demo.js'), SCRIPT);
  const code = await main(['run', 'demo.js', '--no-viz'], {
    cwd: dir,
    env,
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s), isTTY: false },
  });
  return { code, stdout, stderr };
}

function request(): RunRequest {
  const controller = new AbortController();
  return {
    prompt: 'say hi',
    system: 's',
    model: 'claude-opus-5-5',
    tools: [],
    cwd: dir,
    isolated: false,
    signal: controller.signal,
    log: () => {},
    onUsage: () => {},
  } as unknown as RunRequest;
}

describe('signing in to Claude without an API key', () => {
  it('runs agents on the sign-in of `ant auth login`', async () => {
    await signIn({ access_token: 'made-up-access', expires_at: now() + HOUR });
    const calls = api();
    const res = await run();
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toBe('hi');
    expect(calls).toEqual([{ path: '/v1/messages', authorization: 'Bearer made-up-access', key: null }]);
    // The token is the SDK's business: it is in nothing that the run printed.
    expect(res.stderr).not.toContain('made-up-access');
  });

  it('runs agents on ANTHROPIC_AUTH_TOKEN alone', async () => {
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'made-up-token');
    const calls = api();
    const res = await run({ ANTHROPIC_AUTH_TOKEN: 'made-up-token' });
    expect(res.code, res.stderr).toBe(0);
    expect(calls.map((c) => c.authorization)).toEqual(['Bearer made-up-token']);
  });

  it('starts nothing after signing out, which leaves the profile without tokens', async () => {
    await signIn();
    const calls = api();
    const res = await run();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('no Claude credentials');
    expect(calls).toEqual([]);
  });

  it('names a profile that does not exist, and the MCP server starts all the same', async () => {
    vi.stubEnv('ANTHROPIC_PROFILE', 'work');
    const res = await run();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('ANTHROPIC_PROFILE names the profile "work"');

    const stdin = new PassThrough();
    let stderr = '';
    const code = main(['mcp', '--no-viz'], {
      cwd: dir,
      env: {},
      stdin,
      stdout: new PassThrough(),
      stderr: { write: (s: string) => (stderr += s), isTTY: false },
    });
    stdin.end();
    expect(await code).toBe(0);
    expect(stderr).toContain('Workflow runs will fail: ANTHROPIC_PROFILE names the profile "work"');
  });

  it('counts an empty key as none, and federation as credentials', async () => {
    expect(await hasClaudeCredentials({ ANTHROPIC_API_KEY: ' ' })).toBe(false);
    vi.stubEnv('ANTHROPIC_FEDERATION_RULE_ID', 'fdrl_test');
    vi.stubEnv('ANTHROPIC_ORGANIZATION_ID', 'org');
    vi.stubEnv('ANTHROPIC_IDENTITY_TOKEN', 'made-up-identity');
    expect(await hasClaudeCredentials({})).toBe(true);
  });
});

describe('AnthropicRunner on a sign-in', () => {
  const runner = () => new AnthropicRunner({ retryDelayMs: 0 });

  it('finds a sign-in made after its first agent failed, as in a running MCP server', async () => {
    const calls = api();
    const r = runner();
    const before = await r.run(request());
    expect(before).toMatchObject({ result: null, status: 'null' });
    expect(before.error).toContain('no Claude credentials. Sign in with `ant auth login`');
    expect(calls).toEqual([]);
    await signIn({ access_token: 'made-up-access', expires_at: now() + HOUR });
    expect(await r.run(request())).toMatchObject({ result: 'hi', status: 'ok' });
  });

  it('renews an old sign-in, and tries again when the connection fails on the way', async () => {
    await signIn({ access_token: 'old', expires_at: now() - HOUR, refresh_token: 'made-up-refresh' });
    let renewals = 0;
    const calls = api(() => {
      if (++renewals === 1) throw new TypeError('fetch failed');
      return json({ access_token: 'new', token_type: 'Bearer', expires_in: HOUR });
    });
    expect(await runner().run(request())).toMatchObject({ result: 'hi', status: 'ok' });
    expect(renewals).toBe(2);
    expect(calls.at(-1)).toMatchObject({ path: '/v1/messages', authorization: 'Bearer new' });
  });

  it('says to sign in again when the sign-in has ended, without trying for minutes', async () => {
    await signIn({ access_token: 'old', expires_at: now() - HOUR, refresh_token: 'made-up-refresh' });
    const calls = api();
    const { status, error } = await runner().run(request());
    expect(status).toBe('null');
    expect(error).toMatch(/refresh failed \(HTTP 400\).*Sign in with `ant auth login`/);
    expect(error).not.toContain('made-up-refresh');
    expect(calls.map((c) => c.path)).toEqual(['/v1/oauth/token']);
  });
});
