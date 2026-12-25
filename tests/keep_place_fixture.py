"""Disposable synthetic backend for the "keep my place" browser tests (static/tests/keep-place.synthetic.test.cjs).

Usage: keep_place_fixture.py <base> [writer|readonly]
Two programs with enough findings, reports and map entries that every list scrolls.
writer runs with live editing and the fake BBH writer from test_ledger_actions; readonly loads the
workspace in phases, so data arrives in the background. A test adds a report by writing
<base>/data/web_bounty/<program>/web/reports/<name>.md. Prints the port. Synthetic data only.
"""
import json
import os
import sys
import time
from pathlib import Path

import app
from test_ledger_actions import FAKE_WRITER

base = Path(sys.argv[1])
mode = sys.argv[2] if len(sys.argv) > 2 else 'writer'
root = base / 'data'
CLASSES = ['xss', 'idor', 'ssrf', 'open-redirect', 'race-condition']
SEVERITIES = ['HIGH', 'MEDIUM', 'LOW']
now = time.time()
for name, prefix, count in (('orchard', 'F', 90), ('lantern', 'L', 50)):
    lane = root / 'web_bounty' / name / 'web'
    for folder in ('ledgers', 'recon/maps', 'reports'):
        (lane / folder).mkdir(parents=True)
    (lane / 'recon/maps/map.jsonl').write_text(''.join(
        json.dumps({'title': f'{name} entry {i:03d}', 'path': f'xss/_surface/e{i:03d}/index.md', 'tags': []}) + '\n' for i in range(250)))
    body = lane / 'recon/maps/xss/_surface/e060/index.md'
    body.parent.mkdir(parents=True)
    body.write_text(f'Body of {name} entry 060\n')
    ledger = []
    for i in range(count):
        fid = f'{prefix}{i:03d}'
        rel = f'{fid}-item/{name}.example-{fid}.md'
        path = lane / 'reports' / rel
        path.parent.mkdir()
        path.write_text(f'# Synthetic finding {fid}\n\n' + ''.join(f'Paragraph {n} of the report for {fid}.\n\n' for n in range(60)))
        age = 3600 + i * 600 + (300 if name == 'lantern' else 0)
        os.utime(path, (now - age, now - age))
        ledger.append({'fid': fid, 'title': f'Synthetic finding {fid}', 'class_name': CLASSES[i % len(CLASSES)],
                       'severity': SEVERITIES[i % len(SEVERITIES)], 'status': 'confirmed', 'report_path': f'reports/{rel}',
                       'submission': {'state': 'submitted'} if i % 2 else {'state': 'not_submitted'}})
    (lane / 'ledgers/ledger.json').write_text(json.dumps({'findings': ledger}))

writer = None
if mode == 'writer':
    (base / 'bin').mkdir()
    writer = base / 'bin/bbh'
    writer.write_text(FAKE_WRITER)
    writer.chmod(0o700)
    os.environ['FAKE_LOG'] = str(base / 'writer.log')
    os.environ['FAKE_MODE'] = str(base / 'mode')
    os.environ['FAKE_HELP'] = ('--edit-finding --patch-file --root --family --lane --from-file --set-submission --submission-state '
                               '--submission-result --submission-report --delete-finding --actor duplicate_risk duplicate_risk_reason')
server = app.make_server(root, port=0, writer=writer, accept_uncoordinated_writes=writer is not None, state_dir=base / 'state',
                         user_config=base / 'config' / 'user.conf', live_edit_dir=base / 'live' if writer else None)
print(server.server_port, flush=True)
server.serve_forever()
