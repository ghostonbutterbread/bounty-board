'use strict';
// Pure-function tests for the browser facet mapping (static/modules/filter-bar.js).
// Runs the same cases file as tests/test_finding_facets.py (finding_facets.py), so
// the Recent view (server) and the Submissions view (browser) bucket findings alike.
const test = require('node:test');
const assert = require('node:assert/strict');
const taxonomy = require('../modules/taxonomy.js');
const rail = require('../modules/filter-bar.js');
const shared = require('./facet-cases.json'), cases = shared.cases;
taxonomy.configure(require('../taxonomy-rules.json'));
rail.useTaxonomy(taxonomy);

test('shared facet cases match finding_facets.py', () => {
  assert.ok(cases.length >= 30);
  for (const c of cases) {
    const f = c.finding;
    assert.deepEqual([rail.keys.submission(f), rail.keys.severity(f), rail.keys.classKey(f)], [c.submission, c.severity, c.class], c.name);
  }
});
test('shared duplicate risk cases match finding_facets.py', () => {
  const options = new Set(rail.DUPLICATE_RISKS.map(([k]) => k));
  assert.deepEqual([...options].sort(), Object.keys(rail.DUPLICATE_RISK_RANK).sort());
  for (const c of shared.duplicate_risk) { assert.equal(rail.keys.duplicateRisk(c.finding), c.key, c.name); assert.ok(options.has(c.key), c.name); }
});
test('shared Focus order matches finding_facets.py', () => {
  for (const a of shared.focus_order) for (const b of shared.focus_order)
    assert.equal(Math.sign(rail.compareFocus(a.finding, b.finding, f => (f === a.finding ? a : b).hard_path === true)), Math.sign(a.rank - b.rank), `${a.name} / ${b.name}`);
  assert.equal(rail.isOpen({}), true);
  for (const f of [{submission: {state: 'submitted'}}, {submission: {state: 'dropped'}}, {submission: {state: 'submitted', result: 'valid'}}, {submission_status: 'submitted'}, {status: 'archived'}])
    assert.equal(rail.isOpen(f), false, JSON.stringify(f));
});
test('every expected key is an option', () => {
  const subs = new Set(rail.SUBMISSIONS.map(([k]) => k)), sevs = new Set(rail.SEVERITIES.map(([k]) => k)), classes = new Set(rail.classOptions().map(([k]) => k));
  for (const c of cases) { assert.ok(subs.has(c.submission), c.name); assert.ok(sevs.has(c.severity), c.name); assert.ok(classes.has(c.class), c.name); }
});
test('class info splits the category and subclass labels', () => {
  assert.deepEqual(rail.keys.classInfo({class_name: 'Cross-Site Scripting (stored)'}),
    {raw: 'Cross-Site Scripting (stored)', category: 'xss', subclass: 'stored', label: 'Cross-Site Scripting', subclass_label: 'Stored'});
  assert.equal(rail.keys.classInfo(null), null);
  assert.equal(rail.keys.classInfo({class: ''}).label, 'Unclassified');
});
test('class order: labels A to Z, Unclassified, then No linked finding', () => {
  const options = rail.classOptions().slice().sort(rail.compareClass);
  assert.deepEqual(options.slice(-2).map(([k]) => k), ['unclassified', 'none']);
  const labels = options.slice(0, -2).map(([, l]) => l.toLowerCase());
  assert.deepEqual(labels, [...labels].sort());
});
test('labels match finding_facets.py', () => {
  // Python: SUBMISSIONS, SEVERITIES, DUPLICATE_RISKS and PLATFORMS in finding_facets.py (same order and text).
  const py = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../finding_facets.py'), 'utf8');
  for (const [key, label] of [...rail.SUBMISSIONS, ...rail.SEVERITIES, ...rail.DUPLICATE_RISKS]) assert.ok(py.includes(key === 'none' ? `(NONE, '${label}')` : `('${key}', '${label}')`), `${key} ${label}`);
  const platforms = /^PLATFORMS = \(([\s\S]*?\)\))\n/m.exec(py)[1].replace('PLATFORM_NOT_RECORDED', "'not_recorded'");
  assert.deepEqual([...platforms.matchAll(/\('(\w+)', '([^']+)'\)/g)].map(m => [m[1], m[2]]), rail.PLATFORMS);
  const hard = /^HARD_PATHS = \((.*)\)\n/m.exec(py)[1];
  assert.deepEqual([...hard.matchAll(/\('(\w+)', '([^']+)'\)/g)].map(m => [m[1], m[2]]), rail.HARD_PATHS);
});
// Review round 1, R1: a cold-start row is a copy of the server's item.finding,
// where class is an object; it must bucket into the class the server used.
test('R1: a row built from item.finding keeps the server class key', () => {
  const serverFinding = {fid: 'F001', severity: 'HIGH', submission: {state: 'not_submitted'},
    class: {raw: 'xss', category: 'xss', subclass: 'other', label: 'Cross-Site Scripting', subclass_label: 'Other'}, severity_key: 'high'};
  const row = {...serverFinding, id: 'F001'}; // recent-reports.js entryFor() fallback
  assert.equal(rail.keys.classKey(row), 'xss');
  assert.equal(rail.keys.severity(row), 'high');
  assert.equal(rail.keys.submission(row), 'not_submitted');
});
