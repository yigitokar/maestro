import type { EventLogLine } from './event-log.js';
import type { BoardPost } from './types.js';

export interface BoardHistory {
  name: string;
  attempt: number;
  members: Array<{
    agentId: number;
    label?: string;
    reads: number;
    notices: number;
    noticeLimitReached?: true;
  }>;
  /** readBy lists agents whose tool returned this post, not acknowledgements. */
  posts: Array<BoardPost & { t: number; readBy: number[] }>;
}

// The standalone viewer embeds this function as source. Use only local bindings and
// browser built-ins, including after compilation. Each map belongs to one attempt.
export function recordBoardEvent(boards: Map<string, BoardHistory>, event: EventLogLine, attempt: number) {
  if (!('board' in event) || !event.board) return;
  const name = event.board;
  let board = boards.get(name);
  if (!board) {
    board = { name, attempt, members: [], posts: [] };
    boards.set(name, board);
  }
  if (event.type === 'board_post') {
    if (event.post && typeof event.post.text === 'string') {
      const { id, agentId, text, label } = event.post;
      const post: BoardHistory['posts'][number] = { id, agentId, text, t: event.t, readBy: [] };
      if (label !== undefined) post.label = label;
      board.posts.push(post);
    }
    return;
  }
  if (event.type === 'board_join' || event.type === 'agent_start' || event.type === 'agent_end') {
    const agentId = event.type === 'board_join' ? event.agentId : event.id;
    if (!board.members.some((m) => m.agentId === agentId)) {
      const member: BoardHistory['members'][number] = { agentId, reads: 0, notices: 0 };
      if (event.label !== undefined) member.label = event.label;
      board.members.push(member);
    }
  } else if (event.type === 'board_read' || event.type === 'board_notice') {
    const member = board.members.find((m) => m.agentId === event.agentId);
    if (!member) return;
    if (event.type === 'board_read') {
      member.reads++;
      if (Array.isArray(event.postIds)) {
        for (const id of event.postIds)
          board.posts.find((post) => post.id === id)?.readBy.push(event.agentId);
      }
    } else {
      member.notices++;
      if (event.status === 'limit_reached') member.noticeLimitReached = true;
    }
  }
}
