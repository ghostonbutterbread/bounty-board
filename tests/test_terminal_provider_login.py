"""Provider logins (Codex, OMP, OpenCode) for report sandboxes: per-CLI isolated
Homes, interactive login over the terminal WebSocket, copying into sandbox HOME,
and logout. Uses fake provider binaries; no real CLI, login or network."""
import http.client
import json
import os
import shutil
import stat
import sys
import threading
import time
import unittest
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import terminal_agent_cli as cli  # noqa: E402
import terminal_agent_login as login_store  # noqa: E402
import terminal_report_agent as ra  # noqa: E402
import terminal_sandbox as sb  # noqa: E402
import terminal_service as ts  # noqa: E402
from tests import terminal_fixture as fx  # noqa: E402
from tests.terminal_ws_client import Client  # noqa: E402

BOARD = '127.0.0.1:18905'
ORIGIN = f'http://{BOARD}'
FAKE_PROVIDER = Path(__file__).resolve().parent / 'fake_provider_cli.py'
FAKE_CLAUDE = Path(__file__).resolve().parent / 'fake_agent_cli.py'
PROVIDERS = ('codex', 'omp', 'opencode')


class AgentLoginsUnitTests(unittest.TestCase):
    def setUp(self):
        self.base = fx.tmp_base('provider-logins-unit')
        self.root = self.base / 'state' / 'report-agent' / 'logins'
        self.logins = login_store.AgentLogins(self.root)

    def tearDown(self):
        shutil.rmtree(self.base, ignore_errors=True)

    def test_commands_home_and_mark(self):
        self.assertEqual(self.logins.command('codex', '/b/codex'), ['/b/codex', 'login', '--device-auth'])
        self.assertEqual(self.logins.command('omp', '/b/omp'), ['/b/omp', 'login'])
        self.assertEqual(self.logins.command('opencode', '/b/opencode'), ['/b/opencode', 'auth', 'login'])
        with self.assertRaises(ValueError):
            self.logins.command('claude', '/b/claude')
        home = self.logins.prepare_cli('omp')
        env = self.logins.env('omp')
        self.assertEqual(env['HOME'], str(home))
        self.assertEqual(env['CODEX_HOME'], os.path.join(str(home), '.codex'))
        self.assertNotIn('OPENAI_API_KEY', env)
        self.assertNotIn('ANTHROPIC_API_KEY', env)
        self.assertEqual(stat.S_IMODE(os.lstat(home).st_mode), 0o700)

        # No credential files: mark refuses even on exit 0.
        self.assertFalse(self.logins.mark('omp', 0))
        self.assertEqual(self.logins.state('omp')['ready'], False)
        cred = home / '.omp' / 'agent' / 'auth.json'
        cred.parent.mkdir(parents=True)
        cred.write_text('{"fake": true}\n')
        self.assertFalse(self.logins.mark('omp', 1), 'nonzero exit never marks a login')
        self.assertTrue(self.logins.mark('omp', 0))
        state = self.logins.state('omp')
        self.assertEqual((state['ready'], state['reason'], state['editable']), (True, None, True))
        self.assertIsInstance(state['saved_at'], int)
        self.assertEqual(self.logins.files('omp'), {'.omp/agent/auth.json': b'{"fake": true}\n'})
        self.logins.remove('omp')
        self.assertFalse(self.logins.state('omp')['ready'])

    def test_symlink_and_unsafe_homes_are_refused(self):
        outside = self.base / 'outside'
        outside.mkdir()
        (outside / 'keep.txt').write_text('keep\n')
        folder = self.root / 'omp'
        folder.mkdir(parents=True, mode=0o700)
        os.chmod(folder, 0o700)
        os.symlink(outside, folder / 'home')
        with self.assertRaises(ValueError):
            self.logins.prepare_cli('omp')
        # A symlink at the whole CLI folder is refused too and never removed from its target.
        self.logins.remove('omp')
        self.assertTrue((outside / 'keep.txt').exists())
        os.symlink(outside, folder)
        with self.assertRaises(ValueError):
            self.logins.prepare_cli('omp')
        self.assertTrue((outside / 'keep.txt').exists())
        (outside / 'home' / '.omp' / 'agent').mkdir(parents=True)
        (outside / 'home' / '.omp' / 'agent' / 'auth.json').write_text('{}')
        self.assertFalse(self.logins.mark('omp', 0), 'a symlinked CLI folder never gets a ready marker')
        self.assertFalse((outside / 'login.ok').exists())
        self.logins.remove('omp')
        self.assertTrue((outside / 'keep.txt').exists())
        shutil.rmtree(outside / 'home', ignore_errors=True)

    def test_files_skips_symlinks_and_caches_and_caps(self):
        home = self.logins.prepare_cli('opencode')
        good = home / '.local' / 'share' / 'opencode' / 'auth.json'
        good.parent.mkdir(parents=True)
        good.write_text('ok')
        (home / '.config').mkdir()
        (home / '.config' / 'link').symlink_to(self.base / 'outside.txt')
        (self.base / 'outside.txt').write_text('outside')
        (home / '.cache').mkdir()
        (home / '.cache' / 'big').write_text('skip')
        self.assertTrue(self.logins.mark('opencode', 0))
        self.assertEqual(self.logins.files('opencode'), {'.local/share/opencode/auth.json': b'ok'})

    def test_supports_only_provider_clis(self):
        for cli_id in PROVIDERS:
            self.assertTrue(self.logins.supports(cli_id))
        for cli_id in ('claude', 'nope', None, 1):
            self.assertFalse(self.logins.supports(cli_id))


class ProviderServiceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = fx.tmp_base('provider-service')
        cls.root = fx.make_root(cls.base)
        cls.hub = ra.ReportAgentHub(
            enabled=True, root=cls.root, state_dir=cls.base / 'state',
            clis={'claude': str(FAKE_CLAUDE), 'codex': str(FAKE_PROVIDER), 'omp': str(FAKE_PROVIDER), 'opencode': str(FAKE_PROVIDER)},
            stop_grace=1.0, log=lambda _message: None)
        cls.server = ts.make_service(
            cls.root, port=0, allowed_origins=[ORIGIN], allowed_users=['ryu@example.test'],
            state_dir=cls.base / 'state', backend=sb.LocalBackend(cls.base / 'local'),
            reap_interval=0, min_free_memory=0, report_agent=cls.hub)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.hub.close()
        shutil.rmtree(cls.base, ignore_errors=True)

    def setUp(self):
        for cli_id in PROVIDERS:
            self.hub.logins.remove(cli_id)

    def tearDown(self):
        self.request('POST', '/terminal/api/agent/stop', {'selector': fx.selector()})
        for cli_id in PROVIDERS:
            self.hub.logins.remove(cli_id)

    def request(self, method, path, body=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=60)
        headers = {'Host': BOARD, 'Tailscale-User-Login': 'ryu@example.test', 'Origin': ORIGIN}
        data = json.dumps(body).encode() if body is not None else b''
        if body is not None:
            headers.update({'Content-Type': 'application/json', 'X-Requested-With': 'Bounty-Board'})
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for key, value in headers.items():
            conn.putheader(key, value)
        conn.putheader('Content-Length', str(len(data)))
        conn.endheaders(data)
        response = conn.getresponse()
        text = response.read().decode('utf-8', 'replace')
        conn.close()
        return response.status, json.loads(text)

    def login_ws(self, cli_id):
        headers = {'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'}
        client = Client(self.port, f'/terminal/ws?kind=login&cli={cli_id}', headers)
        self.assertEqual(client.status, 101)
        return client

    def wait_login_ready(self, cli_id, ready=True, limit=10):
        deadline = time.monotonic() + limit
        last = None
        while time.monotonic() < deadline:
            status, payload = self.request('GET', '/terminal/api/agent/config')
            last = payload['logins'][cli_id]
            if last['ready'] is ready:
                return payload
            time.sleep(0.1)
        self.fail(f'{cli_id} login did not become ready={ready}: {last}')

    def test_config_lists_provider_logins(self):
        status, payload = self.request('GET', '/terminal/api/agent/config')
        self.assertEqual(status, 200)
        self.assertEqual(set(payload['logins']), {'claude', 'codex', 'omp', 'opencode'})
        for cli_id in PROVIDERS:
            state = payload['logins'][cli_id]
            self.assertEqual((state['ready'], state['reason'], state['editable']), (False, 'missing', True))
        clis = {c['id']: c for c in payload['clis']}
        for cli_id in PROVIDERS:
            self.assertTrue(clis[cli_id]['available'])
            self.assertTrue(clis[cli_id]['sandbox_ready'])
            self.assertIsNone(clis[cli_id]['reason'])

    def test_start_without_provider_login_reports_login_missing(self):
        for cli_id in PROVIDERS:
            status, payload = self.request('POST', '/terminal/api/agent/start', {
                'selector': fx.selector(), 'cli': cli_id, 'model': 'default',
                'task': {'kind': 'ask', 'text': 'hi'}})
            self.assertEqual((status, payload['error'], payload['reason']), (409, 'login_missing', 'missing'), cli_id)
            self.assertIn(cli.REGISTRY[cli_id].label, payload['message'])

    def test_omp_login_through_pty_then_sandbox_start_and_logout(self):
        client = self.login_ws('omp')
        try:
            client.pump_until(lambda c: any(m.get('type') == 'hello' and m.get('kind') == 'login' for m in c.controls))
            client.wait_output('Type finish')
            client.send_json({'t': 'in', 'd': 'finish\n'})
            client.pump_until(lambda c: any(m.get('type') == 'exit' for m in c.controls))
            self.assertIn('LOGIN-SAVED omp', client.output.decode('utf-8', 'replace'))
            exit_message = [m for m in client.controls if m.get('type') == 'exit'][0]
            self.assertEqual(exit_message['code'], 0)
        finally:
            client.close()
        payload = self.wait_login_ready('omp')
        self.assertTrue(payload['login']['ready'] is False)  # Claude's token is separate.
        self.assertEqual(payload['logins']['omp']['reason'], None)
        self.assertFalse(payload['logins']['codex']['ready'])
        home = self.hub.logins.home('omp')
        self.assertEqual(json.loads((home / '.omp/agent/auth.json').read_text()), {'provider': 'omp', 'fake': True})
        self.assertEqual(stat.S_IMODE(os.lstat(home).st_mode), 0o700)

        status, info = self.request('POST', '/terminal/api/agent/start', {
            'selector': fx.selector(), 'cli': 'omp', 'model': 'default', 'permissions': 'ask',
            'task': {'kind': 'ask', 'text': 'say hi'}})
        self.assertEqual(status, 200, info)
        self.assertEqual(info['cli'], 'omp')
        self.assertIn(info['state'], ('working', 'waiting'))
        # Local backend runs the fake provider; attach and read its HOME check output.
        headers = {'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'}
        attach = Client(self.port, '/terminal/ws?' + urlencode({**fx.selector(), 'kind': 'agent'}), headers)
        try:
            attach.wait_output('READY')
            text = attach.output.decode('utf-8', 'replace')
            self.assertIn('LOGINFILE .omp/agent/auth.json True', text)
            self.assertIn('PROVIDER-KEY-ENV \r\n', text)
        finally:
            attach.close()
        self.request('POST', '/terminal/api/agent/stop', {'selector': fx.selector()})
        self.request('POST', '/terminal/api/agent/stop', {'selector': fx.selector()})

        status, payload = self.request('POST', '/terminal/api/agent/logout', {'cli': 'omp'})
        self.assertEqual(status, 200)
        self.assertEqual((payload['logins']['omp']['ready'], payload['logins']['omp']['reason']), (False, 'missing'))
        self.assertFalse(home.exists())
        status, payload = self.request('POST', '/terminal/api/agent/start', {
            'selector': fx.selector(), 'cli': 'omp', 'model': 'default',
            'task': {'kind': 'ask', 'text': 'hi'}})
        self.assertEqual((status, payload['error']), (409, 'login_missing'))

    def test_codex_and_opencode_login_commands(self):
        for cli_id, credential in (('codex', '.codex/auth.json'),
                                   ('opencode', '.local/share/opencode/auth.json')):
            client = self.login_ws(cli_id)
            try:
                client.pump_until(lambda c: any(m.get('type') == 'hello' for m in c.controls))
                client.wait_output('Type finish')
                client.send_json({'t': 'in', 'd': 'finish\n'})
                client.pump_until(lambda c: any(m.get('type') == 'exit' for m in c.controls))
                self.assertIn(f'LOGIN-SAVED {cli_id}', client.output.decode('utf-8', 'replace'))
            finally:
                client.close()
            payload = self.wait_login_ready(cli_id)
            self.assertTrue(payload['logins'][cli_id]['ready'])
            self.assertTrue((self.hub.logins.home(cli_id) / credential).is_file())
            self.request('POST', '/terminal/api/agent/logout', {'cli': cli_id})
            self.assertFalse(self.wait_login_ready(cli_id, ready=False)['logins'][cli_id]['ready'])

    def test_login_exit_without_credentials_is_not_ready(self):
        client = self.login_ws('omp')
        try:
            client.pump_until(lambda c: any(m.get('type') == 'hello' for m in c.controls))
            client.wait_output('Type finish')
            client.send_json({'t': 'in', 'd': 'nothing\n'})
            client.pump_until(lambda c: any(m.get('type') == 'exit' for m in c.controls))
        finally:
            client.close()
        time.sleep(0.3)
        status, payload = self.request('GET', '/terminal/api/agent/config')
        self.assertEqual((payload['logins']['omp']['ready'], payload['logins']['omp']['reason']), (False, 'missing'))

    def test_login_ws_rejects_claude_and_bad_params(self):
        for query, expected in (('kind=login&cli=claude', 400), ('kind=login&cli=nope', 400),
                                ('kind=login&cli=omp&x=1', 400)):
            headers = {'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'}
            client = Client(self.port, f'/terminal/ws?{query}', headers)
            self.assertEqual(client.status, expected, query)
            client.close()


if __name__ == '__main__':
    unittest.main()
