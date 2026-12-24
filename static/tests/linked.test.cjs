'use strict';
// Pure helpers of the Linked panel (static/modules/linked.js).
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {naming, peers, titleWords} = require('../modules/linked.js');

test('an entry names a finding only by its whole ID, in any case, in title, path, URL or tags', () => {
  const items = [
    {title: 'Open redirect used by D1'}, {title: 'nothing', path: 'gadgets/d1-redirect.md'}, {title: 'tagged', tags: ['D1']},
    {title: 'D10 and D11 only'}, {title: 'AD1 is another word'}, {title: 'x', url: 'https://x.test/D1/a'}, null, 'text',
  ];
  assert.deepEqual(naming(items, 'D1').map(i => i.title), ['Open redirect used by D1', 'nothing', 'tagged', 'x']);
  assert.deepEqual(naming(items, 'D10').length, 1);
  assert.deepEqual(naming([{title: 'chain for AC-102'}], 'ac-102').length, 1);
  assert.deepEqual(naming([], 'D1'), []);
  assert.equal(naming(undefined, 'D1'), null, 'not loaded is not "none"');
});

test('peers: same class only, never itself or archived; same recorded class, then shared words, then severity', () => {
  const rank = s => ['critical', 'high', 'low'].indexOf(s), classOf = row => row.class ? row.class.includes('xss') ? 'xss' : row.class : '';
  const own = {row: {id: 'A', class: 'stored-xss', title: 'Stored script in profile display name', severity: 'high'}};
  const others = [
    {row: {id: 'B', class: 'dom-xss', title: 'Profile display name again', severity: 'critical'}},
    {row: {id: 'C', class: 'stored-xss', title: 'Unrelated board comment', severity: 'low'}},
    {row: {id: 'D', class: 'stored-xss', title: 'Unrelated card label', severity: 'critical'}},
    {row: {id: 'E', class: 'stored-xss', title: 'Profile display name copy', severity: 'low'}},
    {row: {id: 'F', class: 'stored-xss', title: 'Profile display name old', status: 'archived'}},
    {row: {id: 'G', class: 'ssrf', title: 'Profile display name'}},
  ];
  assert.deepEqual(peers(own, [own, ...others], classOf, rank).map(p => p.row.id), ['E', 'D', 'C', 'B']);
  assert.equal(peers({row: {id: 'Z'}}, others, classOf, rank), null, 'no class recorded');
  assert.ok(!titleWords({title: 'with the from XSS'}).size);
});
