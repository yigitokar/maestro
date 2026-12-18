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

// Shared by inspect and the self-contained browser viewer. Keep this function free of
// external references. One map belongs to one attempt, including when a run is resumed.
export function recordBoardEvent(boards: Map<string, BoardHistory>, event: EventLogLine, attempt: number) {
  if (!('board' in event) || !event.board) return;
  const name = event.board;
  let board = boards.get(name);
  if (!board) {
    board = { name, attempt, members: [], posts: [] };
    boards.set(name, board);
  }
  if (event.type === 'board_post') {
    if (event.post && typeof event.post.text === 'string')
      board.posts.push({ ...event.post, t: event.t, readBy: [] });
    return;
  }
  if (event.type === 'board_join' || event.type === 'agent_start') {
    const agentId = event.type === 'board_join' ? event.agentId : event.id;
    if (!board.members.some((m) => m.agentId === agentId)) {
      board.members.push({ agentId, label: event.label, reads: 0, notices: 0 });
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
