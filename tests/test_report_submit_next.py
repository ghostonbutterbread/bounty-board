"""Board-only "Submit next" marks (picked by hand to be submitted): endpoint, flags and the list filter.

The store and the request checks are shared with N/A and Hard path (tests/test_report_na.py,
tests/test_report_hard_path.py); these tests cover what differs. Synthetic data only."""
import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode

import app
from tests.fixture_preferences import make_server as make_test_server
from tests.test_recent_reports import PATH, facet_root

KEY = {short: path for path, short in PATH.items()}


class SubmitNextTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='report-submit-next-')
        self.addCleanup(self.tmp.cleanup)
        self.root, self.state = Path(self.tmp.name) / 'root', Path(self.tmp.name) / 'state'
        facet_root(self.root)

    def start(self, state=True):
        self.server = make_test_server(self.root, 0, state_dir=self.state if state else None)
        self.server.search_index.interval = 0.05
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (self.server.shutdown(), self.server.server_close()))
        self.items = {PATH[i['path']]: i for i in self.recent()['items']}

    def request(self, method, path, payload=None):
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=20)
        self.addCleanup(conn.close)
        conn.request(method, path, body=None if payload is None else json.dumps(payload),
                     headers={'Origin': f'http://127.0.0.1:{self.server.server_port}', 'Content-Type': 'application/json',
                              'X-Requested-With': 'Bounty-Board'})
        response = conn.getresponse()
        return response.status, json.loads(response.read())

    def mark(self, short, endpoint='/api/report-submit-next', path=None, **fields):
        item = self.items[short]
        family, program = item['program'].split('/', 1)
        return self.request('POST', endpoint, {'family': family, 'program': program, 'lane': item['lane'],
                                               'path': path or item['path'], **(fields or {'submit_next': True})})

    def recent(self, **params):
        status, body = self.request('GET', '/api/recent-reports?' + urlencode({'limit': 200, **params}, doseq=True))
        self.assertEqual(status, 200, body)
        return body

    def picked(self, **params):
        return [PATH[i['path']] for i in self.recent(submit_next='1', **params)['items']]

    def test_the_list_holds_the_picked_reports_only_and_filters_within_them(self):
        self.start()
        self.assertEqual(self.picked(), [])
        for short in ('F101', 'F102', 'notes'):
            self.assertEqual(self.mark(short)[0], 200)
        everything = self.recent()
        self.assertEqual({PATH[i['path']] for i in everything['items'] if i['submit_next']}, {'F101', 'F102', 'notes'})
        self.assertEqual(len(everything['items']), len(self.items), 'a mark hides nothing from the other lists')
        body = self.recent(submit_next='1')
        self.assertEqual((body['total'], body['total_reports'], body['submit_next_available']), (3, 3, True))
        self.assertEqual(sum(f['count'] for f in body['facets']['platforms']), 3, 'counts are of the picked ones')
        open_ones = ['not_submitted', 'other', 'none']
        want = [s for s in ('F101', 'F102', 'notes') if self.items[s]['submission_key'] in open_ones]
        self.assertTrue(0 < len(want) < 3, 'the fixture has a submitted one among the three')
        self.assertEqual(set(self.picked(submission=open_ones)), set(want), 'a submitted report leaves the list')

    def test_mark_is_its_own_store_and_reaches_every_listing(self):
        self.start()
        self.assertEqual(self.mark('F101')[0], 200)
        self.assertEqual(self.mark('F101', '/api/report-hard-path', hard_path=True)[0], 200)
        self.assertEqual(sorted(p.name for p in self.state.glob('report-*')), ['report-hard-path.json', 'report-submit-next.json'])
        _, data = self.request('GET', '/api/data')
        self.assertEqual(data['capabilities']['report_submit_next'], {'enabled': True})
        self.assertEqual([r['path'] for p in data['programs'] for l in p['lanes'] for r in l['reports'] or [] if r['submit_next']], [KEY['F101']])
        self.assertEqual(self.mark('F101', submit_next=False), (200, {'path': KEY['F101'], 'submit_next': False, 'marked_at': None}))
        self.assertEqual((self.picked(), len(self.server.report_hard_path.keys())), ([], 1), 'Hard path untouched')

    def test_refused_requests(self):
        self.start()
        self.assertEqual(self.mark('F101', hard_path=True), (400, {'error': 'invalid_report_submit_next'}))
        self.assertEqual(self.mark('F101', path='gone.md'), (404, {'error': 'report_not_found'}))
        self.assertEqual(self.request('GET', '/api/recent-reports?submit_next=yes')[0], 400)
        self.assertEqual(self.server.report_submit_next.keys(), set())

    def test_an_unreadable_store_is_not_an_empty_list(self):
        self.start()
        self.assertEqual(self.mark('F101')[0], 200)
        (self.state / app.ReportSubmitNextState.NAME).write_text('{not json')
        body = self.recent(submit_next='1')
        self.assertEqual((body['total'], body['submit_next_available'], body['hard_path_available']), (0, False, True))

    def test_no_state_directory_says_so(self):
        self.start(state=False)
        self.assertEqual(self.mark('F101'), (503, {'error': 'report_submit_next_unavailable'}))
        self.assertFalse(self.recent()['submit_next_available'])


if __name__ == '__main__':
    unittest.main()
