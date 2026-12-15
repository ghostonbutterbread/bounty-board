'use strict';
// Pure helpers of the Hunt view (static/modules/hunt.js).
const {test} = require('node:test');
const assert = require('node:assert/strict');
const hunt = require('../modules/hunt.js');

test('query round trip: set, program, class, URL, tab, full screen', () => {
  const q = hunt.parseQuery('set=web_bounty/a,web_bounty/b,web_bounty/a&p=web_bounty/a&c=xss&t=https%3A%2F%2Fx.test%2F&tab=coverage&full=1');
  assert.deepEqual(q, {set: ['web_bounty/a', 'web_bounty/b'], p: 'web_bounty/a', c: 'xss', t: 'https://x.test/', full: true, tab: 'coverage'});
  assert.deepEqual(hunt.parseQuery(hunt.buildQuery(q)), q);
  // A class needs a program, a URL needs a class; bad values fall back.
  assert.equal(hunt.buildQuery({c: 'xss', t: 'u', full: true}), '');
  assert.deepEqual(hunt.parseQuery('c=XSS;&tab=nope'), {set: null, p: '', c: '', t: '', full: false, tab: 'urls'});
});

test('saved set: list of distinct strings, anything else is empty', () => {
  assert.deepEqual(hunt.readSet('["web_bounty/a","web_bounty/a",3,"web_bounty/b"]'), ['web_bounty/a', 'web_bounty/b']);
  for (const raw of [null, '', '{}', 'not json']) assert.deepEqual(hunt.readSet(raw), []);
});

test('columns: classes with records, most worked first, a finding or close call lifts one, unclassified last', () => {
  const programs = [
    {classes: {xss: {attempts: 100, runs: 4, verdict: 'blocked'}, unclassified: {attempts: 900, runs: 9, verdict: 'touched'}, csrf: {attempts: 1, runs: 1, verdict: 'close'}}},
    {classes: {ssrf: {attempts: 50, runs: 2, verdict: 'touched'}}},
    {missing: true},
  ];
  assert.deepEqual(hunt.columns(programs), ['csrf', 'xss', 'ssrf', 'unclassified']);
});

test('agents and depth are matched to the program folder', () => {
  const agents = [{cwd_relative: 'web_bounty/acme/web'}, {cwd_relative: 'web_bounty/acme'}, {cwd_relative: 'web_bounty/acme-two/web'}, {cwd_relative: null}];
  assert.equal(hunt.agentsFor(agents, 'web_bounty/acme').length, 2);
  const recon = {programs: [{id: 'web_bounty/acme', lane: 'web', urls: {value: 1200, approximate: true}, js_files: 7, tested_urls: {value: 30}, states: {}},
    {id: 'web_bounty/acme', lane: 'api', urls: 5, js_files: null, states: {aggregates: {pending: true}}}]};
  const depth = hunt.depthFor(recon, 'web_bounty/acme');
  assert.equal(depth.urls, 1205); assert.equal(depth.js_files, 7); assert.equal(depth.tested_urls, 30); assert.equal(depth.routes, null); assert.equal(depth.pending, true);
  assert.equal(hunt.depthFor(recon, 'web_bounty/other'), null);
  assert.equal(hunt.compact(31661), '32k'); assert.equal(hunt.compact(1500), '1.5k'); assert.equal(hunt.compact(null), '–');
});

test('closest to a bug: gems first, then round-robin per program, duplicates dropped', () => {
  const c = (id, state, title = id) => ({kind: 'control', id, state, title});
  const g = (id, title = id) => ({kind: 'gadget', id, title});
  const programs = [
    {program: 'web_bounty/a', top: [c('a1', 'candidate'), c('a2', 'candidate'), c('a3', 'candidate'), g('ag1', 'Same'), g('ag2', 'same '), g('ag3')]},
    {program: 'web_bounty/b', top: [c('b0', 'gem'), c('b1', 'candidate'), g('bg1')]},
  ];
  assert.deepEqual(hunt.closestPick(programs).map(i => i.id), ['b0', 'a1', 'b1', 'a2', 'bg1', 'ag1', 'ag3']);
});

test('age and run outcome', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  assert.equal(hunt.age('2026-12-10T11:30:00Z', now), '30 min ago');
  assert.equal(hunt.age('2026-12-08T12:00:00Z', now), '2 d ago');
  assert.equal(hunt.age('2026-01-01T00:00:00Z', now), '2026-01-01');
  assert.equal(hunt.age('TSPLACEHOLDER', now), '');
  assert.equal(hunt.runOutcome({goal: {goal_outcome: 'paused_bounded', decision: 'bounded-stop'}, recent_outcomes: ['x']}), 'paused_bounded · bounded-stop');
  assert.equal(hunt.runOutcome({goal: null, recent_outcomes: ['no reflection']}), 'no reflection');
});

test('hunting set from agents: live first (working, then idle), then recent within the window, then pins', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const ago = h => new Date(now - h * 3600000).toISOString();
  const activity = [
    {program: 'web_bounty/a', last: ago(0.01)}, {program: 'web_bounty/b', last: ago(1)}, {program: 'web_bounty/c', last: ago(30)},
    {program: 'web_bounty/d', last: ago(60)}, {program: 'web_bounty/e', last: ago(300)}];
  const agents = [{cwd_relative: 'web_bounty/b/web', status: 'idle'}, {cwd_relative: 'web_bounty/c/web/notes', status: 'working'},
    {cwd_relative: 'web_bounty', status: 'working'}, {cwd_relative: 'binaries/x/apk', status: 'working'}];
  const order = rows => rows.map(r => `${r.program.slice(11)}:${r.why}${r.pinned ? '+pin' : ''}`);
  // Live: c (working) before b (idle); a has activity but no Herdr agent, so it is recent; d at 60 h is in, e at 300 h is not.
  assert.deepEqual(order(hunt.huntRows({pinned: ['web_bounty/z', 'web_bounty/c'], activity, agents, recent: '3', now})),
    ['c:active+pin', 'b:active', 'a:recent', 'd:recent', 'z:pinned+pin']);
  assert.equal(hunt.huntRows({activity, agents, recent: '3', now})[0].live.working, 1);
  assert.deepEqual(order(hunt.huntRows({pinned: ['web_bounty/z'], activity, agents, recent: '14', now})).slice(-2), ['e:recent', 'z:pinned+pin']);
  assert.deepEqual(order(hunt.huntRows({pinned: ['web_bounty/z'], activity, agents, recent: 'active', now})), ['c:active', 'b:active', 'z:pinned+pin']);
  assert.deepEqual(order(hunt.huntRows({pinned: ['web_bounty/z', 'web_bounty/c'], activity, agents, recent: 'off', now})), ['z:pinned+pin', 'c:pinned+pin']);
  // No Herdr list: a transcript write in the last 10 minutes counts as active.
  assert.deepEqual(order(hunt.huntRows({activity, agents: null, recent: 'active', now})), ['a:active']);
  assert.equal(hunt.huntRows({activity: Array.from({length: 40}, (_, i) => ({program: `web_bounty/p${i}`, last: ago(i)})), recent: '14', now}).length, 24);
  assert.equal(hunt.programOf('web_bounty/acme/web'), 'web_bounty/acme');
  assert.equal(hunt.programOf('web_bounty'), '');
  assert.equal(hunt.programOf(null), '');
});
