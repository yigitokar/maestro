import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discussionScript } from '../src/discuss.js';
import { FakeRunner, stubFromSchema } from '../src/testing/fake-runner.js';
import { serveViz } from '../src/viz.js';
import { DISCUSSION_JS } from '../src/viz-discussion.js';
import { run } from '../src/workflow.js';

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-viz-discussion-'));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function discussion() {
  const runner = new FakeRunner((req, i) => ({ result: stubFromSchema(req.schema!, `turn-${i}`) }));
  const topic = 'How should `run()` handle </script><script>fail()</script>?';
  const models = ['anthropic/claude-opus-5.5', 'google/gemini-4-neon', 'gpt-6.3-astra'];
  return run({ cwd, runner, scriptPath: discussionScript, args: { topic, models } });
}

// Only the text, children and button listeners needed to exercise the embedded browser code.
class Element {
  children: (Element | string)[] = [];
  hidden = false;
  open = false;
  click?: () => void;
  constructor(public textContent = '') {}
  append(...children: (Element | string)[]) {
    this.children.push(...children);
  }
  appendChild(child: Element | string) {
    this.append(child);
    return child;
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  get childElementCount() {
    return this.children.length;
  }
  setAttribute() {}
  addEventListener(_event: string, listener: () => void) {
    this.click = listener;
  }
  toString(): string {
    return this.textContent + this.children.join(' ');
  }
}

describe('discussion viewer', () => {
  it('shows the summary and pairs each incoming challenge with the selected model’s reply', async () => {
    const result = await discussion().promise;
    const host = new Element();
    const raw = new Element();
    const render = vm.runInNewContext(`${DISCUSSION_JS}\nrenderDiscussion`, {
      $: (id: string) => (id === 'discussion' ? host : id === 'run-data' ? raw : new Element()),
      el: (_tag: string, _cls?: string, text?: string) => new Element(text),
      document: { createTextNode: (text: string) => text },
    });
    render(result);
    expect(raw.open).toBe(false);
    const [, nav, view] = host.children as [Element, Element, Element];
    expect(String(nav)).toContain('Overview A Claude B Neon C Astra');
    expect(String(view)).toContain('turn-9.recommendation');
    expect(String(view)).toContain('turn-9.nextStep');
    expect(String(view)).not.toContain('turn-0.proposal');
    for (const [i, id] of ['A', 'B', 'C'].entries()) {
      (nav.children[i + 1] as Element).click!();
      render(result); // A resize must preserve the selected participant.
      expect(String(view)).toContain(`turn-${i}.proposal`);
      expect(String(view)).toContain(`turn-${6 + i}.position`);
      const exchanges = (view.children[1] as Element).children;
      const incoming = ['A', 'B', 'C'].filter((peer) => peer !== id);
      expect(exchanges).toHaveLength(2);
      for (const [j, peer] of incoming.entries()) {
        const source = 3 + 'ABC'.indexOf(peer);
        expect(String(exchanges[j])).toContain(`turn-${source}.${id}`);
        expect(String(exchanges[j])).toContain(`turn-${6 + i}.answers.${peer}`);
      }
    }
    render({ ...(result as object), challenges: {} });
    expect(host.hidden).toBe(true);
    expect(raw.open).toBe(true);
  });

  it('sends the saved snapshot to an open viewer even if the command ends between polls', async () => {
    const handle = discussion();
    let saved = '';
    const server = await serveViz({
      runId: handle.runId,
      runDir: handle.runDir,
      onSnapshot: async (html) => {
        saved = html;
      },
    });
    const url = `${server.url}api/final`;
    let token: string;
    let response: Response;
    try {
      const live = await (await fetch(server.url)).text();
      token = JSON.parse(live.split('window.__MEGASWARM__ = ')[1]!.split(';</script>')[0]!).finalToken;
      expect(token).toBeTruthy();
      expect((await fetch(url)).status).toBe(403);
      response = await fetch(url, {
        headers: { 'x-megaswarm-token': token },
        signal: AbortSignal.timeout(4000),
      });
      expect(response.ok).toBe(true);
      await handle.promise;
    } finally {
      await server.close();
    }
    const final = await response.json();
    const embedded = JSON.parse(saved.split('window.__MEGASWARM__ = ')[1]!.split(';</script>')[0]!);
    expect(final).toEqual(embedded);
    expect(saved).not.toContain(token);
    expect(saved).not.toContain('<script>fail()');
    expect(embedded.snapshot.outcome.result.synthesis.recommendation).toBe('turn-9.recommendation');
    expect(embedded.details[embedded.snapshot.entries[0].key].result).toContain('turn-0.proposal');
  });
});
