"""Disposable synthetic backend for the Engagement button browser test.

Usage: python3 tests/engagement_fixture.py ROOT. Fictional programs: acme-cloud has a
scope pull from Bugcrowd, initech a testing policy that links its HackerOne program, hooli a pull
in the shared scopes/ folder (where BBH's scope puller writes), globex nothing.
"""
import json
import sys
from pathlib import Path

from tests.fixture_preferences import make_server as make_test_server

root = Path(sys.argv[1])
for program in ('acme-cloud', 'globex', 'hooli', 'initech'):
    lane = root / 'web_bounty' / program / 'web'
    (lane / 'ledgers').mkdir(parents=True)
    (lane / 'ledgers/ledger.json').write_text(json.dumps({'findings': []}))
scope = root / 'web_bounty' / 'acme-cloud' / 'scope'
scope.mkdir()
(scope / 'scope-pull.json').write_text(json.dumps({'platform': 'bugcrowd', 'program': 'acme', 'items': [],
                                                   'source_url': 'https://bugcrowd.com/engagements/acme-cloud-bbp/target_groups'}))
scope = root / 'web_bounty' / 'initech' / 'scope'
scope.mkdir()
(scope / 'testing-policy.md').write_text('# Policy\n\nSee https://hackerone.com/reports/1 and the program at '
                                         'https://hackerone.com/initech_vdp/policy_scopes for scope.\n')
scope = root / 'scopes' / 'hooli'
scope.mkdir(parents=True)
(scope / 'scope-pull.json').write_text(json.dumps({'platform': 'hackerone', 'program': 'hooli',
                                                   'source_url': 'https://hackerone.com/hooli_bbp/policy_scopes'}))
server = make_test_server(root, port=0)
print(server.server_port, flush=True)
server.serve_forever()
