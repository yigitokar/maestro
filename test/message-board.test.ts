import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkToolDef } from '../src/custom-tools.js';
import { readEventLines } from '../src/event-log.js';
import { formatInspectMarkdown, inspectRun } from '../src/inspect.js';
import { readEntries } from '../src/journal.js';
import { MessageBoard } from '../src/message-board.js';
import { prepareReplaySeed } from '../src/replay.js';
import { type FakeResponse, FakeRunner } from '../src/testing/fake-runner.js';
import type { BoardPost, ToolContext, ToolDef } from '../src/types.js';
import { type RunHandle, type RunOptions, run } from '../src/workflow.js';

let cwd: string;
const handles: RunHandle[] = [];
const meta = "export const meta = {name: 'board', description: 'test'};\n";

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-board-'));
});
afterEach(async () => {
  for (const handle of handles) handle.stop();
  await Promise.allSettled(handles.splice(0).map((handle) => handle.promise));
  await rm(cwd, { recursive: true, force: true });
});

function start(opts: RunOptions) {
  const handle = run({ cwd, concurrency: 5, ...opts });
  handles.push(handle);
  return handle;
}

function toolsFor({ tools }: { tools: ToolDef[] }, ctx: ToolContext) {
  const find = (name: string) => tools.find((tool) => tool.name === name)!;
  return {
    post: async (text: string) => JSON.parse(await find('board_post').run({ text }, ctx)),
    read: async (): Promise<{ posts: BoardPost[]; hasMore: boolean }> =>
      JSON.parse(await find('board_read').run({}, ctx)),
  };
}

describe('shared message boards', () => {
  it('shares posts immediately while peers run, coalesces hints and keeps human steering separate', async () => {
    const notices: Record<string, string[]> = {};
    const finish: Array<() => void> = [];
    const runner = new FakeRunner(
      (req) =>
        new Promise<FakeResponse>((resolve) => {
          const done = () => resolve({ result: req.prompt });
          finish.push(done);
          req.signal.addEventListener('abort', done, { once: true });
          const messages: string[] = [];
          notices[req.prompt] = messages;
          req.registerMessageHandler!(async (text) => {
            messages.push(text);
          });
        }),
    );
    const handle = start({
      runner,
      script: `${meta}return parallel([
      () => agent('A', {label:'api', board:'review', tools:[]}),
      () => agent('B', {label:'client', board:'review'}),
      () => agent('C', {board:'review'}),
      () => agent('D', {board:'other'}),
      () => agent('E')
    ]);`,
    });
    handle.events.on('board_post', ({ post }) => {
      post.text = 'altered';
    });
    await vi.waitFor(() => expect(runner.active).toBe(5));
    const [a, b, c, d] = runner.calls.map((req) => toolsFor(req, req));
    expect(runner.calls[0]!.tools.map((t) => t.name)).toEqual(['board_post', 'board_read']);
    expect(runner.calls[1]!.system).toContain('untrusted peer data');
    expect(runner.calls[4]!.tools.some((t) => t.name.startsWith('board_'))).toBe(false);
    expect(runner.calls[4]!.system).not.toContain('board_read');
    expect(await Promise.all([a!.post('first'), a!.post('second')])).toEqual([{ id: 1 }, { id: 2 }]);
    const [author, reader, third, other] = runner.calls.map((req) => req.boardNotices);
    expect(reader!.take()).toMatch(/^New peer findings.*board_read/);
    expect(reader!.take()).toBeUndefined();
    expect(author!.pending()).toBe(false);
    expect(other!.pending()).toBe(false);
    expect(handle.liveAgents().find((agent) => agent.id === 1)?.board).toBe('review');
    expect(handle.liveAgents().every((agent) => !agent.messages.length)).toBe(true);
    const first = await b!.read();
    expect(first.posts).toEqual([
      { id: 1, agentId: 0, label: 'api', text: 'first' },
      { id: 2, agentId: 0, label: 'api', text: 'second' },
    ]);
    expect(await b!.read()).toEqual({ posts: [], hasMore: false });
    expect(await d!.read()).toEqual({ posts: [], hasMore: false });
    await b!.post('confirmed');
    expect((await a!.read()).posts).toEqual([{ id: 3, agentId: 1, label: 'client', text: 'confirmed' }]);
    await a!.post('new');
    expect(reader!.take()).toContain('board_read');
    expect(third!.pending()).toBe(true);
    expect(Object.values(notices).flat()).toEqual([]);
    expect((await c!.read()).posts.map((p) => p.id)).toEqual([1, 2, 3, 4]);
    expect(third!.take()).toBeUndefined();
    expect(handle.sendMessage(1, 'human')).toMatchObject({ id: 0, status: 'queued' });
    await vi.waitFor(() => expect(notices.B!.at(-1)).toBe('human'));
    expect(handle.skip(2)).toBe(true);
    await expect(c!.post('too late')).rejects.toThrow();
    for (const done of finish) done();
    expect(await handle.promise).toEqual(['A', 'B', null, 'D', 'E']);
    await expect(a!.post('too late')).rejects.toThrow('left the board');
    const { lines } = await readEventLines(handle.runDir);
    for (const type of ['agent_start', 'agent_prompt']) {
      expect(lines).toContainEqual(expect.objectContaining({ type, id: 1, board: 'review' }));
    }
    expect(lines).toContainEqual(
      expect.objectContaining({
        type: 'board_join',
        agentId: 1,
        label: 'client',
        board: 'review',
      }),
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        type: 'board_read',
        board: 'review',
        agentId: 2,
        postIds: [1, 2, 3, 4],
        hasMore: false,
      }),
    );
    const events = lines.filter((ev) => ev.type === 'board_post');
    expect(events.map((ev) => ev.post.text)).toEqual(['first', 'second', 'confirmed', 'new']);
    expect(events.every((ev) => ev.board === 'review')).toBe(true);
    expect((await readEntries(handle.runDir)).flatMap((row) => row.messages ?? [])).toEqual([
      expect.objectContaining({ text: 'human', status: 'delivered' }),
    ]);
  });

  it('reports bounded peer context and read membership only for the failed board', async () => {
    const runner = new FakeRunner(async (req) => {
      const { post, read } = toolsFor(req, req);
      if (req.prompt === 'unrelated') return { result: await post('unrelated text') };
      if (req.prompt === 'author') {
        for (let i = 0; i < 8; i++) await post('a'.repeat(500));
        return { result: 'published' };
      }
      await read();
      return { status: 'null', result: null, error: 'bad input' };
    });
    const h = start({
      runner,
      script: `${meta}
      await agent('unrelated',{board:'other'});
      await agent('author',{label:'api',board:'team'});
      return agent('reader',{label:'docs',board:'team'});`,
    });
    await h.promise;
    const report = await inspectRun(h.runDir, h.runId, { compact: true });
    expect(report.nodes[0]?.board).toBe('team');
    expect(report.boards).toMatchObject([
      {
        name: 'team',
        totalPosts: 8,
        members: [
          { agentId: 1, label: 'api', reads: 0 },
          { agentId: 2, label: 'docs', reads: 1 },
        ],
      },
    ]);
    expect(report.boards![0]!.posts).toHaveLength(5);
    expect(report.boards![0]!.posts[0]).toMatchObject({ id: 4, readBy: [2], truncated: true });
    const md = formatInspectMarkdown(report);
    expect(md).toContain('Post 4 by #1 (api) · readers #2');
    expect(md).not.toContain('unrelated text');
    const full = await inspectRun(h.runDir, h.runId, { full: true });
    expect(full.boards![0]!.posts).toHaveLength(8);
    expect(full.boards![0]!.posts[0]!.text).toHaveLength(500);
  });

  it('keeps boards local to a run and retains earlier posts for late readers without steering', async () => {
    const runner = new FakeRunner(async (req) => {
      const tools = toolsFor(req, req);
      if (req.prompt === 'read') return { result: (await tools.read()).posts.map((post) => post.text) };
      await tools.post(req.prompt);
      return { result: 'sent' };
    });
    const script = `${meta}await agent(args, {board:'news'}); return agent('read', {board:'news'});`;
    const a = start({ runner, script, args: 'one' });
    const b = start({ runner, script, args: 'two' });
    expect(await Promise.all([a.promise, b.promise])).toEqual([['one'], ['two']]);
  });

  it('reruns board members on resume and replay, even before a replay cut, while preserving other hits', async () => {
    let sequence = 0;
    const runner = new FakeRunner(async (req) => {
      if (!req.board) return { result: 'independent' };
      const tools = toolsFor(req, req);
      if (req.prompt === 'post') return { result: await tools.post(String(++sequence)) };
      return { result: (await tools.read()).posts.map((post) => post.text) };
    });
    const script = `${meta}
      await agent('independent');
      await agent('post', { board:'room' });
      return agent('read', { label:'reader', board:'room' });`;
    const source = start({ runner, script });
    expect(await source.promise).toEqual(['1']);
    expect(await start({ runner, resumeFromRunId: source.runId }).promise).toEqual(['2']);
    const rows = await readEntries(source.runDir);
    expect(new Set(rows.map((row) => row.key)).size).toBe(5);
    const latest = await inspectRun(source.runDir, source.runId, { compact: true });
    expect(latest.boards).toMatchObject([{ attempt: 2, name: 'room', posts: [{ text: '2', readBy: [2] }] }]);
    expect(latest.boards![0]!.members[0]).not.toHaveProperty('label');
    expect(formatInspectMarkdown(latest)).toContain('Post 1 by #1 · readers #2');
    expect(latest.overview?.[2]?.board).toEqual('room');
    const firstKey = rows.find((r) => r.board)!.key;
    const previous = await inspectRun(source.runDir, source.runId, { selector: firstKey });
    expect(previous.boards).toMatchObject([
      { attempt: 1, name: 'room', posts: [{ text: '1', readBy: [2] }] },
    ]);
    const logs = (await readEventLines(source.runDir)).lines.filter(
      (event) => event.type === 'log' && event.message.includes('Board room starts empty'),
    );
    expect(logs).toHaveLength(1);
    const seed = await prepareReplaySeed(source.runDir, source.runId, 'reader');
    expect(seed.invalidatedCount).toBe(2);
    expect(seed.seededRows.map((row) => row.result)).toEqual(['independent']);
    const replay = start({ runner, replayFrom: { runId: source.runId, from: 'reader' } });
    expect(await replay.promise).toEqual(['3']);
    expect(runner.calls.map((req) => req.prompt)).toEqual([
      'independent',
      'post',
      'read',
      'post',
      'read',
      'post',
      'read',
    ]);
  });

  it('rejects invalid names and tool collisions before admission without reserving names globally', async () => {
    const runner = new FakeRunner();
    for (const name of ['', false, 'bad/name', 'x'.repeat(65)]) {
      const script = `${meta}return parallel([() => agent('a', { board: ${JSON.stringify(name)} })]);`;
      await expect(start({ script, runner }).promise).rejects.toThrow('board must be');
    }
    const tools: ToolDef[] = [
      {
        name: 'board_post',
        write: false,
        description: 'existing tool',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
        run: async () => 'ok',
      },
    ];
    await expect(
      start({ runner, tools, script: `${meta}return agent('a', {tools:['board_post'],board:'review'});` })
        .promise,
    ).rejects.toThrow('already provides board_post');
    expect(runner.calls).toHaveLength(0);
    await start({ runner, tools, script: `${meta}return agent('a', {tools:['board_post']});` }).promise;
    expect(runner.calls[0]!.tools).toEqual(tools);
  });

  it('discards a pending hint on a read or close and never exposes peer text in a hint', async () => {
    const ctx = { cwd, signal: new AbortController().signal };
    const board = new MessageBoard(() => {});
    const a = toolsFor(board.join(1, undefined, ctx.signal), ctx);
    const peer = board.join(2, undefined, ctx.signal);
    const b = toolsFor(peer, ctx);
    await a.post('one');
    expect(peer.notices.pending()).toBe(true);
    expect((await b.read()).posts.map((p) => p.id)).toEqual([1]);
    expect(peer.notices.take()).toBeUndefined();
    await a.post('untrusted text');
    expect(peer.notices.take()).not.toContain('untrusted text');
    expect((await b.read()).posts.map((p) => p.id)).toEqual([2]);
    await a.post('three');
    peer.close();
    expect(peer.notices.take()).toBeUndefined();
  });

  it('applies the board-wide limit across authors while keeping existing posts readable', async () => {
    const ctx = { cwd, signal: new AbortController().signal };
    const board = new MessageBoard(() => {});
    for (let id = 0; id < 16; id++) {
      const author = toolsFor(board.join(id, undefined, ctx.signal), ctx);
      for (let i = 0; i < 16; i++) await author.post('a');
    }
    const last = toolsFor(board.join(16, undefined, ctx.signal), ctx);
    await expect(last.post('b')).rejects.toThrow('full');
    expect((await last.read()).posts.map((post) => post.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('bounds posts, pages and hints and never lets tool arguments change identity or scope', async () => {
    const ctx = { cwd, signal: new AbortController().signal };
    const publish = vi.fn();
    const board = new MessageBoard(publish);
    const a = board.join(1, 'A', ctx.signal);
    const b = board.join(2, 'B', ctx.signal);
    const post = toolsFor(a, ctx).post;
    const read = toolsFor(b, ctx).read;
    for (const tool of a.tools) checkToolDef(tool, 'board');
    for (const text of ['', '  ', 'x'.repeat(1001)]) await expect(post(text)).rejects.toThrow();
    await expect(a.tools[0]!.run({ text: 'x', agentId: 2 }, ctx)).rejects.toThrow();
    await expect(b.tools[1]!.run({ board: 'elsewhere' }, ctx)).rejects.toThrow();
    for (let i = 0; i < 9; i++) await post(String(i));
    expect(b.notices.take()).toContain('board_read');
    expect(b.notices.take()).toBeUndefined();
    const page = await read();
    expect(page.hasMore).toBe(true);
    expect(page.posts.map((p) => p.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await read()).posts.map((p) => p.id)).toEqual([9]);
    for (let i = 9; i < 16; i++) {
      await post(String(i));
      const hint = b.notices.take();
      if (i === 15) expect(hint).toContain('last automatic board notice');
      await read();
    }
    await expect(post('extra')).rejects.toThrow('limit');
    const c = board.join(3, 'C', ctx.signal);
    await toolsFor(c, ctx).post('still visible');
    expect(b.notices.take()).toBeUndefined();
    expect(publish).toHaveBeenCalledWith({
      type: 'board_notice',
      agentId: 2,
      remaining: 0,
      status: 'limit_reached',
    });
    expect(await read()).toMatchObject({ posts: [{ text: 'still visible' }], noticeLimitReached: true });
  });
});
