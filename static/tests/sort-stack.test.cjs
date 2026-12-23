'use strict';
// Pure-function tests for the shared column sorts (static/modules/sort-stack.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const sort = require('../modules/sort-stack.js');

const COLUMNS = {
  severity: {label: 'Severity', asc: 'high first', desc: 'low first', inverted: true},
  dup: {label: 'Dup risk', name: 'duplicate risk', asc: 'low first', desc: 'high first'},
  date: {label: 'Modified', first: 'desc', asc: 'oldest first', desc: 'newest first', solo: true},
};
const click = (steps, ...keys) => keys.reduce((s, k) => sort.click(s, k, COLUMNS), steps);
const short = steps => steps.map(s => `${s.key}:${s.dir}`).join(' ');

test('columns combine in click order; each flips on its own, then leaves', () => {
  assert.equal(short(click([], 'severity', 'dup')), 'severity:asc dup:asc');
  assert.equal(short(click([], 'severity', 'dup', 'dup')), 'severity:asc dup:desc');
  assert.equal(short(click([], 'severity', 'dup', 'severity')), 'severity:desc dup:asc', 'flipping keeps the place');
  assert.equal(short(click([], 'severity', 'dup', 'severity', 'severity')), 'dup:asc');
  assert.equal(short(click([], 'severity', 'severity', 'severity')), '');
  assert.equal(short(click([], 'nope')), '');
});

test('a solo column sorts alone and is replaced by the next column', () => {
  assert.equal(short(click([], 'severity', 'dup', 'date')), 'date:desc', 'dates start newest first');
  assert.equal(short(click([], 'date', 'date')), 'date:asc');
  assert.equal(short(click([], 'date', 'severity')), 'severity:asc');
});

test('stored sorts: the old single form still loads, anything invalid is the list order', () => {
  assert.equal(short(sort.load({key: 'severity', dir: 'desc'}, COLUMNS)), 'severity:desc');
  const two = click([], 'severity', 'dup');
  assert.deepEqual(sort.save(two), {key: 'severity', dir: 'asc', then: [{key: 'dup', dir: 'asc'}]});
  assert.deepEqual(sort.load(sort.save(two), COLUMNS), two);
  assert.deepEqual(sort.save([]), {key: '', dir: 'asc'});
  for (const bad of [null, 'x', {}, {key: '', dir: 'asc'}, {key: 'gone', dir: 'asc'}, {key: 'severity', dir: 'up'}, {key: 'toString', dir: 'asc'},
    {key: 'severity', dir: 'asc', then: [{key: 'severity', dir: 'desc'}]}, {key: 'severity', dir: 'asc', then: [{key: 'date', dir: 'asc'}]}, {key: 'severity', dir: 'asc', then: [null]}])
    assert.deepEqual(sort.load(bad, COLUMNS), [], JSON.stringify(bad));
});

test('rows: missing values last in both directions, ties by the list rule, then the given order', () => {
  const rows = [{id: 'a', n: 2}, {id: 'b', n: null}, {id: 'c', n: 1}, {id: 'd', n: 2, t: -1}, {id: 'e'}];
  const by = (dir, options) => sort.sortRows(rows, [{key: 'n', dir}], {n: r => r.n}, options).map(r => r.id).join('');
  assert.equal(by('asc'), 'cadbe');
  assert.equal(by('desc'), 'adcbe');
  assert.equal(by('desc', {tie: (a, b) => (a.t || 0) - (b.t || 0)}), 'dacbe');
  assert.equal(by('desc', {ranks: {n: (r, dir) => dir === 'desc' ? r.id === 'e' ? 0 : 1 : 2}}), 'eabcd', 'a column can rank itself');
  assert.equal(sort.sortRows(rows, [], {}), rows);
  assert.equal(rows.map(r => r.id).join(''), 'abcde', 'the input is not reordered');
});

test('headers: rank numbers only when combined, aria-sort on the leading column, words escaped', () => {
  const two = click([], 'severity', 'dup');
  const lead = sort.headerHtml('severity', two, COLUMNS, 'data-x'), second = sort.headerHtml('dup', two, COLUMNS, 'data-x', 'class="dup"');
  assert.match(lead, /^<th aria-sort="descending">.*fa-sort-desc.*sort-rank[^>]*>1</, 'high first reads as descending');
  assert.match(second, /^<th class="dup">.*fa-sort-asc.*sort-rank[^>]*>2</);
  assert.match(second, /, sorted low first, 2 of 2</);
  assert.doesNotMatch(sort.headerHtml('severity', click([], 'severity'), COLUMNS, 'data-x'), /sort-rank/);
  assert.match(sort.buttonHtml('dup', click([], 'severity'), COLUMNS, 'data-x'), /title="Then sort by duplicate risk \(low first\)"/);
  assert.match(sort.buttonHtml('dup', click([], 'date'), COLUMNS, 'data-x'), /title="Sort by duplicate risk/, 'it would replace the date');
  assert.match(sort.buttonHtml('x', [], {x: {label: '<b>', asc: '"', desc: 'z'}}, 'data-x'), /title="Sort by &lt;b&gt; \(&quot;\)">&lt;b&gt;</);
  assert.equal(sort.describe(two, COLUMNS), 'severity (high first), then duplicate risk (low first)');
});
