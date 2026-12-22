/* Report finding bar (feat/board-report-finding-bar).
 *
 * The open report's finding, above the editor: its ID and title, and the
 * values the dashboard sets on a finding, each a click away:
 *  - Submission (Not submitted / Submitted / Dropped, platform result),
 *    Severity, Class and Status: the dashboard's own pickers
 *    (BoardFindingActions: same BBH write paths, revisions, Undo and
 *    conflict checks; nothing is sent to a platform).
 *  - N/A: the Board-only mark on this report file (report-na.js).
 *  - More actions: the dashboard's finding menu (open finding, move to
 *    Gadgets/MapStore, copy ID, delete/archive, restore), plus the submission
 *    dialog with the platform report reference and the severity rationale.
 * Which finding a report belongs to is the server's rule (finding_fid on each
 * lane report, report_packets.map_finding), the same one Recent and
 * Submissions use. A report that maps to no finding says so; generated
 * navigation pages get no bar.
 *
 * Host: #report-finding-host (app.js reportEditor), with the program id, lane
 * and report id; app.js keeps it across renders (like the editor host) and
 * restores focus to a [data-fbar] control. The bar is repainted from the
 * loaded finding row when its HTML changes, so a change made here or
 * anywhere else shows at once.
 *
 * A fixed bottom-right status dock (#report-status-dock) mirrors the live
 * editor's save state (updated by live-editor.js) and the finding's
 * submission state and severity while a long report scrolls. It is hidden
 * outside report views and on generated navigation.
 */
(() => {
  'use strict';
  let ctx = null;
  const FA = () => window.BoardFindingActions;
  const LA = () => window.BoardLedgerActions;
  const NA = () => window.BoardReportNa;
  const esc = value => ctx.esc(value);
  const icon = name => `<i class="fa fa-${name}" aria-hidden="true"></i>`;

  function place(host) {
    const program = ctx.programs().find(p => String(p.id) === host.dataset.programId);
    const lane = (Array.isArray(program?.lanes) ? program.lanes : []).find(l => String(l.name) === host.dataset.lane);
    const report = ctx.reportById(host.dataset.reportId);
    return {program, lane, report};
  }
  // {entry} for a mapped and loaded finding; {pending} while the lane's
  // findings load; {none} when the report maps to no finding.
  function findingFor({program, lane, report}) {
    if (!program || !lane || !report) return {skip: true};
    if (report.kind === 'generated_navigation' || !('finding_fid' in report)) return {skip: true};
    if (!report.finding_fid) return {none: true};
    if (!Array.isArray(lane.findings)) return {pending: true};
    const entry = FA()?.entry(program.id, lane.name, report.finding_fid);
    return entry ? {entry} : {none: true, missing: report.finding_fid};
  }

  const trigger = (kind, label, inner, extra = '') =>
    `<button type="button" class="pick-trigger fbar-pick" data-fbar="${kind}" aria-haspopup="${kind === 'class' ? 'dialog' : 'menu'}" aria-expanded="false" aria-label="${esc(label)}"${extra}>${inner}${icon('angle-down')}</button>`;
  const field = (key, control) => `<span class="fbar-field"><span class="fbar-key" aria-hidden="true">${esc(key)}</span>${control}</span>`;

  function naToggle({program, lane, report}) {
    const na = NA();
    if (!na || !report?.path) return '';
    return field('Report', na.toggleHtml({program: program.id, lane: lane.name, path: String(report.path), na: report.na === true, label: String(report.name || report.path)}));
  }

  // Persistent bottom-right status dock. Save state is mirrored from the live
  // editor's status pill by live-editor.js's paint().
  function dockHost() {
    let el = document.getElementById('report-status-dock');
    if (!el) {
      el = document.createElement('div');
      el.id = 'report-status-dock';
      el.className = 'report-status-dock';
      el.setAttribute('aria-label', 'Report status');
      el.hidden = true;
      document.body.append(el);
    }
    if (!el.__watched && typeof ResizeObserver === 'function') {
      el.__watched = true;
      new ResizeObserver(() => {
        if (!el.hidden) document.documentElement.style.setProperty('--report-dock-height', `${el.offsetHeight}px`);
      }).observe(el);
    }
    return el;
  }
  function setDockOpen(dock, open) {
    document.documentElement.classList.toggle('report-dock-open', open);
    if (open) document.documentElement.style.setProperty('--report-dock-height', `${dock.offsetHeight}px`);
    else document.documentElement.style.removeProperty('--report-dock-height');
  }
  function dockHtml(found) {
    const parts = [];
    const live = document.querySelector('#live-report-host [data-live-status]');
    if (live) parts.push(`<span class="live-pill" data-dock-save data-state="${esc(live.dataset.state || 'opening')}">${esc(live.textContent || '')}</span>`);
    if (found.pending) {
      parts.push(`<span class="hint">${icon('circle-o-notch fa-spin')} Loading finding…</span>`);
    } else if (found.none) {
      parts.push(`<span class="dock-field"><span class="dock-key">Finding</span><span class="badge outline"${found.missing ? ` title="Finding ${esc(found.missing)} is not in this lane's ledger"` : ''}>${found.missing ? 'Unavailable' : 'Not linked'}</span></span>`);
    } else if (found.entry) {
      const {program, lane, row} = found.entry;
      const fid = String(row.id);
      const findingHref = ctx.hrefFor({program: program.id, lane: lane.name, section: 'findings', finding: fid});
      const sub = ctx.ui.submissionLabel(row);
      parts.push(`<a class="dock-fid id" href="${esc(findingHref)}" title="Open finding ${esc(fid)} in the Findings ledger">${esc(fid)}</a>`);
      parts.push(`<span class="dock-field"><span class="dock-key">Submission</span><span title="Submission: ${esc(sub)}">${ctx.ui.submissionBadge(row)}</span></span>`);
      parts.push(`<span class="dock-field"><span class="dock-key">Severity</span>${ctx.ui.severityBadge(row.severity)}</span>`);
    }
    return parts.join('<span class="dock-sep" aria-hidden="true"></span>');
  }

  function barHtml(place, found) {
    const ui = ctx.ui;
    if (found.pending) return `<div class="finding-bar is-pending" data-finding-bar><span class="hint">${icon('circle-o-notch fa-spin')} Loading this report's finding…</span></div>`;
    if (found.none) {
      const why = found.missing ? `Finding ${found.missing} is not in this lane's ledger anymore.` : 'This report is not linked to a finding.';
      return `<div class="finding-bar is-unlinked" data-finding-bar data-na-scope="finding-bar"><div class="fbar-who"><span class="fbar-kicker">${icon('chain-broken')} No finding</span><span class="hint">${esc(why)} Submission, severity and class are recorded on a finding.</span></div><div class="fbar-fields">${naToggle(place)}</div></div>`;
    }
    const {program, lane, row} = found.entry;
    const fa = FA(), archived = fa.isArchived(row);
    const title = String(row.title || 'Untitled finding');
    const findingHref = ctx.hrefFor({program: program.id, lane: lane.name, section: 'findings', finding: String(row.id)});
    const sub = ui.submissionLabel(row), sev = row.severity == null || row.severity === '' ? 'not recorded' : String(row.severity);
    const status = String(row.status ?? ''), klass = String(row.class ?? '');
    const off = archived ? ' disabled title="Archived: restore it from More actions first"' : '';
    return `<div class="finding-bar${archived ? ' is-archived' : ''}" data-finding-bar data-na-scope="finding-bar" data-fid="${esc(row.id)}">
      <div class="fbar-who"><span class="fbar-kicker">${icon('bug')} Finding</span><a class="fbar-fid id" href="${esc(findingHref)}" data-tip="Open finding ${esc(row.id)} in the Findings ledger">${esc(row.id)}</a><span class="fbar-title truncate" title="${esc(title)}">${esc(title)}</span>${archived ? '<span class="badge outline">Archived</span>' : ''}</div>
      <div class="fbar-fields">
        ${field('Submission', trigger('submission', `Submission: ${sub}. Change submission`, ui.submissionBadge(row), off))}
        ${field('Severity', trigger('severity', `Severity: ${sev}. Change severity`, ui.severityBadge(row.severity), off))}
        ${field('Class', trigger('class', `Class: ${klass || 'not recorded'}. Change class`, `<span class="badge outline fbar-class">${esc(klass || 'Not recorded')}</span>`, off))}
        ${field('Status', trigger('status', `Status: ${status || 'not recorded'}. Change status`, status ? ui.statusBadge(status) : '<span class="badge outline">Not recorded</span>', off))}
        ${naToggle(place)}
        <button type="button" class="button ghost icon-only sm fbar-more" data-fbar="more" aria-haspopup="menu" aria-expanded="false" aria-label="More actions for finding ${esc(row.id)}" data-tip="More actions">${icon('ellipsis-h')}</button>
      </div>
    </div>`;
  }

  // ---------------------------------------------------------------- actions
  const refocus = kind => () => requestAnimationFrame(() => ctx.app.querySelector(`#report-finding-host [data-fbar="${kind}"]`)?.focus());
  function current() {
    const host = ctx?.app.querySelector('#report-finding-host'); if (!host) return null;
    return findingFor(place(host)).entry || null;
  }
  function onClick(event) {
    const button = event.target.closest('[data-fbar]'); if (!button || button.disabled) return;
    const entry = current(), fa = FA(); if (!entry || !fa) return;
    const kind = button.dataset.fbar;
    if (kind === 'submission') fa.submissionPills(button, [entry], refocus(kind));
    else if (kind === 'severity') fa.severityPills(button, [entry], refocus(kind));
    else if (kind === 'status') fa.statusPills(button, [entry], refocus(kind));
    else if (kind === 'class') fa.classDialog([entry]);
    else if (kind === 'more') fa.actionsMenu(button, entry, {onReport: true, inline: true, restoreFocus: refocus('more'), extra: extraItems(entry)});
  }
  function extraItems(entry) {
    const items = [];
    const la = LA();
    if (la?.openSubmissionDialog) items.push({label: 'Submission details and reference…', icon: 'hashtag', disabled: !FA().canSubmit(), onSelect: () => la.openSubmissionDialog(entry)});
    items.push({label: 'Severity rationale…', icon: 'align-left', disabled: !rationaleWritable(), onSelect: () => rationaleDialog(entry)});
    return items;
  }

  // ------------------------------------------------------- severity rationale
  const rationaleWritable = () => !!ctx.api.capability(ctx.state.data, 'findingMetadata')?.textFields?.includes('severity_rationale');
  function rationaleDialog(entry) {
    const la = LA(); if (!la) return;
    const {program, lane, row} = entry;
    const node = la.dialog(`Severity rationale: ${row.id}`, 'fbar-rationale-note');
    const area = la.el('textarea', {id: 'fbar-rationale', rows: '6', maxlength: '4000', 'aria-describedby': 'fbar-rationale-note'});
    area.value = String(row.severity_rationale || '');
    const box = la.statusBox();
    const save = la.el('button', {type: 'button', className: 'button', text: 'Save rationale'});
    node.append(la.el('p', {className: 'hint', id: 'fbar-rationale-note', text: `Why ${row.id} is ${row.severity || 'this severity'}. Saved to the ledger through BBH, like the Findings table.`}),
      la.el('label', {for: 'fbar-rationale', text: 'Severity rationale'}), area, box,
      la.el('div', {className: 'ledger-dialog-actions'}, save, la.closeButton(node)));
    save.addEventListener('click', async () => {
      const value = area.value;
      if (value === String(row.severity_rationale || '')) { node.close(); return; }
      if (ctx.state.metadataPending) { la.showStatus(box, 'Another update is in progress. Try again when it finishes.', 'warning'); return; }
      save.disabled = true; ctx.state.metadataPending = true; la.showStatus(box, 'Saving through BBH; waiting for confirmation.');
      try {
        const response = await ctx.api.write(ctx.state.data, 'findingMetadata', {programId: program.id, program: program.name, family: program.family, lane: lane.name,
          findingId: String(row.id), field: 'severity_rationale', value, expectedRevision: row.metadata_revision, rootInstance: ctx.state.data?.root_instance});
        if (response?.value !== value) throw new Error('Unverified value');
        row.severity_rationale = response.value; row.metadata_revision = response.revision;
        window.BoardFindingView?.rebase?.(row, response.revisions);
        ctx.state.metadataPending = false;
        node.close(); ctx.ui.toast(`Severity rationale saved for ${row.id}.`, 'success');
      } catch (error) {
        ctx.state.metadataPending = false;
        la.showStatus(box, `${la.failure(error)} Your text is still here.`, 'warning'); save.disabled = false;
      }
      ctx.render();
    });
    node.showModal(); area.focus();
  }

  // ----------------------------------------------------------------- module
  window.registerBoardModule({
    name: 'report-finding',
    afterRender(context) {
      ctx = context;
      const dock = dockHost();
      const host = ctx.app.querySelector('#report-finding-host');
      if (!host || !FA()) {
        if (!dock.hidden || dock.__html) { dock.hidden = true; dock.innerHTML = ''; dock.__html = ''; }
        setDockOpen(dock, false);
        return;
      }
      const where = place(host), found = findingFor(where);
      const html = found.skip ? '' : barHtml(where, found);
      if (host.__html !== html) {
        // app.js keeps this host across renders and puts focus back on the
        // same [data-fbar] control; a repaint after a saved change keeps it.
        const focused = host.contains(document.activeElement) ? document.activeElement.dataset.fbar : null;
        host.innerHTML = html; host.__html = html;
        if (focused) host.querySelector(`[data-fbar="${CSS.escape(focused)}"]`)?.focus({preventScroll: true});
      }
      host.hidden = !html;
      host.onclick = onClick;
      const docked = found.skip ? '' : dockHtml(found);
      if (dock.__html !== docked) { dock.innerHTML = docked; dock.__html = docked; }
      dock.hidden = !docked;
      setDockOpen(dock, !!docked);
    },
  });
})();
