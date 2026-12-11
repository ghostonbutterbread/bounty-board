/* Back to report (feat/board-report-nav).
 *
 * Remembers the last report shown in a program's Reports section and, from
 * anywhere else in the Board, offers "Back to <title>" in the top bar. The link
 * is a real route (middle-click opens a new tab). It is hidden on that report
 * and when the report is known to be gone (its program, lane or listing no
 * longer has it); while a lane's report list is not loaded yet it is shown.
 *
 * Stored in localStorage (per origin, this browser) like other navigation
 * state such as the terminal dock; it is not a synced preference
 * (user-preferences.js lists those, and the server validates them).
 */
(() => {
  'use strict';
  const KEY = 'bounty-board-last-report:v1';
  const text = value => typeof value === 'string' && value.length > 0 && value.length <= 1000;
  function read() {
    try {
      const value = JSON.parse(localStorage.getItem(KEY));
      return value && ['program', 'lane', 'report'].every(k => text(value[k])) ? value : null;
    } catch { return null; }
  }
  // A tab keeps its own last report; a reload or a new tab starts from the
  // last one opened in any tab.
  let last = read();
  let link = null;

  const titleOf = report => String(report.title || report.name || report.id);
  const reportsKnown = lane => Array.isArray(lane.reports) && !lane.reports_unscanned
    && !(Array.isArray(lane.warnings) && lane.warnings.some(w => typeof w === 'string' && w.startsWith('reports_')));

  // The remembered report: an object when found, 'gone' when it is known not to
  // exist any more, null while its lane's report list is not loaded.
  function lookup(ctx, record) {
    const data = ctx.state.data;
    if (record.root && data.root_identity && record.root !== data.root_identity) return 'gone';
    const program = ctx.programs().find(p => String(p.id) === record.program);
    const lane = program && (Array.isArray(program.lanes) ? program.lanes : []).find(l => String(l.name) === record.lane);
    if (!lane) return 'gone';
    const found = Array.isArray(lane.reports) ? lane.reports.find(r => String(r.id) === record.report) : null;
    if (found) return found;
    return reportsKnown(lane) && !data.reports_loading ? 'gone' : null;
  }

  function ensureLink() {
    if (link?.isConnected) return link;
    const actions = document.querySelector('.topbar .top-actions');
    if (!actions) return null;
    link = document.createElement('a');
    link.className = 'button sm subtle report-return';
    link.dataset.reportReturn = '';
    link.hidden = true;
    link.innerHTML = '<i class="fa fa-reply" aria-hidden="true"></i><span class="report-return-label">Back to <span class="report-return-title" data-report-return-title></span></span>';
    actions.prepend(link);
    return link;
  }

  window.registerBoardModule?.({
    name: 'report-return',
    afterRender(ctx) {
      const state = ctx.state, el = ensureLink();
      if (!el) return;
      if (!state.data || state.loading || state.error) { el.hidden = true; return; }
      const shown = state.view === 'program' && state.section === 'reports' && state.report ? ctx.reportById(state.report) : null;
      if (shown && shown.id != null) {
        // The report on screen becomes the one to go back to.
        last = {program: String(state.program), lane: String(state.lane), report: String(shown.id), title: titleOf(shown),
          ...(state.data.root_identity ? {root: state.data.root_identity} : {})};
        try { localStorage.setItem(KEY, JSON.stringify(last)); } catch {}
        el.hidden = true;
        return;
      }
      // Already on its route (for example while the lane's reports load).
      const here = last && state.view === 'program' && state.section === 'reports' && String(state.program) === last.program
        && String(state.lane) === last.lane && String(state.report) === last.report;
      const found = last && !here ? lookup(ctx, last) : 'gone';
      if (found === 'gone') { el.hidden = true; return; }
      const title = found ? titleOf(found) : (text(last.title) ? last.title : last.report);
      el.href = ctx.hrefFor({program: last.program, lane: last.lane, section: 'reports', report: last.report});
      el.querySelector('[data-report-return-title]').textContent = title;
      el.title = `Back to the last report you had open: ${title}`;
      el.hidden = false;
    },
  });
})();
