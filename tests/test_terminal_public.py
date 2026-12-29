"""Public links for sandbox ports (terminal_public.py) with a fake tunnel program: nothing leaves this host."""
import json
import os
import shutil
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import terminal_public as pub  # noqa: E402
import terminal_sandbox as sb  # noqa: E402
import terminal_service as ts  # noqa: E402
from tests import terminal_fixture as fx  # noqa: E402
from tests.test_terminal_ports import AutoAgent, EchoServer, close_all, free_range, wait  # noqa: E402
from tests import test_terminal_service as service  # noqa: E402

FAKE = Path(__file__).resolve().parent / 'fake_tunnel.py'


def programs(base):
    folder = Path(base) / 'bin'
    folder.mkdir(exist_ok=True)
    for name in pub.PROVIDERS:
        shutil.copy(FAKE, folder / name)
    return folder, {name: str(folder / name) for name in pub.PROVIDERS}


def alive(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] != 'Z'
    except OSError:
        return False


class LinkTests(unittest.TestCase):
    def setUp(self):
        self.base = fx.tmp_base('public')
        self.bin, found = programs(self.base)
        self.log, self.changes = [], []
        self.links = pub.PublicLinks(found, self.base / 'home', log=self.log.append)
        self.addCleanup(shutil.rmtree, self.base, True)
        self.addCleanup(self.links.close)

    def open(self, provider='cloudflared', sp='session', port=8000):
        self.links.open(sp, port, 20001, provider, lambda: self.changes.append(1))
        return self.links.links[(sp, port)]

    def test_a_link_opens_and_ends_with_its_process(self):
        for provider, url in (('cloudflared', 'https://quiet-fox-in-snow.trycloudflare.com'), ('ngrok', 'https://quiet-fox-12.ngrok-free.app')):
            with self.subTest(provider=provider):
                link = self.open(provider)
                wait(lambda: self.links.view('session', 8000)['state'] == 'open')
                self.assertEqual(self.links.view('session', 8000), {'provider': provider, 'state': 'open', 'url': url, 'error': None})
                self.assertTrue(self.changes)
                self.assertTrue(self.links.drop('session', 8000))
                wait(lambda: not alive(link.proc.pid))
                self.assertIsNone(self.links.view('session', 8000))
                self.assertEqual(link.view()['url'], None)
        calls = [json.loads(line) for line in (self.bin / 'calls').read_text().splitlines()]
        self.assertEqual(calls[0]['argv'], ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:20001'])
        self.assertEqual(calls[0]['home'], str(self.base / 'home'), 'a named tunnel in ~/.cloudflared cannot get in the way')
        self.assertEqual(calls[1]['argv'][:2], ['http', '127.0.0.1:20001'])
        self.assertEqual(calls[1]['home'], os.environ['HOME'], 'ngrok reads its login on the host')

    def test_failures_say_why_and_never_show_the_programs_own_text(self):
        for mode, provider, text in (('exit', 'cloudflared', 'exit code 3'), ('refuse', 'ngrok', 'another ngrok session'),
                                     ('refuse', 'cloudflared', 'limiting new links')):
            with self.subTest(mode=mode, provider=provider):
                (self.bin / 'mode').write_text(mode)
                self.open(provider)
                wait(lambda: self.links.view('session', 8000)['state'] == 'failed')
                view = self.links.view('session', 8000)
                self.assertIn(text, view['error'])
                self.assertIsNone(view['url'])
        self.assertNotIn('SECRET-LOGIN-TEXT', json.dumps([self.log, view]))

    def test_no_link_in_time_is_a_failure_and_ends_the_program(self):
        for mode in ('silent', 'evil'):   # evil: addresses that only look like the provider's
            with self.subTest(mode=mode), mock.patch.object(pub, 'START_TIMEOUT', 0.8):
                (self.bin / 'mode').write_text(mode)
                link = self.open('ngrok' if mode == 'evil' else 'cloudflared')
                wait(lambda: self.links.view('session', 8000)['state'] == 'failed')
                self.assertIsNone(self.links.view('session', 8000)['url'])
                wait(lambda: not alive(link.proc.pid))

    def test_lookalike_cloudflare_addresses_are_not_taken(self):
        (self.bin / 'mode').write_text('evil')
        link = self.open('cloudflared')
        time.sleep(0.6)
        self.assertEqual((link.state, link.url), ('starting', None))

    def test_limits_and_missing_program(self):
        for port in range(pub.MAX_LINKS):
            self.open(port=port)
        with self.assertRaises(pub.PublicError) as caught:
            self.open(port=99)
        self.assertEqual(caught.exception.code, 'too_many_links')
        self.links.drop('session')
        self.assertEqual(self.links.links, {})
        os.unlink(self.bin / 'ngrok')
        with self.assertRaises(pub.PublicError) as caught:
            self.open('ngrok')
        self.assertEqual(caught.exception.code, 'link_failed')
        with self.assertRaises(pub.PublicError):
            pub.PublicLinks({}, self.base).open('s', 1, 2, 'ngrok', lambda: None)

    def test_flags(self):
        self.assertEqual(pub.parse_flags([f'ngrok={self.bin}/ngrok']), {'ngrok': f'{self.bin}/ngrok'})
        for bad in ('ngrok', 'other=/bin/true', 'ngrok=relative', f'ngrok={self.bin}/missing', f'ngrok={self.base}'):
            with self.assertRaises(ValueError, msg=bad):
                pub.parse_flags([bad])


class PublicServiceTests(unittest.TestCase):
    """POST /api/ports/public on a service with preview ports and a fake tunnel program."""
    request, ws, login = service.ServiceTests.request, service.ServiceTests.ws, service.ServiceTests.login

    @classmethod
    def setUpClass(cls):
        cls.base = fx.tmp_base('public-service')
        cls.root = fx.make_root(cls.base)
        cls.bin, found = programs(cls.base)
        cls.backend = sb.LocalBackend(cls.base / 'local')
        cls.server = ts.make_service(cls.root, port=0, allowed_origins=[service.ORIGIN], allowed_users=['ryu@example.test'],
                                     state_dir=cls.base / 'state', backend=cls.backend, reap_interval=0, min_free_memory=0,
                                     preview_ports=True, ports_range=free_range(), ports_refresh=0, public_links=found)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        shutil.rmtree(cls.base, ignore_errors=True)

    def post(self, **body):
        status, _, payload = self.request('POST', '/terminal/api/ports/public', {'selector': fx.selector(), 'on': True, **body})
        return status, payload

    def test_open_close_and_the_report_folder_question(self):
        self.assertEqual(self.post(port=8000)[1]['error'], 'no_session')
        client, echo = self.ws(fx.selector()), EchoServer()
        try:
            client.pump_until(lambda c: any(m['type'] == 'hello' for m in c.controls))
            session = self.server.manager.get(fx.selector())
            agent = AutoAgent(self.backend.ports_dir(session) / 'ports.sock')
            agent.ports([echo.port])
            client.pump_until(lambda c: any(m['type'] == 'ports' and m['ports'] for m in c.controls))
            report = os.path.realpath(session.mount.path)
            here, code = os.getcwd(), []
            try:   # the "sandbox" server is this process, so its folder is ours
                for folder in (report, os.path.join(report, 'poc-files')):
                    os.makedirs(folder, exist_ok=True)
                    os.chdir(folder)
                    code.append(self.post(port=echo.port)[1].get('error'))
            finally:
                os.chdir(here)
            self.assertEqual(code, ['serves_report'] * 2, 'asked again before the report can be public')
            with mock.patch.object(self.backend, 'server_folder', return_value=None):
                self.assertEqual(self.post(port=echo.port)[1]['error'], 'serves_unknown')
            self.assertIsNone(session.ports.items()[0]['public'], 'nothing opened so far')
            status, payload = self.post(port=echo.port)
            self.assertEqual((status, payload['public_links']), (200, [{'id': 'cloudflared', 'label': 'Cloudflare'}, {'id': 'ngrok', 'label': 'ngrok'}]))
            client.pump_until(lambda c: any(m['type'] == 'ports' and (m['ports'][0]['public'] or {}).get('state') == 'open' for m in c.controls if m['type'] == 'ports' and m['ports']))
            self.assertEqual(session.ports.items()[0]['public']['url'], 'https://quiet-fox-in-snow.trycloudflare.com')
            pid = next(iter(self.server.ports.public.links.values())).proc.pid
            agent.ports([])   # the server stopped: its link goes with it
            wait(lambda: not alive(pid))
            self.assertEqual(self.server.ports.public.links, {})
            self.assertEqual(self.post(port=echo.port, serves_report=True)[1]['error'], 'port_closed')
            agent.ports([echo.port])
            wait(lambda: session.ports.items())
            self.assertEqual(self.post(port=echo.port, provider='ngrok', serves_report=True)[0], 200)
            pid = next(iter(self.server.ports.public.links.values())).proc.pid
            status, payload = self.post(port=echo.port, on=False)
            self.assertEqual((status, payload['ports'][0]['public']), (200, None))
            wait(lambda: not alive(pid))
            self.assertEqual(self.post(port=echo.port, provider='nope', serves_report=True)[1]['error'], 'no_provider')
        finally:
            client.close()
            close_all()

    def test_bad_bodies_and_far_clients(self):
        for bad in ({'port': '8000'}, {'port': True}, {'port': 8000, 'on': 1}, {'port': 8000, 'extra': 1}, {'port': 8000, 'serves_report': 'yes'}):
            self.assertEqual(self.post(**bad)[0], 400, bad)
        status, _, payload = self.request('POST', '/terminal/api/ports/public', {'selector': fx.selector(), 'port': 8000, 'on': True},
                                          headers={'X-Forwarded-For': '203.0.113.9'})
        self.assertEqual((status, payload['error']), (403, 'spawn_forbidden'))
        self.assertIn('public links', payload['message'])


if __name__ == '__main__':
    unittest.main()
