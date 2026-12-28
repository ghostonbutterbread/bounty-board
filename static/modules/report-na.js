/* Report marks: N/A (feat/board-recent-actions), Hard path (feat/report-hard-path)
 * and Submit next (feat/submit-next).
 *
 * Three Board-only yes/no marks on a report file. None changes the ledger or
 * the file. The server keeps them in the Board's private state directory (POST
 * /api/report-na, -hard-path and -submit-next), so they show on every device.
 *  - N/A: noise. The row is struck through and dimmed, and lists can hide it.
 *  - Hard path: the bug is real, the way to it is the weak part (many victim
 *    steps, a race, an unlikely setup). The row gets a "Hard path" tag and is
 *    dimmed, lists can filter on it, and Focus puts it last.
 *  - Submit next: picked by hand to be submitted. The Submit next page lists the
 *    picked reports. Not offered (open()) once the finding is submitted or dropped.
 *
 *  - toggleHtml(...) renders the compact toggle; one document-level click
 *    handler handles every [data-na-toggle], [data-hard-toggle] and [data-next-toggle] (Recent view
 *    and panel, the program Reports list, the bar above an open report).
 *  - After a save the flag is copied into the loaded lane reports
 *    (ctx.state.data) and a "board-report-na", "board-report-hard-path" or
 *    "board-report-submit-next" event ({program, lane, path, <field>}) tells other modules
 *    (recent-reports.js) to update their own copies; then the app re-renders.
 *  - Undo toast posts the opposite value.
 * Keys are the report path relative to the lane's reports/ folder, so moving
 * or renaming a report drops its marks.
 */
(() => {
  'use strict';
  let ctx = null;
  let busy = false;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const split = programId => { const s = String(programId), i = s.indexOf('/'); return i > 0 ? [s.slice(0, i), s.slice(i + 1)] : [null, null]; };

  // field: the flag on a report and in the request; attr: the toggle's data-<attr>-toggle.
  // words: what setting and clearing it are called, before and after.
  function createMark({field, attr, endpoint, name, icon, cls = '', on, off,
    words = {set: `Mark ${name}`, clear: `Unmark ${name}`, isSet: `Marked ${name}`, isClear: `Unmarked ${name}`}}) {
    const UNAVAILABLE = `${name} marks are unavailable: the Board has no private state directory.`;
    // Marks are Board state: they work with the BBH writer off, but need the state dir.
    const available = () => ctx?.state?.data?.capabilities?.[`report_${field}`]?.enabled === true;

    // compact: the icon alone, for list rows; the name stays in the label and tooltip.
    function toggleHtml({program, lane, path, value, label = '', disabled = null, compact = false}) {
      const blocked = disabled == null ? !available() : disabled;
      const action = value ? words.clear : words.set;
      return `<button type="button" class="na-toggle${cls}${compact ? ' is-compact' : ''}" data-${attr}-toggle data-na-program="${esc(program)}" data-na-lane="${esc(lane)}" data-na-path="${esc(path)}" aria-pressed="${value ? 'true' : 'false'}" aria-label="${esc(action)}${label ? `: ${esc(label)}` : ''}" title="${esc(blocked ? UNAVAILABLE : value ? on : off)}"${blocked ? ' disabled' : ''}><i class="fa fa-${icon}" aria-hidden="true"></i>${compact ? '' : `<span class="na-toggle-text">${esc(name)}</span>`}</button>`;
    }

    async function post(program, lane, path, value) {
      const [family, programName] = split(program);
      const response = await fetch(endpoint, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Requested-With': 'Bounty-Board'},
        body: JSON.stringify({family, program: programName, lane, path, [field]: value})});
      let body = null; try { body = await response.json(); } catch {}
      if (!response.ok) throw Object.assign(new Error(`${name} failed (${response.status})`), {status: response.status, code: body?.error});
      if (body?.path !== path || body?.[field] !== value) throw new Error(`Unverified ${name}`);
      return body;
    }
    // Copies the saved flag into every loaded copy, then re-renders.
    function apply(program, lane, path, value) {
      const p = (ctx?.programs?.() || []).find(x => String(x.id) === String(program));
      const l = (Array.isArray(p?.lanes) ? p.lanes : []).find(x => String(x.name) === String(lane));
      for (const r of Array.isArray(l?.reports) ? l.reports : []) if (String(r.path ?? r.id) === path) r[field] = value;
      window.dispatchEvent(new CustomEvent(endpoint.replace('/api/', 'board-'), {detail: {program: String(program), lane: String(lane), path, [field]: value}}));
      ctx?.render?.();
    }
    const reason = error => error?.status === 503 ? UNAVAILABLE
      : error?.status === 404 ? (error.code === 'report_not_found' ? 'That report is no longer in the lane. Refresh the board.' : `This Board server does not know ${name} marks yet. Restart it, then reload.`)
        : error?.status === 403 ? 'The request was refused.' : `The ${name} mark was not saved.`;

    async function set(program, lane, path, value, {undo = true, focusKey = null} = {}) {
      if (busy) return false;
      busy = true;
      try {
        await post(program, lane, path, value);
      } catch (error) {
        ctx.ui.toast(reason(error), 'warning');
        return false;
      } finally { busy = false; }
      apply(program, lane, path, value);
      const file = path.split('/').pop();
      const toast = ctx.ui.toast(value ? `${words.isSet}: ${file}. Board only; the file and ledger are unchanged.` : `${words.isClear}: ${file}.`, 'success', {timeout: undo ? 10000 : 4500});
      if (undo && toast) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'toast-action'; button.textContent = 'Undo';
        button.addEventListener('click', () => { toast.remove(); set(program, lane, path, !value, {undo: false}); });
        toast.querySelector('.toast-text')?.after(button);
      }
      // Keep keyboard users on the same toggle when it is still shown.
      // When a hidden-N/A list drops the row, focus goes to its "show" control.
      if (focusKey) requestAnimationFrame(() => {
        const box = document.querySelector(`[data-na-scope="${CSS.escape(focusKey)}"]`);
        const again = box && [...box.querySelectorAll(`[data-${attr}-toggle]`)].find(b => b.dataset.naProgram === program && b.dataset.naLane === lane && b.dataset.naPath === path);
        (again || box?.querySelector('[data-na-show-hidden]'))?.focus({preventScroll: true});
      });
      return true;
    }

    document.addEventListener('click', event => {
      const button = event.target.closest?.(`[data-${attr}-toggle]`);
      if (!button || !ctx || button.disabled) return;
      event.preventDefault(); event.stopPropagation();
      const scope = button.closest('[data-na-scope]')?.dataset.naScope || null;
      set(button.dataset.naProgram, button.dataset.naLane, button.dataset.naPath, button.getAttribute('aria-pressed') !== 'true', {focusKey: scope});
    }, true);
    return {toggleHtml, set, available, UNAVAILABLE, icon, name, words};
  }

  window.registerBoardModule({name: 'report-na', afterRender(context) { ctx = context; }});
  window.BoardReportNa = createMark({field: 'na', attr: 'na', endpoint: '/api/report-na', name: 'N/A', icon: 'check',
    on: 'Marked N/A on the Board. Click to unmark.',
    off: 'Mark N/A: strikes through and dims this report on the Board. The file and ledger are unchanged.'});
  const HARD_ICON = 'code-fork';
  window.BoardReportHardPath = {
    ...createMark({field: 'hard_path', attr: 'hard', endpoint: '/api/report-hard-path', name: 'Hard path', icon: HARD_ICON, cls: ' hard-toggle',
      on: 'Marked Hard path on the Board: real bug, unlikely to land. Click to unmark.',
      off: 'Mark Hard path: the bug is real, but the way to it is the weak part (many victim steps, a race, an unlikely setup). Board only.'}),
    tagHtml: () => `<span class="hard-tag" title="Real bug, unlikely to land: many victim steps, a race or an unlikely setup"><i class="fa fa-${HARD_ICON}" aria-hidden="true"></i>Hard path</span>`,
  };
  const DONE = ['submitted', 'valid', 'duplicate', 'dropped'];
  window.BoardReportSubmitNext = {
    ...createMark({field: 'submit_next', attr: 'next', endpoint: '/api/report-submit-next', name: 'Submit next', icon: 'star', cls: ' next-toggle',
      on: 'On your Submit next list. Click to remove.',
      off: 'Add to Submit next: your own list of reports to submit. Board only.',
      words: {set: 'Add to Submit next', clear: 'Remove from Submit next', isSet: 'Added to Submit next', isClear: 'Removed from Submit next'}}),
    tagHtml: () => '<span class="next-tag" title="On your Submit next list"><i class="fa fa-star" aria-hidden="true"></i>Submit next</span>',
    // Whether the mark still means something for a report of this finding (null: no finding).
    open: finding => !DONE.includes(window.BoardFilterBar?.keys.submission(finding ?? null)),
  };
})();
