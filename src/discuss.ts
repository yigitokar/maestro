import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, stripVTControlCharacters } from 'node:util';
import { resolveStateDir } from './state-dir.js';
import { DEFAULT_MODEL } from './types.js';

const aliases = new Map([
  ['neon', 'gemini-4-neon'],
  ['astra', 'gpt-6.3-astra'],
  ['claude', DEFAULT_MODEL],
]);

export const discussionScript = fileURLToPath(new URL('../examples/workflows/discuss.js', import.meta.url));

/** Only the bundled scripts may opt into project routing. Preserve the exact 1.6.0 source on resume. */
export async function isBundledDiscussion(file: string): Promise<boolean> {
  const [stored, bundled] = await Promise.all([readFile(file, 'utf8'), readFile(discussionScript, 'utf8')]);
  return stored === bundled || stored === bundled.replace('Megaswarm run records', 'Maestro run records');
}

export function discussionModels(input?: string, gateway = new Map<string, string>()): string[] {
  const names = input === undefined ? [...aliases.keys()] : input.split(',');
  return names.map((part) => {
    const name = part.trim();
    return gateway.get(name.toLowerCase()) ?? aliases.get(name.toLowerCase()) ?? name;
  });
}

async function optionalFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export interface DiscussionProfile {
  gateway: Map<string, string>;
  desktopCodex: boolean;
}

/** Explicit, project-scoped routing. A key alone never changes a provider. */
export async function discussionProfile(cwd: string): Promise<DiscussionProfile> {
  const file = path.join(resolveStateDir(cwd), 'discuss.json');
  const raw = await optionalFile(file);
  const config = raw === undefined ? {} : JSON.parse(raw);
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some((key) => key !== 'gateway' && key !== 'codex') ||
    (config.codex !== undefined && config.codex !== 'desktop')
  ) {
    throw new Error(`Expected optional gateway mappings and codex "desktop" in ${file}`);
  }
  const { gateway = {} } = config;
  if (!gateway || typeof gateway !== 'object' || Array.isArray(gateway))
    throw new Error(`Expected a gateway object mapping aliases to provider/model IDs in ${file}`);
  const routes = new Map<string, string>();
  for (const [name, id] of Object.entries(gateway)) {
    if (!aliases.has(name) || typeof id !== 'string' || !/^[^/\s,]+\/[^/\s,]+$/.test(id)) {
      throw new Error(`Invalid Gateway mapping for ${name} in ${file}`);
    }
    routes.set(name, id);
  }
  return { gateway: routes, desktopCodex: config.codex === 'desktop' };
}

/** The project can opt into the app's CLI, never supply an arbitrary executable path. */
export async function desktopCodexBin(env: NodeJS.ProcessEnv): Promise<string> {
  const bin =
    env.CODEX_APP_RUNTIME_CLI_PATH ||
    (process.platform === 'darwin'
      ? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
      : '');
  if (
    !path.isAbsolute(bin) ||
    !(await access(bin, constants.X_OK).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error(
      'Desktop Codex CLI unavailable. Set CODEX_APP_RUNTIME_CLI_PATH or remove codex from the project’s discuss.json.',
    );
  }
  return bin;
}

/** Never source shell commands or copy project environment variables into the process or its children. */
export async function discussionGatewayKey(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (env.AI_GATEWAY_API_KEY?.trim()) return env.AI_GATEWAY_API_KEY.trim();
  const raw = await optionalFile(path.join(cwd, '.env.local'));
  return raw ? parseEnv(raw).AI_GATEWAY_API_KEY?.trim() : undefined;
}

type Panel<T> = Record<'A' | 'B' | 'C', T>;
interface Discussion {
  topic: string;
  panel: Panel<string>;
  openings: Panel<{ proposal: string; rationale: string; assumption: string }>;
  challenges: Panel<Partial<Panel<string>>>;
  replies: Panel<{ answers: Partial<Panel<string>>; changed: boolean; position: string; why: string }>;
  synthesis: { recommendation: string; agreement: string[]; disagreements: string[]; nextStep: string };
}

/** Pair each challenge with its answer, even though the two arrive in separate rounds. */
export function formatDiscussion(value: unknown): string {
  const { topic, panel, openings, challenges, replies, synthesis } = value as Discussion;
  const seats = ['A', 'B', 'C'] as const;
  const lines = [topic, seats.map((id) => `${id} · ${panel[id]}`).join('    ')];
  for (const id of seats) {
    const opening = openings[id];
    const reply = replies[id];
    lines.push('', `${id} · ${opening.proposal}`, opening.rationale, `Assumption · ${opening.assumption}`);
    for (const other of seats) {
      if (id === other) continue;
      lines.push(
        `  ${other} → ${id}  ${challenges[other][id]}`,
        `  ${id} → ${other}  ${reply.answers[other]}`,
      );
    }
    lines.push(`${reply.changed ? 'Revised' : 'Maintained'} · ${reply.position} ${reply.why}`);
  }
  lines.push('', 'Recommendation', synthesis.recommendation);
  if (synthesis.agreement.length)
    lines.push('', 'Common ground', ...synthesis.agreement.map((s) => `- ${s}`));
  if (synthesis.disagreements.length)
    lines.push('', 'Open disagreements', ...synthesis.disagreements.map((s) => `- ${s}`));
  lines.push('', 'Next step', synthesis.nextStep);
  return stripVTControlCharacters(lines.join('\n'));
}
