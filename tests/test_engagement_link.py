"""Engagement link: the program's platform page from scope files, and the synced preference (synthetic only)."""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app  # noqa: E402
import user_preferences  # noqa: E402


class EngagementLinkTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix='engagement-'))
        self.scope = self.dir / 'web_bounty' / 'prog' / 'scope'
        self.scope.mkdir(parents=True)

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def link(self):
        return app.engagement_link(self.dir, self.dir / 'web_bounty' / 'prog')

    def test_scope_pull_source_url_names_the_platform_handle(self):
        (self.scope / 'scope-pull.json').write_text(json.dumps({'platform': 'hackerone', 'program': 'folder-name',
                                                                'source_url': 'https://hackerone.com/real_handle/policy_scopes'}))
        self.assertEqual(self.link(), {'url': 'https://hackerone.com/real_handle', 'source': 'scope-pull.json'})

    def test_scope_pull_platform_and_handle_without_source_url(self):
        for platform, url in (('hackerone', 'https://hackerone.com/acme'), ('bugcrowd', 'https://bugcrowd.com/engagements/acme')):
            (self.scope / 'scope-pull.json').write_text(json.dumps({'platform': platform, 'program': 'acme'}))
            self.assertEqual(self.link(), {'url': url, 'source': 'scope-pull.json'})

    def test_testing_policy_first_program_link(self):
        (self.scope / 'testing-policy.md').write_text('Reports like https://hackerone.com/reports/9 or (https://bugcrowd.com/engagements/'
                                                      'acme-bbp/changelog). Later https://hackerone.com/other.')
        self.assertEqual(self.link(), {'url': 'https://bugcrowd.com/engagements/acme-bbp', 'source': 'testing-policy.md'})

    def test_platform_pages(self):
        cases = {
            'https://app.intigriti.com/researcher/programs/acme/acmebbp/detail': 'https://app.intigriti.com/programs/acme/acmebbp',
            'https://yeswehack.com/programs/acme': 'https://yeswehack.com/programs/acme',
            'https://bugcrowd.com/acme': 'https://bugcrowd.com/engagements/acme',
            'https://www.hackerone.com/acme?type=team': None,   # query strings are not program pages here
            'https://hackerone.com/': None, 'https://hackerone.com/hacktivity': None, 'https://evil.example/hackerone.com/x': None,
            'http://hackerone.com/acme': None, 'https://hackerone.com/acme<script>': None,
        }
        for url, page in cases.items():
            self.assertEqual(app._platform_page(url), page, url)

    def test_nothing_found_and_odd_files(self):
        self.assertIsNone(self.link())
        (self.scope / 'scope-pull.json').write_text('{not json')
        self.assertIsNone(self.link())
        (self.scope / 'scope-pull.json').unlink()
        target = self.dir / 'outside.md'
        target.write_text('https://hackerone.com/outside')
        os.symlink(target, self.scope / 'testing-policy.md')
        self.assertIsNone(self.link(), 'a symlinked scope file is not followed')

    def test_shared_scope_folder_comes_first(self):
        shared = self.dir / 'scopes' / 'prog'
        shared.mkdir(parents=True)
        (shared / 'testing-policy.md').write_text('https://hackerone.com/from_shared_policy')
        self.assertEqual(self.link(), {'url': 'https://hackerone.com/from_shared_policy', 'source': 'testing-policy.md'})
        (self.scope / 'scope-pull.json').write_text(json.dumps({'source_url': 'https://hackerone.com/own_pull'}))
        self.assertEqual(self.link()['url'], 'https://hackerone.com/own_pull', 'a pull beats a policy text')
        (shared / 'scope-pull.json').write_text('{not json')
        self.assertEqual(self.link()['url'], 'https://hackerone.com/own_pull', 'a broken shared pull does not hide the other')
        (shared / 'scope-pull.json').write_text(json.dumps({'source_url': 'https://bugcrowd.com/engagements/shared'}))
        self.assertEqual(self.link(), {'url': 'https://bugcrowd.com/engagements/shared', 'source': 'scope-pull.json'})

    def test_a_scope_link_out_of_the_shared_folder_is_not_followed(self):
        outside = self.dir / 'outside'
        outside.mkdir()
        (outside / 'scope-pull.json').write_text(json.dumps({'source_url': 'https://hackerone.com/outside'}))
        (self.dir / 'scopes').mkdir()
        os.symlink(outside, self.dir / 'scopes' / 'prog')
        self.assertIsNone(self.link())

    def test_discover_reads_the_shared_scope_folder(self):
        root = self.dir / 'root'
        lane = root / 'web_bounty' / 'acme' / 'web' / 'ledgers'
        lane.mkdir(parents=True)
        (lane / 'ledger.json').write_text('{"findings": []}')
        (root / 'scopes' / 'acme').mkdir(parents=True)
        (root / 'scopes' / 'acme' / 'scope-pull.json').write_text(json.dumps({'source_url': 'https://hackerone.com/acme/policy_scopes'}))
        self.assertEqual(app.discover(root)['programs'][0]['engagement'], {'url': 'https://hackerone.com/acme', 'source': 'scope-pull.json'})

    def test_discover_carries_it(self):
        lane = self.dir / 'root' / 'web_bounty' / 'acme' / 'web' / 'ledgers'
        lane.mkdir(parents=True)
        (lane / 'ledger.json').write_text('{"findings": []}')
        scope = self.dir / 'root' / 'web_bounty' / 'acme' / 'scope'
        scope.mkdir()
        (scope / 'testing-policy.md').write_text('https://hackerone.com/acme_vdp')
        programs = app.discover(self.dir / 'root')['programs']
        self.assertEqual(programs[0]['engagement'], {'url': 'https://hackerone.com/acme_vdp', 'source': 'testing-policy.md'})


class PreferenceTests(unittest.TestCase):
    def test_links_preference_is_validated(self):
        ok = json.dumps({'web_bounty/acme': 'https://bugcrowd.com/engagements/acme'})
        user_preferences.validate({'bounty-board-engagement-links': ok})
        for bad in (json.dumps({'web_bounty/acme': 'http://bugcrowd.com/x'}), json.dumps({'a': 'https://x y'}),
                    json.dumps({'a': 'https://x"><script>'}), json.dumps(['https://x']), json.dumps({'': 'https://x'}),
                    json.dumps({'a': 'https://' + 'x' * 600}), json.dumps({str(i): 'https://x' for i in range(1001)}), 'nope'):
            with self.assertRaises(ValueError, msg=bad):
                user_preferences.validate({'bounty-board-engagement-links': bad})


if __name__ == '__main__':
    unittest.main()
