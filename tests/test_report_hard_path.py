"""Board-only "Hard path" marks (real bug, unlikely to land): endpoint, flags, filter and Focus order.

The store and the request checks are shared with N/A (tests/test_report_na.py); these
tests cover what differs and that the two marks stay apart. Synthetic data only."""
import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode

import app
from tests.fixture_preferences import make_server as make_test_server
from tests.test_search import make_index
from tests.test_recent_reports import PATH, facet_root

KEY = {short: path for path, short in PATH.items()}


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='report-hard-path-')
        self.addCleanup(self.tmp.cleanup)
        self.root, self.state = Path(self.tmp.name) / 'root', Path(self.tmp.name) / 'state'
        facet_root(self.root)
        with_index = make_index(self.root)
        self.addCleanup(with_index.close)
        with_index.refresh()
        item = next(i for i in with_index.recent(limit=200)['items'] if i['path'] == KEY['F101'])
        self.family, self.program = item['program'].split('/', 1)
        self.lane, self.path = item['lane'], item['path']
        self.key = f"{item['program']}/{self.lane}/{self.path}"

    def start(self, state=True):
        self.server = make_test_server(self.root, 0, state_dir=self.state if state else None)
        self.server.search_index.interval = 0.05
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (self.server.shutdown(), self.server.server_close()))

    def request(self, method, path, payload=None):
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=20)
        self.addCleanup(conn.close)
        conn.request(method, path, body=None if payload is None else json.dumps(payload),
                     headers={'Origin': f'http://127.0.0.1:{self.server.server_port}', 'Content-Type': 'application/json',
                              'X-Requested-With': 'Bounty-Board'})
        response = conn.getresponse()
        return response.status, json.loads(response.read())

    def mark(self, endpoint='/api/report-hard-path', path=None, **fields):
        return self.request('POST', endpoint, {'family': self.family, 'program': self.program, 'lane': self.lane,
                                               'path': path or self.path, **(fields or {'hard_path': True})})

    def recent(self, **params):
        return self.request('GET', '/api/recent-reports?' + urlencode({'limit': 200, **params}, doseq=True))

    def test_mark_is_its_own_store_and_reaches_every_listing(self):
        self.start()
        status, body = self.mark()
        self.assertEqual((status, body['path'], body['hard_path']), (200, self.path, True), body)
        self.assertEqual((self.server.report_hard_path.keys(), self.server.report_na.keys()), ({self.key}, set()))
        self.assertEqual([p.name for p in self.state.glob('report-*')], ['report-hard-path.json'])
        self.assertEqual(self.mark('/api/report-na', na=True)[0], 200)
        self.assertEqual(self.mark(hard_path=False), (200, {'path': self.path, 'hard_path': False, 'marked_at': None}))
        self.assertEqual((self.server.report_hard_path.keys(), self.server.report_na.keys()), (set(), {self.key}), 'N/A untouched')
        self.assertEqual(self.mark()[0], 200)
        _, data = self.request('GET', '/api/data')
        self.assertEqual(data['capabilities']['report_hard_path'], {'enabled': True})
        marked = [r['path'] for p in data['programs'] for l in p['lanes'] for r in l['reports'] or [] if r['hard_path']]
        self.assertEqual(marked, [self.path])
        instance = self.request('GET', '/api/data?phase=identity')[1]['root_instance']
        status, lane = self.request('GET', '/api/lane-reports?' + urlencode({
            'root_instance': instance, 'family': self.family, 'program': self.program, 'lane': self.lane}))
        self.assertEqual((status, lane['hard_path_available'], [r['path'] for r in lane['reports'] if r['hard_path']]), (200, True, [self.path]))
        _, recent = self.recent()
        self.assertEqual((recent['hard_path_available'], [i['path'] for i in recent['items'] if i['hard_path']]), (True, [self.path]))

    def test_refused_requests(self):
        self.start()
        self.assertEqual(self.mark(na=True), (400, {'error': 'invalid_report_hard_path'}), 'the N/A field is not this mark')
        self.assertEqual(self.mark(hard_path=1), (400, {'error': 'invalid_report_hard_path'}))
        self.assertEqual(self.mark(path='gone.md'), (404, {'error': 'report_not_found'}))
        self.assertEqual(self.recent(hard_path='maybe')[0], 400)
        self.assertEqual(self.server.report_hard_path.keys(), set())

    def test_no_state_directory_says_so(self):
        self.start(state=False)
        self.assertEqual(self.mark(), (503, {'error': 'report_hard_path_unavailable'}))
        self.assertEqual(self.request('GET', '/api/data')[1]['capabilities']['report_hard_path'], {'enabled': False})
        self.assertFalse(self.recent()[1]['hard_path_available'])

    def test_a_broken_store_does_not_take_the_other_mark_down(self):
        self.start()
        self.assertEqual(self.mark('/api/report-na', na=True)[0], 200)
        (self.state / app.ReportHardPathState.NAME).write_text('{not json')
        _, recent = self.recent()
        self.assertEqual((recent['hard_path_available'], recent['na_available']), (False, True))
        self.assertEqual([i['path'] for i in recent['items'] if i['na']], [self.path])

    def test_listing_forgets_a_deleted_report(self):
        self.start()
        self.assertEqual(self.mark()[0], 200)
        (self.root / self.family / self.program / self.lane / 'reports' / self.path).unlink()
        self.request('GET', '/api/data')
        self.assertEqual(self.server.report_hard_path.keys(), set())


class IndexTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='hard-path-index-')
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name) / 'root'
        facet_root(root)
        self.index = make_index(root)
        self.addCleanup(self.index.close)
        self.index.refresh()
        self.keys = {f"{i['program']}/{i['lane']}/{i['path']}": PATH[i['path']] for i in self.index.recent(limit=200)['items']}

    def marks(self, *shorts):
        return {key for key, short in self.keys.items() if short in shorts}

    def ids(self, **kw):
        return [PATH[i['path']] for i in self.index.recent(limit=200, **kw)['items']]

    def test_filter_and_facet(self):
        marks = self.marks('F101', 'notes')
        self.assertEqual(self.ids(hard_keys=marks, hard_paths=['marked']), ['F101', 'notes'])
        easy = self.index.recent(limit=200, hard_keys=marks, hard_paths=['unmarked'])
        self.assertEqual(easy['total'], len(self.keys) - 2)
        self.assertEqual([(f['key'], f['count']) for f in easy['facets']['hard_paths']],
                         [('unmarked', len(self.keys) - 2), ('marked', 2)], 'ignores its own filter')
        self.assertEqual(self.ids(hard_keys=marks), self.ids(), 'a mark alone moves nothing in the default order')

    def test_focus_puts_marked_reports_last_in_their_group(self):
        plain = self.ids(order='focus')
        done = {'F102', 'O301', 'F103', 'F104', 'F105'} & set(plain)
        opened = [x for x in plain if x not in done and x not in ('notes', 'scratch')]
        first = opened[0]
        marked = self.ids(order='focus', hard_keys=self.marks(first))
        self.assertEqual(marked[:len(opened)], opened[1:] + [first], 'after the other open findings')
        self.assertEqual(marked[len(opened):], plain[len(opened):], 'still before what is already submitted')

    def test_unreadable_marks_filter_nothing_out(self):
        out = self.index.recent(limit=200, hard_keys=None, hard_paths=['unmarked'])
        self.assertEqual((out['hard_path_available'], out['total']), (False, len(self.keys)))


if __name__ == '__main__':
    unittest.main()
