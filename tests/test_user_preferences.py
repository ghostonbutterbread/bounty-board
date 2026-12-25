import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from http.client import HTTPConnection
from pathlib import Path

import app
from user_preferences import SORT_COLUMNS, validate


class UserPreferencesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.root = base / 'root'
        self.root.mkdir()
        self.config = base / 'config' / 'bountyboard' / 'user.conf'
        self.server = app.make_server(self.root, 0, user_config=self.config)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        self.temp.cleanup()

    def request(self, method, payload=None, override=None):
        if method == 'POST' and isinstance(payload, dict) and set(payload) == {'set'} and isinstance(payload['set'], dict):
            status, snapshot = self.request('GET')
            revisions = snapshot.get('revisions', {}) if status == 200 else {}
            payload = {**payload, 'expected': {key: revisions.get(key, 0) for key in payload['set']}}
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        headers = {'Origin': f'http://127.0.0.1:{self.server.server_port}',
                   'X-Requested-With': 'Bounty-Board', 'Content-Type': 'application/json'}
        headers.update(override or {})
        conn.request(method, '/api/user-preferences', json.dumps(payload) if payload is not None else None, headers)
        response = conn.getresponse()
        result = response.status, json.loads(response.read())
        conn.close()
        return result

    def test_absent_then_persist(self):
        self.assertEqual(self.request('GET'), (200, {'preferences': {}, 'revisions': {}}))
        self.assertFalse(self.config.exists())
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}})[0], 200)
        self.assertEqual(self.request('GET')[1]['preferences']['bounty-board-theme'], 'dark')
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)

    def test_default_location_is_server_users_exact_config_path(self):
        home = Path(self.temp.name) / 'home'
        home.mkdir()
        with patch.dict(os.environ, {'HOME': str(home)}):
            server = app.make_server(self.root, 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        original = self.server
        self.server = server
        try:
            self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}})[0], 200)
            self.assertTrue((home / '.config' / 'bountyboard' / 'user.conf').is_file())
        finally:
            self.server = original
            server.shutdown(); thread.join(); server.server_close()

    def test_standalone_report_links_fixture_does_not_write_inherited_home(self):
        home = Path(self.temp.name) / 'sentinel-home'
        config = home / '.config/bountyboard/user.conf'
        config.parent.mkdir(parents=True)
        original = '{"bounty-board-theme":"dusk"}'
        config.write_text(original)
        root = Path(self.temp.name) / 'fixture-root'
        env = dict(os.environ, HOME=str(home), TMPDIR=self.temp.name, PYTHONPATH=str(Path(app.__file__).parent))
        proc = subprocess.Popen([sys.executable, '-u', 'tests/report_links_fixture.py', str(root)],
                                cwd=Path(app.__file__).parent, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        try:
            port = int(proc.stdout.readline().strip())
            conn = HTTPConnection('127.0.0.1', port, timeout=5)
            conn.request('POST', '/api/user-preferences', json.dumps({'set': {'bounty-board-theme': 'dark'}, 'expected': {'bounty-board-theme': 0}}),
                         {'Origin': f'http://127.0.0.1:{port}', 'X-Requested-With': 'Bounty-Board', 'Content-Type': 'application/json'})
            response=conn.getresponse(); response.read(); conn.close()
            self.assertEqual(response.status, 200)
            self.assertEqual(config.read_text(), original)
        finally:
            proc.terminate(); proc.wait(timeout=10); proc.stdout.close()

    def test_migration_fills_missing_only(self):
        self.request('POST', {'set': {'bounty-board-theme': 'dark'}})
        status, body = self.request('POST', {'migrate': {'bounty-board-theme': 'light', 'terminal.dock': 'left'}})
        self.assertEqual(status, 200)
        self.assertEqual(body['preferences'], {'bounty-board-theme': 'dark', 'terminal.dock': 'left'})
        self.assertEqual(body['migrated'], ['terminal.dock'])

    def test_index_snapshot_escapes_html_and_never_caches(self):
        value = json.dumps({'program': '</script><script>bad()</script>&\u2028\u2029', 'lane': 'web'}, ensure_ascii=False)
        self.assertEqual(self.request('POST', {'set': {'bounty-board-last-program': value}})[0], 200)
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        conn.request('GET', '/')
        response = conn.getresponse(); body = response.read().decode(); conn.close()
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader('Cache-Control'), 'no-store')
        start = body.index('<script id="preferences-snapshot" type="application/json">')
        snapshot = body[start:].split('>', 1)[1].split('</script>', 1)[0]
        self.assertNotIn('<', snapshot)
        self.assertNotIn('&', snapshot)
        self.assertNotIn('\u2028', snapshot)
        self.assertNotIn('\u2029', snapshot)
        self.assertEqual(json.loads(snapshot)['preferences']['bounty-board-last-program'], value)

    def test_index_snapshot_corruption_is_error_not_replacement(self):
        self.config.parent.mkdir(parents=True)
        self.config.write_text('{broken')
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        conn.request('GET', '/')
        response = conn.getresponse(); body = response.read().decode(); conn.close()
        self.assertEqual(response.getheader('Cache-Control'), 'no-store')
        snapshot = body.split('<script id="preferences-snapshot" type="application/json">', 1)[1].split('</script>', 1)[0]
        self.assertEqual(json.loads(snapshot), {'error': 'preferences_unavailable'})
        self.assertEqual(self.config.read_text(), '{broken')

    def test_conditional_edit_rejects_stale_revision(self):
        status, body = self.request('GET')
        self.assertEqual(status, 200)
        self.assertIn('revisions', body)
        base = body['revisions'].get('bounty-board-theme', 0)
        status, body = self.request('POST', {'set': {'bounty-board-theme': 'dark'}, 'expected': {'bounty-board-theme': base}})
        self.assertEqual(status, 200)
        self.assertGreater(body['revisions']['bounty-board-theme'], base)
        status, body = self.request('POST', {'set': {'bounty-board-theme': 'dusk'}, 'expected': {'bounty-board-theme': base}})
        self.assertEqual(status, 409)
        self.assertEqual(self.request('GET')[1]['preferences']['bounty-board-theme'], 'dark')

    def test_revision_detects_aba_and_preserves_other_keys(self):
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}})[0], 200)
        old = self.request('GET')[1]['revisions']['bounty-board-theme']
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dusk'}})[0], 200)
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}})[0], 200)
        status, _ = self.request('POST', {'set': {'bounty-board-theme': 'light', 'terminal.dock': 'top'},
                                          'expected': {'bounty-board-theme': old, 'terminal.dock': 0}})
        self.assertEqual(status, 409)
        self.assertEqual(self.request('GET')[1]['preferences'], {'bounty-board-theme': 'dark'})

    def test_concurrent_distinct_keys_are_preserved(self):
        barrier = threading.Barrier(3)
        results = []
        def write(values):
            barrier.wait()
            results.append(self.request('POST', {'set': values})[0])
        a = threading.Thread(target=write, args=({'bounty-board-theme': 'dusk'},))
        b = threading.Thread(target=write, args=({'terminal.dock': 'right'},))
        a.start(); b.start(); barrier.wait(); a.join(); b.join()
        self.assertEqual(sorted(results), [200, 200])
        self.assertEqual(self.request('GET')[1]['preferences'], {'bounty-board-theme': 'dusk', 'terminal.dock': 'right'})

    def test_corrupt_file_is_not_overwritten(self):
        self.config.parent.mkdir(parents=True)
        self.config.write_text('{broken')
        self.assertEqual(self.request('GET')[0], 503)
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}})[0], 503)
        self.assertEqual(self.config.read_text(), '{broken')

    @unittest.skipIf(os.geteuid() == 0, 'root can read mode-000 files')
    def test_unreadable_file_is_not_overwritten(self):
        self.config.parent.mkdir(parents=True)
        self.config.write_text('{"bounty-board-theme":"dark"}')
        self.config.chmod(0)
        try:
            self.assertEqual(self.request('GET')[0], 503)
            self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'light'}})[0], 503)
        finally:
            self.config.chmod(0o600)
        self.assertEqual(self.config.read_text(), '{"bounty-board-theme":"dark"}')

    def test_rejects_cross_site_and_non_preference_keys(self):
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}}, {'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}}, {'Sec-Fetch-Site': 'cross-site'})[0], 403)
        self.assertEqual(self.request('POST', {'set': {'draft': 'secret'}})[0], 400)
        self.assertEqual(self.request('POST', {'set': {'bounty-board-last-program': '{"content":"report text"}'}})[0], 400)
        self.assertEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}}, {'Content-Length': str(2 * 1024 * 1024 + 1)})[0], 400)
        self.assertFalse(self.config.exists())

    def test_duplicate_risk_values_are_accepted(self):
        good = {'bounty-board-finding-sort': '{"key":"focus","dir":"asc"}', 'list.recent.order': '"focus"',
                'list.recent.dups': '["low","not_set"]', 'list.submissions.dups': '[]'}
        self.assertEqual(self.request('POST', {'set': good})[0], 200)
        self.assertEqual(self.request('GET')[1]['preferences'], good)
        for key, value in (('bounty-board-finding-sort', '{"key":"duplicate_risk","dir":"desc"}'), ('list.submissions.order', '"focus"')):
            self.assertEqual(self.request('POST', {'set': {key: value}})[0], 200)
        for key, value in (('bounty-board-finding-sort', '{"key":"dups","dir":"asc"}'), ('list.recent.order', '"popular"'), ('list.recent.dups', '"low"')):
            self.assertEqual(self.request('POST', {'set': {key: value}})[0], 400)

    def test_combined_sorts_are_accepted(self):
        good = {'bounty-board-finding-sort': '{"key":"severity","dir":"asc","then":[{"key":"duplicate_risk","dir":"desc"}]}',
                'bounty-board-program-sort': '{"key":"not_submitted","dir":"desc"}', 'bounty-board-report-list-sort': '{"key":"","dir":"asc"}',
                'bounty-board-recent-panel-order': 'focus', 'list.recent.order': '["severity","-duplicate_risk"]',
                'list.submissions.order': '["severity","oldest"]'}
        self.assertEqual(validate(good), good)
        for key, value in (('bounty-board-finding-sort', '{"key":"severity","dir":"asc","then":[{"key":"severity","dir":"desc"}]}'),
                           ('bounty-board-finding-sort', '{"key":"severity","dir":"asc","then":[{"key":"","dir":"asc"}]}'),
                           ('bounty-board-finding-sort', '{"key":["severity"],"dir":"asc"}'), ('bounty-board-finding-sort', '{"key":"severity","dir":"asc","then":"class"}'),
                           ('bounty-board-program-sort', '{"key":"first_seen","dir":"asc"}'), ('bounty-board-recent-panel-order', 'severity'),
                           ('list.recent.order', '[]'), ('list.recent.order', '["severity","severity"]'), ('list.recent.order', '["newest","class"]'), ('list.recent.order', '[1]')):
            with self.assertRaises(ValueError, msg=(key, value)):
                validate({key: value})

    def test_every_sortable_column_can_be_remembered(self):
        # The page offers the columns named in app.js; one missing here is a sort that is never saved.
        source = (Path(__file__).resolve().parent.parent / 'static/app.js').read_text(encoding='utf-8')
        for name, key in (('FINDING_SORT', 'bounty-board-finding-sort'), ('PROGRAM_SORT', 'bounty-board-program-sort'), ('REPORT_SORT', 'bounty-board-report-list-sort')):
            columns = re.findall(r'(\w+):(?:\{(?:label|\.\.\.)|SEVERITY_COLUMN|DUP_COLUMN)', re.search(rf'const {name}=(.*);\n', source).group(1))
            self.assertGreaterEqual(len(columns), 5, name)
            self.assertEqual({'', *columns}, set(SORT_COLUMNS[key]), name)

    def test_symlink_directory_is_not_followed(self):
        outside = Path(self.temp.name) / 'elsewhere'
        outside.mkdir()
        self.config.parent.parent.mkdir()
        self.config.parent.symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.request('GET')[0], 503)
        self.assertNotEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}})[0], 200)
        self.assertFalse((outside / 'user.conf').exists())

    def test_symlink_file_is_not_read_or_replaced(self):
        outside = Path(self.temp.name) / 'outside'
        outside.write_text('sentinel')
        self.config.parent.mkdir(parents=True)
        self.config.symlink_to(outside)
        self.assertEqual(self.request('GET')[0], 503)
        self.assertNotEqual(self.request('POST', {'set': {'bounty-board-theme': 'dark'}})[0], 200)
        self.assertTrue(self.config.is_symlink())
        self.assertEqual(outside.read_text(), 'sentinel')

    def test_config_inside_data_root_is_refused(self):
        with self.assertRaises(ValueError):
            app.make_server(self.root, 0, user_config=self.root / 'preferences' / 'user.conf')


if __name__ == '__main__':
    unittest.main()
