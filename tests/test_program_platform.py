"""Synthetic tests for program_platform.py: which bounty platform a program is on (disposable roots only)."""
import json
import os
import tempfile
import unittest
from pathlib import Path

import app
from program_platform import ProgramPlatforms, platform_key


class LookupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='platform-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'root'
        (self.root / 'scopes').mkdir(parents=True)
        self.links = 0

        def link(root, directory):
            self.links += 1
            return app.engagement_link(root, directory)
        self.platforms = ProgramPlatforms(link)

    def program(self, name, family='web_bounty'):
        path = self.root / family / name
        path.mkdir(parents=True, exist_ok=True)
        return path

    def write(self, path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value if isinstance(value, str) else json.dumps(value))

    def lookup(self, name, family='web_bounty'):
        return self.platforms.lookup(self.root, family, name)

    def test_keys(self):
        for value, key in (('hackerone', 'hackerone'), (' Bugcrowd ', 'bugcrowd'), ('ctfbox', 'other'), ('local-lab', 'other'),
                           ('', 'not_recorded'), (None, 'not_recorded'), (7, 'not_recorded'), ('not_recorded', 'other')):
            self.assertEqual(platform_key(value), key, repr(value))

    def test_shared_scope_folder_names_it_for_every_family(self):
        self.program('acme'), self.program('acme', 'binaries')
        self.write(self.root / 'scopes/acme/scope-pull.json', {'platform': 'bugcrowd'})
        self.assertEqual(self.lookup('acme'), ('bugcrowd', False))
        self.assertEqual(self.lookup('acme', 'binaries'), ('bugcrowd', False))

    def test_sources_in_order(self):
        own = self.program('acme') / 'scope'
        self.assertEqual(self.lookup('acme'), ('not_recorded', False))
        self.write(own / 'testing-policy.md', 'Program: https://hackerone.com/acme\n')
        self.assertEqual(self.lookup('acme'), ('hackerone', False), 'the program page link')
        self.write(self.root / 'scopes/acme/testing-policy.md', 'Program: https://bugcrowd.com/engagements/acme\n')
        self.assertEqual(self.lookup('acme'), ('bugcrowd', False), 'the shared policy text comes first, and a new one is noticed')
        self.write(own / 'scope-pull.json', {'platform': 'intigriti'})
        self.assertEqual(self.lookup('acme'), ('intigriti', False), "the program's own scope folder")
        self.write(self.root / 'scopes/acme/rules-of-engagement.json', {'platform': 'yeswehack'})
        self.assertEqual(self.lookup('acme'), ('yeswehack', False), 'the shared scope folder')
        self.write(self.root / 'scopes/acme/scope-pull.json', {'platform': 'bugcrowd'})
        self.assertEqual(self.lookup('acme'), ('bugcrowd', False), 'the last pull')

    def test_files_are_read_again_only_when_they_change(self):
        self.program('acme')
        pull = self.root / 'scopes/acme/scope-pull.json'
        self.write(pull, {'platform': ''})
        self.assertEqual([self.lookup('acme') for _ in range(3)], [('not_recorded', False)] * 3)
        self.assertEqual(self.links, 1)
        self.write(pull, {'platform': 'hackerone'})
        self.assertEqual(self.lookup('acme'), ('hackerone', False))

    def test_an_unreadable_file_is_reported_unless_another_source_answers(self):
        own = self.program('acme') / 'scope'
        self.write(self.root / 'scopes/acme/scope-pull.json', '{not json')
        self.assertEqual(self.lookup('acme'), ('not_recorded', True))
        self.write(own / 'scope-pull.json', {'platform': 'hackerone'})
        self.assertEqual(self.lookup('acme'), ('hackerone', False))

    def test_links_out_of_the_scopes_folder_are_not_followed(self):
        outside = Path(self.tmp.name) / 'outside'
        self.write(outside / 'scope-pull.json', {'platform': 'bugcrowd'})
        self.program('acme'), self.program('globex'), self.program('initech')
        os.symlink(outside, self.root / 'scopes/acme')
        self.assertEqual(self.lookup('acme')[0], 'not_recorded')
        (self.root / 'scopes/globex').mkdir()
        os.symlink(outside / 'scope-pull.json', self.root / 'scopes/globex/scope-pull.json')
        self.assertEqual(self.lookup('globex'), ('not_recorded', True))
        # An alias inside the scopes folder is a supported layout.
        self.write(self.root / 'scopes/initech-bbp/scope-pull.json', {'platform': 'hackerone'})
        os.symlink('initech-bbp', self.root / 'scopes/initech')
        self.assertEqual(self.lookup('initech'), ('hackerone', False))


if __name__ == '__main__':
    unittest.main()
