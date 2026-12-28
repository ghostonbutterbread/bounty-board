"""Synthetic lane with long MapStore and coverage lists, for the batched list browser test (feat/board-perf)."""
import json
import os
import sqlite3
import sys
from pathlib import Path

import app
from tests.fixture_preferences import make_server as make_test_server

root = Path(sys.argv[1])
lane = root / 'web_bounty' / 'alpha' / 'web'
maps = lane / 'recon/maps'
maps.mkdir(parents=True)
(lane / 'ledgers').mkdir(parents=True)
(lane / 'reports').mkdir()
(lane / 'ledgers/ledger.json').write_text(json.dumps({'findings': [{'fid': 'A1', 'title': 'alpha finding'}]}))
entries = [{'title': f'entry {i:03d}', 'path': f'xss/_surface/e{i:03d}/index.md', 'tags': []} for i in range(250)]
(maps / 'map.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in entries))
for i in (0, 229):
    body = maps / entries[i]['path']
    body.parent.mkdir(parents=True)
    body.write_text(f'body of entry {i:03d}')
db = sqlite3.connect(lane / 'ledgers/surface_coverage.sqlite')
db.executescript('''CREATE TABLE surfaces (id TEXT, kind TEXT, host TEXT, surface_key TEXT, input_key TEXT, consumer TEXT, fingerprint TEXT, run_id TEXT);
CREATE TABLE assessments (surface_id TEXT, class_name TEXT, status TEXT, pressure TEXT, reason TEXT, boundary TEXT, axes_json TEXT, evidence_json TEXT, reopen_when TEXT, assessed_fingerprint TEXT);''')
for i in range(250):
    db.execute('INSERT INTO surfaces VALUES (?,?,?,?,?,?,?,?)', (str(i), 'endpoint', 'example.test', f'/surface-{i:03d}', None, None, None, None))
    db.execute('INSERT INTO assessments VALUES (?,?,?,?,?,?,?,?,?,?)', (str(i), 'xss', 'untested', None, None, None, '[]', '[]', None, None))
db.commit()
db.close()
options = {}
if os.environ.get('WRITER_FIXTURE'):   # finding edits on, as on the live Board: the browser gets the light load
    app.writer_available = lambda writer: True
    options = {'writer': root / 'fake-writer', 'accept_uncoordinated_writes': True}
server = make_test_server(root, port=0, **options)
print(server.server_port, flush=True)
server.serve_forever()
