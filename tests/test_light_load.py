"""The light portfolio load (X-Bounty-Board-Details: defer) and GET /api/lane-details, on synthetic lanes."""
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import app
import primitives
import read_cache
from tests.fixture_preferences import make_server as make_test_server

COVERAGE_SCHEMA = '''CREATE TABLE surfaces (id TEXT, kind TEXT, host TEXT, surface_key TEXT, input_key TEXT, consumer TEXT, fingerprint TEXT, run_id TEXT);
CREATE TABLE assessments (surface_id TEXT, class_name TEXT, status TEXT, pressure TEXT, reason TEXT, boundary TEXT, axes_json TEXT, evidence_json TEXT, reopen_when TEXT, assessed_fingerprint TEXT);'''


def make_lane(root, program, coverage=True):
    lane = root / 'web_bounty' / program / 'web'
    for part in ('ledgers', 'reports', 'recon/maps'):
        (lane / part).mkdir(parents=True)
    (lane / 'ledgers/ledger.json').write_text(json.dumps({'findings': [{'fid': 'A1', 'title': 'One', 'severity': 'LOW'}]}))
    (lane / 'reports/a1.md').write_text('# One\n')
    (lane / 'recon/maps/map.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in (
        {'title': 'gadget', 'path': 'g/index.md', 'tags': ['gadget']}, {'title': 'plain', 'path': 'p/index.md', 'tags': []})))
    if coverage:
        db = sqlite3.connect(lane / 'ledgers/surface_coverage.sqlite')
        db.executescript(COVERAGE_SCHEMA)
        db.execute("INSERT INTO surfaces VALUES ('1','endpoint','a.example.test','/x',NULL,NULL,NULL,NULL)")
        for name in ('xss', 'idor', 'csrf'):
            db.execute("INSERT INTO assessments VALUES ('1',?,'untested',NULL,NULL,NULL,'[]','[]',NULL,NULL)", (name,))
        # Not listed by coverage(): it belongs to no surface.
        db.execute("INSERT INTO assessments VALUES ('gone','xss','untested',NULL,NULL,NULL,'[]','[]',NULL,NULL)")
        db.commit()
        db.close()
    return lane


class LightLoad(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='board-light-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'source'
        self.lane = make_lane(self.root, 'alpha')
        make_lane(self.root, 'beta', coverage=False)

    def start(self, writer=True):
        options = {'writer': Path(self.tmp.name) / 'fake-writer', 'accept_uncoordinated_writes': True} if writer else {}
        with mock.patch.object(app, 'writer_available', return_value=writer):
            server = make_test_server(self.root, port=0, **options)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join(5)))
        self.base = f'http://127.0.0.1:{server.server_port}'

    def get(self, path, headers=()):
        with urlopen(Request(self.base + path, headers=dict(headers)), timeout=10) as response:
            return json.load(response)

    def light(self):
        return self.get('/api/data', {'X-Bounty-Board-Details': 'defer', 'X-Bounty-Board-Phase': 'summary'})

    def details(self, instance, part, program='alpha', **extra):
        return self.get('/api/lane-details?' + urlencode({'root_instance': instance, 'family': 'web_bounty',
                                                          'program': program, 'lane': 'web', 'part': part, **extra}))

    def status(self, call, *args, **kwargs):
        with self.assertRaises(HTTPError) as caught:
            call(*args, **kwargs)
        with caught.exception:
            return caught.exception.code

    def test_light_answer_is_the_full_one_without_the_two_large_parts(self):
        self.start()
        full, light = self.get('/api/data'), self.light()
        self.assertTrue(light.pop('details_deferred'))
        self.assertNotIn('details_deferred', full)
        for whole, part in zip(full['programs'], light['programs'], strict=True):
            for a, b in zip(whole['lanes'], part['lanes'], strict=True):
                counts = b.pop('deferred')
                self.assertEqual(counts['map'], len(a['map']))
                self.assertEqual(counts['coverage'], a['coverage'] and len(a['coverage']['items']))
                self.assertIsNone(b['map'])
                self.assertIsNone(b['coverage'])
                self.assertEqual({k: v for k, v in a.items() if k not in ('map', 'coverage')},
                                 {k: v for k, v in b.items() if k not in ('map', 'coverage')})
                a.pop('map'), a.pop('coverage'), b.pop('map'), b.pop('coverage')
        self.assertEqual(full, light)
        self.assertEqual([p['lanes'][0]['warnings'] for p in light['programs']], [[], ['coverage_missing']])

    def test_details_complete_a_light_lane(self):
        self.start()
        lane = self.get('/api/data')['programs'][0]['lanes'][0]
        instance = self.light()['root_instance']
        for part in ('map', 'coverage'):
            answer = self.details(instance, part)
            self.assertEqual(answer, {'root_instance': instance, 'family': 'web_bounty', 'program': 'alpha', 'lane': 'web',
                                      'part': part, 'value': lane[part], 'warnings': []})

    def test_a_missing_or_unreadable_source_is_reported_never_an_empty_list(self):
        (self.lane / 'ledgers/surface_coverage.sqlite').write_bytes(b'not a database')
        self.start()
        light = self.light()
        self.assertIsNone(light['programs'][0]['lanes'][0]['deferred']['coverage'])
        self.assertEqual(light['programs'][0]['lanes'][0]['warnings'], ['coverage_unavailable_or_invalid'])
        for program, warning in (('alpha', 'coverage_unavailable_or_invalid'), ('beta', 'coverage_missing')):
            answer = self.details(light['root_instance'], 'coverage', program)
            self.assertIsNone(answer['value'])
            self.assertEqual(answer['warnings'], [warning])

    def test_details_reject_a_bad_selector_and_a_changed_root(self):
        self.start()
        instance = self.light()['root_instance']
        self.assertEqual(self.status(self.details, instance, 'findings'), 404)
        self.assertEqual(self.status(self.details, instance, 'map', extra='1'), 404)
        self.assertEqual(self.status(self.details, instance, 'map', program='../alpha'), 404)
        self.assertEqual(self.status(self.details, instance, 'map', program='nothere'), 404)
        self.assertEqual(self.status(self.details, 'x' * len(instance), 'map'), 409)
        self.root.rename(self.root.with_name('old'))
        make_lane(self.root, 'alpha')
        self.assertEqual(self.status(self.details, instance, 'map'), 409)

    def test_a_read_only_board_keeps_its_phases_and_whole_lanes(self):
        self.start(writer=False)
        summary = self.light()
        self.assertTrue(summary['reports_loading'])
        self.assertNotIn('details_deferred', summary)
        self.assertNotIn('deferred', summary['programs'][0]['lanes'][0])
        complete = self.get('/api/data?phase=complete&root_instance=' + summary['root_instance'], {'X-Bounty-Board-Details': 'defer'})
        self.assertNotIn('details_deferred', complete)
        self.assertEqual(len(complete['programs'][0]['lanes'][0]['map']), 2)
        self.assertEqual(self.details(summary['root_instance'], 'map')['value'], complete['programs'][0]['lanes'][0]['map'])

    def test_the_identity_check_never_scans(self):
        self.start()
        instance = self.light()['root_instance']
        with mock.patch.object(app, 'discover', side_effect=AssertionError('scanned')):
            self.assertEqual(self.get('/api/data?phase=identity'), {'root_instance': instance})


class ReusedLists(unittest.TestCase):
    """What an unchanged lane keeps in memory follows every change of its files."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='board-reuse-')
        self.addCleanup(self.tmp.cleanup)
        self.lane = make_lane(Path(self.tmp.name), 'alpha')
        for cache in (app._SOURCE_CACHE, app._REPORT_FACTS, app._REPORT_LISTS, primitives._BODIES):
            cache.clear()
        racy = mock.patch.object(read_cache, 'RACY_NS', 0)
        racy.start()
        self.addCleanup(racy.stop)

    def read(self):
        warnings = []
        findings = app.ledger_cached(self.lane, warnings)
        cached = app.reports_cached(self.lane, warnings, findings)
        self.assertEqual(cached, app.reports(self.lane, [], findings))
        return cached

    def test_report_lists_are_reused_and_follow_files_and_findings(self):
        with mock.patch.object(app, 'reports', wraps=app.reports) as grouped:
            findings = app.ledger_cached(self.lane, [])
            first = app.reports_cached(self.lane, [], findings)
            again = app.reports_cached(self.lane, [], app.ledger_cached(self.lane, []))
            self.assertEqual(grouped.call_count, 1)
        self.assertEqual(first, again)
        again[0]['name'] = 'changed by a caller'
        self.assertEqual(self.read(), first)
        time.sleep(.05)
        (self.lane / 'reports/b2.md').write_text('# Two\n')
        self.assertEqual({r['path'] for r in self.read()}, {'a1.md', 'b2.md'})
        (self.lane / 'ledgers/ledger.json').write_text(json.dumps({'findings': [{'fid': 'B2', 'title': 'Two', 'report_path': 'reports/b2.md'}]}))
        self.assertEqual({r['path']: r['finding_fid'] for r in self.read()}['b2.md'], 'B2')
        (self.lane / 'reports/b2.md').unlink()
        self.assertEqual({r['path'] for r in self.read()}, {'a1.md'})

    def test_a_missing_report_folder_and_an_unreadable_one_are_not_kept(self):
        self.assertEqual(len(self.read()), 1)
        (self.lane / 'reports').rename(self.lane / 'moved')
        warnings = []
        self.assertIsNone(app.reports_cached(self.lane, warnings, None))
        self.assertEqual(warnings, ['reports_missing'])
        (self.lane / 'moved').rename(self.lane / 'reports')
        self.assertEqual(len(self.read()), 1)

    def test_gadget_bodies_are_parsed_once_per_version(self):
        body = self.lane / 'recon/maps/g/index.md'
        body.parent.mkdir()
        body.write_text('Capability:\n- grants: one\n')
        read = lambda: primitives.read_body(self.lane, 'recon/maps/g/index.md', 4096)
        with mock.patch.object(primitives, 'parse_body', wraps=primitives.parse_body) as parsed:
            self.assertEqual(read(), read())
            self.assertEqual(parsed.call_count, 1)
            time.sleep(.05)
            body.write_text('Capability:\n- grants: two\n')
            self.assertEqual(read()[0]['capability'], {'grants': 'two'})
        # A link put in its place is refused, not answered from memory.
        body.rename(body.with_name('real.md'))
        os.symlink('real.md', body)
        with self.assertRaises((OSError, ValueError)):
            read()


if __name__ == '__main__':
    unittest.main()
