import { recordBoardEvent } from './board-history.js';

export const BOARD_JS = `
  var recordBoardEvent = ${recordBoardEvent.toString()};
  var shownBoard = null, boardAttempt = null;
  function showBoard(active) {
    $('board').hidden = !active;
    $('data-panel').hidden = active;
    $('board-tab').setAttribute('aria-selected', String(active));
    $('data-tab').setAttribute('aria-selected', String(!active));
    $('board-tab').tabIndex = active ? 0 : -1;
    $('data-tab').tabIndex = active ? -1 : 0;
  }
  $('board-tab').addEventListener('click', function () { showBoard(true); });
  $('data-tab').addEventListener('click', function () { showBoard(false); });
  $('board-tabs').addEventListener('keydown', function (e) {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
    e.preventDefault();
    var active = e.key === 'Home' || (e.key !== 'End' && $('board').hidden);
    showBoard(active);
    $(active ? 'board-tab' : 'data-tab').focus();
  });

  function postId(name, id) { return 'board-' + name + '-' + id; }
  function boardMarkers(track, a, p, scale, width) {
    var name = p.g.board, board = a.boards.get(name);
    if (!board) return;
    var groups = [];
    board.posts.forEach(function (post) {
      if (post.agentId !== p.g.id) return;
      var x = Math.max(10, Math.min(width - 10, (post.t - a.t0) * scale));
      var last = groups[groups.length - 1];
      if (last && x - last.x < 20) last.count++;
      else groups.push({x:x, post:post, count:1});
    });
    groups.forEach(function (group) {
      var b = el('button', 'board-marker');
      b.type = 'button';
      b.style.left = group.x + 'px';
      b.style.top = (LANE_PAD + p.row * ROW_H + ROW_H / 2) + 'px';
      b.title = name + ' · ' + agentName(p.g) + ' · ' +
        (group.count === 1 ? 'Post #' + group.post.id : group.count + ' posts from #' + group.post.id);
      b.setAttribute('aria-label', b.title);
      b.appendChild(el('span', null, group.count > 1 ? group.count : ''));
      b.addEventListener('click', function () {
        var item = $(postId(name,group.post.id));
        if (!item) return;
        showBoard(true);
        item.focus({preventScroll:true});
        item.scrollIntoView({block:'center'});
      });
      track.appendChild(b);
    });
  }

  function boardAgent(a, id) {
    var g = a.agents[id];
    if (!g) return el('span', null, '#' + id);
    var b = el('button','board-agent',agentName(g));
    b.type = 'button';
    b.title = 'Inspect agent #' + id;
    b.addEventListener('click', function () { openDetail(id); });
    return b;
  }

  function renderBoard(a) {
    var host = $('board'), tabs = $('board-tabs');
    var hasBoard = a && a.boards.size > 0;
    tabs.hidden = !hasBoard;
    var data = $('data-panel');
    if (hasBoard) {
      data.setAttribute('role','tabpanel');
      data.setAttribute('aria-labelledby','data-tab');
    } else {
      data.removeAttribute('role');
      data.removeAttribute('aria-labelledby');
    }
    $('board-key').hidden = !hasBoard;
    if (!hasBoard) {
      showBoard(false);
      boardAttempt = shownBoard = null;
      host.replaceChildren();
      return;
    }
    // Keep the selected tab, focus and scroll position through live updates and zoom.
    if (boardAttempt !== a.t0) {
      boardAttempt = a.t0;
      shownBoard = null;
      showBoard(true);
    }
    // run_end can arrive in a later poll without any new board events.
    var revision = a.boardRevision + (a.end ? ':ended' : ':live');
    if (shownBoard === revision) return;
    shownBoard = revision;
    var focused = host.contains(document.activeElement) && document.activeElement.id;
    host.replaceChildren();
    var total = 0;
    a.boards.forEach(function (board) {
      total += board.posts.length;
      var section = el('section','panel board-room');
      var head = el('div','board-head');
      head.appendChild(el('h2',null,board.name));
      head.appendChild(el('span',null,board.members.length + (board.members.length === 1 ? ' agent' : ' agents')));
      section.appendChild(head);
      var members = el('div','board-members');
      board.members.forEach(function (member) {
        var row = el('div','board-member');
        var link = boardAgent(a,member.agentId);
        link.id = 'member-' + member.agentId;
        row.appendChild(link);
        row.appendChild(el('span',null,member.reads + (member.reads === 1 ? ' check' : ' checks') +
          ' · ' + member.notices + (member.notices === 1 ? ' notice' : ' notices')));
        if (member.noticeLimitReached) row.appendChild(el('span','board-limit','Notice limit reached'));
        members.appendChild(row);
      });
      section.appendChild(members);
      var feed = el('ol','board-feed');
      if (!board.posts.length) feed.appendChild(el('li','empty',a.end ? 'No posts.' : 'Waiting for the first post…'));
      board.posts.forEach(function (post) {
        var item = el('li','board-post');
        item.id = postId(board.name,post.id);
        item.tabIndex = -1;
        var meta = el('div','board-meta');
        var author = boardAgent(a,post.agentId);
        author.id = item.id + '-author';
        meta.append(el('span','board-id','#' + post.id),author,el('span',null,'+' + fmtDur(post.t - a.t0)));
        var body = el('p',null,post.text);
        body.dir = 'auto';
        var readers = post.readBy.map(function (id) { return a.agents[id] ? agentName(a.agents[id]) : '#' + id; });
        var receipt = el('div','board-readers',readers.length ? 'Read by ' + readers.join(', ') : 'No recorded reads');
        receipt.title = 'A read means board_read returned the post to that agent.';
        item.append(meta,body,receipt);
        feed.appendChild(item);
      });
      section.appendChild(feed);
      host.appendChild(section);
    });
    $('board-count').textContent = total;
    if (focused && $(focused)) $(focused).focus({preventScroll:true});
  }
`;

export const BOARD_CSS = `
#board-tabs:not([hidden]) { display:flex; align-items:center; gap:18px; border-bottom:1px solid var(--line) }
#board-tabs button, .board-agent { cursor:pointer; padding:0; border:none; background:transparent; font-weight:600; }
#board-tabs button { padding:8px 2px; font-size:13px; color:var(--muted); border-bottom:2px solid transparent; }
#board-tabs button[aria-selected=true] { color:var(--ink); border-color:var(--running); }
#board-count { margin-left:4px; padding:1px 6px; background:var(--hover); border-radius:5px; font:600 11px ui-monospace,monospace; }
#board-key[hidden] { display:none; }
#board-key i, .board-marker span { display:block; background:var(--ink); border-radius:50%; width:9px; height:9px; }
.board-marker { position:absolute; z-index:1; margin:-10px; width:20px; height:20px; padding:0; border:none; background:none; display:grid; place-items:center; cursor:pointer; }
.board-marker span { box-shadow:0 0 0 2px var(--panel); color:var(--panel); }
.board-marker span:not(:empty) { width:16px; height:16px; font-size:10px; line-height:16px; }
.board-marker:focus-visible { z-index:3; }
.board-agent:active, .board-marker:active span { transform:scale(.96); }
@media (hover:hover) and (pointer:fine) {
  .board-marker:hover span { background:var(--running); transform:scale(1.12); }
  .board-agent:hover { text-decoration:underline; }
  #board-tabs button:hover { color:var(--ink); }
}
#board { min-width:0; }
.board-room { display:grid; grid-template-columns:minmax(160px,21%) minmax(0,1fr); padding:0; overflow-wrap:anywhere; }
.board-room + .board-room { margin-top:14px; }
.board-head, .board-meta, .board-members, .board-readers { color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums; }
.board-head, .board-meta { display:flex; align-items:baseline; gap:10px; }
.board-head { grid-column:1/-1; padding:13px 16px; border-bottom:1px solid var(--line); }
.board-head h2 { color:var(--ink); font:600 14px ui-monospace,monospace; }
.board-head span { flex-shrink:0; }
.board-members { padding:10px 16px; border-right:1px solid var(--line); }
.board-member { display:grid; justify-items:start; gap:2px; padding:6px 0; }
.board-agent { font-size:13px; color:var(--ink); text-align:left; overflow-wrap:anywhere; }
.board-limit { color:var(--danger); }
.board-feed { margin:0; padding:0 12px; list-style:none; min-width:0; }
.board-post { padding:13px 6px; }
.board-post + .board-post { border-top:1px solid var(--grid); }
.board-post:focus { outline:2px solid var(--running); outline-offset:-2px; border-radius:7px; background:var(--hover); }
.board-post p { white-space:pre-wrap; margin:4px 0 6px; max-width:85ch; line-height:1.55; }
.board-id { font:12px ui-monospace,monospace; }
.board-meta span { flex-shrink:0; }
@media(max-width:700px) {
  .board-room { grid-template-columns:minmax(0,1fr); }
  .board-members { display:flex; flex-wrap:wrap; gap:4px 18px; padding:6px 12px; border-right:0; border-bottom:1px solid var(--line); }
  .board-head { padding:12px; }
  .board-post { padding:12px 0; }
}
`;
