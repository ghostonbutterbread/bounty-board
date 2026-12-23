"""feat/board-recon-map: JS profile, exact host counts and routes, parameter names, the host drawer API."""
import http.client
import json
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.parse import urlencode

import app
import recon_intel as ri
import recon_map as rm
from tests.fixture_preferences import make_server as make_test_server
from tests.recon_intel_fixture import JS_SCHEMA, URL_SCHEMA, iso, make_js_library, make_lane

PROVENANCE = '''CREATE TABLE js_provenance (id INTEGER PRIMARY KEY AUTOINCREMENT, js_url TEXT NOT NULL, sha256 TEXT NOT NULL, run_id TEXT NOT NULL,
  source TEXT, page_url TEXT, document_url TEXT, page_context TEXT, proxy_request_id TEXT, initiator TEXT, referrer TEXT, frame_url TEXT,
  method TEXT, status INTEGER, content_type TEXT, timestamp TEXT, related_requests_json TEXT);
CREATE TABLE js_artifacts (sha256 TEXT NOT NULL, artifact_type TEXT NOT NULL, artifact_path TEXT NOT NULL, run_id TEXT, chunk_set_key TEXT,
  chunk_index INTEGER, PRIMARY KEY (sha256, artifact_type, artifact_path));'''


def js_library(path):
    """Five files: .js, .mjs, an extensionless script, a CDN file loaded by app pages, an unaliased file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path)
    db.executescript(JS_SCHEMA + PROVENANCE)
    files = [  # sha, host, bytes, chunks, signals, url
        ('a' * 64, 'app.example.test', 1000, 2, {'endpoints': 3, 'sinks': 2, 'imports': 1}, 'https://app.example.test/main.js'),
        ('b' * 64, 'app.example.test', 2000, 1, {'secret_hints': 1, 'imports': 4}, 'https://app.example.test/mod.mjs?v=2'),
        ('c' * 64, 'app.example.test', 300, 0, {}, 'https://app.example.test/script'),
        ('d' * 64, 'cdn.example.test', 5000, 3, {'graphql_operations': 2, 'endpoints': 9}, 'https://cdn.example.test/vendor.js'),
        ('e' * 64, 'cdn.example.test', 700, 0, {'params': 4}, None),
    ]
    for sha, host, size, chunks, signals, url in files:
        db.execute('INSERT INTO js_files VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                   (sha, f'downloads/{sha}.js', size, 'application/javascript', iso(3), iso(1), iso(1), 'run', host, None, chunks,
                    json.dumps(signals), '{}'))
        if url:
            db.execute('INSERT INTO js_url_aliases (js_url, sha256) VALUES (?, ?)', (url, sha))
    for sha, kind in (('a' * 64, 'chunk'), ('a' * 64, 'packet'), ('b' * 64, 'packet'), ('d' * 64, 'packet'), ('d' * 64, 'chunk')):
        db.execute('INSERT INTO js_artifacts (sha256, artifact_type, artifact_path) VALUES (?,?,?)', (sha, kind, f'{kind}/{sha}'))
    # One deep review by sha, one sweep matched only by URL, one orphan observation.
    for oid, sha, url, lens, status, nxt in (('o1', 'a' * 64, None, 'dom-xss', 'deep_reviewed', ''),
                                              ('o2', None, 'https://cdn.example.test/vendor.js', 'rpc-endpoint-inventory', 'swept', 'map the ops'),
                                              ('o3', None, 'https://gone.example.test/x.js', 'dom-xss', 'triaged', '')):
        db.execute('INSERT INTO js_observations (observation_id, sha256, js_url, lens, status, next_action, observation_json) VALUES (?,?,?,?,?,?,?)',
                   (oid, sha, url, lens, status, nxt, '{}'))
    for sha, page in (('d' * 64, 'https://app.example.test/home'), ('d' * 64, 'https://app.example.test/login'),
                      ('a' * 64, 'https://app.example.test/home'), ('b' * 64, '')):
        db.execute('INSERT INTO js_provenance (js_url, sha256, run_id, page_url) VALUES (?,?,?,?)', ('x', sha, 'run', page))
    db.commit()
    db.close()
    return path


class PureTests(unittest.TestCase):
    def test_url_kind(self):
        cases = {'https://a.test/x.js': 'js', 'https://a.test/x.MJS?v=1': 'mjs', 'https://a.test/x.cjs#f': 'cjs', 'https://a.test/script': 'none',
                 'https://a.test/': 'none', 'https://a.test/x.php': 'other', '/rel/y.jsx': 'jsx', 'https://a.test/.js': 'none'}
        for url, kind in cases.items():
            self.assertEqual(rm.url_kind(url), kind, url)

    def test_deep_status_and_score(self):
        self.assertTrue(rm.deep_status('deep_reviewed'))
        self.assertTrue(rm.deep_status('closed-no-xss-flow'))
        self.assertFalse(rm.deep_status('swept'))
        self.assertFalse(rm.deep_status(None))
        self.assertEqual(rm.hot_score({'secret_hints': 1, 'sinks': 2, 'imports': 9}), 11)


class JsProfileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='recon-map-')
        self.addCleanup(self.tmp.cleanup)
        self.path = js_library(Path(self.tmp.name) / 'js_info.sqlite')

    def test_kinds_modules_depth_and_lenses(self):
        result = ri.js_library_summary(self.path, detail=False)
        p = result['profile']
        self.assertEqual({k: v['files'] for k, v in p['kinds'].items()}, {'js': 2, 'mjs': 1, 'none': 1, 'unknown': 1})
        self.assertEqual(p['kinds']['mjs']['bytes'], 2000)
        self.assertEqual(p['modules'], {'files': 2, 'bytes': 3000})
        self.assertEqual(p['depth'], {'pulled': 5, 'chunked': 3, 'packetized': 3, 'swept': 2, 'deep': 1})
        self.assertEqual(p['swept_bytes'], 6000)
        lenses = {l['lens']: l for l in p['lenses']}
        self.assertEqual((lenses['dom-xss']['files'], lenses['dom-xss']['observations'], lenses['dom-xss']['deep']), (1, 2, 1))
        self.assertEqual((lenses['rpc-endpoint-inventory']['files'], lenses['rpc-endpoint-inventory']['open']), (1, 1))
        self.assertNotIn('hosts', p)  # detail only

    def test_detail_hosts_pages_and_hot_list(self):
        p = ri.js_library_summary(self.path, detail=True)['profile']
        hosts = {h['host']: h for h in p['hosts']}
        self.assertEqual((hosts['app.example.test']['files'], hosts['app.example.test']['swept'], hosts['app.example.test']['deep']), (3, 1, 1))
        self.assertEqual(hosts['cdn.example.test']['signals'], {'graphql_operations': 2, 'endpoints': 9, 'params': 4})
        pages = {h['host']: h for h in p['page_hosts']}
        # app pages loaded their own main.js and the CDN's vendor.js: 2 files, 6000 bytes, from two hosts.
        self.assertEqual((pages['app.example.test']['files'], pages['app.example.test']['bytes']), (2, 6000))
        self.assertEqual({h['host'] for h in pages['app.example.test']['from_hosts']}, {'app.example.test', 'cdn.example.test'})
        self.assertNotIn('cdn.example.test', pages)
        # Hot list: unswept files with signals, richest first; swept ones (a, d) never appear.
        self.assertEqual([f['sha256'][0] for f in p['hot']], ['b', 'e'])
        self.assertEqual(p['hot'][0]['stage'], 'packetized')
        self.assertEqual(p['hot'][0]['kind'], 'mjs')
        self.assertEqual(p['unswept_with_signals'], 2)
        self.assertEqual([f['sha256'][0] for f in p['files_by_host']['app.example.test']], ['a', 'b', 'c'])

    def test_old_library_without_artifacts_or_provenance(self):
        old = make_js_library(Path(self.tmp.name) / 'old.sqlite')
        p = ri.js_library_summary(old, detail=True)['profile']
        self.assertEqual(p['depth']['pulled'], 15)
        self.assertEqual(p['depth']['packetized'], 0)
        self.assertEqual(p['depth']['chunked'], 15)  # chunk_count 2 on every file
        self.assertNotIn('page_hosts', p)

    def test_host_detail_waits_for_the_host_level_profile(self):
        overview = ri.js_library_summary(self.path, detail=False)
        self.assertIsNone(rm.js_host_detail(overview, 'app.example.test'))
        detail = ri.js_library_summary(self.path, detail=True)
        self.assertEqual(rm.js_host_detail(detail, 'app.example.test')['served']['files'], 3)
        self.assertEqual(rm.js_host_detail(detail, 'none.example.test'), {'served': None, 'pages': None, 'files': []})

    def test_infinite_signal_values_are_ignored(self):
        self.assertEqual(rm._signals('{"sinks": Infinity, "endpoints": 2, "params": NaN}'), {'endpoints': 2})

    def test_reads_leave_no_trace(self):
        before = sorted(p.name for p in Path(self.tmp.name).iterdir())
        ri.js_library_summary(self.path, detail=True)
        self.assertEqual(sorted(p.name for p in Path(self.tmp.name).iterdir()), before)


def url_index(path, hosts):
    """hosts: {host: (urls, routes)}; every other URL carries ?state=&redirect_uri=."""
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path)
    db.executescript(URL_SCHEMA)
    rows = []
    n = 0
    for host, (count, routes) in hosts.items():
        for i in range(count):
            n += 1
            route = f'/r{i % routes}'
            keys = ['state', 'redirect_uri'] if i % 2 == 0 else []
            rows.append((f'https://{host}{route}?i={i}', f'h{n}', f'{host}{route}', 'p', host, route, json.dumps(keys), 's', iso(2), iso(1)))
    db.executemany('INSERT INTO urls (canonical_url, url_hash, route_hash, param_hash, host, path, param_keys, source, first_seen, last_seen) '
                   'VALUES (?,?,?,?,?,?,?,?,?,?)', rows)
    db.execute('INSERT INTO parameter_observations (url_id, param_key, location, lane_hints, first_seen, last_seen) VALUES (1, ?, ?, ?, ?, ?)',
               ('redirect_uri', 'query', '["open-redirect"]', iso(2), iso(1)))
    db.execute('INSERT INTO parameter_observations (url_id, param_key, location, lane_hints, first_seen, last_seen) VALUES (1, ?, ?, ?, ?, ?)',
               ('state', 'query', '[]', iso(2), iso(1)))
    db.execute("INSERT INTO test_runs (url_id, lane, param_key, skill, test_family, status, started_at, completed_at) "
               "VALUES (1, 'open-redirect', 'redirect_uri', 'redirect', 'redirect-basic', 'surface_reviewed', ?, ?)", (iso(1), iso(1)))
    db.execute("INSERT INTO observations (url_id, lane, status, created_at) VALUES (1, 'open-redirect', 'surface_reviewed', ?)", (iso(1),))
    db.commit()
    db.close()
    return path


class HostCountTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='recon-map-')
        self.addCleanup(self.tmp.cleanup)
        hosts = {'big.example.test': (6000, 4000), 'auth.example.test': (2600, 7), 'small.example.test': (30, 30)}
        self.path = url_index(Path(self.tmp.name) / 'url_index.sqlite', hosts)

    def test_hosts_past_the_old_cap_are_exact_with_routes(self):
        # exact_limit below the table size forces the sampled path a real big index takes.
        result = ri.url_index_summary(self.path, exact_limit=1000, sample_windows_n=4, sample_rows=50)
        hosts = {h['host']: h for h in result['detail']['hosts']}
        self.assertEqual(result['host_counts'], 'sample')
        self.assertEqual((hosts['auth.example.test']['urls'], hosts['auth.example.test']['urls_exact']), (2600, True))
        self.assertEqual((hosts['auth.example.test']['routes'], hosts['auth.example.test']['routes_exact']), (7, True))
        self.assertEqual(hosts['auth.example.test']['param_urls'], 1300)
        self.assertEqual((hosts['big.example.test']['urls'], hosts['big.example.test']['routes']), (6000, 4000))
        self.assertEqual(hosts['small.example.test']['urls'], 30)

    def test_cap_marks_at_least(self):
        with unittest.mock.patch.object(ri, 'HOST_COUNT_CAP', 2000):
            result = ri.url_index_summary(self.path, exact_limit=1000, sample_windows_n=2, sample_rows=10)
        hosts = {h['host']: h for h in result['detail']['hosts']}
        self.assertTrue(hosts['big.example.test']['urls_at_least'] or hosts['big.example.test']['urls'] > 2001)
        self.assertGreaterEqual(hosts['auth.example.test']['urls'], 2001)
        self.assertFalse(hosts['auth.example.test'].get('urls_exact'))

    def test_param_keys_with_tested_lanes(self):
        result = ri.url_index_summary(self.path)
        self.assertFalse(result['detail']['param_keys_partial'])
        keys = {k['key']: k for k in result['detail']['param_keys']}
        self.assertEqual(keys['redirect_uri']['tested_lanes'], ['open-redirect'])
        self.assertEqual(keys['state']['tested_lanes'], [])

    def test_url_host_detail(self):
        d = rm.url_host_detail(self.path, 'auth.example.test', 3)
        self.assertEqual((d['urls'], d['urls_at_least'], d['routes'], d['param_urls'], d['sampled']), (2600, False, 7, 1300, 2600))
        self.assertEqual(len(d['paths']), 7)
        self.assertEqual({p['key']: p['urls'] for p in d['params']}, {'state': 1300, 'redirect_uri': 1300})
        self.assertEqual(d['tests'], [])
        self.assertEqual(len(d['examples']), 25)
        big = rm.url_host_detail(self.path, 'big.example.test', 3)
        self.assertEqual(big['tests'][0]['lane'], 'open-redirect')
        self.assertEqual(big['recent_tests'][0]['param_key'], 'redirect_uri')
        self.assertEqual(big['observations'], [{'lane': 'open-redirect', 'status': 'surface_reviewed', 'count': 1}])
        self.assertEqual(rm.url_host_detail(self.path, 'none.example.test', 3)['urls'], 0)


class HostApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='recon-map-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'root'
        lane = make_lane(self.root, js_shared=True)
        maps = lane / 'recon' / 'maps'
        maps.mkdir(parents=True)
        (maps / 'map.jsonl').write_text(
            json.dumps({'title': 'Reflected q on app', 'url': 'https://app.example.test/r0', 'tags': ['gadget'], 'path': 'xss/a/index.md'}) + '\n'
            + json.dumps({'title': 'Unrelated', 'url': 'https://other.example.test/', 'tags': []}) + '\n')
        self.server = make_test_server(self.root, port=0, artifact_root=Path(self.tmp.name) / 'absent')
        self.addCleanup(self.server.server_close)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)

    def get(self, params):
        conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=15)
        try:
            conn.request('GET', '/api/recon/host?' + urlencode(params), headers={'Host': f'127.0.0.1:{self.server.server_port}'})
            response = conn.getresponse()
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    def test_host_drawer_payload(self):
        self.server.recon.program('web_bounty', 'acme-demo', 'web')
        self.assertTrue(self.server.recon.wait_idle(30))
        status, body = self.get({'family': 'web_bounty', 'program': 'acme-demo', 'lane': 'web', 'host': 'app.example.test'})
        self.assertEqual(status, 200)
        self.assertEqual(body['url_index']['urls'], 60)
        self.assertEqual(body['url_index']['routes'], 7)
        self.assertGreater(len(body['url_index']['tests']), 0)
        self.assertEqual([f['fid'] for f in body['board']['findings']], ['F1', 'F3'])
        self.assertEqual([f['archived'] for f in body['board']['findings']], [False, True])
        self.assertEqual([(f['duplicate_risk'], f['duplicate_risk_reason'], f['submission_key']) for f in body['board']['findings']],
                         [('MEDIUM', 'Common bug', 'not_submitted'), (None, None, 'not_submitted')])
        self.assertEqual([(m['title'], m['gadget']) for m in body['board']['map']], [('Reflected q on app', True)])
        self.assertEqual(body['js']['served']['files'], 3)
        json.dumps(body, allow_nan=False)

    def test_map_entries_match_whole_host_names_newest_first(self):
        lane = self.root / 'web_bounty/acme-demo/web'
        entries = [{'title': 'Old gadget on app.example.test', 'tags': ['gadget'], 'timestamp': '2026-01-01T00:00:00Z'},
                   {'title': 'New gadget on app.example.test', 'tags': ['gadget'], 'timestamp': '2026-06-01T00:00:00Z'},
                   {'title': 'Note on app.example.test', 'tags': [], 'timestamp': '2026-07-01T00:00:00Z'},
                   {'title': 'Only on api.app.example.test', 'tags': ['gadget'], 'timestamp': '2026-08-01T00:00:00Z'},
                   {'title': 'Lookalike app.example.testing', 'tags': ['gadget'], 'timestamp': '2026-08-01T00:00:00Z'}]
        (lane / 'recon/maps/map.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in entries))
        rows = rm.board_host_detail(lane, 'app.example.test', app.read_file, app.ledger, app.coverage, app.map_entries)['map']
        self.assertEqual([r['title'] for r in rows], ['New gadget on app.example.test', 'Old gadget on app.example.test', 'Note on app.example.test'])

    def test_rejections(self):
        base = {'family': 'web_bounty', 'program': 'acme-demo', 'lane': 'web'}
        self.assertEqual(self.get(base)[0], 400)
        self.assertEqual(self.get({**base, 'host': 'a b.example.test'})[0], 400)
        self.assertEqual(self.get({**base, 'host': 'evil' + chr(0x202E) + '.example.test'})[0], 400)  # bidi override
        self.assertEqual(self.get({**base, 'host': 'x' * 301})[0], 400)
        self.assertEqual(self.get({**base, 'host': 'app.example.test', 'extra': '1'})[0], 400)
        self.assertEqual(self.get({**base, 'program': 'missing', 'host': 'app.example.test'})[0], 404)


import unittest.mock  # noqa: E402  (used by HostCountTests)

if __name__ == '__main__':
    unittest.main()
