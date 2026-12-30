"""feat/board-perf: cached reads, the report walk, gzip and static asset caching."""
import gzip
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

import app
import read_cache
import static_assets
from tests.fixture_preferences import make_server as make_test_server


def old_walk(base):
    """The report walk before feat/board-perf (os.walk + pathlib), for equivalence."""
    out = []
    for directory, dirs, files in os.walk(base, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not (Path(directory) / d).is_symlink())
        for name in sorted(files):
            file = Path(directory) / name
            if file.is_symlink():
                continue
            out.append((file.relative_to(base).as_posix(), name, file.suffix))
    return out


class WalkTests(unittest.TestCase):
    def test_walk_matches_os_walk_order_and_skips_symlinks(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp) / 'reports'
            for rel in ('b.md', 'a.md', 'A.MD', '..md', '.md', 'x.', 'z/2.md', 'z/1.md', 'z/y/0.md',
                        'c/evidence/shot.png', 'c/EVIDENCE.md', 'c-d/q.md', 'c_d/q.md'):
                (base / rel).parent.mkdir(parents=True, exist_ok=True)
                (base / rel).write_text(rel)
            outside = Path(temp) / 'outside'
            outside.mkdir()
            (outside / 'secret.md').write_text('x')
            (base / 'link-dir').symlink_to(outside, target_is_directory=True)
            (base / 'link.md').symlink_to(base / 'a.md')
            (base / 'dangling.md').symlink_to(base / 'missing.md')
            os.mkfifo(base / 'fifo.md')
            walked = [(rel, name, app._path_suffix(name)) for rel, name, _ in app._walk_reports(str(base), lambda e: None)]
            self.assertEqual(walked, old_walk(base))
            self.assertNotIn('link-dir/secret.md', [w[0] for w in walked])

    def test_unlistable_directory_calls_onerror(self):
        errors = []
        self.assertEqual(list(app._walk_reports('/nonexistent/reports', errors.append)), [])
        self.assertEqual(len(errors), 1)


class ReadCacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_memo_reuses_until_the_file_changes(self):
        cache = read_cache.SignatureCache(8)
        path = self.dir / 'f.json'
        path.write_text('one')
        calls = []
        compute = lambda: calls.append(1) or path.read_text()
        with mock.patch.object(read_cache, 'RACY_NS', 0):
            self.assertEqual(read_cache.memo(cache, 'k', [path], compute), 'one')
            self.assertEqual(read_cache.memo(cache, 'k', [path], compute), 'one')
            self.assertEqual(len(calls), 1)
            # Same size and the old mtime restored: ctime still changes, so it is reread
            # (once the kernel's timestamp tick has passed; within one tick, the
            # racy guard below keeps the value from being stored at all).
            before = path.stat()
            time.sleep(0.05)
            path.write_text('two')
            os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
            self.assertEqual(read_cache.memo(cache, 'k', [path], compute), 'two')
            path.unlink()
            self.assertEqual(read_cache.memo(cache, 'k', [path], lambda: 'gone'), 'gone')

    def test_recently_changed_files_are_never_stored(self):
        cache = read_cache.SignatureCache(8)
        path = self.dir / 'f.json'
        path.write_text('one')
        read_cache.memo(cache, 'k', [path], lambda: 'one')
        self.assertEqual(len(cache), 0)

    def test_same_tick_rewrite_is_reread_with_the_default_guard(self):
        cache = read_cache.SignatureCache(8)
        path = self.dir / 'f.json'
        path.write_text('one')
        self.assertEqual(read_cache.memo(cache, 'k', [path], path.read_text), 'one')
        self.assertEqual(len(cache), 0, 'a file changed within the guard window is never stored')
        before = path.stat()
        path.write_text('two')
        os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        self.assertEqual(read_cache.memo(cache, 'k', [path], path.read_text), 'two')

    def test_uncacheable_values_are_recomputed(self):
        cache = read_cache.SignatureCache(8)
        path = self.dir / 'f.json'
        path.write_text('one')
        calls = []
        with mock.patch.object(read_cache, 'RACY_NS', 0):
            for _ in range(2):
                read_cache.memo(cache, 'k', [path], lambda: calls.append(1) or 'failed', cacheable=lambda v: v != 'failed')
        self.assertEqual(len(calls), 2)

    def test_change_during_compute_is_not_stored(self):
        cache = read_cache.SignatureCache(8)
        path = self.dir / 'f.json'
        path.write_text('one')
        def compute():
            path.write_text('changed while reading')
            return 'one'
        with mock.patch.object(read_cache, 'RACY_NS', 0):
            read_cache.memo(cache, 'k', [path], compute)
        self.assertEqual(len(cache), 0)

    def test_presence_paths_ignore_timestamps(self):
        cache = read_cache.SignatureCache(8)
        shm = self.dir / 'db-shm'
        shm.write_text('a')
        calls = []
        with mock.patch.object(read_cache, 'RACY_NS', 0):
            read_cache.memo(cache, 'k', [(shm, read_cache.PRESENCE)], lambda: calls.append(1))
            shm.write_text('bb')
            read_cache.memo(cache, 'k', [(shm, read_cache.PRESENCE)], lambda: calls.append(1))
            self.assertEqual(len(calls), 1)
            shm.unlink()
            read_cache.memo(cache, 'k', [(shm, read_cache.PRESENCE)], lambda: calls.append(1))
            self.assertEqual(len(calls), 2)

    def test_lru_is_bounded(self):
        cache = read_cache.SignatureCache(2)
        for key in 'abc':
            cache.put(key, None, key, now_ns=0)
        self.assertEqual(len(cache), 2)
        self.assertEqual(cache.get('a', None), (False, None))


class CachedSourcesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.lane = Path(self.temp.name) / 'web_bounty/fictional/web'
        (self.lane / 'ledgers').mkdir(parents=True)
        (self.lane / 'reports').mkdir()
        app._SOURCE_CACHE.clear()
        app._REPORT_FACTS.clear()
        self.racy = mock.patch.object(read_cache, 'RACY_NS', 0)
        self.racy.start()

    def tearDown(self):
        self.racy.stop()
        self.temp.cleanup()

    def write_ledger(self, findings):
        (self.lane / 'ledgers/ledger.json').write_text(json.dumps({'findings': findings}))

    def test_cached_ledger_matches_and_follows_changes(self):
        self.write_ledger([{'fid': 'F01', 'severity': 'LOW', 'title': 'One'}])
        warnings = []
        self.assertEqual(app.ledger_cached(self.lane, warnings), app.ledger(self.lane, []))
        self.write_ledger([{'fid': 'F01', 'severity': 'HIGH', 'title': 'One'}])
        self.assertEqual(app.ledger_cached(self.lane, warnings)[0]['severity'], 'HIGH')
        self.assertEqual(warnings, [])

    def test_cached_warnings_are_repeated_on_every_hit(self):
        for _ in range(2):
            warnings = []
            self.assertIsNone(app.ledger_cached(self.lane, warnings))
            self.assertIsNone(app.map_entries_cached(self.lane, warnings))
            self.assertIsNone(app.coverage_cached(self.lane, warnings))
            self.assertEqual(warnings, ['ledger_missing', 'map_missing', 'coverage_missing'])

    def tick(self):
        time.sleep(0.05)  # past one kernel timestamp tick, so ctime differs

    def test_cached_map_matches_and_follows_a_same_size_change(self):
        maps = self.lane / 'recon/maps'
        maps.mkdir(parents=True)
        (maps / 'map.jsonl').write_text(json.dumps({'title': 'aaaa', 'tags': ['gadget']}) + '\n')
        self.assertEqual(app.map_entries_cached(self.lane, []), app.map_entries(self.lane, []))
        before = (maps / 'map.jsonl').stat()
        self.tick()
        (maps / 'map.jsonl').write_text(json.dumps({'title': 'bbbb', 'tags': ['gadget']}) + '\n')
        os.utime(maps / 'map.jsonl', ns=(before.st_atime_ns, before.st_mtime_ns))
        self.assertEqual(app.map_entries_cached(self.lane, [])[0]['title'], 'bbbb')
        # Extra index fields are cached separately from the plain view.
        self.assertIn('superseded_by', app.map_entries_cached(self.lane, [], extra_fields=('superseded_by',))[0])

    def coverage_db(self, journal):
        import sqlite3
        db = sqlite3.connect(self.lane / 'ledgers/surface_coverage.sqlite')
        db.execute(f'PRAGMA journal_mode={journal}')
        db.executescript('''CREATE TABLE surfaces (id TEXT, kind TEXT, host TEXT, surface_key TEXT, input_key TEXT, consumer TEXT, fingerprint TEXT, run_id TEXT);
        CREATE TABLE assessments (surface_id TEXT, class_name TEXT, status TEXT, pressure TEXT, reason TEXT, boundary TEXT, axes_json TEXT, evidence_json TEXT, reopen_when TEXT, assessed_fingerprint TEXT);''')
        db.execute("INSERT INTO surfaces VALUES ('1','endpoint','a.example.test','/x',NULL,NULL,NULL,NULL)")
        db.execute("INSERT INTO assessments VALUES ('1','xss','untested',NULL,'aaaa',NULL,'[]','[]',NULL,NULL)")
        db.commit()
        return db

    def test_cached_coverage_follows_a_same_size_update_in_rollback_mode(self):
        db = self.coverage_db('DELETE')
        self.assertEqual(app.coverage_cached(self.lane, []), app.coverage(self.lane, []))
        self.tick()
        db.execute("UPDATE assessments SET reason = 'bbbb'")  # same size: only mtime/ctime move
        db.commit()
        db.close()
        self.assertEqual(app.coverage_cached(self.lane, [])['items'][0]['reason'], 'bbbb')

    def test_cached_coverage_follows_wal_commits(self):
        db = self.coverage_db('WAL')
        self.assertEqual(app.coverage_cached(self.lane, [])['items'][0]['reason'], 'aaaa')
        self.tick()
        db.execute("UPDATE assessments SET reason = 'cccc'")
        db.commit()
        self.assertEqual(app.coverage_cached(self.lane, [])['items'][0]['reason'], 'cccc')
        db.close()

    def test_a_locked_coverage_database_is_retried_not_cached(self):
        import sqlite3
        db = self.coverage_db('DELETE')
        db.close()
        holder = sqlite3.connect(self.lane / 'ledgers/surface_coverage.sqlite', timeout=0)
        holder.execute('BEGIN EXCLUSIVE')
        warnings = []
        self.assertIsNone(app.coverage_cached(self.lane, warnings))
        self.assertEqual(warnings, ['coverage_unavailable_or_invalid'])
        holder.rollback()
        holder.close()
        self.assertEqual(app.coverage_cached(self.lane, [])['items'][0]['reason'], 'aaaa')

    def test_an_unreadable_ledger_is_retried_not_cached(self):
        self.write_ledger([{'fid': 'F01', 'title': 'One'}])
        real = app.read_file
        with mock.patch.object(app, 'read_file', side_effect=OSError(24, 'Too many open files')):
            self.assertIsNone(app.ledger_cached(self.lane, []))
        with mock.patch.object(app, 'read_file', real):
            self.assertEqual(app.ledger_cached(self.lane, [])[0]['fid'], 'F01')

    def test_report_kind_follows_a_same_size_change_with_the_old_mtime(self):
        self.write_ledger([])
        marker = '<!-- generated: bounty-core-finding-report -->\n'
        report = self.lane / 'reports/note.md'
        report.write_text('x' * (len(marker) - 1) + '\n')
        self.assertEqual(app.reports(self.lane, [], [])[0]['kind'], 'unregistered')
        before = report.stat()
        self.tick()
        report.write_text(marker)
        os.utime(report, ns=(before.st_atime_ns, before.st_mtime_ns))
        self.assertEqual(report.stat().st_size, before.st_size)
        self.assertEqual(app.reports(self.lane, [], [])[0]['kind'], 'generated_report')

    def test_report_kind_follows_content_changes(self):
        self.write_ledger([])
        report = self.lane / 'reports/note.md'
        report.write_text('# A note\n')
        self.assertEqual(app.reports(self.lane, [], [])[0]['kind'], 'unregistered')
        self.assertEqual(app.reports(self.lane, [], [])[0]['kind'], 'unregistered')
        report.write_text('<!-- generated: bounty-core-finding-report -->\n')
        self.assertEqual(app.reports(self.lane, [], [])[0]['kind'], 'generated_report')
        report.write_bytes(b'\xff\xfe not utf-8')
        warnings = []
        self.assertEqual(app.reports(self.lane, warnings, [])[0]['kind'], 'unknown')
        self.assertIn('report_content_unavailable_or_invalid', warnings)

    def test_report_reads_are_cached_per_file_version(self):
        self.write_ledger([])
        for name in ('a.md', 'b.md'):
            (self.lane / 'reports' / name).write_text('# Report\n')
        real = app.read_file
        reads = []
        def counting(root, relative, **kw):
            reads.append(relative)
            return real(root, relative, **kw)
        with mock.patch.object(app, 'read_file', counting):
            app.reports(self.lane, [], [])
            first = len(reads)
            app.reports(self.lane, [], [])
            self.assertEqual(len(reads), first)
            (self.lane / 'reports/a.md').write_text('# Changed\n')
            app.reports(self.lane, [], [])
            self.assertEqual(reads[first:], ['reports/a.md'])


class HttpPerfTests(unittest.TestCase):
    def test_a_burst_of_connections_waits_its_turn(self):
        # With Python's default queue of 5 the kernel drops the seventh, and a page load stalls for seconds.
        gate, accept = threading.Event(), self.server.process_request
        self.server.process_request = lambda *args: (gate.wait(20), accept(*args))
        held = []
        try:
            for _ in range(40):
                held.append(socket.create_connection(self.server.server_address, timeout=2))
        finally:
            gate.set()
            for sock in held:
                sock.close()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        lane = self.root / 'web_bounty/fictional/web'
        (lane / 'ledgers').mkdir(parents=True)
        (lane / 'reports').mkdir()
        (lane / 'ledgers/ledger.json').write_text(json.dumps({'findings': [
            {'fid': f'F{i:02d}', 'title': 'A long enough title to make the payload compressible', 'severity': 'LOW'} for i in range(40)]}))
        self.static = self.root.parent / (self.root.name + '-static')
        (self.static / 'modules').mkdir(parents=True)
        (self.static / 'index.html').write_text('<!doctype html><head><!-- preferences-snapshot -->'
                                                '<link rel="stylesheet" href="/style.css"><script defer src="/app.js"></script>'
                                                '<script defer src="/modules/missing.js"></script></head>')
        (self.static / 'app.js').write_text('console.log("app");\n' * 200)
        (self.static / 'style.css').write_text('body{color:red}')
        (self.static / 'logo.png').write_bytes(b'\x89PNG' + b'\0' * 4000)
        self.server = make_test_server(self.root, port=0)
        self.server.static_root = self.static
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        import shutil
        shutil.rmtree(self.static)
        self.temp.cleanup()

    def request(self, path, headers=None):
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        conn.request('GET', path, headers=headers or {})
        response = conn.getresponse()
        data = response.read()
        conn.close()
        return response.status, {k.lower(): v for k, v in response.getheaders()}, data

    def test_json_is_gzipped_only_when_accepted(self):
        status, headers, plain = self.request('/api/data')
        self.assertEqual(status, 200)
        self.assertNotIn('content-encoding', headers)
        status, headers, packed = self.request('/api/data', {'Accept-Encoding': 'br, gzip;q=0.8'})
        self.assertEqual(headers['content-encoding'], 'gzip')
        self.assertEqual(headers['vary'], 'Accept-Encoding')
        self.assertEqual(headers['cache-control'], 'no-store')
        self.assertEqual(int(headers['content-length']), len(packed))
        self.assertEqual(json.loads(gzip.decompress(packed))['programs'], json.loads(plain)['programs'])
        self.assertNotIn('content-encoding', self.request('/api/data', {'Accept-Encoding': 'gzip;q=0, *'})[1])

    def test_index_links_versioned_assets_and_stays_uncached(self):
        status, headers, body = self.request('/')
        self.assertEqual(headers['cache-control'], 'no-store')
        version = static_assets.StaticAssets(lambda: self.static, app.read_file).get('app.js').version
        self.assertIn(f'src="/app.js?v={version}"'.encode(), body)
        self.assertIn(b'href="/style.css?v=', body)
        self.assertIn(b'src="/modules/missing.js"', body)  # not servable: left as it was
        self.assertIn(b'id="preferences-snapshot"', body)

    def test_versioned_asset_is_immutable_and_others_revalidate(self):
        version = static_assets.StaticAssets(lambda: self.static, app.read_file).get('app.js').version
        status, headers, body = self.request(f'/app.js?v={version}', {'Accept-Encoding': 'gzip'})
        self.assertEqual((status, headers['cache-control']), (200, 'public, max-age=31536000, immutable'))
        self.assertEqual(headers['content-encoding'], 'gzip')
        self.assertEqual(gzip.decompress(body), (self.static / 'app.js').read_bytes())
        status, headers, _ = self.request('/app.js?v=stale')
        self.assertEqual(headers['cache-control'], 'no-cache')
        status, headers, body = self.request('/app.js', {'If-None-Match': headers['etag']})
        self.assertEqual((status, body), (304, b''))
        (self.static / 'app.js').write_text('changed')
        self.assertEqual(self.request('/app.js', {'If-None-Match': headers['etag']})[0], 200)
        # Images are not gzipped.
        self.assertNotIn('content-encoding', self.request('/logo.png', {'Accept-Encoding': 'gzip'})[1])
        self.assertEqual(self.request('/%2e%2e/outside.md')[0], 404)


class AcceptEncodingTests(unittest.TestCase):
    def test_qvalues(self):
        cases = {('gzip',): True, ('gzip, deflate, br',): True, ('br',): False, ('gzip;q=0',): False,
                 ('*',): True, ('*;q=0',): False, ('gzip;q=0, *',): False, ('identity',): False, (): False,
                 ('br', 'gzip'): True, ('GZIP;Q=0.5',): True, ('gzip;q=bad',): False}
        for values, expected in cases.items():
            self.assertEqual(static_assets.accepts_gzip(list(values)), expected, values)


if __name__ == '__main__':
    unittest.main()
