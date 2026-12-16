// feat/board-recon-map: pure helpers of the visual Recon layer, and its hash state in recon-intel.js.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const m = require('../modules/recon-map.js');
const ri = require('../modules/recon-intel.js');

test('squarify fills the box without overlap, areas proportional, input order kept', () => {
  const values = [50, 20, 10, 10, 5, 3, 2];
  const rects = m.squarify(values, 0, 0, 400, 200);
  assert.equal(rects.length, values.length);
  const total = values.reduce((a, b) => a + b, 0);
  rects.forEach((r, i) => {
    assert.ok(r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.w <= 400 + 1e-6 && r.y + r.h <= 200 + 1e-6, `rect ${i} inside`);
    assert.ok(Math.abs(r.w * r.h - 80000 * values[i] / total) < 1e-6, `rect ${i} area`);
  });
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const a = rects[i], b = rects[j];
    const overlap = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    assert.ok(overlap < 1e-6, `rects ${i} and ${j} overlap`);
  }
  assert.deepEqual(m.squarify([], 0, 0, 10, 10), []);
  assert.deepEqual(m.squarify([0, 0], 0, 0, 10, 10).map(r => r.w), [0, 0]);
});

test('weights grow with the log; the long tail folds into one tile', () => {
  assert.equal(m.weight(0), 0);
  assert.equal(m.weight(null), 0);
  assert.ok(m.weight(3_000_000) / m.weight(2_600) > 2 && m.weight(3_000_000) / m.weight(2_600) < 6);
  const items = Array.from({length: 80}, (_, i) => ({weight: 80 - i}));
  const folded = m.foldTiles(items, 60);
  assert.equal(folded.tiles.length, 59);
  assert.equal(folded.rest.count, 21);
  assert.equal(m.foldTiles(items, 60, true).rest, null);
  assert.equal(m.foldTiles(items.slice(0, 10), 60).rest, null);
});

test('depth classes for programs and hosts', () => {
  assert.equal(m.programDepth({test_runs: {value: 0}, coverage_questions: 0}), 0);
  assert.equal(m.programDepth({test_runs: {value: 3}, coverage_questions: 0}), 1);
  assert.equal(m.programDepth({test_runs: {value: 25}}), 2);
  assert.equal(m.programDepth({test_runs: {value: 1}, coverage_reviewed: 1}), 2);
  assert.equal(m.programDepth({test_runs: {value: 250}}), 3);
  assert.equal(m.programDepth({test_runs: {value: 0}, coverage_questions: 30, coverage_reviewed: 30}), 3);
  assert.equal(m.hostDepth({}), 0);
  assert.equal(m.hostDepth({coverage_questions: 2}), 1);
  assert.equal(m.hostDepth({observations: 1}), 1);
  assert.equal(m.hostDepth({test_runs: 1, coverage_questions: 2}), 2);
  assert.equal(m.hostDepth({test_runs: 0, coverage_reviewed: 1}), 3);
});

test('high-signal host and parameter names', () => {
  assert.deepEqual(m.hostSignals('api.example.test'), ['api']);
  assert.deepEqual(m.hostSignals('admin-local.example.test'), ['admin']);
  assert.deepEqual(m.hostSignals('auth.stag.example.test'), ['auth', 'nonprod']);
  assert.deepEqual(m.hostSignals('dev-08c5.api.example.test'), ['api', 'nonprod']);
  assert.deepEqual(m.hostSignals('www.example.test'), []);
  assert.deepEqual(m.hostSignals('rapid.example.test'), [], 'api inside a word is not a label');
  const cases = {redirect_uri: 'redirect', returnTo: 'redirect', next: 'redirect', url: 'fetch', webhook_url: 'fetch', file: 'file', template: 'file',
    user_id: 'object', org_id: 'object', id: 'object', state: 'token', client_id: 'token', q: 'injection', search: 'injection', debug: 'debug',
    'ids[]': 'object', utm_source: undefined, __cf_chl_tk: undefined};
  for (const [key, want] of Object.entries(cases)) assert.equal(m.paramSignal(key)?.key, want, key);
  assert.deepEqual(m.paramSignal('redirect_uri').lanes, ['open-redirect']);
  assert.equal(m.lensGroup('dom-xss/markdown'), 'XSS');
  assert.equal(m.lensGroup('rpc-endpoint-inventory'), 'Endpoints and surface');
  assert.equal(m.lensGroup('weird'), 'Other');
});

test('chips keep programs and hosts', () => {
  const now = 2_000_000_000;
  const row = {js_files: {value: 3}, test_runs: {value: 0}, coverage_questions: 0, findings: 1, last_activity: now - 3600};
  assert.ok(m.keepProgram(row, ['js', 'unworked', 'findings', 'active'], now));
  assert.ok(!m.keepProgram({...row, js_files: {value: 0}}, ['js'], now));
  assert.ok(!m.keepProgram({...row, test_runs: {value: 300}}, ['unworked'], now));
  assert.ok(!m.keepProgram({...row, last_activity: now - 30 * 86400}, ['active'], now));
  const host = {host: 'api.example.test', test_runs: 0, under_tested: true, js_files: 0, js_page_files: 2, findings: 0};
  assert.ok(m.keepHost(host, ['signal', 'untested', 'under', 'js']));
  assert.ok(!m.keepHost(host, ['findings']));
  assert.ok(!m.keepHost({...host, host: 'www.example.test'}, ['signal']));
  assert.ok(!m.keepHost({...host, test_runs: 3}, ['untested']));
});

test('stale params.txt and static paths', () => {
  const day = 86400;
  assert.deepEqual(m.staleParams({'params.txt': {value: 6, modified: 100}, 'urls.txt': {value: 9, modified: 100 + 5 * day}}, {value: 192}),
    {days: 5, lines: 6, indexed: 192});
  assert.equal(m.staleParams({'params.txt': {value: 6, modified: 100}, 'urls.txt': {value: 9, modified: 200}}, {value: 1}), null);
  assert.equal(m.staleParams({'urls.txt': {value: 9, modified: 200}}, null), null);
  for (const p of ['/a.js', '/b.MJS', '/c.css?v=1', '/d.png', '/f.woff2']) assert.ok(m.isStaticPath(p), p);
  for (const p of ['/', '/callback.html', '/api/v1/user', '/rotator.json']) assert.ok(!m.isStaticPath(p), p);
});

test('recon hash keeps map state and refuses junk', () => {
  const s = ri.parseQuery('p=web_bounty%2Fnord&lane=web&hk=routes&hf=signal,untested,bogus&host=auth.example.test&mk=js&mf=js,zzz');
  assert.equal(s.hk, 'routes');
  assert.equal(s.hf, 'signal,untested');
  assert.equal(s.host, 'auth.example.test');
  const back = ri.parseQuery(ri.buildQuery(s));
  assert.deepEqual([back.p, back.hk, back.hf, back.host], [s.p, 'routes', 'signal,untested', 'auth.example.test']);
  assert.equal(ri.parseQuery('host=a.example.test').host, '', 'a host needs a program');
  assert.equal(ri.parseQuery('p=web_bounty%2Fx&host=a%20b').host, '', 'no whitespace');
  assert.equal(ri.parseQuery('p=web_bounty%2Fx&hk=nope').hk, 'urls');
  const o = ri.parseQuery('mk=hosts&mf=findings,active,tiles');
  assert.deepEqual([o.mk, o.mf], ['hosts', 'findings,active,tiles']);
  assert.match(ri.buildQuery(o), /mk=hosts/);
  assert.doesNotMatch(ri.buildQuery(ri.parseQuery('')), /mk=|mf=|hk=|hf=|host=/);
});
