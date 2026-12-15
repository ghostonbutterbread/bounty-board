"""Hunt map (hunt_map.py): per-program coverage by class, the class panel, a URL's attempts, the HTTP contract."""
import json
import subprocess
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path

import app
import hunt_map
import user_preferences
from tests.hunt_fixture import ACME, BOARD, GLOBEX, make_root


def board_runner(calls, returncode=0, stdout=None):
    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        return subprocess.CompletedProcess(argv, returncode, stdout=json.dumps(BOARD) if stdout is None else stdout, stderr='')
    return run


class HuntIndexTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = make_root(Path(self.tmp.name) / 'Shared')
        self.calls = []
        # BBH reads $HOME/Shared, so the fake home makes the fixture root BBH's root.
        self.hunt = hunt_map.HuntMap(lambda: (self.root, None, 'r1'), app.read_file, app.ledger, app.coverage, app.map_entries,
                                     bbh='/fake/bbh', home=self.tmp.name, runner=board_runner(self.calls))

    def tearDown(self):
        self.tmp.cleanup()

    def index(self, program=ACME):
        return self.hunt.index(self.root, program)

    def test_overview_classes_and_verdicts(self):
        ov = hunt_map.overview(self.index())
        classes = ov['classes']
        self.assertEqual(classes['ssrf']['verdict'], 'found')            # confirmed F1
        self.assertEqual(classes['xss']['verdict'], 'close')             # close-to-bug gadget and a gem
        self.assertEqual(classes['xss']['attempts'], 3)                  # xss and reflected-xss fold together
        self.assertEqual(classes['xss']['bypass'], {'gem': 1})
        self.assertEqual(classes['xss']['controls'], {'open': 2, 'bypassed': 1})   # help-csp has no class: its csp layer
        self.assertEqual(classes['ssrf']['controls'], {'open': 1, 'bypassed': 0})  # fetch-allowlist gives ssrf@
        self.assertEqual(classes['xss']['blockers'], 1)                  # B-2 open
        self.assertEqual(classes['ssrf']['blockers'], 0)                 # B-1 resolved by its later event
        self.assertEqual(classes['xss']['coverage'], {'blocked': 2, 'bounded_review': 1})
        self.assertEqual(classes['xss']['gadgets'], 1)                   # the archived gadget is not live
        self.assertEqual(classes['xss']['close'], 1)
        self.assertEqual(classes['xss']['leads'], 1)
        self.assertEqual(classes['unclassified']['attempts'], 1)
        self.assertEqual(classes['ssrf']['runs'], 2)                     # an ssrf attempt in each run
        self.assertEqual(ov['totals']['attempts'], 6)
        self.assertEqual(ov['totals']['controls'], 4)
        self.assertEqual(ov['totals']['runs'], 2)
        self.assertEqual(ov['totals']['last'], '2026-12-02T00:01:00Z')   # the placeholder timestamp is ignored
        self.assertTrue(ov['bypass']['available'])
        kinds = [(t['kind'], t['id']) for t in ov['top']]
        self.assertEqual(kinds[0], ('control', 'app-csp'))
        self.assertTrue(ov['top'][0]['suggested'])
        self.assertIn(('gadget', 'xss/app.example.test_s_profile/title-raw/index.md'), kinds)
        # BBH was asked once, read-only, for this program's board.
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][0][1:], ['agents/controls.py', 'board', '--program', 'acme-demo', '--json', '--include-closed'])

    def test_class_detail_what_stops_us_and_what_helps(self):
        d = hunt_map.class_detail(self.index(), 'xss')
        self.assertEqual([c['id'] for c in d['controls']], ['app-csp', 'help-csp', 'edge-waf'])   # open, ranked, then bypassed
        csp = d['controls'][0]
        self.assertEqual(csp['board']['state'], 'gem')
        self.assertTrue(csp['suggested'])
        self.assertEqual(csp['attempts'], 1)
        self.assertEqual([r['type'] for r in csp['rows']], ['observe', 'observe', 'observe', 'family'])
        self.assertEqual(csp['rows'][1]['outcome'], 'accepted')
        self.assertEqual(d['blocked_reasons'][0]['count'], 2)   # same reason, whitespace aside
        self.assertEqual(d['blocked_reasons'][0]['reopen_when'], 'a nonce leaks')
        self.assertEqual([b['id'] for b in d['blockers']], ['B-2'])
        # Gadgets: the one the board chains past the CSP first (an auth gadget), then the close-to-bug one.
        self.assertEqual([g['title'] for g in d['gadgets']], ['Session token in URL', 'Profile title stored raw'])
        self.assertEqual(d['gadgets'][0]['chains_past'], ['app CSP'])
        self.assertTrue(d['gadgets'][1]['close'])
        self.assertEqual([l['title'] for l in d['leads']], ['Search reflects into a script block'])
        self.assertEqual(d['findings'], [])                     # F2 is archived
        self.assertEqual(d['targets'][0]['target'], 'https://app.example.test/search')
        self.assertEqual(d['targets'][0]['attempts'], 3)        # query strings fold into one URL
        self.assertEqual(d['runs'][0]['method'], 'Bunny')
        self.assertEqual(d['runs'][0]['models'], ['demo/model-a'])
        self.assertEqual(dict(d['raw_classes']), {'xss': 2, 'reflected-xss': 1})

    def test_runs_join_goal_state(self):
        d = hunt_map.class_detail(self.index(), 'ssrf')
        runs = {r['run_id']: r for r in d['runs']}
        goal = runs['goal-acme-ssrf-20261202T000000Z']
        self.assertEqual(goal['method'], '/goal')
        self.assertEqual(goal['goal']['goal_outcome'], 'paused_bounded')
        self.assertEqual(goal['goal']['next_step'], 'try the webhook importer with a redirect')
        self.assertEqual(goal['last'], '2026-12-02T01:00:00Z')
        self.assertEqual(goal['recent_outcomes'], ['allowlist holds'])
        self.assertEqual(d['runs'][0]['run_id'], 'goal-acme-ssrf-20261202T000000Z')   # newest first
        self.assertEqual([f['fid'] for f in d['findings']], ['F1'])

    def test_target_detail(self):
        t = hunt_map.target_detail(self.index(), 'xss', 'https://app.example.test/search?q=9#frag')
        self.assertEqual(t['target'], 'https://app.example.test/search')
        self.assertEqual(t['attempts_total'], 3)
        self.assertEqual(t['attempts'][0]['timestamp'], '2026-12-01T00:03:00Z')
        self.assertEqual(t['attempts'][1]['payload'], '<img src=x onerror=alert(1)>')
        self.assertEqual([c['surface_key'] for c in t['coverage']], ['GET /search'])
        # MapStore entries on the same endpoint, query strings aside.
        self.assertEqual([e['title'] for e in t['map']], ['Search reflects into a script block', 'Search output is encoded'])

    def test_bbh_failure_keeps_cards(self):
        hunt = hunt_map.HuntMap(lambda: (self.root, None, 'r1'), app.read_file, app.ledger, app.coverage, app.map_entries,
                                bbh='/fake/bbh', home=self.tmp.name, runner=board_runner([], returncode=1))
        d = hunt_map.class_detail(hunt.index(self.root, ACME), 'xss')
        self.assertEqual(d['bypass'], {'available': False, 'reason': 'bbh_failed'})
        self.assertEqual(d['controls'][0]['id'], 'app-csp')
        self.assertIsNone(d['controls'][0]['board'])
        self.assertEqual(hunt_map.overview(hunt.index(self.root, ACME))['classes']['xss']['verdict'], 'close')  # the gadget still counts

    def test_no_controls_means_no_bbh_call(self):
        self.assertEqual(self.index(GLOBEX).bypass['reason'], 'no_controls')
        self.assertEqual(self.calls, [])

    def test_cache_and_refresh(self):
        first = self.index()
        self.assertIs(self.index(), first)
        self.assertIsNot(self.hunt.index(self.root, ACME, refresh=True), first)
        self.assertEqual(len(self.calls), 2)

    def test_program_names_are_checked(self):
        for program in ('web_bounty/acme-alias', 'web_bounty/../web_bounty/acme-demo', 'binaries/acme-demo', 'web_bounty/_x', 'acme-demo', 'web_bounty/'):
            self.assertIsNone(self.index(program), program)


class HuntHttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = make_root(Path(cls.tmp.name) / 'data')
        cls.server = app.make_server(cls.root, port=0)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def get(self, path):
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=20)
        conn.request('GET', path)
        response = conn.getresponse()
        body = json.loads(response.read())
        conn.close()
        return response.status, body

    def test_overview(self):
        status, body = self.get(f'/api/hunt?program={ACME}&program={GLOBEX}&program=web_bounty/acme-alias')
        self.assertEqual(status, 200)
        acme, globex, alias = body['programs']
        self.assertEqual(acme['classes']['ssrf']['verdict'], 'found')
        self.assertEqual(acme['bypass'], {'available': False, 'reason': 'bbh_disabled'})
        self.assertEqual(globex['classes']['xss']['attempts'], 2)
        self.assertEqual(alias, {'program': 'web_bounty/acme-alias', 'missing': True})

    def test_class_and_target(self):
        status, body = self.get(f'/api/hunt/class?program={ACME}&class=xss')
        self.assertEqual(status, 200)
        self.assertEqual(body['controls'][0]['id'], 'app-csp')
        status, body = self.get(f'/api/hunt/target?program={ACME}&class=xss&target=https%3A%2F%2Fapp.example.test%2Fsearch')
        self.assertEqual((status, body['attempts_total']), (200, 3))

    def test_refusals(self):
        for path, code in ((f'/api/hunt?program={ACME}&program={ACME}', 400),
                           ('/api/hunt?' + '&'.join(f'program=web_bounty/p{i}' for i in range(25)), 400),
                           (f'/api/hunt/class?program={ACME}&class=XSS', 400),
                           (f'/api/hunt/class?program={ACME}', 400),
                           (f'/api/hunt/target?program={ACME}&class=xss', 400),
                           ('/api/hunt/class?program=web_bounty/nope&class=xss', 404),
                           ('/api/hunt/class?program=web_bounty/..&class=xss', 404)):
            self.assertEqual(self.get(path)[0], code, path)

    def test_empty_set(self):
        self.assertEqual(self.get('/api/hunt'), (200, {'root_instance': self.get('/api/hunt')[1]['root_instance'], 'programs': [], 'cache_seconds': 60}))


class HuntSetPreferenceTest(unittest.TestCase):
    def test_validation(self):
        key = 'bounty-board-hunt-set'
        user_preferences.validate({key: json.dumps([ACME, GLOBEX])})
        user_preferences.validate({key: '[]'})
        for bad in ('{}', json.dumps([ACME, ACME]), json.dumps([''] ), json.dumps([1]), json.dumps([f'p{i}' for i in range(25)]), 'nope'):
            with self.assertRaises(ValueError, msg=bad):
                user_preferences.validate({key: bad})


if __name__ == '__main__':
    unittest.main()
