'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const pv = require('../modules/primitives.js');
const fg = require('../finding-groups.js');

const item = (extra = {}) => ({program: 'web_bounty/acme-demo', program_name: 'acme-demo', family: 'web_bounty', lane: 'web', title: 'T',
  surface: 'xss', status: 'active', path: 'a/index.md', tags: ['gadget'], timestamp: '2026-11-01T00:00:00Z',
  capability: {}, promotion: {}, source: null, chain_key: 'none', ...extra});

test('primitives query keys round-trip and validate', () => {
  const s = pv.parseQuery('program=web_bounty%2Facme-demo&surface=xss&class=oracle&chain=ready&q=token+flow&sort=chain&hidden=show');
  assert.deepEqual(s, {program: 'web_bounty/acme-demo', surface: 'xss', class: 'oracle', chain: 'ready', q: 'token flow', sort: 'chain', hidden: true, close: false});
  assert.equal(pv.buildQuery(s), 'program=web_bounty%2Facme-demo&surface=xss&class=oracle&chain=ready&q=token+flow&sort=chain&hidden=show');
  assert.deepEqual(pv.parseQuery('chain=__proto__&sort=evil&hidden=1'), {program: '', surface: '', class: '', chain: '', q: '', sort: 'newest', hidden: false, close: false});
  assert.equal(pv.buildQuery(pv.parseQuery('')), '');
});

test('archived and superseded primitives are hidden by default, like archived findings', () => {
  assert.equal(pv.hiddenReason(item({status: 'archived'})), 'archived');
  assert.equal(pv.hiddenReason(item({status: ' Archive '})), 'archived');
  assert.equal(pv.hiddenReason(item({status: 'superseded'})), 'superseded');
  assert.equal(pv.hiddenReason(item({superseded_by: 'b/index.md'})), 'superseded');
  assert.equal(pv.hiddenReason(item({superseded_by: ''})), '');
  for (const status of ['active', 'defended', 'candidate', 'needs_recheck', null]) assert.equal(pv.hiddenReason(item({status})), '', String(status));
  const items = [item({title: 'live'}), item({title: 'old', status: 'archived'}), item({title: 'replaced', superseded_by: 'x/index.md'})];
  assert.deepEqual(pv.filterItems(items, pv.parseQuery('')).map(i => i.title), ['live']);
  assert.deepEqual(pv.filterItems(items, pv.parseQuery('hidden=show')).map(i => i.title), ['live', 'old', 'replaced']);
});

test('filters by program, surface, class and chain status, and searches every parsed field', () => {
  const items = [
    item({title: 'A', chain_key: 'ready', capability: {grants: 'navigation anywhere', residual_class: 'oracle'}}),
    item({title: 'B', program: 'web_bounty/globex-demo', surface: 'upload', chain_key: 'watch', promotion: {untried: ['svg via cdn']}}),
    item({title: 'C', program: 'binaries/initech-demo', lane: 'apk', surface: 'intent', chain_key: 'deferred', source: {ledger: 'initech-demo/apk', fid: 'B07'}}),
  ];
  const titles = q => pv.filterItems(items, pv.parseQuery(q)).map(i => i.title);
  assert.deepEqual(titles('program=web_bounty%2Fglobex-demo'), ['B']);
  assert.deepEqual(titles('surface=intent'), ['C']);
  assert.deepEqual(titles('class=oracle'), ['A']);
  assert.deepEqual(titles('chain=ready'), ['A']);
  assert.deepEqual(titles('q=SVG+cdn'), ['B']);
  assert.deepEqual(titles('q=b07'), ['C']);
  assert.deepEqual(titles('q=navigation+missing'), []);
  // Facet counts ignore their own filter, so other values stay selectable.
  const counts = pv.facetCounts(items, pv.parseQuery('chain=ready&surface=xss'), 'chain');
  assert.deepEqual([...counts], [['ready', 1]]);
  assert.deepEqual([...pv.facetCounts(items, pv.parseQuery('chain=ready'), 'chain')].sort(), [['deferred', 1], ['ready', 1], ['watch', 1]]);
  assert.equal(pv.facetValue(item({chain_key: 'bogus'}), 'chain'), 'none');
  // "-" selects entries with no recorded surface or class (distinct from "All").
  const blank = [item({title: 'no class'}), item({title: 'classed', capability: {residual_class: 'format'}})];
  assert.deepEqual(pv.filterItems(blank, pv.parseQuery('class=-')).map(i => i.title), ['no class']);
  assert.deepEqual(pv.filterItems(blank, pv.parseQuery('')).map(i => i.title), ['no class', 'classed']);
  assert.equal(pv.NONE, '-');
});

test('sorts newest first by default, ready first on request', () => {
  const items = [item({title: 'old ready', chain_key: 'ready', timestamp: '2026-01-01T00:00:00Z'}),
    item({title: 'new watch', chain_key: 'watch', timestamp: '2026-11-01T00:00:00Z'}),
    item({title: 'undated', chain_key: 'deferred', timestamp: null})];
  assert.deepEqual(pv.sortItems(items, 'newest').map(i => i.title), ['new watch', 'old ready', 'undated']);
  assert.deepEqual(pv.sortItems(items, 'chain').map(i => i.title), ['old ready', 'undated', 'new watch']);
  assert.equal(pv.seconds('2026-11-01T00:00:00Z'), Date.UTC(2026, 10, 1) / 1000);
  assert.equal(pv.seconds('nonsense'), null);
});

test('a ledger source links to the loaded program and lane it names', () => {
  const programs = [{id: 'web_bounty/acme-demo', name: 'acme-demo', family: 'web_bounty', lanes: [{name: 'web'}]},
    {id: 'binaries/acme-demo', name: 'acme-demo', family: 'binaries', lanes: [{name: 'apk'}, {name: 'web'}]}];
  assert.deepEqual(pv.sourceTarget({ledger: 'acme-demo/web', fid: 'D15'}, programs, 'web_bounty'), {program: 'web_bounty/acme-demo', lane: 'web', section: 'findings', finding: 'D15'});
  assert.deepEqual(pv.sourceTarget({ledger: 'acme-demo/apk', fid: 'D2'}, programs, 'web_bounty'), {program: 'binaries/acme-demo', lane: 'apk', section: 'findings', finding: 'D2'});
  assert.equal(pv.sourceTarget({ledger: 'unknown/web', fid: 'D1'}, programs, 'web_bounty'), null);
  assert.equal(pv.sourceTarget(null, programs, 'web_bounty'), null);
});

test('findings labels: dormant is shown as Gadget or Unproven, never "dormant"', () => {
  assert.equal(fg.statusLabel({status: 'dormant', review_tier: 'DORMANT_ACTIVE'}), 'Gadget');
  assert.equal(fg.statusLabel({status: 'Dormant', review_tier: 'dormant_hypothetical'}), 'Unproven');
  assert.equal(fg.statusLabel({status: 'dormant'}), 'Gadget');
  assert.equal(fg.statusLabel({status: '', review_tier: 'DORMANT_HYPOTHETICAL'}), 'Unproven');
  assert.equal(fg.statusLabel({review_tier: 'DORMANT_ACTIVE'}), 'Gadget');
  // Any other recorded status is shown as recorded.
  for (const status of ['confirmed', 'raw', 'pending-review', 'archive', 'merged']) assert.equal(fg.statusLabel({status, review_tier: 'DORMANT_ACTIVE'}), status);
  assert.equal(fg.statusLabel({}), '');
});

test('findings default: only confirmed show; gadgets, unproven, unconfirmed and archived are grouped', () => {
  const cases = [
    [{status: 'confirmed', review_tier: 'CONFIRMED'}, 'confirmed'],
    [{status: 'confirmed', review_tier: 'DORMANT_ACTIVE'}, 'confirmed'], // explicit status wins
    [{status: 'active', review_tier: 'CONFIRMED'}, 'confirmed'],
    [{status: 'raw', review_tier: 'MANUAL_CONFIRMED'}, 'confirmed'],
    [{status: 'dormant', review_tier: 'DORMANT_ACTIVE'}, 'gadget'],
    [{status: 'dormant', review_tier: 'DORMANT_HYPOTHETICAL'}, 'unproven'],
    [{status: 'dormant'}, 'gadget'],
    [{status: 'archive', review_tier: 'DORMANT_HYPOTHETICAL'}, 'archived'],
    [{status: 'archived', review_tier: 'CONFIRMED'}, 'archived'],
    [{status: 'raw', review_tier: 'INCONCLUSIVE'}, 'unconfirmed'],
    [{status: 'pending-review', review_tier: 'DORMANT_HYPOTHETICAL'}, 'unconfirmed'],
    [{status: 'active'}, 'unconfirmed'],
    [{}, 'unconfirmed'],
  ];
  for (const [finding, group] of cases) assert.equal(fg.ledgerGroup(finding), group, JSON.stringify(finding));
  const counts = fg.groupCounts(cases.map(([f]) => f));
  assert.deepEqual(counts, {confirmed: 4, gadget: 2, unproven: 1, unconfirmed: 4, archived: 2});
  assert.equal(fg.toggleText(counts), 'Show gadgets, unproven and unconfirmed');
  assert.equal(fg.toggleText({gadget: 2, unproven: 0, unconfirmed: 0}), 'Show gadgets');
  assert.equal(fg.toggleText({gadget: 1, unproven: 1}), 'Show gadgets and unproven');
  assert.equal(fg.toggleText({confirmed: 3}), '');
  assert.deepEqual(fg.HIDDEN, ['gadget', 'unproven', 'unconfirmed']);
  assert.doesNotMatch(JSON.stringify(fg.BADGES), /dormant/i);
});

test('close-to-bug: query key, filter and sort', () => {

  const close = {title: 'c', tags: ['gadget', 'close-to-bug'], timestamp: '2026-11-01T00:00:00Z', chain_key: 'ready'};
  const plain = {title: 'p', tags: ['gadget'], timestamp: '2026-11-30T00:00:00Z', chain_key: 'ready'};
  assert.equal(pv.isClose(close), true);
  assert.equal(pv.isClose(plain), false);
  assert.equal(pv.isClose({title: 'no tags'}), false);
  const s = pv.parseQuery('close=1&sort=close');
  assert.equal(s.close, true);
  assert.equal(s.sort, 'close');
  assert.equal(pv.buildQuery(s), 'sort=close&close=1');
  assert.equal(pv.parseQuery('close=yes').close, false);
  assert.deepEqual(pv.filterItems([plain, close], s).map(i => i.title), ['c']);
  assert.deepEqual(pv.filterItems([plain, close], s, 'close').map(i => i.title), ['p', 'c']);
  assert.deepEqual(pv.sortItems([plain, close], 'close').map(i => i.title), ['c', 'p']);
  assert.deepEqual(pv.sortItems([plain, close], 'newest').map(i => i.title), ['p', 'c']);
});

test('close-to-bug: tag age, stale flag, and oldest tag first in the close sort', () => {
  const now = Date.parse('2026-12-02T12:00:00Z') / 1000;
  const fresh = {title: 'fresh', tags: ['gadget', 'close-to-bug'], close_since: '2026-12-02T01:00:00Z', timestamp: '2026-12-02T01:00:00Z'};
  const old = {title: 'old', tags: ['gadget', 'close-to-bug'], close_since: '2026-11-10T00:00:00Z', timestamp: '2026-12-01T00:00:00Z'};
  const edge = {title: 'edge', tags: ['gadget', 'close-to-bug'], close_since: '2026-11-18T12:00:00Z', timestamp: '2026-11-18T12:00:00Z'};
  const unknown = {title: 'unknown', tags: ['gadget', 'close-to-bug'], timestamp: '2026-12-02T00:00:00Z'};
  const plain = {title: 'plain', tags: ['gadget'], close_since: '2026-01-01T00:00:00Z', timestamp: '2026-12-02T02:00:00Z'};
  assert.equal(pv.STALE_DAYS, 14);
  assert.deepEqual([fresh, old, edge, unknown, plain].map(i => pv.closeAge(i, now)), [0, 22, 14, null, null]);
  assert.deepEqual([fresh, old, edge, unknown, plain].map(i => pv.isStale(i, now)), [false, true, true, false, false]);
  assert.deepEqual(pv.sortItems([plain, fresh, unknown, old, edge], 'close').map(i => i.title), ['old', 'edge', 'fresh', 'unknown', 'plain']);
});

test('needs and gives: chain keywords, sides, pill text, display titles', () => {
  const g = (title, needs, gives, extra = {}) => item({title, needs, gives, ...extra});
  const rebind = g('D01 primitive: recovery email rebind without OTP', [['xss@www.pinterest.com'], ['victim-session@www.pinterest.com']], ['ato']);
  const cdn = g('Upload hosts JS on a trusted CDN', [['html-injection@web.snapchat.com']], ['xss@web.snapchat.com']);
  const csp = g('CSP missing on settings', [['anonymous']], ['csp-bypass@www.pinterest.com']);
  const plain = item({title: 'No chain recorded'});
  // Keywords: get / can (could, with) / plain word; synonyms; anything else is a text search.
  assert.deepEqual(pv.parseChainQuery('get xss'), {mode: 'get', words: ['xss'], key: 'xss', label: 'XSS'});
  assert.equal(pv.parseChainQuery('XSS could').mode, 'can');
  assert.equal(pv.parseChainQuery('with xss').mode, 'can');
  assert.equal(pv.parseChainQuery('  xss ').mode, 'both');
  assert.deepEqual(pv.parseChainQuery('idor can').words, ['cross-account-read', 'cross-account-write']);
  assert.equal(pv.parseChainQuery('get open redirect').words[0], 'redirect');
  assert.equal(pv.parseChainQuery('svg cdn'), null);
  assert.equal(pv.parseChainQuery(''), null);
  // Sides: what XSS can do includes needs a victim session (XSS provides it); get xss includes its parts.
  const xss = pv.parseChainQuery('xss');
  assert.deepEqual([rebind, cdn, csp, plain].map(i => pv.chainSide(i, xss)), ['can', 'get', 'get', '']);
  assert.deepEqual([rebind, cdn, csp].map(i => pv.chainSide(i, pv.parseChainQuery('xss can'))), ['can', '', '']);
  assert.deepEqual(pv.filterItems([rebind, cdn, csp, plain], pv.parseQuery('q=get+xss')).map(i => i.title), [cdn.title, csp.title]);
  assert.deepEqual(pv.filterItems([rebind, cdn, plain], pv.parseQuery('q=ato')).map(i => i.title), [rebind.title]);
  assert.deepEqual(pv.filterItems([rebind, plain], pv.parseQuery('q=recovery+email')).map(i => i.title), [rebind.title]);  // text still works
  // Pill: first alternative, short hosts, how many more; display title drops "D01 primitive:", prefers a headline.
  assert.deepEqual(pv.pillText(pv.chainOf(rebind)), {needs: 'XSS on www', more: 1, gives: 'ATO'});
  assert.equal(pv.termLabel('token-theft@*.pourvous.nl', true), 'Token theft on *.pourvous.nl');
  assert.equal(pv.displayTitle(rebind), 'recovery email rebind without OTP');
  assert.equal(pv.displayTitle({...rebind, headline: 'Recovery email rebinds without OTP'}), 'Recovery email rebinds without OTP');
  assert.equal(pv.chainOf({...rebind, gives: ['ato', 7]}), null);
  assert.equal(pv.chainOf(plain), null);
});

test('chain map: links on compatible hosts, longest chains, wanted capabilities', () => {
  const g = (title, needs, gives) => item({title, needs, gives});
  const inject = g('inject', [['own-account']], ['html-injection@app.example.test']);
  const sink = g('sink', [['html-injection@app.example.test', 'csp-bypass@app.example.test']], ['xss@app.example.test']);
  const ato = g('ato', [['victim-session@app.example.test']], ['ato']);
  const sandbox = g('sandbox', [['victim-action']], ['xss@sandbox.example-usercontent.test']);
  const idor = g('idor', [['known-id']], ['cross-account-read']);
  const leak = g('leak', [['anonymous']], ['known-id']);
  const map = pv.chainMap([inject, sink, ato, sandbox, idor, leak, item({title: 'unclassified'})]);
  assert.equal(map.classified, 6);
  // Links, keyed by the needed term each meets; the leak -> idor link gives impact, so it sorts first.
  assert.deepEqual(map.links.map(l => [l.term, l.givers.map(i => i.title), l.takers.map(i => i.title)]),
    [['known-id', ['leak'], ['idor']], ['victim-session@app.example.test', ['sink'], ['ato']], ['html-injection@app.example.test', ['inject'], ['sink']]]);
  // Several suppliers and users of one capability are one link, not every combination.
  const more = pv.chainMap([sink, g('sink2', [['own-account']], ['xss@app.example.test']), ato, g('ato2', [['xss@app.example.test']], ['ato'])]);
  assert.deepEqual(more.links.map(l => [l.givers.length, l.takers.length]), [[2, 1], [2, 1]]);
  // CSP bypass is needed and given by nothing here; sandbox XSS does not meet the app's needs; preconditions are never wanted.
  assert.deepEqual(map.wanted.map(w => [w.term, w.unlocks.map(i => i.title)]), [['csp-bypass@app.example.test', ['sink']]]);
  assert.deepEqual(Object.fromEntries(map.counts)['xss'], {gives: 2, needs: 0});
  assert.ok(pv.satisfies('xss@app.example.test', 'victim-session@app.example.test'));
  assert.ok(!pv.satisfies('xss@sandbox.example-usercontent.test', 'xss@app.example.test'));
});

test('a gadget that only rebuilds what you already hold is not "unlocked" by it', () => {
  const g = (title, needs, gives) => item({title, needs, gives});
  const cdn = g('cdn', [['html-injection@web.example.test']], ['xss@web.example.test']);
  const xssSink = g('xss sink', [['own-account']], ['xss@web.example.test']);
  assert.equal(pv.chainSide(cdn, pv.parseChainQuery('xss can')), '');      // needs a piece XSS provides, but only gives XSS back
  assert.deepEqual(pv.chainMap([xssSink, cdn]).links, []);                   // so no xss -> xss link either
});
