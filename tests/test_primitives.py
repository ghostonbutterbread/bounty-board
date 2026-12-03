"""GET /api/primitives (primitives.py) against a disposable synthetic root (tests/primitives_fixture.py)."""
import hashlib
import json
import os
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import app
import primitives
from tests.primitives_fixture import GADGET_TOTAL, make_root


def tree_digest(root):
    """Names, sizes, mtimes and content hashes of every file (links not followed)."""
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames + [d for d in dirnames if os.path.islink(os.path.join(dirpath, d))]):
            path = os.path.join(dirpath, name)
            st = os.lstat(path)
            if os.path.islink(path):
                digest = os.readlink(path)
            elif os.path.isfile(path):
                digest = hashlib.sha256(Path(path).read_bytes()).hexdigest()
            else:
                digest = ''
            out.append((os.path.relpath(path, root), st.st_size, st.st_mtime_ns, digest))
    return out


class ParseTests(unittest.TestCase):
    def test_capability_promotion_and_source_lines(self):
        text = ('# T\n\nCapability:\n- grants: reads of order ids\n- requires: a guessable id\n- crosses: anon->read\n'
                '- crosses_detail: ids are sequential\n- chain_status: ready.\n- chain_watch: an export endpoint\n'
                '- residual_class: oracle\n- disclosed_by: 404 vs 403\n- composes_with: idor\n'
                '- grants: a second grants line is ignored\n'
                '- tried: sequential ids (blocked by 403)\n- tried: uuid swap\n- untried: graphql alias\n- blocked: needs a paid plan\n'
                '- unknown_key: not projected\n\nSource: ledger acme-demo/web D15\n')
        parsed = primitives.parse_body(text)
        self.assertEqual(parsed['capability'], {
            'grants': 'reads of order ids', 'requires': 'a guessable id', 'crosses': 'anon->read',
            'crosses_detail': 'ids are sequential', 'chain_status': 'ready.', 'chain_watch': 'an export endpoint',
            'residual_class': 'oracle', 'disclosed_by': '404 vs 403', 'composes_with': 'idor'})
        self.assertEqual(parsed['promotion'], {'tried': ['sequential ids (blocked by 403)', 'uuid swap'],
                                               'untried': ['graphql alias'], 'blocked': ['needs a paid plan']})
        self.assertEqual(parsed['source'], {'ledger': 'acme-demo/web', 'fid': 'D15'})
        self.assertEqual(primitives.chain_key(parsed['capability']['chain_status']), 'ready')

    def test_absent_promotion_and_source_add_nothing(self):
        parsed = primitives.parse_body('# T\n\nCapability:\n- grants: x\n- requires: y\n- chain_status: watch\n')
        self.assertEqual(parsed['promotion'], {})
        self.assertIsNone(parsed['source'])
        self.assertEqual(primitives.parse_body('only prose\n'), {'capability': {}, 'promotion': {}, 'source': None})

    def test_close_since_prefers_the_latest_add_and_falls_back_to_the_write(self):
        close = ['gadget', 'close-to-bug']
        self.assertIsNone(primitives.close_since({'tags': ['gadget'], 'timestamp': '2026-11-01T00:00:00Z'}))
        self.assertEqual(primitives.close_since({'tags': close, 'timestamp': '2026-11-02T00:00:00Z'}), '2026-11-02T00:00:00Z')
        self.assertEqual(primitives.close_since({'tags': close, 'timestamp': '2026-11-02T00:00:00Z', 'tag_history': 'bad'}),
                         '2026-11-02T00:00:00Z')
        history = [{'timestamp': '2026-11-03T00:00:00Z', 'added': ['close-to-bug']}, {'added': ['close-to-bug']},
                   {'timestamp': '2026-11-04T00:00:00Z', 'added': 'close-to-bug'}, 7]
        self.assertEqual(primitives.close_since({'tags': close, 'timestamp': 'x', 'tag_history': history}), '2026-11-03T00:00:00Z')
        self.assertIsNone(primitives.close_since({'tags': close, 'timestamp': None}))

    def test_chain_fields_keep_mapstore_shapes_and_drop_the_rest(self):
        good = primitives.chain_fields({'needs': [['xss@www.example.com', 'one-click'], ['victim-session']],
                                        'gives': ['ato'], 'headline': '  Email change skips OTP '})
        self.assertEqual(good, {'needs': [['xss@www.example.com', 'one-click'], ['victim-session']], 'gives': ['ato'],
                                'headline': 'Email change skips OTP'})
        for bad in ({'needs': 'xss', 'gives': ['ato', 7]}, {'needs': [[]], 'gives': []}, {'needs': [['XSS!']], 'gives': ['a b']},
                    {'needs': [['x'] * 13], 'gives': ['y'] * 13}, {}):
            self.assertEqual(primitives.chain_fields(bad), {'needs': None, 'gives': None, 'headline': None}, bad)
        self.assertEqual(primitives.chain_fields({'headline': 'x' * 300})['headline'], 'x' * 120)

    def test_chain_keys_and_bounded_values(self):
        self.assertEqual([primitives.chain_key(v) for v in ('ready', 'Deferred', 'watch (until X)', 'd19-filed', '', None)],
                         ['ready', 'deferred', 'watch', 'other', 'none', 'none'])
        long = primitives.parse_body('- grants: ' + 'x' * 5000 + '\n' + ''.join(f'- tried: t{i}\n' for i in range(50)))
        self.assertEqual(len(long['capability']['grants']), primitives.MAX_VALUE_CHARS)
        self.assertEqual(len(long['promotion']['tried']), primitives.MAX_LIST_ITEMS)
        self.assertIsNone(primitives.parse_body('Source: ledger ../../etc D01\n')['source'])

    def test_body_path_rule_matches_map_observation(self):
        for good in ('index.md', 'xss/_surface/a/index.md'):
            self.assertTrue(primitives.safe_body_path(good), good)
        for bad in ('', '../x/index.md', 'a//index.md', './index.md', '/abs/index.md', 'a/notes.md', 'a\0/index.md', None, 3):
            self.assertFalse(primitives.safe_body_path(bad), bad)


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = make_root(Path(self.tmp.name) / 'root')
        self.server = app.make_server(self.root, port=0)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown(); self.thread.join(); self.server.server_close(); self.tmp.cleanup()

    def request(self, method='GET', path='/api/primitives', headers=None, body=None):
        conn = HTTPConnection('127.0.0.1', self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers={'Host': f'127.0.0.1:{self.port}', **(headers or {})})
            response = conn.getresponse()
            raw = response.read()
            return response.status, (json.loads(raw) if raw else None), dict(response.getheaders())
        finally:
            conn.close()

    def items(self):
        status, payload, headers = self.request()
        self.assertEqual(status, 200, payload)
        self.assertEqual(headers.get('Cache-Control'), 'no-store')
        self.assertNotIn(str(self.root), json.dumps(payload))  # no filesystem paths
        return payload

    def test_aggregates_every_program_and_lane_once(self):
        payload = self.items()
        self.assertEqual(payload['total'], GADGET_TOTAL)
        self.assertEqual(payload['returned'], GADGET_TOTAL)
        self.assertFalse(payload['truncated'])
        self.assertRegex(payload['root_instance'], r'^[a-f0-9]{64}$')
        where = sorted({(i['program'], i['lane']) for i in payload['items']})
        self.assertEqual(where, [('binaries/initech-demo', 'apk'), ('web_bounty/acme-demo', 'api'),
                                 ('web_bounty/acme-demo', 'web'), ('web_bounty/globex-demo', 'web')])
        # The acme-alias symlink, the _campaigns program and the unknown 'recon' lane add nothing.
        self.assertFalse(any('alias' in i['program'] or '_campaigns' in i['program'] or i['lane'] == 'recon' for i in payload['items']))
        self.assertEqual(payload['lanes_scanned'], 5)
        self.assertEqual(payload['warnings'], [{'program': 'web_bounty/broken-demo', 'lane': 'web', 'warning': 'map_unavailable_or_invalid'}])
        stamps = [i['timestamp'] for i in payload['items']]
        self.assertEqual(stamps, sorted(stamps, reverse=True))  # newest first

    def test_duplicate_paths_merge_with_the_last_line_winning(self):
        titles = [i['title'] for i in self.items()['items']]
        self.assertIn('Duplicate path new title', titles)
        self.assertNotIn('Duplicate path old title', titles)
        self.assertEqual(sum(t.startswith('Duplicate path') for t in titles), 1)
        # The last line for this path dropped the gadget tag, so it is not a primitive any more.
        self.assertFalse(any(t.startswith('Dropped gadget tag') for t in titles))
        self.assertNotIn('Not a gadget', titles)

    def test_symlinked_program_is_not_counted_twice_even_when_listed_first(self):
        # A second alias that sorts before the real directory changes nothing.
        os.symlink('acme-demo', self.root / 'web_bounty' / 'aaa-alias')
        payload = self.items()
        self.assertEqual(payload['total'], GADGET_TOTAL)
        self.assertEqual({i['program'] for i in payload['items'] if 'acme' in i['program'] or 'alias' in i['program']}, {'web_bounty/acme-demo'})

    def test_parsed_fields_body_states_and_flags(self):
        by_title = {i['title']: i for i in self.items()['items']}
        ready = by_title['Ready redirect primitive']
        self.assertEqual(ready['capability']['grants'], 'navigation of the victim to any https origin after login')
        self.assertEqual(ready['capability']['requires'], 'a victim who follows a crafted login link')
        self.assertEqual(ready['chain_key'], 'ready')
        self.assertEqual(ready['promotion']['tried'], ['double-encoded next= (normalized away)', 'backslash host (refused)'])
        self.assertEqual(ready['source'], {'ledger': 'acme-demo/web', 'fid': 'A01'})
        self.assertEqual(ready['body'], 'ok')
        self.assertEqual(by_title['Residual oracle primitive']['capability']['residual_class'], 'oracle')
        self.assertEqual(by_title['Residual oracle primitive']['chain_key'], 'deferred')
        self.assertEqual(by_title['Residual oracle primitive']['promotion'], {})
        self.assertEqual(by_title['Duplicate path new title']['source']['fid'], 'A07')
        self.assertEqual(by_title['Other chain primitive']['chain_key'], 'other')
        self.assertEqual(by_title['Archived primitive']['status'], 'archived')
        self.assertEqual(by_title['Superseded primitive']['superseded_by'], 'xss/_surface/oracle/index.md')
        self.assertEqual({t: by_title[t]['body'] for t in ('Missing body primitive', 'No path primitive', 'Unsafe path primitive', 'Prose primitive')},
                         {'Missing body primitive': 'missing', 'No path primitive': 'no_path', 'Unsafe path primitive': 'unavailable', 'Prose primitive': 'ok'})
        self.assertEqual(by_title['Prose primitive']['capability'], {})
        # close_since: the latest event that added close-to-bug; tag_history itself stays on the server.
        self.assertEqual(ready['close_since'], '2026-11-01T10:00:00Z')
        self.assertIsNone(by_title['Residual oracle primitive']['close_since'])
        self.assertFalse(any('tag_history' in item for item in by_title.values()))
        # needs, gives and headline from the index; bad shapes come back as None.
        self.assertEqual((ready['needs'], ready['gives']), ([['xss@app.acme.example.test'], ['victim-session@app.acme.example.test']], ['ato']))
        self.assertEqual(by_title['Residual oracle primitive']['headline'], 'Login timing reveals which accounts exist')
        self.assertEqual((by_title['Prose primitive']['needs'], by_title['Prose primitive']['gives']), (None, None))
        self.assertIsNone(by_title['Globex upload primitive']['needs'])

    def test_body_symlink_is_not_followed(self):
        target = self.root / 'web_bounty/acme-demo/web/recon/maps/redirect/_surface/ready/index.md'
        target.unlink(); target.symlink_to(self.root / 'web_bounty/globex-demo/web/recon/maps/upload/_surface/svg/index.md')
        ready = next(i for i in self.items()['items'] if i['title'] == 'Ready redirect primitive')
        self.assertEqual((ready['body'], ready['capability']), ('unavailable', {}))

    def test_bounded_entries_body_bytes_and_total_budget(self):
        with patch.object(primitives, 'MAX_ENTRIES', 3):
            payload = self.items()
        self.assertEqual((payload['total'], payload['returned'], payload['truncated']), (GADGET_TOTAL, 3, True))
        self.assertEqual([i['title'] for i in payload['items']][0], 'Ready redirect primitive')  # the newest three
        self.assertEqual(payload['limits']['max_entries'], 3)
        # A body larger than the per-body cap is read only up to the cap: lines past it are not parsed.
        big = self.root / 'web_bounty/acme-demo/web/recon/maps/xss/_surface/prose/index.md'
        big.write_text('# Big\n- grants: early value\n' + 'x' * 5000 + '\n- tried: past the cap\n', encoding='utf-8')
        with patch.object(primitives, 'MAX_BODY_BYTES', 1024):
            prose = next(i for i in self.items()['items'] if i['title'] == 'Prose primitive')
        self.assertEqual((prose['body'], prose['capability'], prose['promotion']), ('truncated', {'grants': 'early value'}, {}))
        # Once the per-request budget is spent, later bodies are skipped rather than read.
        with patch.object(primitives, 'MAX_TOTAL_BODY_BYTES', 300):
            payload = self.items()
        states = [i['body'] for i in payload['items']]
        self.assertIn('skipped', states)
        self.assertEqual(states[0] in ('ok', 'truncated'), True)
        self.assertEqual(payload['returned'], GADGET_TOTAL)

    def test_read_only_and_nothing_changes_on_disk(self):
        before = tree_digest(self.root)
        self.items()
        for method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            status, payload, _ = self.request(method, headers={'Origin': f'http://127.0.0.1:{self.port}', 'Content-Type': 'application/json',
                                                               'X-Requested-With': 'Bounty-Board'}, body=b'{}')
            self.assertEqual(status, 403, (method, payload))
        self.assertEqual(tree_digest(self.root), before)

    def test_parameters_are_refused(self):
        for query in ('?program=web_bounty/acme-demo', '?limit=5', '?x'):
            self.assertEqual(self.request(path='/api/primitives' + query)[:2], (400, {'error': 'invalid_primitives_request'}))

    def test_same_host_origin_and_fetch_metadata_checks_as_other_gets(self):
        self.assertEqual(self.request(headers={'Origin': 'http://evil.example'})[0], 403)
        self.assertEqual(self.request(headers={'Sec-Fetch-Site': 'cross-site'})[0], 403)
        self.assertEqual(self.request(headers={'Sec-Fetch-Site': 'same-site'})[0], 403)
        conn = HTTPConnection('127.0.0.1', self.port, timeout=5)
        try:
            conn.request('GET', '/api/primitives', headers={'Host': 'evil.example'})
            self.assertEqual(conn.getresponse().status, 403)
        finally:
            conn.close()
        ok = self.request(headers={'Origin': f'http://127.0.0.1:{self.port}', 'Sec-Fetch-Site': 'same-origin'})
        self.assertEqual(ok[0], 200)

    def test_concurrent_requests_are_bounded(self):
        held = [primitives._slots.acquire(blocking=False) for _ in range(2)]
        try:
            self.assertEqual(held, [True, True])
            status, payload, headers = self.request()
            self.assertEqual((status, payload, headers.get('Retry-After')), (503, {'error': 'primitives_busy'}, '1'))
        finally:
            for _ in held:
                primitives._slots.release()
        self.assertEqual(self.request()[0], 200)

    def test_existing_data_response_is_unchanged(self):
        status, payload, _ = self.request(path='/api/data')
        self.assertEqual(status, 200)
        lane = next(l for p in payload['programs'] if p['name'] == 'acme-demo' for l in p['lanes'] if l['name'] == 'web')
        self.assertTrue(all(set(e) == {'title', 'url', 'surface', 'scope', 'status', 'path', 'tags', 'timestamp'} for e in lane['map']))


if __name__ == '__main__':
    unittest.main()
