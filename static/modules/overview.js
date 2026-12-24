/* Dashboard: what is being hunted now.
 *
 * Fills #dashboard-hunting-host (app.js) with the programs agents are working on,
 * the same set and order as the Hunt view (BoardHunt.huntRows: live agents first,
 * then programs an agent worked in within the Hunt view's window, then pinned ones),
 * and hands app.js when each program was last worked (event board-program-activity),
 * which orders the Programs table and fills its "Last worked" column.
 *
 * Data: GET /api/hunt/activity and the terminal service's agent list. When either is
 * missing the strip says so; it never reads as "nobody is working". Fetched after the
 * dashboard has painted, then once a minute while it is on screen. Read-only. */
(() => {
  'use strict';
  const REFRESH_MS = 60000, SHOWN = 8;
  let ctx = null;
  const view = {activity: null, agents: null, note: '', error: '', at: 0, loading: false, order: ''};
  const esc = value => ctx.esc(value);
  const icon = name => `<i class="fa fa-${name}" aria-hidden="true"></i>`;

  function chipHtml(row) {
    const hunt = window.BoardHunt, program = ctx.programs().find(p => String(p.id) === row.program);
    const live = row.live, state = live ? (live.working ? 'working' : 'idle') : row.why === 'active' ? 'working' : row.why === 'pinned' ? 'pinned' : 'recent';
    const count = live?.agents.length || 0;
    const note = live ? `${count} ${count === 1 ? 'agent' : 'agents'}${live.working ? '' : ', idle'}` : row.last ? hunt.age(row.last) : 'pinned';
    const tip = live ? live.agents.map(a => `${a.status}: ${a.label || a.title || a.agent || 'agent'}`).join('\n') : row.last ? `An agent last worked here ${hunt.age(row.last)}` : 'Pinned in the Hunt view';
    const name = program ? String(program.name || program.id) : hunt.programName(row.program);
    const href = program ? ctx.hrefFor({program: program.id, section: 'findings'}) : ctx.hrefFor({view: 'hunt', query: `p=${encodeURIComponent(row.program)}`});
    return `<li><a class="hunting-chip" data-state="${state}" data-hunting="${esc(row.program)}" href="${esc(href)}" data-tip="${esc(tip)}"><span class="hunting-dot" aria-hidden="true"></span><span class="hunting-name">${esc(name)}</span><span class="hunting-note">${esc(note)}</span></a></li>`;
  }
  function html() {
    const link = `<a class="link-button hunting-all" href="${esc(ctx.hrefFor({view: 'hunt'}))}">Hunt map ${icon('angle-right')}</a>`;
    const frame = body => `<section class="hunting" aria-label="Being hunted now"><h2>Being hunted now</h2>${body}${link}</section>`;
    if (!view.at) return frame(`<span class="hint">${view.error ? esc(view.error) : 'Loading…'}</span>`);
    const hunt = window.BoardHunt;
    const rows = hunt.huntRows({pinned: hunt.pinnedSet(), recent: hunt.recentChoice(), activity: view.activity || [], agents: view.agents});
    // Agents missing or activity missing is part of the answer, not an empty one.
    const gap = [view.activity ? '' : 'Agent history did not load.', view.agents ? '' : view.note].filter(Boolean).join(' ');
    const more = rows.length - SHOWN;
    const list = rows.length ? `<ul>${rows.slice(0, SHOWN).map(chipHtml).join('')}${more > 0 ? `<li><a class="hunting-chip is-more" href="${esc(ctx.hrefFor({view: 'hunt'}))}">+${more} more</a></li>` : ''}</ul>` : `<span class="hint">${view.activity ? 'No agent has worked on a program lately.' : ''}</span>`;
    return frame(`${list}${gap ? `<span class="info-tip" tabindex="0" role="note" aria-label="${esc(gap)}" data-tip="${esc(gap)}">${icon('exclamation-circle')}</span>` : ''}`);
  }
  function paint() {
    const host = ctx?.app.querySelector('#dashboard-hunting-host'); if (!host) return;
    const next = html(); if (host.__html === next) return;
    const focused = host.contains(document.activeElement) ? document.activeElement.dataset.hunting : null;
    host.innerHTML = next; host.__html = next;
    if (focused) host.querySelector(`[data-hunting="${CSS.escape(focused)}"]`)?.focus({preventScroll: true});
  }
  async function load() {
    if (view.loading) return;
    view.loading = true;
    const hunt = window.BoardHunt;
    const [activity, live] = await Promise.all([
      hunt.getJSON('/api/hunt/activity').then(r => r.programs || [], error => { console.warn('Agent history did not load:', error); return null; }),
      hunt.liveAgents(ctx.state.data?.capabilities?.terminal_url),
    ]);
    view.loading = false; view.at = Date.now();
    // A failed refresh keeps the last list; its age keeps counting.
    if (activity) view.activity = activity;
    view.agents = live.agents; view.note = live.note;
    const seen = new Map((view.activity || []).map(a => [String(a.program), Date.parse(a.last) / 1000]).filter(([, t]) => Number.isFinite(t)));
    const order = [...seen].sort((a, b) => b[1] - a[1]).map(([id, t]) => `${id}@${Math.floor(t / 300)}`).join('|');
    if (order !== view.order) { view.order = order; window.dispatchEvent(new CustomEvent('board-program-activity', {detail: seen})); }
    paint();
  }
  const due = () => !!ctx?.app.querySelector('#dashboard-hunting-host') && document.visibilityState === 'visible' && Date.now() - view.at > REFRESH_MS;
  setInterval(() => { if (due()) load(); }, 15000);

  window.registerBoardModule({
    name: 'overview',
    afterRender(context) {
      ctx = context;
      if (!ctx.app.querySelector('#dashboard-hunting-host') || !window.BoardHunt) return;
      paint();
      if (due()) setTimeout(load, 0);
    },
  });
})();
