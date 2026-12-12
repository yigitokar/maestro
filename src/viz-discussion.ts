// Part of the self-contained viz page. The transcript comes from the complete outcome, never the
// short log previews. Treat all model output (including model IDs) as text, even in code spans.
export const DISCUSSION_JS = String.raw`
  var shownDiscussion = null;
  var seats = ['A', 'B', 'C'];

  function discussionName(model) {
    var id = model.split('/').pop();
    if (id === 'gemini-4-neon') return 'Neon';
    if (id === 'gpt-6.3-astra') return 'Astra';
    if (/^claude-/.test(id)) return 'Claude';
    return model;
  }

  // "discuss" is also a valid name for a user script. Keep the ordinary result for other shapes.
  function isDiscussion(d) {
    function text(v) { return typeof v === 'string' && v.length > 0; }
    function list(v) { return Array.isArray(v) && v.every(text); }
    var s = d && d.synthesis;
    return !!(s && text(d.topic) && text(s.recommendation) && text(s.nextStep) &&
      list(s.agreement) && list(s.disagreements) && d.panel && d.openings && d.challenges && d.replies &&
      seats.every(function (id) {
        var o = d.openings[id], r = d.replies[id];
        return text(d.panel[id]) && o && text(o.proposal) && text(o.rationale) && text(o.assumption) &&
          r && text(r.position) && text(r.why) && typeof r.changed === 'boolean' && r.answers &&
          seats.every(function (peer) {
            return peer === id || (d.challenges[peer] && text(d.challenges[peer][id]) && text(r.answers[peer]));
          });
      }));
  }

  function discussionText(tag, text) {
    var node = el(tag);
    text.split(/(\x60[^\x60\n]+\x60)/g).forEach(function (part, i) {
      if (part) node.appendChild(i % 2 ? el('code', null, part.slice(1, -1)) : document.createTextNode(part));
    });
    return node;
  }

  function renderDiscussion(d) {
    if (d === shownDiscussion) return; // Keep the selected model, focus and disclosures on resize/poll.
    var host = $('discussion');
    shownDiscussion = isDiscussion(d) ? d : null;
    host.textContent = '';
    host.hidden = !shownDiscussion;
    $('run-data').open = host.hidden;
    $('run-data-label').hidden = host.hidden;
    if (host.hidden) return;

    var s = d.synthesis;
    // The workflow asks for the topic's language and old reports carry no locale metadata.
    var tr = /[ğĞıİşŞ]/.test(d.topic + ' ' + s.recommendation);
    function label(en, turkish) { return tr ? turkish : en; }
    host.lang = tr ? 'tr' : 'en';
    $('run-data-label').textContent = label('Raw JSON and log', 'Ham JSON ve işlem günlüğü');
    var topic = discussionText('h2', d.topic);
    topic.id = 'discussion-topic';
    var nav = el('div', 'discuss-nav');
    nav.setAttribute('role', 'group');
    nav.setAttribute('aria-label', label('Discussion views', 'Tartışma görünümleri'));
    var view = el('div', 'discuss-columns');
    host.append(topic, nav, view);

    var names = seats.map(function (id) { return discussionName(d.panel[id]); });
    function speaker(id) {
      var node = el('span', 'speaker');
      node.title = d.panel[id];
      var name = names[seats.indexOf(id)];
      if (names.indexOf(name) !== names.lastIndexOf(name)) name = d.panel[id];
      node.append(el('span', 'seat seat-' + id, id), name);
      return node;
    }
    function block(parent, title, text, cls) {
      var section = el('section', cls);
      section.appendChild(el('h3', null, title));
      if (text) section.appendChild(discussionText('p', text));
      parent.appendChild(section);
      return section;
    }
    function points(parent, title, items, cls) {
      if (!items.length) return;
      var list = el('ul');
      items.forEach(function (item) { list.appendChild(discussionText('li', item)); });
      block(parent, title, null, cls).appendChild(list);
    }
    function summary(left, right) {
      block(left, label('Recommendation', 'Öneri'), s.recommendation);
      block(left, label('Next step', 'İlk adım'), s.nextStep, 'next-step');
      points(right, label('Common ground', 'Uzlaşılan noktalar'), s.agreement, 'agreed');
      points(right, label('Open disagreements', 'Ayrışılan noktalar'), s.disagreements, 'disputed');
    }
    function participant(id, left, right) {
      var o = d.openings[id], r = d.replies[id];
      var title = r.changed ? label('Revised position', 'Güncellenen görüş') : label('Position maintained', 'Korunan görüş');
      var final = block(left, title, r.position);
      final.appendChild(el('span', 'model-id', d.panel[id]));
      block(left, label('Why', 'Gerekçe'), r.why);
      var initial = el('details', 'opening');
      initial.append(el('summary', null, label('Original proposal', 'İlk öneri')), discussionText('p', o.proposal),
        discussionText('p', o.rationale));
      block(initial, label('Assumption', 'Varsayım'), o.assumption);
      left.appendChild(initial);
      seats.forEach(function (peer) {
        if (peer === id) return;
        var thread = el('section', 'exchange');
        function turn(who, title, text) {
          var heading = el('h3');
          heading.append(speaker(who), el('span', 'turn-type', title));
          thread.append(heading, discussionText('p', text));
        }
        turn(peer, label('Challenge', 'İtiraz'), d.challenges[peer][id]);
        turn(id, label('Reply', 'Yanıt'), r.answers[peer]);
        right.appendChild(thread);
      });
    }
    function select(button, id) {
      Array.from(nav.children).forEach(function (b) { b.setAttribute('aria-pressed', String(b === button)); });
      var left = el('div'), right = el('div');
      if (id) participant(id, left, right);
      else summary(left, right);
      view.replaceChildren(left);
      if (right.childElementCount) view.appendChild(right);
    }
    [null].concat(seats).forEach(function (id) {
      var button = el('button');
      button.type = 'button';
      button.append(id ? speaker(id) : label('Overview', 'Özet'));
      button.addEventListener('click', function () { select(button, id); });
      nav.appendChild(button);
      if (!id) select(button, id);
      else button.setAttribute('aria-pressed', 'false');
    });
  }
`;

export const DISCUSSION_CSS = `
#discussion {
  --space: clamp(16px, 2.3vw, 34px);
  padding: var(--space); font-size: 16px; line-height: 1.6; overflow-wrap: anywhere;
}
#discussion h2 {
  color: var(--ink); font-size: clamp(20px, 2.1vw, 26px); font-weight: 650;
  line-height: 1.3; letter-spacing: -.025em; text-wrap: balance;
}
.discuss-nav {
  display: flex; flex-wrap: wrap; gap: 0 clamp(16px, 2.4vw, 32px); margin: 14px 0 var(--space);
  border-bottom: 1px solid var(--line);
}
.discuss-nav button {
  display: inline-flex; align-items: center; min-height: 46px; background: none; padding: 0 1px;
  border: 0; border-bottom: 2px solid transparent; margin-bottom: -1px;
  font-size: 14px; font-weight: 550; color: var(--muted); cursor: pointer;
}
.discuss-nav button[aria-pressed=true] { border-color: var(--running); color: var(--ink); }
.speaker { display: inline-flex; align-items: center; gap: 8px; text-align: left; }
.seat {
  flex: none; display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 6px;
  color: color-mix(in srgb, var(--seat) 72%, var(--ink)); background: color-mix(in srgb, var(--seat) 14%, transparent);
  font: 650 12px/1 system-ui, sans-serif;
}
.seat-A { --seat: var(--ok); }
.seat-B { --seat: var(--cached); }
.seat-C { --seat: var(--null); }
.discuss-columns { display: grid; grid-template-columns: 1fr 1fr; gap: calc(var(--space) * 2); }
.discuss-columns > div { min-width: 0; }
.discuss-columns > div:only-child { grid-column: 1 / -1; max-width: 74ch; }
.discuss-columns h3 { margin: 0 0 8px; font-size: 16px; font-weight: 650; line-height: 1.45; }
.discuss-columns p, .discuss-columns li { margin: 0; white-space: pre-wrap; text-wrap: pretty; }
.discuss-columns p + p, .discuss-columns li + li { margin-top: 12px; }
.discuss-columns section + *, .opening section { margin-top: 24px; }
.discuss-columns ul { margin: 0; padding-left: 18px; }
.discuss-columns li { padding-left: 3px; }
.agreed li::marker { color: var(--ok); }
.disputed li::marker { color: var(--null); }
#discussion code {
  background: var(--hover); border: 1px solid var(--line); border-radius: 5px; padding: .04em .23em;
  display: inline-block; max-width: 100%;
  font: .88em ui-monospace, SFMono-Regular, Menlo, monospace;
}
.next-step { background: color-mix(in srgb, var(--running) 6%, var(--panel)); padding: 18px 20px; border-radius: 10px; }
.next-step h3 { color: color-mix(in srgb, var(--running) 80%, var(--ink)); }
.model-id { display: block; font-size: 12px; color: var(--muted); margin-top: 8px; }
.exchange h3 { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 14px; }
.turn-type { color: var(--muted); font-size: 13px; font-weight: 450; }
.exchange p + h3 { margin-top: 16px; }
.exchange + .exchange, .opening { padding-top: 20px; border-top: 1px solid var(--line); }
.opening summary, #run-data-label { cursor: pointer; font-weight: 600; }
.opening[open] summary { margin-bottom: 12px; }
#run-data-label { font-size: 13px; color: var(--muted); padding: 10px 14px; }
#run-data[open] #run-data-label { margin-bottom: 6px; }
#run-data-label:not([hidden]) ~ section .logs li { grid-template-columns: 13ch 1fr; }
#run-data-label:not([hidden]) ~ section .lt { white-space: nowrap; }
@media (hover: hover) and (pointer: fine) {
  .discuss-nav button:hover, #run-data-label:hover, .opening summary:hover { color: var(--ink); }
}
@media (prefers-reduced-motion: no-preference) {
  .discuss-nav button { transition: transform 120ms ease-out; }
  .discuss-nav button:active { transform: scale(.97); }
}
@media (max-width: 850px) {
  .discuss-columns { grid-template-columns: 1fr; gap: 24px; }
  .discuss-nav { gap: 0 14px; }
  .discuss-nav .speaker { gap: 4px; }
  .discuss-nav button { font-size: 13px; }
}
@media (max-width: 435px) {
  .discuss-nav { justify-content: space-between; gap: 0 6px; }
  .discuss-nav .seat { width: 17px; height: 19px; font-size: 11px; }
  .next-step { padding: 14px; }
}
`;
