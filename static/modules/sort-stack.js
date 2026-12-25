/* Column sorting shared by every sortable list (Recent, Submissions, the Findings
 * table, the dashboard's Programs table, a lane's report list).
 *
 * A sort is a list of steps, most significant first: [{key, dir}, ...].
 *  - Clicking a column adds it after the ones already chosen, in its natural
 *    first direction (severity high first, duplicate risk low first, names A to
 *    Z, dates newest first). Clicking it again flips it. So Severity then Dup
 *    risk is "high findings, least likely to be duplicates first", and each of
 *    the two can be flipped on its own.
 *  - A third click removes the column if it is the last one; an earlier one flips
 *    back instead. So a click never moves or renumbers the other columns.
 *  - A `solo` column (a title, a date) has almost no equal values, so a column
 *    after it would change nothing: it always comes last, and the next column
 *    chosen takes its place.
 *  - Removing the last step returns to the list's own order (an empty list).
 * Each list owns its columns: {key: {label, name, first, asc, desc, solo, inverted}},
 * where asc and desc are the words for each direction ("high first").
 *
 * Pure except for headerHtml/barHtml strings. Loaded before app.js. Works in the
 * browser (window.BoardSort) and in Node (module.exports) for tests. */
(function (root) {
  'use strict';
  const ESC = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ESC[c]);
  const flip = dir => dir === 'desc' ? 'asc' : 'desc';
  const first = column => column.first || 'asc';

  function click(steps, key, columns) {
    const column = columns[key]; if (!column) return steps;
    const at = steps.findIndex(s => s.key === key);
    if (at < 0) return [...steps.filter(s => columns[s.key] && !columns[s.key].solo), {key, dir: first(column)}];
    if (steps[at].dir === first(column) || at < steps.length - 1) return steps.map((s, i) => i === at ? {key, dir: flip(s.dir)} : s);
    return steps.slice(0, -1);
  }
  // Stored form: {key, dir} as before, plus `then` when columns are combined.
  function save(steps) {
    const [head, ...then] = steps;
    return head ? {...head, ...(then.length ? {then} : {})} : {key: '', dir: 'asc'};
  }
  // Anything unknown, repeated or wrongly combined falls back to the list's own order.
  function load(value, columns) {
    if (!value || typeof value !== 'object' || !value.key) return [];
    const steps = [value, ...(Array.isArray(value.then) ? value.then : [])].map(s => ({key: s?.key, dir: s?.dir}));
    const ok = steps.every(s => typeof s.key === 'string' && Object.hasOwn(columns, s.key) && ['asc', 'desc'].includes(s.dir))
      && new Set(steps.map(s => s.key)).size === steps.length && steps.slice(0, -1).every(s => !columns[s.key].solo);
    return ok ? steps : [];
  }
  // `inverted`: the stored asc shows high values first (severity), so it reads as descending.
  const descending = (step, column) => (step.dir === 'desc') !== !!column.inverted;
  const words = (step, columns) => { const c = columns[step.key]; return `${c.name || c.label.toLowerCase()} (${c[step.dir]})`; };
  // "severity (high first), then dup risk (low first)"
  const describe = (steps, columns) => steps.map(s => words(s, columns)).join(', then ');

  function buttonHtml(key, steps, columns, attr) {
    const column = columns[key], at = steps.findIndex(s => s.key === key), step = steps[at];
    const start = first(column), joins = steps.some(s => columns[s.key] && !columns[s.key].solo);
    const next = !step ? `${joins ? 'Then sort' : 'Sort'} by ${words({key, dir: start}, columns)}`
      : step.dir === start || at < steps.length - 1 ? `Sorted ${column[step.dir]}. Click for ${column[flip(step.dir)]}` : `Sorted ${column[step.dir]}. Click to stop sorting by this`;
    const icon = !step ? 'sort' : descending(step, column) ? 'sort-desc' : 'sort-asc';
    const rank = step && steps.length > 1 ? `<span class="sort-rank" aria-hidden="true">${at + 1}</span>` : '';
    const state = step ? `<span class="sr-only">, sorted ${esc(column[step.dir])}${steps.length > 1 ? `, ${at + 1} of ${steps.length}` : ''}</span>` : '';
    return `<button type="button" class="sort-button${step ? ' is-sorted' : ''}" ${attr}="${esc(key)}" title="${esc(next)}">${esc(column.label)}<i class="fa fa-${icon}" aria-hidden="true"></i>${rank}${state}</button>`;
  }
  // aria-sort goes on the leading column only: that is what it means to a screen reader.
  function headerHtml(key, steps, columns, attr, extra = '') {
    const lead = steps[0]?.key === key ? ` aria-sort="${descending(steps[0], columns[key]) ? 'descending' : 'ascending'}"` : '';
    return `<th${lead}${extra ? ` ${extra}` : ''}>${buttonHtml(key, steps, columns, attr)}</th>`;
  }
  // The same buttons for a list that has no table header.
  const barHtml = (keys, steps, columns, attr) => `<div class="sort-bar" role="group" aria-label="Sort by"><span class="sort-bar-label" aria-hidden="true">Sort by</span>${keys.map(key => buttonHtml(key, steps, columns, attr)).join('')}</div>`;

  // Sorts rows by `values[key](row)`: null and undefined last in both directions, then `tie`, then the
  // order they came in. `ranks[key](row, dir)` replaces the plain reversal for a column that needs it.
  function sortRows(rows, steps, values, {tie = () => 0, ranks = {}} = {}) {
    if (!steps.length) return rows;
    const get = steps.map(({key, dir}) => ranks[key] ? row => ranks[key](row, dir) : values[key]);
    const sign = steps.map(({key, dir}) => dir === 'desc' && !ranks[key] ? -1 : 1);
    return rows.map((row, index) => ({row, index, at: get.map(g => g(row) ?? null)})).sort((a, b) => {
      for (let i = 0; i < steps.length; i++) {
        const x = a.at[i], y = b.at[i];
        if (x === y) continue;
        if (x === null || y === null) return x === null ? 1 : -1;
        const order = typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : x < y ? -1 : x > y ? 1 : 0;
        if (order) return order * sign[i];
      }
      return tie(a.row, b.row) || a.index - b.index;
    }).map(x => x.row);
  }

  const api = {click, save, load, describe, buttonHtml, headerHtml, barHtml, sortRows};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root && root.document) root.BoardSort = api;
})(typeof window !== 'undefined' ? window : null);
