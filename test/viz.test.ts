// `megaswarm viz` data path: events.jsonl written by run(), read back by the viz server and the export.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { EVENT_LOG_FILE, EVENT_LOG_PROMPT_CHARS, EventLog, type EventLogLine } from '../src/event-log.js';
import { FakeRunner } from '../src/testing/fake-runner.js';
import { exportVizHtml, readEventLines, readSnapshot, serveViz } from '../src/viz.js';
import { BOARD_JS } from '../src/viz-board.js';
import { scriptJson, vizPage } from '../src/viz-page.js';
import { run } from '../src/workflow.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-viz-'));
  dirs.push(d);
  return d;
}

const SCRIPT = `export const meta = { name: 'viz-demo', description: 'two finders and a judge', phases: [{ title: 'Find' }, { title: 'Judge' }] };
log('start');
const found = await parallel(['a', 'b', 'c'].map((k) => () => agent('find ' + k, { label: 'find:' + k, phase: 'Find' })));
return agent('judge ' + found.filter(Boolean).length, { label: 'judge', phase: 'Judge', effort: 'high' });`;

async function readLines(runDir: string): Promise<EventLogLine[]> {
  return (await readEventLines(runDir)).lines;
}

describe('events.jsonl', () => {
  it('records run_start, every event with a time, prompts, slot waits and run_end', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner((req) => ({ delayMs: req.prompt.startsWith('find') ? 30 : 5 }));
    const handle = run({ cwd, runId: 'r1', runner, concurrency: 2, script: SCRIPT });
    await handle.promise;
    const lines = await readLines(handle.runDir);

    expect(lines[0]).toMatchObject({
      type: 'run_start',
      resume: false,
      name: 'viz-demo',
      description: 'two finders and a judge',
      phases: ['Find', 'Judge'],
      runner: 'FakeRunner',
      concurrency: 2,
      budget: null,
    });
    expect(lines.at(-1)).toMatchObject({ type: 'run_end', ok: true });
    // Times never go backwards and no line carries the runId (the file belongs to one run).
    for (let i = 1; i < lines.length; i++) expect(lines[i]!.t).toBeGreaterThanOrEqual(lines[i - 1]!.t);
    expect(lines.some((l) => 'runId' in l)).toBe(false);

    const types = lines.map((l) => l.type);
    expect(types.filter((t) => t === 'agent_start')).toHaveLength(4);
    expect(types.filter((t) => t === 'agent_end')).toHaveLength(4);
    expect(types.filter((t) => t === 'agent_running')).toHaveLength(4);
    expect(types).toContain('log');

    const judgePrompt = lines.find((l) => l.type === 'agent_prompt' && l.prompt.startsWith('judge'));
    expect(judgePrompt).toMatchObject({ prompt: 'judge 3', effort: 'high', schema: false });

    // concurrency 2 with three finders: the third waits for a slot, so its running line comes later.
    const startOf = (id: number) => lines.find((l) => l.type === 'agent_start' && l.id === id)!.t;
    const runOf = (id: number) => lines.find((l) => l.type === 'agent_running' && l.id === id)!.t;
    const waits = [0, 1, 2].map((id) => runOf(id) - startOf(id));
    expect(Math.max(...waits)).toBeGreaterThanOrEqual(20);
  });

  it('a resume appends a second attempt whose cached agents start and end without running', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner();
    await run({ cwd, runId: 'r2', runner, script: SCRIPT }).promise;
    const resumed = run({ cwd, resumeFromRunId: 'r2', runner });
    await resumed.promise;
    const lines = await readLines(resumed.runDir);
    const starts = lines.filter((l) => l.type === 'run_start');
    expect(starts.map((l) => (l as { resume: boolean }).resume)).toEqual([false, true]);
    const second = lines.slice(lines.indexOf(starts[1]!));
    const ends = second.filter((l) => l.type === 'agent_end');
    expect(ends).toHaveLength(4);
    expect(ends.every((l) => (l as { cached: boolean }).cached)).toBe(true);
    expect(second.some((l) => l.type === 'agent_running')).toBe(false);
    expect(second.filter((l) => l.type === 'agent_prompt')).toHaveLength(4);
  });

  it('a failing script ends with run_end ok:false and its error', async () => {
    const cwd = await tmp();
    const handle = run({
      cwd,
      runId: 'r3',
      runner: new FakeRunner(),
      script: `export const meta = { name: 'x', description: 'd' };\nawait agent('one');\nthrow new Error('boom');`,
    });
    await expect(handle.promise).rejects.toThrow(/boom/);
    const lines = await readLines(handle.runDir);
    expect(lines.at(-1)).toMatchObject({ type: 'run_end', ok: false, error: expect.stringMatching(/boom/) });
  });

  it('cuts long prompts and marks them truncated', async () => {
    const cwd = await tmp();
    const long = 'x'.repeat(EVENT_LOG_PROMPT_CHARS + 50);
    const handle = run({
      cwd,
      runId: 'r4',
      runner: new FakeRunner(),
      script: `export const meta = { name: 'x', description: 'd' };\nreturn agent(args.p);`,
      args: { p: long },
    });
    await handle.promise;
    const prompt = (await readLines(handle.runDir)).find((l) => l.type === 'agent_prompt') as {
      prompt: string;
      truncated?: true;
    };
    expect(prompt.prompt).toHaveLength(EVENT_LOG_PROMPT_CHARS);
    expect(prompt.truncated).toBe(true);
  });

  it('EventLog never throws: an unopenable file is reported once and later lines are dropped', async () => {
    const errors: string[] = [];
    const log = new EventLog((m) => errors.push(m));
    log.record({ type: 'run_end', ok: true });
    await log.open(path.join(await tmp(), 'missing', 'dir'));
    log.record({ type: 'run_end', ok: true });
    await log.close();
    expect(errors).toEqual([expect.stringMatching(/event log disabled/)]);
  });
});

describe('readEventLines', () => {
  it('reads from a byte offset and leaves a torn last line for the next read', async () => {
    const dir = await tmp();
    const file = path.join(dir, EVENT_LOG_FILE);
    await writeFile(
      file,
      '{"t":1,"type":"log","message":"a"}\nnot json\n{"t":2,"type":"log","message":"b"}\n{"t":3,',
    );
    const first = await readEventLines(dir);
    expect(first.lines.map((l) => l.t)).toEqual([1, 2]);
    await writeFile(file, `${await readFile(file, 'utf8')}"type":"log","message":"c"}\n`);
    const next = await readEventLines(dir, first.offset);
    expect(next.lines).toEqual([{ t: 3, type: 'log', message: 'c' }]);
    expect(await readEventLines(await tmp())).toEqual({ lines: [], offset: 0 });
  });
});

describe('viz server', () => {
  it('serves the page, incremental polls and agent details on 127.0.0.1', async () => {
    const cwd = await tmp();
    const handle = run({
      cwd,
      runId: 'srv',
      runner: new FakeRunner((req) => ({
        result: req.prompt.startsWith('judge') ? 'verdict text' : undefined,
        trace: {
          toolCalls: [{ tool: 'grep', inputSummary: '{"pattern":"x"}', ok: true }],
          finalText: 'done',
        },
      })),
      script: SCRIPT,
    });
    await handle.promise;
    const server = await serveViz({ runDir: handle.runDir, runId: 'srv' });
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      const page = await fetch(server.url);
      expect(page.headers.get('content-type')).toMatch(/text\/html/);
      expect(await page.text()).toContain('"mode":"live"');

      const poll: any = await (await fetch(`${server.url}api/poll?from=0`)).json();
      expect(poll.runId).toBe('srv');
      expect(poll.lines[0].type).toBe('run_start');
      expect(poll.entries).toHaveLength(4);
      expect(typeof poll.now).toBe('number');
      const again: any = await (await fetch(`${server.url}api/poll?from=${poll.offset}`)).json();
      expect(again.lines).toEqual([]);

      const judge = poll.lines.find((l: any) => l.type === 'agent_end' && l.label === 'judge');
      const detail: any = await (await fetch(`${server.url}api/entry?key=${judge.key}&status=ok`)).json();
      expect(detail).toMatchObject({
        label: 'judge',
        status: 'ok',
        result: 'verdict text',
        resultTruncated: false,
      });
      expect(detail.trace.toolCalls[0].tool).toBe('grep');

      expect((await fetch(`${server.url}api/entry?key=../../etc`)).status).toBe(400);
      expect((await fetch(`${server.url}api/entry?key=abc:0`)).status).toBe(404);
      expect((await fetch(`${server.url}nope`)).status).toBe(404);
      expect((await fetch(server.url, { method: 'POST' })).status).toBe(405);
    } finally {
      await server.close();
    }
  });

  it('each attempt shows its own journal row: nth picks among rows that share a key and status', async () => {
    const cwd = await tmp();
    // The same agent fails twice with different errors, then succeeds: three rows, one key.
    let call = 0;
    const runner = new FakeRunner(() => {
      call++;
      return call < 3 ? { result: null, status: 'null', error: `boom ${call}` } : { result: `ok ${call}` };
    });
    const script = `export const meta = { name: 'retry', description: 'd' };\nreturn await agent('same prompt', { label: 'x' });`;
    const first = run({ cwd, runId: 'r5', runner, script });
    await first.promise;
    await run({ cwd, runner, resumeFromRunId: 'r5' }).promise;
    await run({ cwd, runner, resumeFromRunId: 'r5' }).promise;

    const { entries } = await readSnapshot(first.runDir, 'r5');
    expect(entries.map((e) => e.status)).toEqual(['null', 'null', 'ok']);
    const key = entries[0]!.key;
    const server = await serveViz({ runDir: first.runDir, runId: 'r5' });
    try {
      const get = async (q: string): Promise<{ error?: string; result?: string }> =>
        (await fetch(`${server.url}api/entry?key=${encodeURIComponent(key)}&${q}`)).json() as Promise<{
          error?: string;
          result?: string;
        }>;
      expect((await get('status=null&nth=0')).error).toBe('boom 1');
      expect((await get('status=null&nth=1')).error).toBe('boom 2');
      expect((await get('status=null')).error).toBe('boom 2'); // without nth: the last such row
      expect((await get('status=null&nth=7')).error).toBe('boom 2'); // no such row: the last one
      expect((await get('status=ok&nth=0')).result).toBe('ok 3');
    } finally {
      await server.close();
    }

    const html = await exportVizHtml(first.runDir, 'r5');
    const boot = JSON.parse(html.split('window.__MEGASWARM__ = ')[1]!.split(';</script>')[0]!);
    expect(boot.details[`${key}|null|0`].error).toBe('boom 1');
    expect(boot.details[`${key}|null|1`].error).toBe('boom 2');
    expect(boot.details[`${key}|null`].error).toBe('boom 2');
    expect(boot.details[`${key}|ok|0`].result).toBe('ok 3');
  });

  it('a poll from an offset returns only the lines appended since, and rereads a changed journal', async () => {
    const cwd = await tmp();
    const runner = new FakeRunner();
    const handle = run({ cwd, runId: 'r6', runner, script: SCRIPT });
    await handle.promise;
    const all = await readSnapshot(handle.runDir, 'r6');
    expect(all.entries).toHaveLength(4);
    expect((await readSnapshot(handle.runDir, 'r6', all.offset)).lines).toEqual([]);

    await run({ cwd, runner, resumeFromRunId: 'r6', script: SCRIPT.replace("'judge '", "'judge again '") })
      .promise;
    const next = await readSnapshot(handle.runDir, 'r6', all.offset);
    expect(next.lines[0]).toMatchObject({ type: 'run_start', resume: true });
    expect(next.offset).toBeGreaterThan(all.offset);
    expect(next.entries).toHaveLength(5); // the journal grew: the cached rows are not served stale
    // An offset past the end (a file replaced by a shorter one) starts over.
    expect((await readSnapshot(handle.runDir, 'r6', next.offset + 10_000)).lines.length).toBe(
      all.lines.length + next.lines.length,
    );
  });

  it('a snapshot of a run without events.jsonl still lists its journal rows', async () => {
    const cwd = await tmp();
    const handle = run({ cwd, runId: 'old', runner: new FakeRunner(), script: SCRIPT });
    await handle.promise;
    await rm(path.join(handle.runDir, EVENT_LOG_FILE));
    const snap = await readSnapshot(handle.runDir, 'old');
    expect(snap.lines).toEqual([]);
    expect(snap.entries.map((e) => e.label).sort()).toEqual(['find:a', 'find:b', 'find:c', 'judge']);
  });
});

describe('export', () => {
  it('embeds events, rows and details in one file, safe against </script> in results', async () => {
    const cwd = await tmp();
    const handle = run({
      cwd,
      runId: 'exp',
      runner: new FakeRunner(() => ({ result: '</script><script>alert(1)</script>' })),
      script: SCRIPT,
    });
    await handle.promise;
    const html = await exportVizHtml(handle.runDir, 'exp');
    expect(html).toContain('"mode":"static"');
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('\\u003c/script\\u003e');
    const boot = JSON.parse(html.split('window.__MEGASWARM__ = ')[1]!.split(';</script>')[0]!);
    expect(boot.snapshot.lines.length).toBeGreaterThan(5);
    expect(Object.keys(boot.details).length).toBeGreaterThanOrEqual(4);
  });

  it('embeds the board history safely and reconstructs readers in the standalone viewer', async () => {
    const cwd = await tmp();
    const payload = '</script><script>alert("peer")</script>';
    const runner = new FakeRunner(async (req) => {
      const tool = req.tools.find((t) => t.name === req.prompt)!;
      await tool.run(req.prompt === 'board_post' ? { text: payload } : {}, req);
      return { result: 'done' };
    });
    const handle = run({
      cwd,
      runner,
      script: `export const meta={name:'viz-boards',description:'review'};
      await agent('board_post',{board:'constructor',label:'author'});
      await agent('board_read',{board:'other'});
      return agent('board_read',{board:'constructor',label:'reader'});`,
    });
    await handle.promise;
    const html = await exportVizHtml(handle.runDir, handle.runId);
    expect(html).not.toContain(payload);
    expect(html).toContain('id="board-tabs"');
    expect(html).toContain(BOARD_JS);
    const boot = JSON.parse(html.split('window.__MEGASWARM__ = ')[1]!.split(';</script>')[0]!);
    // Exercise the actual browser reducer, including any serialization by the build.
    const record = vm.runInNewContext(`${BOARD_JS}\nrecordBoardEvent`, {
      $: () => ({ addEventListener() {} }),
    });
    const boards = new Map();
    for (const line of boot.snapshot.lines) record(boards, line, 1);
    expect(boards.get('constructor')).toMatchObject({
      members: [
        { agentId: 0, label: 'author' },
        { agentId: 2, label: 'reader', reads: 1 },
      ],
      posts: [{ id: 1, agentId: 0, text: payload, readBy: [2] }],
    });
    expect(boards.get('other').posts).toEqual([]);
    expect(boards.get('other').members[0]).not.toHaveProperty('label');
    record(
      boards,
      { type: 'board_notice', board: 'other', agentId: 1, status: 'limit_reached', remaining: 0 },
      1,
    );
    expect(boards.get('other').members[0]).toMatchObject({ notices: 1, noticeLimitReached: true });
  });

  // Run the viewer as shipped. The initial snapshot and the following poll deliberately
  // split the last agent_end from run_end, including a board with no posts.
  function livePage(
    initial: object[],
    more: object = {},
    next: object = { lines: [{ type: 'run_end', t: 501, ok: true }] },
  ) {
    type Item = { className: string; textContent: string; title: string; children: Item[]; click(): void };
    const elements: Item[] = [];
    /** How many children an element had each time its width was read, which lays the page out. */
    const measured: number[] = [];
    class FakeElement implements Item {
      style = {};
      className = '';
      title = '';
      text = '';
      children: Item[] = [];
      constructor() {
        elements.push(this);
      }
      get textContent() {
        return this.text;
      }
      set textContent(value: string) {
        this.text = value;
        this.children = [];
      }
      get clientWidth() {
        measured.push(this.children.length);
        return 900;
      }
      get childNodes() {
        return this.children;
      }
      get lastChild() {
        return this.children.at(-1);
      }
      click() {}
      focus() {}
      addEventListener(type: string, listener: () => void) {
        if (type === 'click') this.click = listener;
      }
      setAttribute() {}
      removeAttribute() {}
      append() {}
      appendChild(child: Item) {
        this.children.push(child);
      }
      replaceChildren(...items: Item[]) {
        this.children = items;
      }
      replaceChild(item: Item, old: Item) {
        this.children[this.children.indexOf(old)] = item;
      }
      removeChild(old: Item) {
        this.children.splice(this.children.indexOf(old), 1);
      }
      isEqualNode(other: Item) {
        return JSON.stringify(this) === JSON.stringify(other);
      }
      contains() {
        return false;
      }
    }
    const element = () => new FakeElement();
    const nodes = new Map<string, FakeElement>();
    const getElementById = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id)!;
    };
    const snapshot = { lines: initial, offset: 100, entries: [], now: 500, ...more };
    const boot = { mode: 'live' as const, runId: 'board', snapshot };
    const script = vizPage(boot).split('<script>')[2]!.split('</script>')[0]!;
    vm.runInNewContext(script, {
      window: { __MEGASWARM__: boot, innerWidth: 900, addEventListener() {} },
      document: {
        getElementById,
        createElement: element,
        createTextNode: (text: string) => Object.assign(element(), { text }),
        addEventListener() {},
      },
      fetch: async () => ({
        ok: true,
        json: () => ({ lines: [], entries: [], offset: 120, ...next }),
      }),
      setTimeout() {},
    });
    return {
      last: (name: string) => elements.findLast((e) => e.className === name),
      text: (id: string) => getElementById(id).textContent,
      children: (id: string) => [...getElementById(id).children],
      measured,
    };
  }

  it('keeps what the reader scrolled in place while a live run redraws', async () => {
    const agent = (id: number) => [
      { type: 'agent_start', id, key: `k${id}`, label: `a${id}`, t: 1 },
      { type: 'agent_prompt', id, prompt: 'the same long prompt', schema: false, t: 1 },
      { type: 'agent_running', id, t: 2 },
    ];
    const { last, children, measured } = livePage(
      [
        { type: 'run_start', t: 0, name: 'w', runner: 'CodexRunner', model: 'm', phases: [], concurrency: 2 },
        ...agent(0),
        ...agent(1),
      ],
      {},
      { now: 600, lines: [{ type: 'agent_end', id: 1, key: 'k1', status: 'skipped', usage: {}, t: 400 }] },
    );
    const bar = last('bar')!;
    bar.click();
    const [chip, , prompt] = children('d-body');
    expect(prompt!.children.map((c) => c.textContent)).toEqual(['Prompt', 'the same long prompt']);

    measured.length = 0;
    await new Promise((resolve) => setImmediate(resolve));
    // The page is laid out when the timeline is measured. Empty, it would shorten the page and move the reader up.
    expect(measured.length).toBeGreaterThan(0);
    expect(measured).not.toContain(0);
    // The agent ended, but its prompt is still the same element, with its own scroll position.
    expect(children('d-body')[0]).not.toBe(chip);
    expect(children('d-body')[2]).toBe(prompt);

    // Another agent with the same prompt starts from the top.
    children('timeline')[0]!.children.at(-1)!.children[0]!.children[1]!.children[0]!.click();
    expect(children('d-body')[2]).not.toBe(prompt);
    expect(children('d-body')[2]).toEqual(prompt);
  });

  it('does not show a run that lost agents as simply done, and calls a killed one interrupted', () => {
    const agents = (...status: string[]) => [
      { type: 'run_start', t: 0, name: 'w', runner: 'CodexRunner', model: 'm', phases: [], concurrency: 2 },
      ...status.flatMap((s, id) => [
        { type: 'agent_start', id, key: `k${id}`, t: 1 },
        ...(s ? [{ type: 'agent_end', id, key: `k${id}`, status: s, usage: {}, t: 2 }] : []),
      ]),
    ];
    const end = { type: 'run_end', t: 9, ok: true };
    const shown = (lines: object[], more?: object) => {
      const { text } = livePage(lines, more);
      return [text('status'), text('banner')];
    };
    expect(shown([...agents('ok', 'ok'), end])).toEqual(['✓ done', '']);
    const entries = [{ index: 1, key: 'k1', status: 'null', error: '529 overloaded' }];
    expect(shown([...agents('ok', 'null'), end], { entries })).toEqual([
      'done, degraded',
      'The result may be incomplete: 1 of 2 agents has no result. First reason: 529 overloaded',
    ]);
    const log = { type: 'log', t: 3, message: 'm', dropped: { where: 'parallel', index: 0, error: 'boom' } };
    expect(shown([...agents('ok'), log, end])).toEqual([
      'done, degraded',
      'The result may be incomplete: 1 parallel()/pipeline() slot was dropped. First reason: boom',
    ]);
    // A run that failed has an error of its own; one without an end lost its process.
    expect(shown([...agents('null'), { ...end, ok: false, error: 'x is not a function' }])).toEqual([
      '✗ failed',
      'x is not a function',
    ]);
    expect(shown(agents('ok', ''), { interrupted: true })).toEqual([
      '✗ interrupted',
      'This attempt stopped without writing its end record.',
    ]);
  });

  it('replaces the live empty-board message when run_end arrives by itself', async () => {
    const { last } = livePage([
      { type: 'agent_start', id: 0, board: 'api', key: 'k', t: 10 },
      { type: 'agent_end', id: 0, board: 'api', key: 'k', status: 'ok', t: 400 },
    ]);
    expect(last('board-feed')?.children[0]?.textContent).toBe('Waiting for the first post…');
    await new Promise((resolve) => setImmediate(resolve));
    expect(last('board-feed')?.children[0]?.textContent).toBe('No posts.');
  });

  it('shows an open page that the process of the run has died, although no line arrives', async () => {
    const lines = [
      { type: 'run_start', t: 0, name: 'w', runner: 'CodexRunner', model: 'm', phases: [], concurrency: 2 },
      { type: 'agent_start', id: 0, key: 'k0', t: 1 },
    ];
    const { text } = livePage(lines, {}, { interrupted: true });
    expect(text('status')).toBe('live');
    await new Promise((resolve) => setImmediate(resolve));
    expect(text('status')).toBe('✗ interrupted');
    expect(text('banner')).toBe('This attempt stopped without writing its end record.');
  });

  it('recovers board membership and post markers from agent_end without a start event', () => {
    const { last } = livePage([
      { type: 'board_post', board: 'api', post: { id: 1, agentId: 0, text: 'hello' }, t: 50 },
      { type: 'agent_end', board: 'api', id: 0, label: 'client', key: 'k', status: 'ok', t: 400 },
    ]);
    expect(last('board-marker')?.title).toBe('api · client · Post #1');
    expect(last('board-member')).toBeDefined();
  });

  it('the page script is valid JavaScript and the boot JSON round-trips', () => {
    const html = vizPage({ mode: 'live', runId: 'x<y' });
    const scripts = html
      .split('<script>')
      .slice(1)
      .map((s) => s.split('</script>')[0]!);
    expect(scripts).toHaveLength(2);
    for (const s of scripts) expect(() => new Function(s)).not.toThrow();
    expect(html).toContain('<title>x&#60;y · Megaswarm viz</title>');
    expect(html).toContain('<span class="brand">Megaswarm</span>');
    const tricky = { a: '</script>\u2028&' };
    expect(JSON.parse(scriptJson(tricky))).toEqual(tricky);
  });
});

describe('megaswarm viz CLI', () => {
  it('--out writes the self-contained page; a missing run or bad runId fails', async () => {
    const cwd = await tmp();
    await run({ cwd, runId: 'cli', runner: new FakeRunner(), script: SCRIPT }).promise;
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      cwd,
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => err.push(s), isTTY: false } as any,
    };
    expect(await main(['viz', 'cli', '--out', 'report.html'], io)).toBe(0);
    expect(out.join('')).toContain(path.join(cwd, 'report.html'));
    expect(await readFile(path.join(cwd, 'report.html'), 'utf8')).toContain('"mode":"static"');

    expect(await main(['viz', 'nope', '--out', 'x.html'], io)).toBe(1);
    expect(err.join('')).toMatch(/no run nope/);
    expect(await main(['viz', '../x'], io)).toBe(1);
    expect(err.join('')).toMatch(/invalid runId/);
    expect(await main(['viz'], io)).toBe(1);
  });
});
