"""Recon map (feat/board-recon-map): data behind the visual Recon intel views.

* ``js_profile``: what kind of JavaScript a lane holds (URL extension: .js,
  .mjs, .cjs, …; files that use ES module imports) and how far it has been
  worked: pulled -> chunked -> packetized -> swept (any JS observation) ->
  deep reviewed; which lenses were applied ("what we hunted for"); signals
  per host; which pages loaded it (page hosts, from provenance); and the
  signal-richest files nobody has looked at. Runs inside
  ``recon_intel.js_library_summary`` on the same read-only connection, in the
  background worker.
* ``url_host_detail`` / ``host_detail``: everything the Board knows about one
  host of one lane, for the host drawer: URL count and distinct routes, its
  busiest paths and parameters, what was tested there and how it ended,
  coverage questions, findings, MapStore entries and gadgets, JS served from
  it and JS its pages loaded.

Same rules as recon_intel: read-only connections, a time budget on every
statement, capped lists, every target string display-escaped and flagged
``unsafe_chars`` when it had to be.
"""
import json
import math
import re
from collections import Counter, defaultdict
from urllib.parse import urlsplit

JS_EXT_KINDS = ('js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx')
# Observation statuses that mean a file was worked deeply, not only swept.
DEEP_STATUSES = frozenset({'deep_reviewed', 'exhausted', 'candidate', 'validated_signal', 'confirmed'})
SIGNAL_KEYS = ('endpoints', 'in_scope_endpoints', 'external_endpoints', 'params', 'sinks', 'sink_sites', 'sources', 'source_sites',
               'secret_hints', 'graphql_operations', 'route_hints', 'flow_hints', 'hidden_state_hints', 'imports', 'interesting_keys')
# How much a signal makes an unreviewed file worth opening first (shown with the signals, so the ranking is explainable).
HOT_WEIGHTS = {'secret_hints': 5, 'sinks': 3, 'graphql_operations': 2, 'in_scope_endpoints': 2, 'endpoints': 1,
               'route_hints': 1, 'flow_hints': 1, 'sink_sites': 0.5, 'params': 0.25}
JS_ROW_LIMIT = 200_000
PROVENANCE_LIMIT = 300_000
ARTIFACT_LIMIT = 2_000_000
HOT_LIMIT = 30
FILES_PER_HOST = 8
HOST_SAMPLE = 20_000        # URLs of one host read for its paths and parameters
HOST_COUNT_CAP = 250_000


def url_kind(url):
    """'js', 'mjs', … from a JS URL's last path segment; 'none' without an extension; 'other'."""
    try:
        path = urlsplit(url).path if '://' in url else url.split('?', 1)[0].split('#', 1)[0]
    except ValueError:
        return 'other'
    last = path.rsplit('/', 1)[-1]
    if '.' not in last.strip('.'):
        return 'none'
    ext = last.rsplit('.', 1)[-1].lower()
    return ext if ext in JS_EXT_KINDS else 'other'


def deep_status(status):
    value = str(status or '').strip().lower()
    return value in DEEP_STATUSES or value.startswith('closed')


def hot_score(signals):
    return round(sum(HOT_WEIGHTS.get(k, 0) * v for k, v in signals.items()), 2)


def _signals(raw):
    try:
        value = json.loads(raw) if raw else None
    except (TypeError, ValueError):
        return {}
    if not isinstance(value, dict):
        return {}
    return {k: int(v) for k, v in value.items()
            if k in SIGNAL_KEYS and isinstance(v, (int, float)) and math.isfinite(v) and v > 0}


def js_profile(db, cols, c, detail):
    """Kinds, depth funnel and lenses (always); per host, page hosts and the hot list (detail)."""
    from recon_intel import QueryTimeout, host_of, is_unsafe, text
    jf = cols['js_files']
    want = ['sha256', 'byte_count', 'target_host'] + [k for k in ('chunk_count', 'signal_counts_json') if k in jf]
    try:
        rows = db.query(f'SELECT {", ".join(want)} FROM js_files LIMIT ?', (JS_ROW_LIMIT + 1,))
    except QueryTimeout:
        c.fail('js_profile', 'timeout')
        return None
    rows = c.capped('js_profile', rows, JS_ROW_LIMIT)
    files = {}
    for row in rows:
        r = dict(zip(want, row))
        files[r['sha256']] = {'bytes': r['byte_count'] or 0, 'host': r['target_host'], 'chunks': r.get('chunk_count') or 0,
                              'signals': _signals(r.get('signal_counts_json')), 'url': None, 'chunked': False, 'packet': False,
                              'lenses': set(), 'swept': False, 'deep': False}
    url_of = {}
    if {'sha256', 'js_url'} <= cols['js_url_aliases']:
        try:
            for sha, url in db.query('SELECT sha256, MIN(js_url) FROM js_url_aliases GROUP BY sha256'):
                if sha in files:
                    files[sha]['url'] = url
                url_of.setdefault(url, sha)
            for sha, url in c.capped('js_aliases', db.query('SELECT sha256, js_url FROM js_url_aliases LIMIT ?', (JS_ROW_LIMIT + 1,)), JS_ROW_LIMIT):
                url_of.setdefault(url, sha)
        except QueryTimeout:
            c.fail('js_kinds', 'timeout', 'file kinds unknown')
    if {'sha256', 'artifact_type'} <= cols['js_artifacts']:
        try:
            for sha, kind in db.query("SELECT DISTINCT sha256, artifact_type FROM js_artifacts WHERE artifact_type IN ('chunk', 'packet') LIMIT ?",
                                      (ARTIFACT_LIMIT,)):
                entry = files.get(sha)
                if entry:
                    entry['chunked' if kind == 'chunk' else 'packet'] = True
        except QueryTimeout:
            c.fail('js_artifacts', 'timeout', 'chunk and packet stages unknown')
    lenses = defaultdict(lambda: {'files': set(), 'observations': 0, 'deep': 0, 'open': 0})
    jo = cols['js_observations']
    if {'lens', 'status'} <= jo and ({'sha256'} & jo or {'js_url'} & jo):
        ocols = [k for k in ('sha256', 'js_url', 'lens', 'status', 'next_action') if k in jo]
        try:
            for row in c.capped('js_lenses', db.query(f'SELECT {", ".join(ocols)} FROM js_observations LIMIT ?', (JS_ROW_LIMIT + 1,)), JS_ROW_LIMIT):
                o = dict(zip(ocols, row))
                sha = o.get('sha256') if o.get('sha256') in files else url_of.get(o.get('js_url'))
                lens = str(o.get('lens') or '').strip() or '(no lens)'
                deep = deep_status(o.get('status'))
                info = lenses[lens]
                info['observations'] += 1
                info['deep'] += deep
                info['open'] += bool(str(o.get('next_action') or '').strip()) and not deep
                if sha in files:
                    info['files'].add(sha)
                    files[sha]['swept'] = True
                    files[sha]['deep'] |= deep
                    files[sha]['lenses'].add(lens)
        except QueryTimeout:
            c.fail('js_lenses', 'timeout')
    kinds = defaultdict(lambda: {'files': 0, 'bytes': 0})
    depth = Counter()
    modules = {'files': 0, 'bytes': 0}
    worked_bytes = 0
    for f in files.values():
        kind = url_kind(f['url']) if f['url'] else 'unknown'
        f['kind'] = kind
        kinds[kind]['files'] += 1
        kinds[kind]['bytes'] += f['bytes']
        if f['signals'].get('imports'):
            modules['files'] += 1
            modules['bytes'] += f['bytes']
        f['chunked'] |= f['chunks'] > 0
        depth['pulled'] += 1
        depth['chunked'] += f['chunked']
        depth['packetized'] += f['packet']
        depth['swept'] += f['swept']
        depth['deep'] += f['deep']
        worked_bytes += f['bytes'] if f['swept'] else 0
    out = {'kinds': {k: v for k, v in sorted(kinds.items(), key=lambda kv: -kv[1]['bytes'])},
           'modules': modules, 'depth': {k: depth[k] for k in ('pulled', 'chunked', 'packetized', 'swept', 'deep')},
           'swept_bytes': worked_bytes,
           'lenses': sorted(({'lens': text(name, 80), 'files': len(v['files']), 'observations': v['observations'], 'deep': v['deep'],
                              'open': v['open'], 'unsafe_chars': is_unsafe(name)} for name, v in lenses.items()),
                            key=lambda x: (-x['files'], -x['observations'], x['lens']))[:40]}
    if not detail:
        return out
    stage = lambda f: 'deep' if f['deep'] else 'swept' if f['swept'] else 'packetized' if f['packet'] else 'chunked' if f['chunked'] else 'pulled'
    by_host = defaultdict(lambda: {'files': 0, 'bytes': 0, 'kinds': Counter(), 'modules': 0, 'signals': Counter(),
                                   'swept': 0, 'deep': 0, 'packetized': 0, 'top': []})
    for sha, f in files.items():
        h = by_host[f['host'] or '']
        h['files'] += 1
        h['bytes'] += f['bytes']
        h['kinds'][f['kind']] += 1
        h['modules'] += bool(f['signals'].get('imports'))
        h['signals'].update(f['signals'])
        h['swept'] += f['swept']
        h['deep'] += f['deep']
        h['packetized'] += f['packet']
        h['top'].append((hot_score(f['signals']), sha))
    def file_row(sha):
        f = files[sha]
        return {'js_url': text(f['url'], 600) if f['url'] else None, 'sha256': text(sha, 64), 'host': text(f['host']), 'bytes': f['bytes'],
                'kind': f['kind'], 'signals': f['signals'], 'score': hot_score(f['signals']), 'stage': stage(f),
                'lenses': sorted(text(l, 80) for l in f['lenses'])[:6], 'unsafe_chars': is_unsafe(f['url'], f['host'])}
    hosts = []
    files_by_host = {}
    for name, h in sorted(by_host.items(), key=lambda kv: -kv[1]['bytes'])[:300]:
        key = text(name) or ''
        hosts.append({'host': key, 'files': h['files'], 'bytes': h['bytes'], 'kinds': dict(h['kinds']), 'modules': h['modules'],
                      'signals': dict(h['signals']), 'swept': h['swept'], 'deep': h['deep'], 'packetized': h['packetized'],
                      'unsafe_chars': is_unsafe(name)})
        files_by_host[key] = [file_row(sha) for _, sha in sorted(h['top'], key=lambda t: -t[0])[:FILES_PER_HOST]]
    out['hosts'] = hosts
    out['files_by_host'] = files_by_host
    cold = sorted(((hot_score(f['signals']), sha) for sha, f in files.items() if not f['swept']), key=lambda t: -t[0])
    out['hot'] = [file_row(sha) for score, sha in cold[:HOT_LIMIT] if score > 0]
    out['unswept_with_signals'] = sum(1 for score, _ in cold if score > 0)
    # Which pages loaded the JS: a host's own pages often pull their JS from a CDN or a sibling host.
    jp = cols['js_provenance']
    if {'sha256', 'page_url'} <= jp:
        page_col = "COALESCE(NULLIF(page_url, ''), NULLIF(document_url, ''))" if 'document_url' in jp else "NULLIF(page_url, '')"
        try:
            rows = db.query(f'SELECT DISTINCT sha256, {page_col} FROM js_provenance LIMIT ?', (PROVENANCE_LIMIT + 1,))
            rows = c.capped('js_page_hosts', rows, PROVENANCE_LIMIT)
            pages = defaultdict(lambda: {'files': set(), 'from': Counter()})
            for sha, page in rows:
                host = host_of(page) if page else None
                if host and sha in files:
                    pages[host]['files'].add(sha)
                    pages[host]['from'][files[sha]['host'] or ''] += 1
            out['page_hosts'] = sorted(({'host': text(name), 'files': len(v['files']), 'bytes': sum(files[s]['bytes'] for s in v['files']),
                                         'from_hosts': [{'host': text(h), 'files': n} for h, n in v['from'].most_common(5)],
                                         'unsafe_chars': is_unsafe(name)} for name, v in pages.items()),
                                       key=lambda x: -x['bytes'])[:300]
        except QueryTimeout:
            c.fail('js_page_hosts', 'timeout')
    return out


def url_host_detail(path, host, budget):
    """One host's URLs, routes, paths, parameters and tests in a URL index (indexed reads only)."""
    import time
    from recon_intel import QueryTimeout, ReadOnlyDB, SourceError, is_unsafe, parse_keys, text
    started = time.monotonic()
    db = ReadOnlyDB(path, budget)
    try:
        cols = {t: db.columns(t) for t in ('urls', 'test_runs', 'observations')}
        if not {'id', 'host', 'canonical_url'} <= cols['urls']:
            raise SourceError('schema_mismatch', 'urls lacks id, host or canonical_url')
        out = {'errors': {}}
        try:
            n = db.one('SELECT COUNT(*) FROM (SELECT 1 FROM urls WHERE host = ? LIMIT ?)', (host, HOST_COUNT_CAP + 1))
            out['urls'] = min(n, HOST_COUNT_CAP)
            out['urls_at_least'] = n > HOST_COUNT_CAP
        except QueryTimeout:
            out['errors']['urls'] = {'code': 'timeout'}
        fields = [k for k in ('path', 'route_hash', 'param_keys') if k in cols['urls']]
        if fields:
            try:
                rows = db.query(f'SELECT {", ".join(fields)} FROM urls WHERE host = ? LIMIT ?', (host, HOST_SAMPLE))
                sample = [dict(zip(fields, r)) for r in rows]
                out['sampled'] = len(sample)
                out['sample_complete'] = len(sample) < HOST_SAMPLE
                if 'route_hash' in fields:
                    out['routes'] = len({r['route_hash'] for r in sample})
                paths, params = Counter(), Counter()
                param_urls = 0
                for r in sample:
                    if r.get('path') is not None:
                        paths[r['path']] += 1
                    keys = parse_keys(r.get('param_keys'))
                    if keys:
                        param_urls += 1
                        params.update(set(keys))
                out['param_urls'] = param_urls
                out['paths'] = [{'path': text(p, 300), 'urls': n, 'unsafe_chars': is_unsafe(p)} for p, n in paths.most_common(40)]
                out['params'] = [{'key': text(k, 120), 'urls': n, 'unsafe_chars': is_unsafe(k)} for k, n in params.most_common(80)]
            except QueryTimeout:
                out['errors']['paths'] = {'code': 'timeout'}
        try:
            out['examples'] = [{'id': i, 'url': text(u, 600), 'unsafe_chars': is_unsafe(u)}
                               for i, u in db.query('SELECT id, canonical_url FROM urls WHERE host = ? LIMIT 25', (host,))]
        except QueryTimeout:
            out['errors']['examples'] = {'code': 'timeout'}
        tr = cols['test_runs']
        if {'url_id', 'lane', 'status'} <= tr:
            col = lambda name: f't.{name}' if name in tr else 'NULL'
            family, skill, done = col('test_family'), col('skill'), col('completed_at')
            extra = [k for k in ('param_key', 'evidence_path', 'technique') if k in tr]
            try:
                # CROSS JOIN keeps the small test_runs table as the outer loop (recon_intel.url_detail).
                rows = db.query(f'SELECT t.lane, {family}, {skill}, t.status, COUNT(*), COUNT(DISTINCT t.url_id), MAX({done}) '
                                'FROM test_runs t CROSS JOIN urls u ON u.id = t.url_id WHERE u.host = ? '
                                'GROUP BY 1, 2, 3, 4 ORDER BY 5 DESC LIMIT 200', (host,))
                out['tests'] = [{'lane': text(r[0], 80), 'test_family': text(r[1], 80), 'skill': text(r[2], 80), 'status': text(r[3], 40),
                                 'runs': r[4], 'urls': r[5], 'last_run': text(r[6], 40)} for r in rows]
                rows = db.query(f'SELECT t.lane, {family}, t.status, {done}, u.canonical_url{"".join(", t." + k for k in extra)} '
                                f'FROM test_runs t CROSS JOIN urls u ON u.id = t.url_id WHERE u.host = ? ORDER BY {done} DESC, t.id DESC LIMIT 25', (host,))
                out['recent_tests'] = [{'lane': text(r[0], 80), 'test_family': text(r[1], 80), 'status': text(r[2], 40),
                                        'completed_at': text(r[3], 40), 'url': text(r[4], 600), 'unsafe_chars': is_unsafe(r[4]),
                                        **{k: text(v, 300) for k, v in zip(extra, r[5:])}} for r in rows]
            except QueryTimeout:
                out['errors']['tests'] = {'code': 'timeout'}
        oc = cols['observations']
        if {'url_id', 'lane', 'status'} <= oc:
            try:
                out['observations'] = [{'lane': text(r[0], 80), 'status': text(r[1], 40), 'count': r[2]}
                                       for r in db.query('SELECT o.lane, o.status, COUNT(*) FROM observations o CROSS JOIN urls u ON u.id = o.url_id '
                                                         'WHERE u.host = ? GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 100', (host,))]
            except QueryTimeout:
                out['errors']['observations'] = {'code': 'timeout'}
        out['open_mode'] = db.mode
        out['elapsed'] = round(time.monotonic() - started, 3)
        return out
    finally:
        db.close()


def board_host_detail(lane, host, read_file, ledger_fn, coverage_fn, map_fn):
    """Findings, coverage questions and MapStore entries (gadgets flagged) that name a host."""
    from finding_facets import submission_key
    from recon_intel import LIST_LIMIT, host_of, is_unsafe, text
    want = host.lower()
    out = {}
    try:
        raw = json.loads(read_file(lane, 'ledgers/ledger.json'))
        rows = []
        for entry in raw.get('findings', []) if isinstance(raw, dict) else []:
            if not isinstance(entry, dict):
                continue
            hosts = {h.lower() for h in (host_of(entry.get(k)) for k in ('asset', 'url', 'endpoint')) if h}
            if want in hosts:
                rows.append({'fid': text(entry.get('fid'), 40), 'title': text(entry.get('title') or entry.get('type'), 300),
                             'severity': text(entry.get('severity'), 20), 'status': text(entry.get('status'), 40),
                             'duplicate_risk': text(entry.get('duplicate_risk'), 20),
                             'duplicate_risk_reason': text(entry.get('duplicate_risk_reason'), 1000),
                             'submission_key': submission_key(entry),
                             'class_name': text(entry.get('class_name'), 80),
                             'archived': str(entry.get('status') or '').lower() in ('archive', 'archived')})
        out['findings'] = rows[:LIST_LIMIT]
    except (OSError, ValueError, UnicodeError, RecursionError):
        out['findings'] = None
    cov = coverage_fn(lane, [])
    if cov is None:
        out['coverage'] = None
    else:
        items = [i for i in cov.get('items', []) if str(i.get('host') or '').lower() == want]
        unassessed = [i for i in cov.get('unassessed_surfaces', []) if str(i.get('host') or '').lower() == want]
        out['coverage'] = {
            'questions': len(items), 'by_status': dict(Counter(text(str(i.get('status')), 40) for i in items)),
            'by_class': dict(Counter(text(str(i.get('class_category') or i.get('class_name') or 'unclassified'), 80) for i in items).most_common(20)),
            'unassessed': len(unassessed),
            'items': [{'class_name': text(i.get('class_name'), 80), 'class_category': text(i.get('class_category'), 60),
                       'status': text(i.get('status'), 40), 'surface_key': text(i.get('surface_key'), 300), 'kind': text(i.get('kind'), 60),
                       'input_key': text(i.get('input_key'), 120), 'reason': text(i.get('reason'), 300), 'updated_at': text(i.get('updated_at'), 40),
                       'unsafe_chars': is_unsafe(i.get('surface_key'), i.get('reason'))}
                      for i in sorted(items, key=lambda i: str(i.get('updated_at') or ''), reverse=True)[:60]]}
    entries = map_fn(lane, [])
    if entries is None:
        out['map'] = None
    else:
        rows = []
        # The host as a whole name in the title, surface or scope: "example.com" must not match "api.example.com".
        named = re.compile(r'(?<![a-z0-9.-])' + re.escape(want) + r'(?![a-z0-9-]|\.[a-z0-9])')
        for e in entries:
            names = {(host_of(e.get('url')) or '').lower()}
            blob = ' '.join(str(e.get(k) or '') for k in ('title', 'surface', 'scope')).lower()
            if want in names or (len(want) > 3 and named.search(blob)):
                rows.append({'title': text(e.get('title'), 300), 'path': text(e.get('path'), 300), 'surface': text(e.get('surface'), 80),
                             'tags': [text(t, 40) for t in (e.get('tags') or [])][:12], 'status': text(e.get('status'), 40),
                             'gadget': 'gadget' in (e.get('tags') or []), 'timestamp': text(e.get('timestamp'), 40)})
        rows.sort(key=lambda r: str(r['timestamp'] or ''), reverse=True)  # newest first,
        rows.sort(key=lambda r: not r['gadget'])                           # gadgets ahead (stable)
        out['map'] = rows[:60]
    return out


def js_host_detail(js_result, host):
    """This host's JS from a lane's cached JS profile: served from it, loaded by its pages, richest files."""
    profile = (js_result or {}).get('profile') or {}
    if 'hosts' not in profile:
        return None  # only the overview profile so far: the host-level one is still computing
    want = host.lower()
    served = next((h for h in profile.get('hosts') or [] if str(h.get('host') or '').lower() == want), None)
    pages = next((h for h in profile.get('page_hosts') or [] if str(h.get('host') or '').lower() == want), None)
    files = next((v for k, v in (profile.get('files_by_host') or {}).items() if str(k).lower() == want), [])
    return {'served': served, 'pages': pages, 'files': files}
