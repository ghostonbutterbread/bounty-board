"""Synthetic data root for the Hunt view (hunt_map.py, static/modules/hunt.js). Everything is fictional
(*.example.test); no secrets.

  web_bounty/acme-demo/web
    attempts  run bunny-acme-xss-20261201T000000Z: 3 xss attempts on one URL (two query strings), one naming
              control app-csp; 1 ssrf attempt
              run goal-acme-ssrf-20261202T000000Z: 1 ssrf attempt, 1 with no class and a placeholder
              timestamp; its goal-state.json (class ssrf, paused_bounded, a next step)
    coverage  xss blocked twice for one reason, xss bounded, ssrf in progress
    MapStore  close-to-bug xss gadget, archived xss gadget, open xss lead, an auth gadget the bypass board
              chains past the CSP, a negative xss observation
    controls  app-csp (csp, open, 3 observe rows + 1 bypass family), edge-waf (bypassed); with no class recorded:
              help-csp (csp layer, so xss), fetch-allowlist (gives ssrf@...)
    blockers  B-1 (ssrf) opened then resolved; B-2 (xss) open
    ledger    F1 confirmed SSRF; F2 archived XSS
  web_bounty/globex-demo/web   2 xss attempts only
  web_bounty/acme-alias        symlink to acme-demo: never read
  web_bounty/initech-demo/web  an empty ledger only
With home, agent session folders (agent_sessions): acme-demo now, globex-demo 2 days ago, initech-demo 10 days ago.
BOARD is what the fake BBH bypass board prints for acme-demo.
"""
import json
import sqlite3
from pathlib import Path

ACME = 'web_bounty/acme-demo'
GLOBEX = 'web_bounty/globex-demo'
BOARD = {
    'program': 'acme-demo',
    'rows': [{'kind': 'control', 'id': 'app-csp', 'name': 'app CSP', 'class': 'xss', 'rank_state': 'gem', 'state': 'gem',
              'tier': 1, 'chance': 0.4, 'difficulty': 'medium', 'next': 'reuse the cached nonce from the help page',
              'needs': ['prove the input reaches the sink'], 'then': '- chain the session token gadget',
              'payoff': 'script execution on app.example.test', 'walked': 2, 'worked': 0, 'open_families': [],
              'chain': [{'gadget': 'auth/app.example.test_s_login/token-in-url/index.md', 'title': 'Session token in URL',
                         'headline': '', 'needs': ['victim-action']}]},
             {'kind': 'sink', 'id': 'ignored-sink'}],
    'suggested': {'kind': 'control', 'id': 'app-csp'}, 'open': 1, 'closed': 1, 'sinks': 1,
}


def write(path, content):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding='utf-8')
    return path


def jsonl(path, rows):
    return write(path, ''.join(json.dumps(row) + '\n' for row in rows))


def attempt(run, n, cls, target, outcome, ts, **extra):
    row = {'attempt_id': f'A-{run[:5]}-{n}', 'run_id': run, 'timestamp': ts, 'tool': 'curl', 'target': target,
           'subject': target, 'input_location': extra.pop('input_location', 'query q'), 'payload_family': extra.pop('family', 'canary'),
           'variable_changed': extra.pop('changed', 'quote style'), 'outcome': outcome, 'stop_reason': extra.pop('stop', None),
           'event_type': 'probe', 'schema_version': 1, 'ai_reviewed_by': [{'agent_id': 'bunny-hunter:Demo', 'model_id': 'demo/model-a'}]}
    if cls is not None:
        row['vuln_class'] = cls
    row.update(extra)
    return row


def make_root(root, home=None):
    root = Path(root)
    lane = root / 'web_bounty' / 'acme-demo' / 'web'
    bunny, goal = 'bunny-acme-xss-20261201T000000Z', 'goal-acme-ssrf-20261202T000000Z'
    search = 'https://app.example.test/search'
    jsonl(lane / 'attempts' / '_runs' / bunny / 'attempts.jsonl', [
        attempt(bunny, 1, 'xss', search + '?q=1', 'reflected, encoded', '2026-12-01T00:01:00Z'),
        attempt(bunny, 2, 'reflected-xss', search + '?q=2', 'reflected raw, CSP blocked inline', '2026-12-01T00:02:00Z',
                control_id='app-csp', verdict='blocked', payload='<img src=x onerror=alert(1)>'),
        attempt(bunny, 3, 'xss', search, 'no reflection', '2026-12-01T00:03:00Z', input_location='fragment', family='dom-source'),
        attempt(bunny, 4, 'ssrf', 'https://app.example.test/import', 'fetched only allowlisted host', '2026-12-01T00:04:00Z'),
    ])
    jsonl(lane / 'attempts' / '_runs' / goal / 'attempts.jsonl', [
        attempt(goal, 1, 'SSRF', 'https://app.example.test/webhook', 'internal address refused', '2026-12-02T00:01:00Z', stop='allowlist holds'),
        attempt(goal, 2, None, 'https://app.example.test/webhook', 'no change', 'TSPLACEHOLDER'),
    ])
    write(lane / 'attempts' / '_runs' / goal / 'goal-state.json', json.dumps({
        'program': 'acme-demo', 'vulnerability_class': 'ssrf', 'mode': 'focused-surface', 'objective': 'find SSRF in the importers',
        'skills': ['ssrf', 'coverage'], 'created_at': '2026-12-02T00:00:00Z', 'pressure': 'warm',
        'checkpoints': [{}], 'last_checkpoint': {'decision': 'bounded-stop', 'goal_outcome': 'paused_bounded',
                                                 'next_step': 'try the webhook importer with a redirect', 'recorded_at': '2026-12-02T01:00:00Z'}}))
    (lane / 'ledgers').mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(lane / 'ledgers' / 'surface_coverage.sqlite')
    db.executescript('''CREATE TABLE surfaces (id TEXT, kind TEXT, host TEXT, surface_key TEXT, input_key TEXT, consumer TEXT, fingerprint TEXT, run_id TEXT);
        CREATE TABLE assessments (surface_id TEXT, class_name TEXT, status TEXT, pressure TEXT, reason TEXT, boundary TEXT, axes_json TEXT, evidence_json TEXT, reopen_when TEXT, assessed_fingerprint TEXT);''')
    db.executemany('INSERT INTO surfaces VALUES (?,?,?,?,?,?,?,?)', [
        ('s1', 'endpoint', 'app.example.test', 'GET /search', 'q', None, None, None),
        ('s2', 'endpoint', 'app.example.test', 'GET /help', 'topic', None, None, None),
        ('s3', 'endpoint', 'app.example.test', 'GET /profile', None, None, None, None),
        ('s4', 'endpoint', 'app.example.test', 'POST /webhook', 'url', None, None, None)])
    db.executemany('INSERT INTO assessments VALUES (?,?,?,?,?,?,?,?,?,?)', [
        ('s1', 'xss', 'blocked', None, 'CSP blocks inline script', None, '[]', '[]', 'a nonce leaks', None),
        ('s2', 'xss', 'blocked', None, 'CSP  blocks inline script', None, '[]', '[]', None, None),
        ('s3', 'xss', 'exhausted', None, None, 'output encoded everywhere', '[]', '[]', None, None),
        ('s4', 'ssrf', 'in_progress', None, None, None, '[]', '[]', None, None)])
    db.commit(); db.close()
    maps = lane / 'recon' / 'maps'
    jsonl(maps / 'map.jsonl', [
        {'path': 'xss/app.example.test_s_profile/title-raw/index.md', 'url': 'https://app.example.test/profile', 'surface': 'xss',
         'scope': 'url', 'status': 'active', 'tags': ['gadget', 'close-to-bug'], 'title': 'Profile title stored raw',
         'timestamp': '2026-12-03T00:00:00Z', 'gives': ['xss@app.example.test'], 'needs': [['victim-action']], 'headline': 'Raw title reaches innerHTML'},
        {'path': 'xss/app.example.test_s_old/old/index.md', 'surface': 'xss', 'status': 'archived', 'tags': ['gadget'], 'title': 'Old archived gadget',
         'timestamp': '2026-11-01T00:00:00Z'},
        {'path': 'xss/app.example.test_s_search/lead/index.md', 'url': 'https://app.example.test/search', 'surface': 'xss', 'status': 'candidate',
         'tags': ['lead', 'xss', 'impact-high'], 'title': 'Search reflects into a script block', 'timestamp': '2026-12-01T05:00:00Z'},
        {'path': 'auth/app.example.test_s_login/token-in-url/index.md', 'surface': 'auth', 'status': 'active', 'tags': ['gadget'],
         'title': 'Session token in URL', 'timestamp': '2026-11-20T00:00:00Z', 'gives': ['token-read@app.example.test']},
        {'path': 'xss/app.example.test_s_search/negative/index.md', 'url': 'https://app.example.test/search?q=1', 'surface': 'xss',
         'status': 'failed', 'tags': ['negative'], 'title': 'Search output is encoded', 'timestamp': '2026-12-01T06:00:00Z'},
    ])
    write(maps / '_behaviors' / 'app-csp' / 'control.json', json.dumps({
        'id': 'app-csp', 'name': 'app CSP', 'status': 'open', 'layer': 'csp', 'vuln_class': 'xss', 'summary': 'nonce + strict-dynamic on every app page',
        'stops': 'inline script and event handlers', 'payoff': 'script execution on app.example.test', 'gives': ['xss@app.example.test'],
        'mechanisms': ['nonce'], 'difficulty': 'medium', 'updated': '2026-12-01T00:10:00Z'}))
    jsonl(maps / '_behaviors' / 'app-csp' / 'control_rows.jsonl', [
        {'id': 'r1', 'type': 'observe', 'input': 'inline <script>', 'outcome': 'rejected', 'output': 'script-src violation', 'context': 'search page'},
        {'id': 'r2', 'type': 'observe', 'input': 'script from cdn.example.test', 'outcome': 'accepted', 'output': 'runs', 'context': 'allowlisted host'},
        {'id': 'r3', 'type': 'observe', 'input': 'onerror handler', 'outcome': 'rejected', 'output': 'blocked', 'context': ''},
        {'id': 'r4', 'type': 'family', 'family': 'nonce reuse', 'state': 'open', 'result': '', 'next': 'check the help page cache'}])
    write(maps / '_behaviors' / 'edge-waf' / 'control.json', json.dumps({
        'id': 'edge-waf', 'name': 'edge WAF', 'status': 'bypassed', 'layer': 'edge-waf', 'vuln_class': 'xss'}))
    write(maps / '_behaviors' / 'help-csp' / 'control.json', json.dumps({
        'id': 'help-csp', 'name': 'help CSP', 'status': 'not-bypassed', 'layer': 'csp'}))
    write(maps / '_behaviors' / 'fetch-allowlist' / 'control.json', json.dumps({
        'id': 'fetch-allowlist', 'name': 'fetch allowlist', 'status': 'open', 'layer': 'input-validator', 'gives': ['ssrf@app.example.test']}))
    jsonl(lane / 'blockers' / 'events.jsonl', [
        {'blocker_id': 'B-1', 'blocker_key': 'webhook-owned-endpoint', 'blocker_type': 'owned-fixture', 'lifecycle': 'open',
         'subject': 'POST /webhook needs an owned receiver', 'test_scope': 'ssrf:webhook', 'reason': 'no receiver', 'timestamp': '2026-12-02T00:00:00Z'},
        {'blocker_id': 'B-2', 'blocker_key': 'second-account', 'blocker_type': 'auth-state', 'lifecycle': 'open',
         'subject': 'stored XSS needs a second account', 'test_scope': 'xss:profile', 'reason': 'one account only',
         'unblock_condition': 'a second owned account', 'timestamp': '2026-12-03T00:00:00Z'},
        {'blocker_id': 'B-1', 'blocker_key': 'webhook-owned-endpoint', 'blocker_type': 'owned-fixture', 'lifecycle': 'resolved',
         'subject': 'POST /webhook needs an owned receiver', 'test_scope': 'ssrf:webhook', 'timestamp': '2026-12-04T00:00:00Z'},
    ])
    write(lane / 'ledgers' / 'ledger.json', json.dumps({'program': 'acme-demo', 'version': 1, 'findings': [
        {'fid': 'F1', 'title': 'Webhook fetches internal hosts', 'class_name': 'SSRF', 'severity': 'HIGH', 'status': 'confirmed',
         'duplicate_risk': 'LOW', 'duplicate_risk_reason': 'New importer', 'submission': {'state': 'not_submitted'}},
        {'fid': 'F2', 'title': 'Old reflected XSS', 'class_name': 'xss', 'severity': 'LOW', 'status': 'archive'}]}))
    other = root / 'web_bounty' / 'globex-demo' / 'web'
    jsonl(other / 'attempts' / '_runs' / 'hunt-globex-20261205T000000Z' / 'attempts.jsonl', [
        attempt('hunt-globex-20261205T000000Z', 1, 'xss', 'https://globex.example.test/', 'no reflection', '2026-12-05T00:00:00Z'),
        attempt('hunt-globex-20261205T000000Z', 2, 'dom-xss', 'https://globex.example.test/#x', 'hash ignored', '2026-12-05T00:01:00Z')])
    (root / 'web_bounty' / 'acme-alias').symlink_to(root / 'web_bounty' / 'acme-demo', target_is_directory=True)
    write(root / 'web_bounty' / 'initech-demo' / 'web' / 'ledgers' / 'ledger.json', json.dumps({'findings': []}))
    if home is not None:
        agent_sessions(root, Path(home))
    return root


def agent_sessions(root, home, now=None):
    """Agent session folders under home, as omp and Claude Code name them: acme-demo active now (omp, web lane),
    globex-demo two days ago (Claude, program folder), initech-demo ten days ago (omp, a deeper folder)."""
    import os
    import time
    from hunt_map import claude_slug, omp_slug
    now = time.time() if now is None else now
    programs = root / 'web_bounty'
    for folder, slug, base, age in ((programs / 'acme-demo' / 'web', omp_slug, home / '.omp' / 'agent' / 'sessions', 0),
                                    (programs / 'globex-demo', claude_slug, home / '.claude' / 'projects', 2 * 86400),
                                    (programs / 'initech-demo' / 'web' / 'notes', omp_slug, home / '.omp' / 'agent' / 'sessions', 10 * 86400)):
        path = write(base / slug(folder, home) / 'session.jsonl', '{}\n')
        os.utime(path, (now - age, now - age))
        os.utime(path.parent, (now - age, now - age))
