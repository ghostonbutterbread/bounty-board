"""Synthetic data root for the Primitives view and the Findings default (feat/board-primitives).

Everything is fictional (*.example.test); no secrets. Layout:
  web_bounty/acme-demo/web     12 gadget lines -> 10 primitives after merging duplicate paths
                               (ready with promotion record and ledger source, residual,
                               archived, superseded, a path listed twice, a path whose last
                               line dropped the gadget tag, missing body, no path, unsafe
                               path, prose body, 'other' chain status); a non-gadget entry;
                               and a ledger with confirmed, dormant (DORMANT_ACTIVE and
                               DORMANT_HYPOTHETICAL), archived and unconfirmed findings.
  web_bounty/acme-demo/api     1 primitive
  web_bounty/globex-demo/web   2 primitives (one with hostile text), and an unknown lane
                               'recon' with a gadget that discovery ignores
  web_bounty/acme-alias        symlink to acme-demo: never counted twice
  web_bounty/_campaigns        underscore program: skipped
  web_bounty/broken-demo/web   invalid map.jsonl: one lane warning
  binaries/initech-demo/apk    1 primitive
Total visible by default: 12 (14 primitives, of which 1 archived and 1 superseded).
"""
import json
import os
from pathlib import Path

GADGET_TOTAL = 14
HIDDEN_TOTAL = 2


def write(path, content):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding='utf-8')
    return path


def body(title, capability=None, promotion=None, source=None, prose=''):
    lines = [f'# {title}', '', 'Surface: example', 'Tags: #gadget', '']
    if capability:
        lines.append('Capability:')
        lines += [f'- {key}: {value}' for key, value in capability.items()]
        lines.append('')
    for key, values in (promotion or {}).items():
        lines += [f'- {key}: {value}' for value in values]
    if prose:
        lines += ['', prose]
    if source:
        lines += ['', f'Source: ledger {source}']
    return '\n'.join(lines) + '\n'


def lane_maps(root, family, program, lane, entries, bodies):
    maps = Path(root) / family / program / lane / 'recon' / 'maps'
    maps.mkdir(parents=True, exist_ok=True)
    (maps / 'map.jsonl').write_text(''.join(json.dumps(e, ensure_ascii=False) + '\n' for e in entries), encoding='utf-8')
    for rel, text in bodies.items():
        write(maps / rel, text)
    return maps


def entry(title, path, *, ts, tags=('gadget',), surface='xss', status='active', **extra):
    return {'title': title, 'url': 'https://app.acme.example.test/', 'surface': surface, 'scope': 'surface',
            'status': status, 'path': path, 'tags': list(tags), 'timestamp': ts, 'agent': 'fixture', **extra}


def make_root(root):
    root = Path(root)
    # ---- acme-demo/web ----
    acme = [
        entry('Ready redirect primitive', 'redirect/_surface/ready/index.md', ts='2026-11-30T10:00:00Z', surface='open-redirect',
              tags=('gadget', 'close-to-bug'),
              tag_history=[{'timestamp': '2026-10-20T10:00:00Z', 'added': ['close-to-bug'], 'removed': [], 'agent': 'f', 'reason': 'first'},
                           {'timestamp': '2026-10-25T10:00:00Z', 'added': [], 'removed': ['close-to-bug'], 'agent': 'f', 'reason': 'negative'},
                           {'timestamp': '2026-11-01T10:00:00Z', 'added': ['close-to-bug'], 'removed': [], 'agent': 'f', 'reason': 'one link left'}],
              # Chain: Other chain (html injection) -> Missing body (+ CSP bypass -> XSS) -> Ready redirect (XSS -> ATO).
              needs=[['xss@app.acme.example.test'], ['victim-session@app.acme.example.test']], gives=['ato']),
        entry('Residual oracle primitive', 'xss/_surface/oracle/index.md', ts='2026-11-29T10:00:00Z', tags=('gadget', 'residual'),
              needs=[['anonymous']], gives=['oracle@app.acme.example.test'], headline='Login timing reveals which accounts exist'),
        entry('Archived primitive', 'xss/_surface/archived/index.md', ts='2026-11-28T10:00:00Z', status='archived'),
        entry('Superseded primitive', 'xss/_surface/superseded/index.md', ts='2026-11-27T10:00:00Z',
              superseded_by='xss/_surface/oracle/index.md'),
        entry('Duplicate path old title', 'ssrf/_surface/dup/index.md', ts='2026-11-20T10:00:00Z', surface='ssrf'),
        entry('Not a gadget', 'recon/_surface/plain/index.md', ts='2026-11-26T10:00:00Z', tags=('recon',)),
        entry('Dropped gadget tag (old line)', 'xss/_surface/dropped/index.md', ts='2026-11-25T10:00:00Z'),
        entry('Missing body primitive', 'xss/_surface/missing/index.md', ts='2026-11-24T10:00:00Z',
              needs=[['html-injection@app.acme.example.test', 'csp-bypass@app.acme.example.test']], gives=['xss@app.acme.example.test']),
        {'title': 'No path primitive', 'surface': 'auth', 'status': 'active', 'tags': ['gadget'], 'timestamp': '2026-11-23T10:00:00Z'},
        entry('Unsafe path primitive', '../escape/index.md', ts='2026-11-22T10:00:00Z'),
        entry('Prose primitive', 'xss/_surface/prose/index.md', ts='2026-11-21T10:00:00Z', needs='xss', gives=['ato', 7]),   # bad shapes: dropped
        entry('Other chain primitive', 'xss/_surface/other/index.md', ts='2026-11-19T10:00:00Z',
              needs=[['own-account']], gives=['html-injection@app.acme.example.test']),
        # Later lines for already-listed paths: the last line wins.
        entry('Duplicate path new title', 'ssrf/_surface/dup/index.md', ts='2026-11-26T12:00:00Z', surface='ssrf'),
        entry('Dropped gadget tag (new line)', 'xss/_surface/dropped/index.md', ts='2026-11-26T13:00:00Z', tags=('negative',)),
    ]
    acme_bodies = {
        'redirect/_surface/ready/index.md': body('Ready redirect primitive', {
            'grants': 'navigation of the victim to any https origin after login',
            'requires': 'a victim who follows a crafted login link',
            'crosses': 'attacker-link->victim-navigation',
            'crosses_detail': 'next= is only prefix-checked',
            'chain_status': 'ready',
            'chain_watch': 'any token-in-fragment OAuth flow on app.acme.example.test'},
            promotion={'tried': ['double-encoded next= (normalized away)', 'backslash host (refused)'],
                       'untried': ['unicode dot host'], 'blocked': ['token flow needs a second account']},
            source='acme-demo/web A01'),
        'xss/_surface/oracle/index.md': body('Residual oracle primitive', {
            'grants': 'a timing oracle on account existence',
            'requires': 'roughly 200 requests per guess',
            'crosses': 'anonymous->account-existence',
            'chain_status': 'deferred.',
            'chain_watch': 'a rate limit change',
            'residual_class': 'oracle',
            'disclosed_by': 'login timing',
            'composes_with': 'credential stuffing'}),
        'xss/_surface/archived/index.md': body('Archived primitive', {'grants': 'nothing any more', 'requires': 'n/a', 'chain_status': 'watch'}),
        'xss/_surface/superseded/index.md': body('Superseded primitive', {'grants': 'an older oracle', 'requires': 'n/a', 'chain_status': 'watch'}),
        'ssrf/_surface/dup/index.md': body('Duplicate path', {'grants': 'server-side GET to example hosts', 'requires': 'an internal target', 'chain_status': 'watch',
                                                              'chain_watch': 'a response-body oracle'}, source='acme-demo/web A07.'),
        'xss/_surface/dropped/index.md': body('Dropped', {'grants': 'should not appear', 'chain_status': 'ready'}),
        'xss/_surface/prose/index.md': '# Prose primitive\n\nOnly free text here; no capability lines.\n',
        'xss/_surface/other/index.md': body('Other chain primitive', {'grants': 'html injection in a preview', 'requires': 'a CSP bypass', 'chain_status': 'd19-filed'}),
        'recon/_surface/plain/index.md': body('Not a gadget', {'grants': 'should not appear'}),
    }
    lane_maps(root, 'web_bounty', 'acme-demo', 'web', acme, acme_bodies)
    ledger = {'findings': [
        {'fid': 'A01', 'title': 'Confirmed redirect to token theft', 'severity': 'HIGH', 'class_name': 'open-redirect', 'status': 'confirmed', 'review_tier': 'CONFIRMED'},
        {'fid': 'A02', 'title': 'Active-tier primitive finding', 'severity': 'MEDIUM', 'class_name': 'xss', 'status': 'dormant', 'review_tier': 'DORMANT_ACTIVE'},
        {'fid': 'A03', 'title': 'Hypothetical-tier finding', 'severity': 'LOW', 'class_name': 'xss', 'status': 'dormant', 'review_tier': 'DORMANT_HYPOTHETICAL'},
        {'fid': 'A04', 'title': 'Archived finding', 'severity': 'LOW', 'class_name': 'xss', 'status': 'archive', 'review_tier': 'DORMANT_HYPOTHETICAL'},
        {'fid': 'A05', 'title': 'Raw inconclusive finding', 'severity': 'INFO', 'class_name': 'info', 'status': 'raw', 'review_tier': 'INCONCLUSIVE'},
        {'fid': 'A06', 'title': 'Confirmed despite a primitive tier', 'severity': 'HIGH', 'class_name': 'xss', 'status': 'confirmed', 'review_tier': 'DORMANT_ACTIVE'},
        {'fid': 'A07', 'title': 'Active with a confirmed tier', 'severity': 'MEDIUM', 'class_name': 'ssrf', 'status': 'active', 'review_tier': 'CONFIRMED'},
    ]}
    write(root / 'web_bounty/acme-demo/web/ledgers/ledger.json', json.dumps(ledger, indent=1))
    # ---- acme-demo/api ----
    lane_maps(root, 'web_bounty', 'acme-demo', 'api', [
        entry('API watch primitive', 'api/_surface/watch/index.md', ts='2026-11-18T10:00:00Z', surface='api')],
        {'api/_surface/watch/index.md': body('API watch primitive', {'grants': 'reads of public order ids', 'requires': 'a guessable id', 'chain_status': 'watch'})})
    # ---- globex-demo/web (+ an unknown lane) ----
    lane_maps(root, 'web_bounty', 'globex-demo', 'web', [
        entry('Globex upload primitive', 'upload/_surface/svg/index.md', ts='2026-11-17T10:00:00Z', surface='upload'),
        entry('<img src=x onerror="window.__pwned=1"> hostile title', 'xss/_surface/hostile/index.md', ts='2026-11-16T10:00:00Z')],
        {'upload/_surface/svg/index.md': body('Globex upload primitive', {'grants': 'stored SVG on the cdn origin', 'requires': 'a same-origin render', 'chain_status': 'deferred'}),
         'xss/_surface/hostile/index.md': body('Hostile', {'grants': '<script>window.__pwned=2</script> inert', 'requires': '\u202ebidi\u202c text', 'chain_status': 'watch'})})
    lane_maps(root, 'web_bounty', 'globex-demo', 'recon', [entry('Unknown lane gadget', 'x/index.md', ts='2026-11-15T10:00:00Z')], {'x/index.md': 'x\n'})
    # ---- skipped and broken ----
    os.symlink('acme-demo', root / 'web_bounty' / 'acme-alias')
    lane_maps(root, 'web_bounty', '_campaigns', 'web', [entry('Campaign gadget', 'x/index.md', ts='2026-11-15T10:00:00Z')], {'x/index.md': 'x\n'})
    write(root / 'web_bounty/broken-demo/web/recon/maps/map.jsonl', '{not json\n')
    # ---- binaries ----
    lane_maps(root, 'binaries', 'initech-demo', 'apk', [
        entry('APK exported activity primitive', 'intent/_surface/exported/index.md', ts='2026-11-14T10:00:00Z', surface='intent')],
        {'intent/_surface/exported/index.md': body('APK primitive', {'grants': 'start of an exported activity', 'requires': 'a malicious installed app', 'chain_status': 'watch',
                                                                      'residual_class': 'reachability'})})
    return root
