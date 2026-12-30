"""Agent connect with a fake herdr (tests/fake_herdr.py). Never the real Herdr, never a real agent."""
import http.client
import json
import os
import re
import shutil
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import terminal_connect as tc  # noqa: E402
import terminal_sandbox as sb  # noqa: E402
import terminal_service as ts  # noqa: E402
from tests import fake_herdr  # noqa: E402
from tests import terminal_fixture as fx  # noqa: E402
from tests.terminal_ws_client import Client  # noqa: E402

BOARD = '127.0.0.1:18903'
ORIGIN = f'http://{BOARD}'
FAKE_HERDR = Path(__file__).resolve().parent / 'fake_herdr.py'


def agent(pane, terminal, ref, status, seq, cwd=None, foreground=None, kind='claude', title='Claude Code'):
    item = {'agent': kind, 'agent_session': {'agent': kind, 'kind': 'id' if kind == 'claude' else 'path',
                                             'source': f'herdr:{kind}', 'value': ref},
            'agent_status': status, 'focused': False, 'pane_id': pane, 'revision': 1, 'state_change_seq': seq,
            'tab_id': 'w1:t1', 'terminal_id': terminal, 'terminal_title': title, 'terminal_title_stripped': title,
            'workspace_id': 'w1'}
    if cwd is not None:
        item['cwd'] = cwd
    if foreground is not None:
        item['foreground_cwd'] = foreground
    return item


class ConnectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = fx.tmp_base('connect')
        cls.root = fx.make_root(cls.base)
        program = os.path.realpath(cls.root / fx.FAMILY / fx.PROGRAM)
        lane = os.path.join(program, fx.LANE)
        cls.state = cls.base / 'herdr-state.json'
        cls.log = cls.base / 'herdr-log.jsonl'
        cls.agents = [
            agent('w1:p1', 'term_a1', 'uuid-a', 'working', 10, cwd='/somewhere', foreground=lane),
            agent('w1:p2', 'term_b2', '/home/u/.omp/sessions/b.jsonl', 'idle', 30, cwd=lane + '/reports/D1-sqli-login', kind='omp'),
            agent('w1:p3', 'term_c3', 'uuid-c', 'blocked', 5, foreground=program),
            agent('w1:p4', 'term_d4', 'uuid-d', 'done', 50, foreground=program + '/web2'),   # sibling of the lane, not inside it
            agent('w1:p5', 'term_e5', 'uuid-e', 'idle', 40, foreground=os.path.join(os.path.realpath(cls.root), fx.FAMILY, 'other', 'web')),
            agent('w1:p6', 'term_f6', 'uuid-f', 'idle', 60, foreground='/etc'),
            agent('w1:p7', 'term_g7', 'uuid-g', 'idle', 20, foreground=lane, title='evil\x1b]0;x\x07‮title'),
            agent('w1:p8', 'term_h8', 'uuid-h', 'idle', 45, foreground=lane + '2'),       # string prefix of the lane only
            agent('w1:p9', 'term_i9', 'uuid-i', 'idle', 1, foreground=lane),
        ]
        cls.write_state(cls.agents, busy=['w1:p9'])
        env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'FAKE_HERDR_STATE': str(cls.state),
               'FAKE_HERDR_LOG': str(cls.log), 'FAKE_HERDR_SOCKET': str(cls.base / 'herdr.sock'),
               'TERM': 'xterm-256color', 'LANG': 'C.UTF-8'}
        cls.api = fake_herdr.serve_api(cls.state, cls.log, cls.base / 'herdr.sock')
        cls.hub = tc.ConnectHub(enabled=True, root=cls.root, herdr=tc.Herdr(FAKE_HERDR, 'test-session', env=env),
                                max_sessions=2, grace=0.5, pty_env=env, claude_projects=cls.base / 'claude-projects')
        cls.server = ts.make_service(cls.root, port=0, allowed_origins=[ORIGIN], allowed_users=['ryu@example.test'],
                                     state_dir=cls.base / 'state', backend=sb.LocalBackend(cls.base / 'local'),
                                     reap_interval=0, min_free_memory=0, agent_connect=cls.hub)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def write_state(cls, agents, busy=()):
        cls.state.write_text(json.dumps({'agents': agents, 'busy': list(busy)}))

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.api.shutdown()
        cls.api.server_close()
        shutil.rmtree(cls.base, ignore_errors=True)

    def setUp(self):
        if self.log.exists():
            self.log.unlink()

    def tearDown(self):
        self.hub.close()
        self.write_state(self.agents, busy=['w1:p9'])

    def get(self, query, tailnet=True):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=30)
        headers = {'Host': BOARD, 'Origin': ORIGIN}
        if tailnet:
            headers['Tailscale-User-Login'] = 'ryu@example.test'
        conn.request('GET', '/terminal/api/agents/active?' + urlencode(query), headers=headers)
        response = conn.getresponse()
        payload = json.loads(response.read())
        conn.close()
        return response.status, payload

    def post(self, path, body, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=30)
        h = {'Host': BOARD, 'Origin': ORIGIN, 'Content-Type': 'application/json',
             'X-Requested-With': 'Bounty-Board', 'Tailscale-User-Login': 'ryu@example.test'}
        if headers:
            h.update(headers)
        conn.request('POST', path, json.dumps(body), h)
        response = conn.getresponse()
        payload = json.loads(response.read())
        conn.close()
        return response.status, payload

    def status(self, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=30)
        h = {'Host': BOARD, 'Tailscale-User-Login': 'ryu@example.test'}
        if headers:
            h.update(headers)
        conn.request('GET', '/terminal/api/status', headers=h)
        response = conn.getresponse()
        payload = json.loads(response.read())
        conn.close()
        return response.status, payload

    def set_state(self, **changes):
        data = json.loads(self.state.read_text())
        data.update(changes)
        self.state.write_text(json.dumps(data))

    def ws(self, pane, terminal, ref, origin=ORIGIN):
        headers = {'Host': BOARD, 'Origin': origin, 'Tailscale-User-Login': 'ryu@example.test'}
        query = urlencode({'kind': 'connect', 'pane': pane, 'terminal_id': terminal, 'session_ref': ref})
        return Client(self.port, f'/terminal/ws?{query}', headers)

    def log_entries(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines() if line.strip()]

    # -- listing -------------------------------------------------------------------
    def test_active_for_a_report_matches_lane_then_program(self):
        status, payload = self.get(fx.selector())
        self.assertEqual(status, 200)
        self.assertTrue(payload['enabled'])
        items = payload['agents']
        self.assertEqual([i['pane_id'] for i in items], ['w1:p1', 'w1:p3', 'w1:p8', 'w1:p2', 'w1:p7', 'w1:p9', 'w1:p4'])
        match = {i['pane_id']: i['match'] for i in items}
        # p8's folder name starts with the lane's name (web2 vs web): program, never lane.
        self.assertEqual(match, {'w1:p1': 'lane', 'w1:p2': 'lane', 'w1:p3': 'program', 'w1:p4': 'program',
                                 'w1:p7': 'lane', 'w1:p8': 'program', 'w1:p9': 'lane'})
        first = items[0]
        self.assertEqual(set(first), {'pane_id', 'terminal_id', 'session_ref', 'agent', 'status', 'cwd_relative', 'title',
                                      'state_change_seq', 'match', 'author_match', 'label', 'unsafe_chars', 'connected'})
        self.assertEqual(first['cwd_relative'], f'{fx.FAMILY}/{fx.PROGRAM}/{fx.LANE}')  # foreground_cwd wins over cwd
        self.assertEqual(items[3]['session_ref'], '/home/u/.omp/sessions/b.jsonl')
        evil = [i for i in items if i['pane_id'] == 'w1:p7'][0]
        self.assertEqual(evil['title'], 'evil\\x1b]0;x\\x07\\u202etitle')
        self.assertTrue(evil['unsafe_chars'])
        self.assertFalse(first['unsafe_chars'])

    def test_writer_recorded_in_the_ledger_is_marked_and_listed_first(self):
        """BBH records the agent that added the finding (ledger ``agent_session``); the scoped list puts that
        agent first even when its working directory is outside the program."""
        ledger_path = self.root / fx.FAMILY / fx.PROGRAM / fx.LANE / 'ledgers/ledger.json'
        original = ledger_path.read_text()

        def record(**by_fid):
            ledger = json.loads(original)
            for finding in ledger['findings']:
                if finding['fid'] in by_fid:
                    finding['agent_session'] = by_fid[finding['fid']]
            ledger_path.write_text(json.dumps(ledger))
        try:
            # Exact session id (p5 works in another program: listed anyway, first).
            record(D10={'cli': 'claude', 'id': 'uuid-e', 'herdr_session': 'test-session', 'pane_id': 'w1:p5',
                        'recorded_at': '2026-12-11T00:00:00Z'})
            status, payload = self.get(fx.selector(fx.SECOND))
            self.assertEqual(status, 200)
            first = payload['agents'][0]
            self.assertEqual((first['pane_id'], first['match'], first['author_match']), ('w1:p5', 'author', 'session'))
            self.assertEqual([i['pane_id'] for i in payload['agents'] if i['author_match']], ['w1:p5'])
            self.assertEqual(payload['author'], {'cli': 'claude', 'pane_id': 'w1:p5', 'herdr_session': 'test-session',
                                                 'recorded_at': '2026-12-11T00:00:00Z', 'has_session_id': True,
                                                 'running': True, 'match': 'session', 'other_herdr_session': False,
                                                 'cli_recorded': True})
            # Only a pane (OMP has no session id in its environment): a hint, same CLI required.
            record(D1={'cli': 'omp', 'pane_id': 'w1:p2', 'herdr_session': 'test-session'})
            status, payload = self.get(fx.selector())
            self.assertEqual((payload['agents'][0]['pane_id'], payload['agents'][0]['author_match']), ('w1:p2', 'pane'))
            self.assertEqual(payload['author']['match'], 'pane')
            record(D1={'cli': 'claude', 'pane_id': 'w1:p2', 'herdr_session': 'test-session'})   # p2 runs OMP
            status, payload = self.get(fx.selector())
            self.assertFalse(any(i['author_match'] for i in payload['agents']))
            self.assertFalse(payload['author']['running'])
            # The session id wins over another agent in the recorded pane, which stays a hint after it.
            record(D1={'cli': 'claude', 'id': 'uuid-c', 'pane_id': 'w1:p1', 'herdr_session': 'test-session'})
            status, payload = self.get(fx.selector())
            self.assertEqual([(i['pane_id'], i['author_match']) for i in payload['agents'][:2]], [('w1:p3', 'session'), ('w1:p1', 'pane')])
            # A pane without the Herdr session it belongs to is no match (review).
            record(D1={'cli': 'omp', 'pane_id': 'w1:p2'})
            status, payload = self.get(fx.selector())
            self.assertFalse(any(i['author_match'] for i in payload['agents']))
            # No CLI recorded (BBH records it only for Claude): a pane hint for any CLI, and the response says so.
            record(D1={'pane_id': 'w1:p2', 'herdr_session': 'test-session'})
            status, payload = self.get(fx.selector())
            self.assertEqual((payload['agents'][0]['pane_id'], payload['agents'][0]['author_match']), ('w1:p2', 'pane'))
            self.assertFalse(payload['author']['cli_recorded'])
            # Recorded in another Herdr session: its pane ids mean nothing here.
            record(D1={'cli': 'claude', 'pane_id': 'w1:p1', 'herdr_session': 'other-session'})
            status, payload = self.get(fx.selector())
            self.assertFalse(any(i['author_match'] for i in payload['agents']))
            self.assertEqual((payload['author']['running'], payload['author']['other_herdr_session']), (False, True))
            # Gone: recorded, not running.
            record(D1={'cli': 'claude', 'id': 'uuid-gone', 'pane_id': 'w1:p99', 'herdr_session': 'test-session'})
            status, payload = self.get(fx.selector())
            self.assertEqual((payload['author']['running'], payload['author']['match']), (False, None))
            self.assertEqual([i['match'] for i in payload['agents'] if i['match'] == 'author'], [])
            # Agent-written data: odd shapes and characters are dropped, never echoed raw.
            for bad in ('w1:p1', ['w1:p1'], {'pane_id': 'w1:p1\x1b[2J'}, {'cli': 'claude'}, {'id': 'x' * 2000}):
                record(D1=bad)
                status, payload = self.get(fx.selector())
                self.assertEqual(status, 200)
                self.assertIsNone(payload['author'], bad)
                self.assertFalse(any(i['author_match'] for i in payload['agents']))
            record(D1={'cli': 'Claude Code', 'pane_id': 'w1:p1', 'recorded_at': 'now\u202e'})
            status, payload = self.get(fx.selector())
            self.assertIsNone(payload['author']['cli'])
            self.assertEqual(payload['author']['recorded_at'], None)
            # No record, or a report that maps to no finding: no author.
            ledger_path.write_text(original)
            self.assertIsNone(self.get(fx.selector())[1]['author'])
            self.assertIsNone(self.get(fx.selector(fx.NAVIGATION))[1]['author'])
        finally:
            ledger_path.write_text(original)

    def test_herdr_agents_can_be_named_in_the_board(self):
        labels = self.base / 'labels.json'
        hub = tc.ConnectHub(enabled=True, root=self.root, herdr=self.hub.herdr, labels_path=labels)
        self.assertEqual(hub.set_label({'terminal_id': 'term_a1', 'name': ' Recon lead '}), {'terminal_id': 'term_a1', 'name': 'Recon lead'})
        self.assertEqual(oct(os.stat(labels).st_mode & 0o777), '0o600')
        items = {i['terminal_id']: i for i in hub.items()}
        self.assertEqual((items['term_a1']['label'], items['term_b2']['label']), ('Recon lead', ''))
        again = tc.ConnectHub(enabled=True, root=self.root, herdr=self.hub.herdr, labels_path=labels)
        self.assertEqual(again.labels, {'term_a1': 'Recon lead'}, 'kept across a restart')
        self.assertEqual(again.set_label({'terminal_id': 'term_a1', 'name': ''})['name'], '')
        self.assertEqual(again.labels, {})
        for bad in ({'terminal_id': '../x', 'name': 'a'}, {'terminal_id': 'term_a1', 'name': 'x' * 81},
                    {'terminal_id': 'term_a1', 'name': 'a\u202eb'}, {'terminal_id': 'term_a1'}):
            with self.assertRaises(tc.ConnectError):
                again.set_label(bad)
        status, payload = again.handle_post('/api/agents/label', {'terminal_id': 'term_a1', 'name': 'x'})
        self.assertEqual(status, 200)
        self.assertIsNone(again.handle_post('/api/other', {}))
        with self.assertRaises(tc.ConnectError):
            tc.ConnectHub(enabled=True, root=self.root, herdr=self.hub.herdr).set_label({'terminal_id': 'term_a1', 'name': 'x'})

    def test_active_all_and_paths_outside_the_root(self):
        status, payload = self.get({'all': '1'})
        self.assertEqual(status, 200)
        items = {i['pane_id']: i for i in payload['agents']}
        self.assertEqual(len(items), len(self.agents))
        self.assertIsNone(items['w1:p6']['cwd_relative'])
        self.assertEqual(items['w1:p5']['cwd_relative'], f'{fx.FAMILY}/other/web')
        self.assertIsNone(items['w1:p6']['match'])
        self.assertEqual(self.get({'all': '1', 'x': '2'})[0], 400)
        self.assertEqual(self.get(fx.selector(), tailnet=False)[0], 401)
        self.assertEqual(self.get({**fx.selector(), 'lane': 'missing-lane'})[0], 404)

    def test_herdr_failure_is_a_plain_error(self):
        self.state.write_text('not json')
        status, payload = self.get(fx.selector())
        self.assertEqual((status, payload['error']), (502, 'herdr_failed'))

    # -- spawn (non-sandbox Herdr agents) ---------------------------------------------
    LANE = {'family': fx.FAMILY, 'program': fx.PROGRAM, 'lane': fx.LANE}

    def argvs(self, *command):
        """Herdr commands so far, without the session flag; only those that start with ``command``."""
        calls = [e['argv'][2:] for e in self.log_entries() if 'argv' in e]
        return [argv for argv in calls if argv[:len(command)] == list(command)]

    def spawn(self, **body):
        if 'lane' not in body:
            body.setdefault('selector', fx.selector())
        return self.post('/terminal/api/agents/spawn', {'kind': 'claude', **body})

    def test_spawn_makes_the_programs_workspace_with_a_tab_named_after_the_finding(self):
        packet = os.path.realpath(self.root / fx.FAMILY / fx.PROGRAM / fx.LANE / 'reports/D1-sqli-login')
        status, payload = self.spawn(prompt='Check the report')
        self.assertEqual(status, 200, payload)
        name = f'{fx.PROGRAM}-d1'
        self.assertEqual({k: payload[k] for k in ('name', 'workspace_id', 'workspace', 'tab', 'prompted', 'warning')},
                         {'name': name, 'workspace_id': 'w2', 'workspace': fx.PROGRAM, 'tab': 'D1 SQLi', 'prompted': True, 'warning': None})
        item = payload['agent']
        self.assertEqual((item['pane_id'], item['terminal_id'], item['session_ref'], item['agent'], item['status']),
                         ('w2:p1', 'term_s2', 'claude-spawn-1', 'claude', 'idle'))
        self.assertEqual(item['cwd_relative'], f'{fx.FAMILY}/{fx.PROGRAM}/{fx.LANE}/reports/D1-sqli-login')
        self.assertEqual(item['match'], 'lane')
        self.assertEqual(self.argvs('workspace', 'create'), [['workspace', 'create', '--cwd', packet, '--label', fx.PROGRAM, '--no-focus']])
        self.assertEqual(self.argvs('tab'), [['tab', 'rename', 'w2:t1', 'D1 SQLi']])
        self.assertEqual(self.argvs('agent', 'start'), [['agent', 'start', name, '--kind', 'claude', '--pane', 'w2:p1']])
        self.assertEqual(self.argvs('agent', 'prompt'), [['agent', 'prompt', name, 'Check the report']])
        status, active = self.get(fx.selector())
        self.assertEqual(status, 200)
        self.assertTrue(any(i['pane_id'] == 'w2:p1' and i['match'] == 'lane' and i['session_ref'] == 'claude-spawn-1'
                            for i in active['agents']))
        client = self.ws('w2:p1', 'term_s2', 'claude-spawn-1')
        try:
            self.assertEqual(client.status, 101)
            client.wait_output('ATTACHED w2:p1')
        finally:
            client.close()
        # The next ones are tabs beside it: the same finding again, and the lane, which has no finding to be named after.
        status, second = self.spawn()
        self.assertEqual((status, second['name'], second['workspace_id'], second['tab'], second['agent']['pane_id']),
                         (200, f'{name}-2', 'w2', 'D1 SQLi', 'w2:p2'), second)
        status, third = self.spawn(lane=self.LANE, kind='omp')
        self.assertEqual((status, third['name'], third['workspace_id'], third['tab'], third['agent']['cwd_relative']),
                         (200, f'{fx.PROGRAM}-omp', 'w2', 'omp', f'{fx.FAMILY}/{fx.PROGRAM}/{fx.LANE}'), third)
        self.assertEqual(len(self.argvs('workspace', 'create')), 1)
        self.assertEqual([argv[2:4] for argv in self.argvs('tab', 'create')], [['--workspace', 'w2']] * 2)
        # A typed name is the agent's and the tab's.
        status, typed = self.spawn(name='helper')
        self.assertEqual((status, typed['name'], typed['tab'], typed['workspace_id']), (200, 'helper', 'helper', 'w2'))

    def test_spawn_finds_the_workspace_ryu_already_has(self):
        program = os.path.realpath(self.root / fx.FAMILY / fx.PROGRAM)
        pane = lambda ident, cwd: {'pane_id': f'{ident}:p1', 'tab_id': f'{ident}:t1', 'workspace_id': ident, 'terminal_id': f't{ident}', 'cwd': cwd}
        named, typo, later = ({'workspace_id': 'w5', 'label': fx.PROGRAM.upper()}, {'workspace_id': 'w6', 'label': 'syntetic'},
                              {'workspace_id': 'w7', 'label': 'board-claude-b6e7da'})
        mixed, sibling = {'workspace_id': 'w8', 'label': 'general'}, {'workspace_id': 'w9', 'label': 'other'}
        shells = [pane('w5', '/etc'), pane('w6', program + '/web'), pane('w7', program), pane('w8', program), {**pane('w8', '/etc'), 'pane_id': 'w8:p2'},
                  pane('w9', program + '2/web')]
        for spaces, want in (([mixed, sibling, later, typo, named], 'w5'),   # its name wins, wherever its panes are
                             ([mixed, sibling, typo, later], 'w6'),          # a typo: the first one working in the folder
                             ([mixed, sibling], 'w10')):                     # half a workspace, or a folder that only starts alike, is not it
            with self.subTest(want=want):
                self.write_state([])
                self.set_state(workspaces=spaces, shell_panes=shells)
                status, payload = self.spawn()
                self.assertEqual((status, payload['workspace_id'], payload['tab']), (200, want, 'D1 SQLi'), payload)

    def test_program_and_agent_names(self):
        for folder, name in (('pinterest', 'pinterest'), ('sumsub-mbb-og', 'sumsub'), ('paddle-com-public-bug-bounty-program', 'paddle'),
                             ('neon_bbp', 'neon'), ('nord-security-mbb', 'nord-security'), ('files.com', 'files.com'), ('program', 'program')):
            self.assertEqual(tc.short_program(folder), name)
        for program in ('sumsub-mbb-og', '1password', 'x' * 60, '\u30c6\u30b9\u30c8'):
            for name in tc.auto_names(program, 'D20'):
                self.assertTrue(tc.SPAWN_NAME_RE.fullmatch(name), name)
        self.assertEqual(tc.finding_topic('D7', None), 'D7')
        self.assertEqual(tc.finding_topic('D7', {'class_name': 'unknown'}), 'D7')

    def test_two_spawns_at_once_share_one_new_workspace(self):
        herdr, calls = self.hub.herdr, []
        listed = herdr.find_workspace

        def slow(program):
            found = listed(program)
            time.sleep(0.3)
            return found
        with mock.patch.object(herdr, 'find_workspace', slow):
            threads = [threading.Thread(target=lambda: calls.append(herdr.open_tab('/etc', 'x', '/data/fresh-bbp'))) for _ in range(2)]
            [t.start() for t in threads]
            [t.join() for t in threads]
        self.assertEqual([c['workspace'] for c in calls], ['fresh', 'fresh'])
        self.assertEqual(len({c['workspace_id'] for c in calls}), 1)
        self.assertEqual(len(self.argvs('workspace', 'create')), 1)

    def test_spawn_prompt_warning_and_failure_cleanup(self):
        self.assertEqual(self.spawn(name='same-name')[0], 200)
        # A typed name that is taken is 409 agent_name_taken, and only the tab made for it is closed again.
        status, duplicate = self.spawn(name='same-name')
        self.assertEqual((status, duplicate['error']), (409, 'agent_name_taken'))
        self.assertEqual(self.argvs('tab', 'close'), [['tab', 'close', 'w2:t2']])
        # A first prompt that Herdr refuses still leaves the agent running, with a warning.
        self.set_state(prompt_error={'code': 'agent_blocked', 'message': 'blocked'})
        status, payload = self.spawn(name='prompt-refused', prompt='Do the thing')
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload['prompted'], False)
        self.assertIn('first prompt was not sent', payload['warning'])
        self.assertIn('waiting at a prompt', payload['warning'])
        self.assertIn(payload['agent']['pane_id'], [i['pane_id'] for i in self.get(fx.selector())[1]['agents']])
        # A tab Herdr will not rename still gets its agent; the answer says what the tab is called.
        self.write_state([])
        self.set_state(rename_error={'code': 'nope', 'message': 'x'})
        status, payload = self.spawn()
        self.assertEqual((status, payload['tab']), (200, '1'), payload)
        # A failed agent start is 502 and closes its tab, and with it a workspace made for it.
        self.write_state([])
        self.set_state(start_error={'code': 'agent_not_ready', 'message': 'blocked during startup'})
        status, payload = self.spawn(name='blocked-one')
        self.assertEqual((status, payload['error']), (502, 'spawn_failed'))
        left = json.loads(self.state.read_text())
        self.assertEqual((left['workspaces'], left['shell_panes'], left['agents']), ([], [], []))
        # Herdr refusing the tab is an error, and nothing was started.
        started = len(self.argvs('agent', 'start'))
        self.set_state(workspaces=[{'workspace_id': 'w5', 'label': fx.PROGRAM}], tab_error={'code': 'workspace_not_found', 'message': 'x'})
        status, payload = self.spawn()
        self.assertEqual((status, payload['error']), (502, 'spawn_failed'))
        self.assertIn('workspace_not_found', payload['message'])
        self.assertEqual(len(self.argvs('agent', 'start')), started)

    def test_spawn_validation(self):
        bad = [
            ({'selector': fx.selector(), 'kind': 'claude', 'lane': {'family': fx.FAMILY, 'program': fx.PROGRAM, 'lane': fx.LANE}}, 400, 'bad_request'),
            ({'selector': fx.selector()}, 400, 'bad_request'),
            ({'selector': fx.selector(), 'kind': 'vim'}, 400, 'bad_kind'),
            ({'selector': fx.selector(), 'kind': 'claude', 'name': 'Bad Name'}, 400, 'bad_name'),
            ({'selector': fx.selector(), 'kind': 'claude', 'prompt': ''}, 400, 'bad_prompt'),
            ({'selector': fx.selector(), 'kind': 'claude', 'prompt': 'x' * (8 * 1024 + 1)}, 400, 'bad_prompt'),
            ({'selector': fx.selector(), 'kind': 'claude', 'prompt': 'bad\u202egem'}, 400, 'unsafe_chars'),
            ({'lane': {'family': '../x', 'program': fx.PROGRAM, 'lane': fx.LANE}, 'kind': 'claude'}, 400, 'bad_lane'),
            ({'lane': {'family': fx.FAMILY, 'program': fx.PROGRAM, 'lane': 'missing'}, 'kind': 'claude'}, 404, 'lane_not_found'),
            ({'selector': fx.selector(fx.NAVIGATION), 'kind': 'claude'}, 409, 'not_in_packet'),
            ({'selector': fx.selector('D1-missing/x.md'), 'kind': 'claude'}, 404, 'report_not_found'),
            ({'selector': fx.selector(), 'kind': 'claude', 'extra': 1}, 400, 'bad_request'),
        ]
        for body, code, error in bad:
            with self.subTest(body=body):
                status, payload = self.post('/terminal/api/agents/spawn', body)
                self.assertEqual((status, payload['error']), (code, error))
        self.assertFalse(self.argvs('workspace', 'create') + self.argvs('tab', 'create'))

    def test_spawn_ip_allowlist_localhost_and_tailscale_only(self):
        for ip in ('127.0.0.1', '::1', '100.64.0.7', '100.127.255.254', 'fd7a:115c:a1e0::7', '::ffff:100.64.0.7'):
            with self.subTest(allowed=ip):
                self.assertTrue(self.status({'X-Forwarded-For': ip})[1]['agent_spawn'])
        for ip in ('203.0.113.9', '10.0.0.1', '192.168.1.5', '100.64.0.5, 203.0.113.9', 'not-an-ip', '100.64.0.7:443', ''):
            with self.subTest(refused=ip):
                self.assertFalse(self.status({'X-Forwarded-For': ip})[1]['agent_spawn'])
                status, payload = self.post('/terminal/api/agents/spawn',
                                            {'selector': fx.selector(), 'kind': 'claude', 'name': 'refused'},
                                            headers={'X-Forwarded-For': ip})
                self.assertEqual((status, payload['error']), (403, 'spawn_forbidden'))
        # The peer (loopback in tests) is allowed without the Serve header; a tailnet client through Serve is allowed.
        self.assertTrue(self.status()[1]['agent_spawn'])
        status, payload = self.post('/terminal/api/agents/spawn', {'selector': fx.selector(), 'kind': 'codex', 'name': 'tailnet-one'},
                                    headers={'X-Forwarded-For': '100.64.0.7'})
        self.assertEqual(status, 200, payload)
        before = len([e for e in self.log_entries() if 'argv' in e])
        status, payload = self.post('/terminal/api/agents/spawn', {'selector': fx.selector(), 'kind': 'codex', 'name': 'far-one'},
                                    headers={'X-Forwarded-For': '203.0.113.9'})
        self.assertEqual((status, payload['error']), (403, 'spawn_forbidden'))
        self.assertEqual(len([e for e in self.log_entries() if 'argv' in e]), before)

    # -- attach ---------------------------------------------------------------------
    def test_the_finished_writer_can_be_read_and_continued(self):
        session, cwd = '0f0e0d0c-1111-4222-8333-444455556666', self.base / 'agent home'
        cwd.mkdir()
        ledger = self.root / fx.FAMILY / fx.PROGRAM / fx.LANE / 'ledgers' / 'ledger.json'
        original = ledger.read_text()
        data = json.loads(original)
        for finding in data['findings']:
            if finding['fid'] == 'D1':
                finding['agent_session'] = {'cli': 'claude', 'id': session, 'pane_id': 'w1:p1', 'herdr_session': 'test-session'}
        folder = self.base / 'claude-projects' / re.sub(r'[^A-Za-z0-9]', '-', str(cwd))
        folder.mkdir(parents=True)
        transcript = folder / f'{session}.jsonl'

        def finished():
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=30)
            conn.request('GET', '/terminal/api/agents/finished?' + urlencode(fx.selector()),
                         headers={'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'})
            response = conn.getresponse()
            payload = json.loads(response.read())
            conn.close()
            return response.status, payload
        resume = lambda **kw: self.post('/terminal/api/agents/resume', {'selector': fx.selector()}, **kw)
        try:
            self.assertEqual(finished(), (200, {'messages': []}), 'no writer recorded')
            ledger.write_text(json.dumps(data))
            self.assertEqual(finished(), (200, {'messages': []}), 'its conversation is not on this host')
            self.assertEqual(resume()[1]['error'], 'no_conversation')
            transcript.write_text(json.dumps({'type': 'assistant', 'cwd': str(cwd), 'timestamp': '2026-12-20T10:00:00Z',
                                              'message': {'role': 'assistant', 'content': 'Report written.'}}) + '\n')
            status, payload = finished()
            self.assertEqual((status, payload['resume'], payload['cli'], payload['messages']),
                             (200, True, 'claude', [{'role': 'agent', 'text': 'Report written.', 'cut': False}]))
            self.assertEqual(resume(headers={'X-Forwarded-For': '203.0.113.9'})[0], 403, 'same address rule as spawning')
            self.assertEqual(self.post('/terminal/api/agents/resume', {'selector': fx.selector(), 'id': 'x'})[0], 400)
            status, payload = resume()
            self.assertEqual((status, payload['agent']['session_ref']), (200, session), payload)
            log = [json.loads(line)['argv'] for line in self.log.read_text().splitlines() if '"argv"' in line]
            self.assertEqual((payload['name'], payload['workspace'], payload['tab']), (f'{fx.PROGRAM}-d1', fx.PROGRAM, 'D1 SQLi'))
            self.assertIn(['--session', 'test-session', 'workspace', 'create', '--cwd', str(cwd), '--label', fx.PROGRAM, '--no-focus'], log)
            self.assertIn(['--session', 'test-session', 'agent', 'start', payload['name'], '--kind', 'claude', '--pane',
                           payload['agent']['pane_id'], '--', '--resume', session], log)
            self.assertFalse(any('prompt' in argv for argv in log), 'nothing is typed into it')
            self.assertEqual(finished(), (200, {'messages': []}), 'running again: attach to it instead')
            self.assertEqual(resume()[1]['error'], 'agent_running')
            state = json.loads(self.state.read_text())
            state.update(agents=[], start_error={'code': 'agent_start_failed', 'message': 'x'})
            self.state.write_text(json.dumps(state))
            self.assertEqual(resume()[1]['error'], 'spawn_failed')
            self.assertIn('close', self.log.read_text().splitlines()[-1], 'the empty tab is closed again')
            shutil.rmtree(cwd)
            self.assertEqual(finished()[1]['resume'], False)
            self.assertEqual(resume()[1]['error'], 'folder_gone')
        finally:
            ledger.write_text(original)

    def test_attach_shared_by_viewers_then_ended_after_grace(self):
        first = self.ws('w1:p1', 'term_a1', 'uuid-a')
        second = None
        try:
            self.assertEqual(first.status, 101)
            first.wait_output('ATTACHED w1:p1')
            hello = [m for m in first.controls if m.get('type') == 'hello'][0]
            self.assertEqual(hello['kind'], 'connect')
            second = self.ws('w1:p1', 'term_a1', 'uuid-a')
            second.wait_output('ATTACHED w1:p1')  # scrollback for the late viewer
            second.send_json({'t': 'in', 'd': 'status please\r'})
            first.wait_output('AGENT-ECHO status please')
            first.send_json({'t': 'resize', 'cols': 90, 'rows': 20})
            second.wait_output('SIZE 90x20')
            size = [m for m in second.controls if m.get('type') == 'size'][-1]
            self.assertEqual((size['cols'], size['rows'], size['yours'], size['viewers']), (90, 20, False, 2))
            first.pump_until(lambda c: any(m.get('type') == 'size' and m['yours'] for m in c.controls))
            self.assertTrue([i for i in self.get(fx.selector())[1]['agents'] if i['pane_id'] == 'w1:p1'][0]['connected'])
        finally:
            first.close()
            if second is not None:
                second.close()
        entries = self.log_entries()
        attaches = [e for e in entries if 'attached' in e]
        self.assertEqual(len(attaches), 1)  # one attach client shared by both viewers
        self.assertIn({'argv': ['--session', 'test-session', 'agent', 'attach', 'w1:p1']}, entries)
        self.assertFalse([e for e in entries if 'argv' in e and '--takeover' in e['argv']])
        pid = attaches[0]['pid']
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and not [e for e in self.log_entries() if e.get('signal')]:
            time.sleep(0.1)
        signals = [e for e in self.log_entries() if e.get('signal')]
        self.assertEqual(signals, [{'pid': pid, 'signal': 'SIGHUP'}])
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and self.hub.sessions:
            time.sleep(0.05)
        self.assertEqual(self.hub.sessions, {})

    def test_viewer_back_within_grace_keeps_the_client(self):
        client = self.ws('w1:p1', 'term_a1', 'uuid-a')
        client.wait_output('ATTACHED')
        client.close()
        time.sleep(0.1)
        again = self.ws('w1:p1', 'term_a1', 'uuid-a')
        try:
            again.wait_output('ATTACHED')
            time.sleep(0.8)  # past the grace: a viewer is attached, so nothing ends
            again.send_json({'t': 'in', 'd': 'still here\r'})
            again.wait_output('AGENT-ECHO still here')
        finally:
            again.close()
        self.assertEqual(len([e for e in self.log_entries() if 'attached' in e]), 1)

    def test_review_r7_grace_end_and_reattach_do_not_race(self):
        client = self.ws('w1:p1', 'term_a1', 'uuid-a')
        try:
            client.wait_output('ATTACHED')
            cs = next(iter(self.hub.sessions.values()))
            self.hub._grace_over(cs)  # a timer that fires while a viewer is attached ends nothing
            self.assertFalse(cs.closed)
            client.send_json({'t': 'in', 'd': 'alive\r'})
            client.wait_output('AGENT-ECHO alive')
        finally:
            client.close()
        deadline = time.monotonic() + 10
        while cs.pty.viewers and time.monotonic() < deadline:
            time.sleep(0.05)
        if cs.grace_timer is not None:
            cs.grace_timer.cancel()
        self.hub._grace_over(cs)
        self.assertTrue(cs.closed)
        again = self.ws('w1:p1', 'term_a1', 'uuid-a')  # a new viewer gets a new client, not the dying one
        try:
            again.wait_output('ATTACHED')
            self.assertIsNot(next(iter(self.hub.sessions.values())), cs)
        finally:
            again.close()

    # -- seen: clearing a finished agent's "done" -------------------------------------
    def herdr_now(self):
        data = json.loads(self.state.read_text())
        return data.get('focused_pane_id'), {a['pane_id']: a['agent_status'] for a in data['agents']}

    def api_calls(self):
        return [(e['api'], e['params'].get('target') or e['params'].get('pane_id')) for e in self.log_entries() if 'api' in e]

    def seen_reply(self, client):
        client.pump_until(lambda c: any(m.get('type') == 'seen' for m in c.controls))
        return next(m for m in client.controls if m.get('type') == 'seen')

    def test_only_a_seen_message_clears_done_and_herdr_focus_goes_back(self):
        self.set_state(focused_pane_id='w1:p2')
        client = self.ws('w1:p4', 'term_d4', 'uuid-d')
        client.wait_output('ATTACHED w1:p4')
        client.send_json({'t': 'resize', 'cols': 90, 'rows': 20})
        client.send_json({'t': 'in', 'd': 'typed\n'})
        client.wait_output('AGENT-ECHO typed')
        self.assertEqual(self.herdr_now()[1]['w1:p4'], 'done', 'an attached view is not a look')
        self.assertEqual(self.api_calls(), [])
        client.send_json({'t': 'seen'})
        self.assertEqual(self.seen_reply(client), {'type': 'seen', 'cleared': True})
        focused, status = self.herdr_now()
        self.assertEqual((focused, status['w1:p4']), ('w1:p2', 'idle'))
        self.assertEqual(self.api_calls(), [('agent.get', 'w1:p4'), ('session.snapshot', None), ('agent.focus', 'w1:p4'), ('pane.focus', 'w1:p2')])
        client.close()

    def test_mark_seen_leaves_other_agents_alone(self):
        herdr = self.hub.herdr
        self.assertFalse(herdr.mark_seen('w1:p1', 'term_a1'), 'working: nothing to clear')
        self.assertEqual(self.api_calls(), [('agent.get', 'w1:p1')], 'and no window moves')
        # Herdr sits on another finished agent nobody has read: going back would clear that one.
        agents = [{**a, 'agent_status': 'done'} if a['pane_id'] == 'w1:p2' else a for a in self.agents]
        self.set_state(agents=agents, focused_pane_id='w1:p2')
        self.assertTrue(herdr.mark_seen('w1:p4', 'term_d4'))
        focused, status = self.herdr_now()
        self.assertEqual((focused, status['w1:p4'], status['w1:p2']), ('w1:p4', 'idle', 'done'))
        # Herdr already sits on the agent itself.
        self.set_state(agents=self.agents, focused_pane_id='w1:p4')
        self.assertTrue(herdr.mark_seen('w1:p4', 'term_d4'))
        self.assertEqual(self.herdr_now()[0], 'w1:p4')

    def test_mark_seen_failures_say_what_failed(self):
        herdr = self.hub.herdr
        def error(pane='w1:p4', terminal='term_d4', **state):
            self.write_state(self.agents)
            self.set_state(focused_pane_id='w1:p2', **state)
            with self.assertRaises(tc.ConnectError) as caught:
                herdr.mark_seen(pane, terminal)
            return caught.exception.code
        self.assertEqual(error(terminal='term_other'), 'agent_gone')
        self.assertEqual(error(pane='w9:p9'), 'agent_gone')
        self.assertEqual(error(api_error={'agent.focus': {'code': 'boom', 'message': 'x'}}), 'herdr_failed')
        self.assertEqual(error(stuck=True), 'not_cleared')
        self.assertEqual(self.herdr_now()[0], 'w1:p2', 'focus went back all the same')
        # Focus that cannot go back is logged, not fatal: the status did clear.
        self.write_state(self.agents)
        self.set_state(focused_pane_id='w1:p2', api_error={'pane.focus': {'code': 'boom', 'message': 'x'}})
        self.assertTrue(herdr.mark_seen('w1:p4', 'term_d4'))
        # A Herdr that restarted elsewhere is found again; one that is gone is an error the viewer sees.
        self.write_state(self.agents)
        herdr.socket_path = str(self.base / 'old.sock')
        self.assertTrue(herdr.mark_seen('w1:p4', 'term_d4'))
        self.write_state(self.agents)
        client = self.ws('w1:p4', 'term_d4', 'uuid-d')
        client.wait_output('ATTACHED w1:p4')
        real = herdr.env
        herdr.env, herdr.socket_path = {**real, 'FAKE_HERDR_SOCKET': str(self.base / 'gone.sock')}, None
        self.addCleanup(setattr, herdr, 'env', real)
        client.send_json({'t': 'seen'})
        reply = self.seen_reply(client)
        self.assertFalse(reply['cleared'])
        self.assertIn('Herdr did not answer', reply['message'])
        client.close()

    def test_reused_pane_id_is_refused(self):
        client = self.ws('w1:p1', 'term_OLD', 'uuid-a')
        try:
            client.pump_until(lambda c: any(m.get('type') == 'error' for m in c.controls))
            error = [m for m in client.controls if m['type'] == 'error'][0]
            self.assertEqual(error['code'], 'agent_gone')
        finally:
            client.close()
        client = self.ws('w1:p1', 'term_a1', 'uuid-OTHER')
        try:
            client.pump_until(lambda c: any(m.get('type') == 'error' for m in c.controls))
        finally:
            client.close()
        self.assertFalse([e for e in self.log_entries() if 'attached' in e])

    def test_attach_failure_reaches_the_viewer(self):
        client = self.ws('w1:p9', 'term_i9', 'uuid-i')
        try:
            client.pump_until(lambda c: any(m.get('type') == 'exit' for m in c.controls))
            out = bytes(client.output).decode()
            self.assertIn('another client is attached', out)
            self.assertIn('Someone else may be attached', out)
        finally:
            client.close()

    def test_cap_and_bad_parameters(self):
        a = self.ws('w1:p1', 'term_a1', 'uuid-a')
        b = self.ws('w1:p2', 'term_b2', '/home/u/.omp/sessions/b.jsonl')
        try:
            a.wait_output('ATTACHED')
            b.wait_output('ATTACHED')
            c = self.ws('w1:p3', 'term_c3', 'uuid-c')
            try:
                c.pump_until(lambda cl: any(m.get('type') == 'error' for m in cl.controls))
                self.assertEqual([m for m in c.controls if m['type'] == 'error'][0]['code'], 'too_many_connections')
            finally:
                c.close()
        finally:
            a.close()
            b.close()
        bad = self.ws('w1:p1; rm', 'term_a1', 'uuid-a')
        self.assertEqual(bad.status, 400)
        bad.close()
        wrong_origin = self.ws('w1:p1', 'term_a1', 'uuid-a', origin='https://evil.example')
        self.assertEqual(wrong_origin.status, 403)
        wrong_origin.close()


class ConnectOffTests(unittest.TestCase):
    def test_off_by_default(self):
        base = fx.tmp_base('connectoff')
        root = fx.make_root(base)
        server = ts.make_service(root, port=0, allowed_origins=[ORIGIN], allowed_users=['ryu@example.test'],
                                 state_dir=base / 'state', backend=sb.LocalBackend(base / 'local'), reap_interval=0,
                                 min_free_memory=0)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
            conn.request('GET', '/terminal/api/agents/active?' + urlencode(fx.selector()),
                         headers={'Host': BOARD, 'Tailscale-User-Login': 'ryu@example.test'})
            response = conn.getresponse()
            self.assertEqual((response.status, json.loads(response.read())), (200, {'enabled': False, 'agents': []}))
            conn.close()
            client = Client(port, '/terminal/ws?' + urlencode({'kind': 'connect', 'pane': 'w1:p1', 'terminal_id': 't1',
                                                                'session_ref': 'r'}),
                            {'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'})
            try:
                client.pump_until(lambda c: any(m.get('type') == 'error' for m in c.controls))
                self.assertEqual([m for m in client.controls if m['type'] == 'error'][0]['code'], 'agent_connect_disabled')
            finally:
                client.close()
            unknown = Client(port, '/terminal/ws?' + urlencode({**fx.selector(), 'kind': 'other'}),
                             {'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'})
            self.assertEqual(unknown.status, 400)
            unknown.close()
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
            conn.request('GET', '/terminal/api/status', headers={'Host': BOARD, 'Tailscale-User-Login': 'ryu@example.test'})
            response = conn.getresponse()
            status_payload = json.loads(response.read())
            conn.close()
            self.assertEqual((response.status, status_payload['agent_connect'], status_payload['agent_spawn']),
                             (200, False, False))
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
            conn.request('POST', '/terminal/api/agents/spawn',
                         json.dumps({'selector': fx.selector(), 'kind': 'claude'}),
                         {'Host': BOARD, 'Origin': ORIGIN, 'Content-Type': 'application/json',
                          'X-Requested-With': 'Bounty-Board', 'Tailscale-User-Login': 'ryu@example.test'})
            response = conn.getresponse()
            self.assertEqual((response.status, json.loads(response.read())['error']), (409, 'agent_connect_disabled'))
            conn.close()
        finally:
            server.shutdown()
            server.server_close()
            shutil.rmtree(base, ignore_errors=True)

    def test_inside_uses_a_separator_boundary(self):
        self.assertTrue(tc.inside('/a/b', '/a/b'))
        self.assertTrue(tc.inside('/a/b/c', '/a/b'))
        self.assertFalse(tc.inside('/a/bc', '/a/b'))
        self.assertFalse(tc.inside('/a', '/a/b'))


if __name__ == '__main__':
    unittest.main()
