"""Hunt map: what we hunted on a program, by vulnerability class (GET /api/hunt, /api/hunt/class, /api/hunt/target).

One program's web_bounty lanes (``web``, ``api``) are read into an in-memory index, then
grouped by the Board's class taxonomy (taxonomy.py categories: xss, ssrf, ...):

  * Attempts      ``<lane>/attempts/_runs/*/attempts.jsonl`` (BBH agents/attempts.py streams)
  * Goal runs     ``goal-state.json`` under ``<lane>/_runs/*``, ``working/_runs/*``, ``attempts/_runs/*``
  * Coverage      ``ledgers/surface_coverage.sqlite`` through app.coverage (status per surface x class)
  * MapStore      ``recon/maps/map.jsonl`` through app.map_entries (gadgets, close-to-bug, leads, negatives)
  * Controls      ``recon/maps/_behaviors/*/control.json`` + ``control_rows.jsonl`` (CSP, WAF, sanitizer cards)
  * Blockers      ``blockers/events.jsonl`` (external prerequisites; the latest event per blocker wins)
  * Findings      ``ledgers/ledger.json`` through app.ledger
  * Bypass board  ``bbh agents/controls.py board --json`` when the Board runs with --bbh (optional): BBH's
                  own ranking of each control (gem/candidate/knowledge, chance, next test) and the stored
                  gadgets that chain past it. Without it the cards are shown as recorded.

Agent activity (GET /api/hunt/activity): when an agent last worked in each program's folder, from the
modification times of the agent session folders that omp (``~/.omp/agent/sessions/-Shared-web_bounty-<program>-...``)
and Claude Code (``~/.claude/projects/-home-<user>-Shared-web-bounty-<program>-...``) keep per working directory.
Only names and times are read (top-level files and subfolders), never a transcript's contents.

Read-only. Nothing is written, cached on disk or executed except the BBH board command, which
only reads. Indexes are kept in memory for CACHE_SECONDS (``refresh=1`` rebuilds). Free-text
fields are clipped; lists are capped and say so (``truncated``). Raw class values stay as
recorded next to the category they were filed under; values that match no rule are
``unclassified``.
"""
import json
import os
import re
import stat
import subprocess
import threading
import time
from collections import Counter, OrderedDict
from functools import lru_cache
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from finding_facets import submission_key
from taxonomy import normalize_class

CACHE_SECONDS = 60
MAX_PROGRAMS = 24
MAX_CACHED = 32
MAX_TEXT = 400
MAX_PAYLOAD = 600
MAX_ROWS = 300            # control rows kept per card
MAX_LIST = 400            # surfaces, targets, runs per class answer
LANES = ('web', 'api')
GADGET_DEAD = ('archive', 'archived', 'superseded', 'failed', 'stale')
OPEN_LEAD_STATUSES = ('active', 'candidate', 'needs_recheck')       # BBH agents/leads.py
CLOSED_CONTROL = ('bypassed', 'retired')                            # BBH agents/controls.py
CLOSE_TAG = 'close-to-bug'
GOAL_RUN_DIRS = ('_runs', 'working/_runs', 'attempts/_runs')
METHODS = (('bunny', 'Bunny'), ('goal', '/goal'), ('hunt', 'Hunt'), ('manual', 'Manual'), ('offline', 'Offline'),
           ('control-seed', 'Control seed'), ('recon', 'Recon'), ('ghost', 'Ghost'))
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,199}')


ISO = re.compile(r'\d{4}-\d{2}-\d{2}')


def iso(value):
    """An ISO-8601 timestamp as recorded, or None for anything else (placeholders, numbers)."""
    return value.strip()[:40] if isinstance(value, str) and ISO.match(value.strip()) else None


def clip(value, limit=MAX_TEXT):
    if value is None:
        return None
    if not isinstance(value, str):
        value = json.dumps(value, ensure_ascii=False)[:limit * 2]
    value = value.strip()
    return value if len(value) <= limit else value[:limit - 1] + '…'


@lru_cache(maxsize=4096)
def category(raw):
    """Taxonomy category id for a raw class value ('unclassified' when no rule matches)."""
    if not raw or not isinstance(raw, str):
        return 'unclassified'
    return normalize_class(raw)['category']


def method_of(run_id):
    """How a run was done, from its id prefix (bunny-..., goal-...); 'Other' when not recognised."""
    rid = (run_id or '').lower()
    for prefix, label in METHODS:
        if rid.startswith(prefix):
            return label
    return 'Other'


def target_key(url):
    """A URL without query and fragment, so one endpoint's attempts group together."""
    if not isinstance(url, str) or not url:
        return ''
    try:
        parts = urlsplit(url.strip())
    except ValueError:
        return url.strip()[:500]
    if not parts.netloc:
        return url.strip().split('?', 1)[0][:500]
    return f'{parts.scheme}://{parts.netloc}{parts.path or "/"}'[:500]


def _entries(directory):
    """Real (non-symlink) subdirectories of directory, sorted; empty when it is missing."""
    try:
        with os.scandir(directory) as it:
            return sorted(e.name for e in it if e.is_dir(follow_symlinks=False) and not e.name.startswith('.'))
    except OSError:
        return []


def _jsonl(read_file, lane, relative, warnings, tag):
    try:
        data = read_file(lane, relative).decode('utf-8', errors='replace')
    except FileNotFoundError:
        return []
    except (OSError, ValueError):
        warnings.append(f'{tag}_unreadable')
        return []
    out = []
    for line in data.splitlines():
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict):
            out.append(item)
    return out


def _json(read_file, lane, relative):
    try:
        value = json.loads(read_file(lane, relative).decode('utf-8'))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError, UnicodeError):
        return None


def _reviewers(event):
    agents, models = [], []
    for item in event.get('ai_reviewed_by') or []:
        if isinstance(item, dict):
            if isinstance(item.get('agent_id'), str):
                agents.append(item['agent_id'][:120])
            if isinstance(item.get('model_id'), str):
                models.append(item['model_id'][:120])
    return agents, models


def slim_attempt(event):
    agents, models = _reviewers(event)
    raw = event.get('vuln_class')
    return {
        'id': clip(event.get('attempt_id'), 80), 'run_id': clip(event.get('run_id'), 200),
        'timestamp': iso(event.get('timestamp')), 'target': clip(event.get('target'), 600),
        'target_key': target_key(event.get('target')), 'class_raw': clip(raw, 120), 'cls': category(raw),
        'subject': clip(event.get('subject'), 200), 'input_location': clip(event.get('input_location'), 200),
        'payload_family': clip(event.get('payload_family'), 200), 'variable_changed': clip(event.get('variable_changed')),
        'payload': clip(event.get('payload'), MAX_PAYLOAD), 'technique': clip(event.get('technique'), 200),
        'mechanism': clip(event.get('mechanism'), 200), 'outcome': clip(event.get('outcome')),
        'stop_reason': clip(event.get('stop_reason')), 'reason': clip(event.get('reason')),
        'transport': clip(event.get('transport'), 200), 'tool': clip(event.get('tool'), 200),
        'event_type': clip(event.get('event_type'), 80), 'control_id': clip(event.get('control_id'), 200),
        'verdict': clip(event.get('verdict'), 80), 'status_code': event.get('status_code') if type(event.get('status_code')) is int else None,
        'agents': agents, 'models': models,
    }


def map_classes(entry):
    """Categories a MapStore entry belongs to: its surface (usually the class), else its class-like tags,
    plus the words of what a gadget gives (xss@host)."""
    found = []
    surface = entry.get('surface')
    first = category(surface) if isinstance(surface, str) else 'unclassified'
    if first != 'unclassified':
        found.append(first)
    else:
        for tag in entry.get('tags') or []:
            cat = category(tag) if isinstance(tag, str) else 'unclassified'
            if cat != 'unclassified' and cat not in found:
                found.append(cat)
    for give in entry.get('gives') or []:
        if isinstance(give, str):
            cat = category(give.split('@', 1)[0])
            if cat != 'unclassified' and cat not in found:
                found.append(cat)
    return found or ['unclassified']


def control_class(card):
    """Category of a control card with no class recorded: the word of what getting past it gives (xss@host),
    else its layer (a CSP guards script execution); 'unclassified' otherwise."""
    for give in card.get('gives') or []:
        if isinstance(give, str):
            cat = category(give.split('@', 1)[0])
            if cat != 'unclassified':
                return cat
    return 'xss' if card.get('layer') == 'csp' else 'unclassified'


def ledger_group(finding):
    """Same grouping as static/finding-groups.js (archived, confirmed, gadget, unproven, unconfirmed)."""
    status = str(finding.get('status') or '').strip().lower()
    tier = str(finding.get('review_tier') or '').strip().upper()
    if status in ('archive', 'archived'):
        return 'archived'
    if status == 'confirmed':
        return 'confirmed'
    if status == 'dormant' or (not status and tier.startswith('DORMANT')):
        return 'unproven' if tier == 'DORMANT_HYPOTHETICAL' else 'gadget'
    return 'confirmed' if tier in ('CONFIRMED', 'MANUAL_CONFIRMED') else 'unconfirmed'


def _live_gadget(entry):
    return 'gadget' in (entry.get('tags') or []) and str(entry.get('status') or '').lower() not in GADGET_DEAD \
        and not entry.get('superseded_by')


def _open_lead(entry):
    return 'lead' in (entry.get('tags') or []) and str(entry.get('status') or 'active').lower() in OPEN_LEAD_STATUSES


class Index:
    """Everything the hunt map shows for one program, read once."""

    def __init__(self, program_id):
        self.program = program_id
        self.lanes = []
        self.warnings = []
        self.attempts = []
        self.goal_runs = {}
        self.coverage = []
        self.unassessed = 0
        self.surfaces = 0
        self.map = []
        self.controls = []
        self.blockers = []
        self.findings = []
        self.bypass = {'available': False, 'reason': 'not_requested', 'rows': {}, 'suggested': None}
        self.built_at = time.time()


def build_index(program_dir, program_id, read_file, ledger, coverage, map_entries):
    index = Index(program_id)
    for lane_name in LANES:
        lane = program_dir / lane_name
        try:
            info = os.lstat(lane)
        except OSError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            continue
        index.lanes.append(lane_name)
        warnings = []
        # Attempts: one stream per run.
        for run in _entries(lane / 'attempts' / '_runs'):
            for event in _jsonl(read_file, lane, f'attempts/_runs/{run}/attempts.jsonl', warnings, 'attempts'):
                item = slim_attempt(event)
                item['run_id'] = item['run_id'] or run
                item['lane'] = lane_name
                index.attempts.append(item)
        # Goal runs.
        for base in GOAL_RUN_DIRS:
            for run in _entries(lane / base):
                state = _json(read_file, lane, f'{base}/{run}/goal-state.json')
                if not state or run in index.goal_runs:
                    continue
                last = state.get('last_checkpoint') if isinstance(state.get('last_checkpoint'), dict) else {}
                raw = state.get('vulnerability_class') or last.get('class_name')
                index.goal_runs[run] = {
                    'run_id': run, 'lane': lane_name, 'class_raw': clip(raw, 120), 'cls': category(raw) if raw else None,
                    'objective': clip(state.get('objective')), 'mode': clip(state.get('mode'), 80),
                    'skills': [clip(s, 80) for s in (state.get('skills') or [])[:20] if isinstance(s, str)],
                    'created_at': iso(state.get('created_at')), 'pressure': clip(state.get('pressure'), 40),
                    'decision': clip(last.get('decision'), 80), 'goal_outcome': clip(last.get('goal_outcome'), 80),
                    'next_step': clip(last.get('next_step')), 'remaining': clip(last.get('remaining')),
                    'recorded_at': iso(last.get('recorded_at')),
                    'checkpoints': len(state.get('checkpoints') or []) if isinstance(state.get('checkpoints'), list) else 0,
                }
        # Coverage registry.
        cov = coverage(lane, warnings)
        if cov:
            for item in cov['items']:
                index.coverage.append({
                    'lane': lane_name, 'cls': item.get('class_category') or 'unclassified', 'class_raw': clip(item.get('class_name'), 120),
                    'kind': clip(item.get('kind'), 80), 'host': clip(item.get('host'), 200), 'surface_key': clip(item.get('surface_key'), 500),
                    'input_key': clip(item.get('input_key'), 200), 'status': item.get('status'), 'reason': clip(item.get('reason')),
                    'boundary': clip(item.get('boundary')), 'reopen_when': clip(item.get('reopen_when')),
                    'updated_at': iso(item.get('updated_at')), 'agent': clip(item.get('agent'), 120),
                    'run_id': clip(item.get('assessment_run_id') or item.get('run_id'), 200)})
            index.unassessed += len(cov.get('unassessed_surfaces') or [])
            index.surfaces += sum(cov.get('mapped_kinds', {}).values())
        # MapStore.
        for entry in map_entries(lane, warnings, extra_fields=('needs', 'gives', 'headline', 'superseded_by', 'run_id')) or []:
            entry = {**entry, 'lane': lane_name}
            entry['classes'] = map_classes(entry)
            index.map.append(entry)
        # Controls.
        for name in _entries(lane / 'recon' / 'maps' / '_behaviors'):
            card = _json(read_file, lane, f'recon/maps/_behaviors/{name}/control.json')
            if not card:
                continue
            rows = _jsonl(read_file, lane, f'recon/maps/_behaviors/{name}/control_rows.jsonl', warnings, 'control_rows')
            raw = card.get('vuln_class') or card.get('class')
            cls = category(raw) if raw else control_class(card)
            index.controls.append({
                'id': clip(card.get('id') or name, 200), 'lane': lane_name, 'name': clip(card.get('name'), 200),
                'status': clip(card.get('status'), 40), 'layer': clip(card.get('layer'), 60), 'class_raw': clip(raw, 120),
                'cls': cls, 'summary': clip(card.get('summary'), 800),
                'consumer': clip(card.get('consumer')), 'stops': clip(card.get('stops')), 'payoff': clip(card.get('payoff')),
                'gives': [clip(g, 200) for g in (card.get('gives') or []) if isinstance(g, str)][:10],
                'mechanisms': [clip(m, 80) for m in (card.get('mechanisms') or []) if isinstance(m, str)][:10],
                'difficulty': clip(card.get('difficulty'), 40), 'approach': clip(card.get('approach'), 80),
                'library': clip(card.get('library'), 120), 'impact': clip(card.get('impact') or card.get('severity'), 40),
                'code_ref': clip(card.get('code_ref')), 'updated': clip(card.get('updated') or card.get('created'), 40),
                'rows': [{key: clip(row.get(key)) for key in ('type', 'input', 'outcome', 'output', 'context', 'family',
                                                             'state', 'result', 'next', 'field', 'old', 'new', 'timestamp')
                          if row.get(key) not in (None, '')} for row in rows[-MAX_ROWS:]],
                'rows_total': len(rows)})
        # Blockers (external prerequisites): the latest event per blocker.
        folded = OrderedDict()
        for event in _jsonl(read_file, lane, 'blockers/events.jsonl', warnings, 'blockers'):
            key = event.get('blocker_id') or event.get('blocker_key')
            if isinstance(key, str):
                folded.pop(key, None)
                folded[key] = event
        for event in folded.values():
            scope = event.get('test_scope') if isinstance(event.get('test_scope'), str) else ''
            raw = scope.split(':', 1)[0] if scope else None
            index.blockers.append({
                'id': clip(event.get('blocker_id') or event.get('blocker_key'), 120), 'lane': lane_name,
                'key': clip(event.get('blocker_key'), 200), 'type': clip(event.get('blocker_type'), 60),
                'lifecycle': clip(event.get('lifecycle') or 'open', 40), 'subject': clip(event.get('subject')),
                'test_scope': clip(scope, 300), 'cls': category(raw) if raw else 'unclassified',
                'reason': clip(event.get('reason')), 'unblock_condition': clip(event.get('unblock_condition')),
                'timestamp': iso(event.get('timestamp')), 'run_id': clip(event.get('run_id'), 200)})
        # Findings.
        for finding in ledger(lane, warnings) or []:
            index.findings.append({
                'fid': finding.get('fid'), 'lane': lane_name, 'title': clip(finding.get('title'), 300),
                'severity': finding.get('severity'), 'status': finding.get('status'), 'review_tier': finding.get('review_tier'),
                'duplicate_risk': finding.get('duplicate_risk'), 'duplicate_risk_reason': clip(finding.get('duplicate_risk_reason'), 1000),
                'submission_key': submission_key(finding),
                'class_raw': clip(finding.get('class_name'), 120), 'cls': finding.get('class_category') or 'unclassified',
                'group': ledger_group(finding), 'report_path': finding.get('report_path'),
                'submission': (finding.get('submission') or {}).get('state') if isinstance(finding.get('submission'), dict) else None})
        index.warnings.extend({'lane': lane_name, 'warning': w if isinstance(w, str) else str(w)} for w in warnings
                              if w not in ('map_missing', 'coverage_missing', 'ledger_missing'))
    return index


# ---- the BBH bypass board ------------------------------------------------------------------

def bypass_board(bbh, program_name, timeout=30, runner=subprocess.run):
    """BBH's ranked bypass board for a program, or {'available': False, 'reason': ...}."""
    try:
        result = runner([str(bbh), 'agents/controls.py', 'board', '--program', program_name, '--json', '--include-closed'],
                        capture_output=True, text=True, timeout=timeout, cwd='/')
    except (OSError, subprocess.SubprocessError):
        return {'available': False, 'reason': 'bbh_failed', 'rows': {}, 'suggested': None}
    if result.returncode != 0:
        return {'available': False, 'reason': 'bbh_failed', 'rows': {}, 'suggested': None}
    try:
        board = json.loads(result.stdout)
    except ValueError:
        return {'available': False, 'reason': 'bbh_invalid', 'rows': {}, 'suggested': None}
    rows = {}
    for row in board.get('rows') or []:
        if not isinstance(row, dict) or row.get('kind') != 'control' or not isinstance(row.get('id'), str):
            continue
        chain = []
        for link in row.get('chain') or []:
            if isinstance(link, dict):
                chain.append({'gadget': clip(link.get('gadget'), 500), 'title': clip(link.get('title'), 300),
                              'headline': clip(link.get('headline'), 300),
                              'needs': link.get('needs') if isinstance(link.get('needs'), list) else None})
        rows[row['id']] = {
            'state': clip(row.get('rank_state') or row.get('state'), 40), 'tier': row.get('tier') if type(row.get('tier')) is int else None,
            'chance': row.get('chance') if isinstance(row.get('chance'), (int, float)) else None,
            'difficulty': clip(row.get('difficulty'), 40), 'difficulty_note': clip(row.get('difficulty_note'), 600),
            'next': clip(row.get('next'), 600), 'needs': [clip(n, 400) for n in (row.get('needs') or []) if isinstance(n, str)][:6],
            'then': clip(row.get('then'), 600), 'reach': clip(row.get('reach'), 60), 'payoff': clip(row.get('payoff')),
            'severity': clip(row.get('severity'), 40), 'walked': row.get('walked') if type(row.get('walked')) is int else None,
            'worked': row.get('worked') if type(row.get('worked')) is int else None,
            'open_families': [clip(f.get('family') if isinstance(f, dict) else f, 120) for f in (row.get('open_families') or [])][:10],
            'chain': chain[:10], 'not_target': bool(row.get('not_target')), 'no_payoff': bool(row.get('no_payoff')),
            'order': len(rows)}
    suggested = board.get('suggested')
    return {'available': True, 'reason': None, 'rows': rows,
            'suggested': suggested.get('id') if isinstance(suggested, dict) else None}


# ---- answers ---------------------------------------------------------------------------------

def _latest(*values):
    found = [v for v in map(iso, values) if v]
    return max(found) if found else None


def _runs(attempts, goal_runs):
    """Attempts grouped by run, joined with the run's goal state."""
    grouped = OrderedDict()
    for item in attempts:
        rid = item.get('run_id') or '(no run id)'
        run = grouped.get(rid)
        if run is None:
            run = grouped[rid] = {'run_id': rid, 'method': method_of(rid), 'attempts': 0, 'first': None, 'last': None,
                                  'models': Counter(), 'agents': Counter(), 'transports': Counter(), 'classes': Counter(),
                                  'targets': set(), 'stops': []}
        run['attempts'] += 1
        ts = item.get('timestamp')
        if ts:
            run['first'] = min(run['first'] or ts, ts)
            run['last'] = max(run['last'] or ts, ts)
        run['models'].update(item.get('models') or [])
        run['agents'].update(item.get('agents') or [])
        if item.get('transport'):
            run['transports'][item['transport']] += 1
        run['classes'][item.get('class_raw') or '(none)'] += 1
        if item.get('target_key'):
            run['targets'].add(item['target_key'])
        stop = item.get('stop_reason') or item.get('outcome')
        if stop:
            run['stops'].append((ts or '', stop))
    out = []
    for rid, run in grouped.items():
        goal = goal_runs.get(rid)
        stops = [text for _, text in sorted(run['stops'], key=lambda pair: pair[0], reverse=True)]
        out.append({'run_id': rid, 'method': run['method'], 'attempts': run['attempts'], 'first': run['first'] or (goal or {}).get('created_at'),
                    'last': _latest(run['last'], (goal or {}).get('recorded_at')), 'targets': len(run['targets']),
                    'models': [m for m, _ in run['models'].most_common(3)], 'agents': [a for a, _ in run['agents'].most_common(3)],
                    'transports': [t for t, _ in run['transports'].most_common(2)],
                    'classes': [c for c, _ in run['classes'].most_common(3)],
                    'recent_outcomes': list(OrderedDict.fromkeys(stops))[:3], 'goal': goal})
    for rid, goal in goal_runs.items():
        if rid not in grouped:
            out.append({'run_id': rid, 'method': method_of(rid), 'attempts': 0, 'first': goal.get('created_at'),
                        'last': _latest(goal.get('recorded_at'), goal.get('created_at')), 'targets': 0, 'models': [], 'agents': [],
                        'transports': [], 'classes': [goal['class_raw']] if goal.get('class_raw') else [], 'recent_outcomes': [],
                        'goal': goal})
    out.sort(key=lambda run: run['last'] or '', reverse=True)
    return out


def class_signals(index, cls):
    attempts = [a for a in index.attempts if a['cls'] == cls]
    coverage = [c for c in index.coverage if c['cls'] == cls]
    entries = [e for e in index.map if cls in e['classes']]
    controls = [c for c in index.controls if c['cls'] == cls]
    blockers = [b for b in index.blockers if b['cls'] == cls and str(b['lifecycle']).lower() != 'resolved']
    findings = [f for f in index.findings if f['cls'] == cls and f['group'] != 'archived']
    goal_ids = {rid for rid, goal in index.goal_runs.items() if goal.get('cls') == cls}
    runs = {a['run_id'] for a in attempts} | goal_ids
    statuses = Counter(c['status'] for c in coverage)
    gadgets = [e for e in entries if _live_gadget(e)]
    close = [e for e in gadgets if CLOSE_TAG in (e.get('tags') or [])]
    open_controls = [c for c in controls if str(c['status']).lower() not in CLOSED_CONTROL]
    board = index.bypass['rows'] if index.bypass.get('available') else {}
    ranked = Counter(board[c['id']]['state'] for c in open_controls if c['id'] in board and board[c['id']]['state'])
    last = _latest(*(a['timestamp'] for a in attempts), *(c['updated_at'] for c in coverage),
                   *(e.get('timestamp') for e in entries if isinstance(e.get('timestamp'), str)),
                   *(index.goal_runs[r].get('recorded_at') or index.goal_runs[r].get('created_at') for r in goal_ids))
    return {
        'attempts': len(attempts), 'runs': len(runs), 'last': last,
        'coverage': dict(statuses), 'surfaces': len({(c['host'], c['surface_key']) for c in coverage}),
        'targets': len({a['target_key'] for a in attempts if a['target_key']}),
        'findings': {'confirmed': sum(f['group'] == 'confirmed' for f in findings), 'other': sum(f['group'] != 'confirmed' for f in findings)},
        'gadgets': len(gadgets), 'close': len(close),
        'leads': sum(_open_lead(e) for e in entries), 'negatives': sum('negative' in (e.get('tags') or []) for e in entries),
        'controls': {'open': len(open_controls), 'bypassed': sum(str(c['status']).lower() == 'bypassed' for c in controls)},
        'bypass': dict(ranked), 'blockers': len(blockers),
    }


def verdict(signals):
    """One word for a matrix cell, strongest first: found, close, blocked, working, bounded, touched, none."""
    cov = signals['coverage']
    if signals['findings']['confirmed']:
        return 'found'
    if signals['close'] or signals['bypass'].get('gem'):
        return 'close'
    if signals['controls']['open'] or signals['blockers'] or cov.get('blocked'):
        return 'blocked'
    if cov.get('in_progress'):
        return 'working'
    if cov.get('bounded_review'):
        return 'bounded'
    if signals['attempts'] or signals['runs'] or sum(cov.values()) or signals['gadgets'] or signals['leads']:
        return 'touched'
    return 'none'


def overview(index):
    classes = {}
    seen = set(a['cls'] for a in index.attempts) | {c['cls'] for c in index.coverage} | {c['cls'] for c in index.controls} \
        | {b['cls'] for b in index.blockers} | {f['cls'] for f in index.findings} \
        | {g['cls'] for g in index.goal_runs.values() if g.get('cls')} | {c for e in index.map for c in e['classes']}
    for cls in sorted(seen):
        signals = class_signals(index, cls)
        signals['verdict'] = verdict(signals)
        if signals['verdict'] != 'none':
            classes[cls] = signals
    top = []
    board = index.bypass['rows'] if index.bypass.get('available') else {}
    for control in index.controls:
        row = board.get(control['id'])
        if row and row['state'] in ('gem', 'candidate') and str(control['status']).lower() not in CLOSED_CONTROL \
                and not row['not_target'] and not row['no_payoff']:
            top.append({'kind': 'control', 'cls': control['cls'], 'id': control['id'], 'title': control['name'] or control['id'],
                        'state': row['state'], 'chance': row['chance'], 'tier': row['tier'], 'next': row['next'],
                        'payoff': row['payoff'] or control['payoff'], 'chain': len(row['chain']), 'order': row['order'],
                        'suggested': index.bypass.get('suggested') == control['id']})
    for entry in index.map:
        if _live_gadget(entry) and CLOSE_TAG in (entry.get('tags') or []):
            top.append({'kind': 'gadget', 'cls': entry['classes'][0], 'id': entry.get('path'), 'title': clip(entry.get('title'), 300),
                        'headline': clip(entry.get('headline'), 300), 'needs': entry.get('needs') if isinstance(entry.get('needs'), list) else None,
                        'gives': entry.get('gives') if isinstance(entry.get('gives'), list) else None, 'timestamp': entry.get('timestamp'),
                        'lane': entry['lane']})
    top.sort(key=lambda item: (item['kind'] != 'control', not item.get('suggested'),
                               {'gem': 0, 'candidate': 1}.get(item.get('state'), 2), item.get('order', 0),
                               '' if item['kind'] == 'control' else '~' + str(item.get('timestamp') or '')))
    gadgets = [t for t in top if t['kind'] == 'gadget']
    gadgets.sort(key=lambda item: str(item.get('timestamp') or ''), reverse=True)
    top = [t for t in top if t['kind'] == 'control'][:8] + gadgets[:8]
    return {
        'program': index.program, 'lanes': index.lanes, 'built_at': index.built_at, 'warnings': index.warnings[:20],
        'totals': {'attempts': len(index.attempts), 'runs': len({a['run_id'] for a in index.attempts} | set(index.goal_runs)),
                   'assessments': len(index.coverage), 'surfaces': index.surfaces, 'unassessed': index.unassessed,
                   'map': len(index.map), 'controls': len(index.controls), 'findings': len(index.findings),
                   'last': _latest(*(a['timestamp'] for a in index.attempts))},
        'bypass': {'available': index.bypass.get('available', False), 'reason': index.bypass.get('reason')},
        'classes': classes, 'top': top,
    }


COVERAGE_ORDER = {'blocked': 0, 'in_progress': 1, 'stale': 2, 'bounded_review': 3, 'no_assessment': 4}


def class_detail(index, cls):
    attempts = [a for a in index.attempts if a['cls'] == cls]
    board = index.bypass['rows'] if index.bypass.get('available') else {}
    controls = []
    for control in index.controls:
        if control['cls'] != cls:
            continue
        overlay = board.get(control['id'])
        controls.append({**control, 'board': overlay, 'suggested': index.bypass.get('suggested') == control['id'],
                         'attempts': sum(a.get('control_id') == control['id'] for a in index.attempts)})
    controls.sort(key=lambda c: (str(c['status']).lower() in CLOSED_CONTROL, c['board'] is None,
                                 (c['board'] or {}).get('order', 0), c['id']))
    coverage = sorted((c for c in index.coverage if c['cls'] == cls),
                      key=lambda c: (COVERAGE_ORDER.get(c['status'], 5), c['host'] or '', c['surface_key'] or ''))
    reasons = OrderedDict()
    for row in coverage:
        if row['status'] != 'blocked':
            continue
        key = re.sub(r'\s+', ' ', (row['reason'] or '(no reason recorded)').strip().lower())[:160]
        group = reasons.setdefault(key, {'reason': row['reason'] or '(no reason recorded)', 'count': 0, 'surfaces': [], 'reopen_when': row['reopen_when']})
        group['count'] += 1
        group['reopen_when'] = group['reopen_when'] or row['reopen_when']
        if len(group['surfaces']) < 5:
            group['surfaces'].append(' '.join(filter(None, (row['host'], row['surface_key']))))
    # Gadgets: this class's own, then those the bypass board chains past this class's controls.
    chained = {}
    for control in controls:
        for link in (control['board'] or {}).get('chain') or []:
            if link.get('gadget'):
                chained.setdefault(link['gadget'], []).append(control['name'] or control['id'])
    gadgets = []
    for entry in index.map:
        if not _live_gadget(entry):
            continue
        via = chained.get(entry.get('path'))
        if cls not in entry['classes'] and not via:
            continue
        gadgets.append({'path': entry.get('path'), 'lane': entry['lane'], 'title': clip(entry.get('title'), 300),
                        'headline': clip(entry.get('headline'), 300), 'status': entry.get('status'), 'url': clip(entry.get('url'), 500),
                        'needs': entry.get('needs') if isinstance(entry.get('needs'), list) else None,
                        'gives': entry.get('gives') if isinstance(entry.get('gives'), list) else None,
                        'close': CLOSE_TAG in (entry.get('tags') or []), 'chains_past': via or [], 'timestamp': entry.get('timestamp'),
                        'classes': entry['classes']})
    # Chained past this class's controls first, then close-to-bug, newest first within each.
    gadgets.sort(key=lambda g: str(g.get('timestamp') or ''), reverse=True)
    gadgets.sort(key=lambda g: (not g['chains_past'], not g['close']))
    leads = [{'path': e.get('path'), 'lane': e['lane'], 'title': clip(e.get('title'), 300), 'status': e.get('status'),
              'url': clip(e.get('url'), 500), 'tags': [t for t in (e.get('tags') or []) if isinstance(t, str)][:12], 'timestamp': e.get('timestamp')}
             for e in index.map if cls in e['classes'] and _open_lead(e)]
    leads.sort(key=lambda e: str(e.get('timestamp') or ''), reverse=True)
    targets = OrderedDict()
    for item in attempts:
        key = item['target_key'] or '(no target)'
        group = targets.setdefault(key, {'target': key, 'attempts': 0, 'runs': set(), 'last': None, 'inputs': Counter(),
                                         'families': Counter(), 'outcomes': []})
        group['attempts'] += 1
        group['runs'].add(item['run_id'])
        group['last'] = _latest(group['last'], item['timestamp'])
        if item['input_location']:
            group['inputs'][item['input_location']] += 1
        if item['payload_family']:
            group['families'][item['payload_family']] += 1
        if item['outcome']:
            group['outcomes'].append((item['timestamp'] or '', item['outcome']))
    target_list = [{'target': g['target'], 'attempts': g['attempts'], 'runs': len(g['runs']), 'last': g['last'],
                    'inputs': [k for k, _ in g['inputs'].most_common(4)], 'families': [k for k, _ in g['families'].most_common(4)],
                    'last_outcome': max(g['outcomes'])[1] if g['outcomes'] else None} for g in targets.values()]
    target_list.sort(key=lambda t: (-t['attempts'], t['target']))
    goal_runs = {rid: g for rid, g in index.goal_runs.items() if g.get('cls') == cls}
    runs = _runs(attempts, goal_runs)
    findings = [f for f in index.findings if f['cls'] == cls and f['group'] != 'archived']
    blockers = [b for b in index.blockers if b['cls'] == cls]
    blockers.sort(key=lambda b: (str(b['lifecycle']).lower() == 'resolved', str(b['timestamp'] or '')), reverse=False)
    signals = class_signals(index, cls)
    signals['verdict'] = verdict(signals)
    return {
        'program': index.program, 'cls': cls, 'built_at': index.built_at, 'signals': signals,
        'bypass': {'available': index.bypass.get('available', False), 'reason': index.bypass.get('reason')},
        'controls': controls, 'blockers': blockers, 'blocked_reasons': sorted(reasons.values(), key=lambda g: -g['count'])[:50],
        'gadgets': gadgets[:MAX_LIST], 'leads': leads[:MAX_LIST], 'findings': findings,
        'runs': runs[:MAX_LIST], 'runs_total': len(runs),
        'coverage': coverage[:MAX_LIST], 'coverage_total': len(coverage),
        'targets': target_list[:MAX_LIST], 'targets_total': len(target_list),
        'raw_classes': Counter(a['class_raw'] or '(none)' for a in attempts).most_common(12),
        'unclassified_attempts': sum(a['cls'] == 'unclassified' for a in index.attempts),
    }


def target_detail(index, cls, target):
    key = target_key(target) or target
    attempts = [a for a in index.attempts if (cls in (None, '', a['cls'])) and (a['target_key'] or '(no target)') == key]
    attempts.sort(key=lambda a: a['timestamp'] or '', reverse=True)
    host = urlsplit(key).netloc if '://' in key else ''
    path = urlsplit(key).path if '://' in key else ''
    coverage = [c for c in index.coverage if (cls in (None, '', c['cls'])) and host and c['host'] == host
                and path and path in (c['surface_key'] or '')]
    entries = [{'path': e.get('path'), 'lane': e['lane'], 'title': clip(e.get('title'), 300), 'status': e.get('status'),
                'tags': [t for t in (e.get('tags') or []) if isinstance(t, str)][:12], 'timestamp': e.get('timestamp')}
               for e in index.map if target_key(e.get('url')) == key]
    return {'program': index.program, 'cls': cls, 'target': key, 'attempts': attempts[:MAX_LIST], 'attempts_total': len(attempts),
            'coverage': coverage[:100], 'map': entries[:100]}


# ---- agent activity ----------------------------------------------------------------------------

ACTIVITY_SECONDS = 30
MAX_SESSION_ENTRIES = 5000     # entries looked at per session folder


def omp_slug(path, home):
    """omp's session folder name for a working directory: the path under home with '/' as '-', led by '-'."""
    path, home = str(path), str(home).rstrip('/')
    rel = path[len(home):] if path == home or path.startswith(home + '/') else path
    return '-' + rel.strip('/').replace('/', '-')


def claude_slug(path, home=None):
    """Claude Code's project folder name for a working directory: every non-alphanumeric character as '-'."""
    return re.sub(r'[^A-Za-z0-9]', '-', str(path))


def _newest(directory):
    """Newest modification time among a folder's top-level files and subfolders (subagent folders), or None."""
    newest, seen = None, 0
    try:
        with os.scandir(directory) as it:
            for entry in it:
                seen += 1
                if seen > MAX_SESSION_ENTRIES:
                    break
                try:
                    if entry.is_symlink():
                        continue
                    mtime = entry.stat(follow_symlinks=False).st_mtime
                except OSError:
                    continue
                newest = mtime if newest is None or mtime > newest else newest
    except OSError:
        return None
    return newest


def program_folders(root):
    """{program id: real program folder} for web_bounty programs, plus symlinked aliases pointing inside web_bounty
    (an agent working in nord-security/ counts for nord-security-mbb)."""
    base = Path(root) / 'web_bounty'
    out = {}
    try:
        with os.scandir(base) as it:
            entries = sorted(it, key=lambda e: e.name)
    except OSError:
        return {}
    real = {}
    for entry in entries:
        if entry.name.startswith(('_', '.')) or not NAME.fullmatch(entry.name):
            continue
        if entry.is_dir(follow_symlinks=False):
            real[entry.name] = base / entry.name
            out[base / entry.name] = f'web_bounty/{entry.name}'
    for entry in entries:
        if entry.is_symlink() and NAME.fullmatch(entry.name) and not entry.name.startswith(('_', '.')):
            try:
                target = Path(os.path.realpath(base / entry.name))
            except OSError:
                continue
            if target.parent == Path(os.path.realpath(base)) and target.name in real:
                out[base / entry.name] = f'web_bounty/{target.name}'
    return out


def agent_activity(root, home, sources):
    """[{program, last, by: {source: iso}}] newest first, for programs an agent worked in.

    sources: [(name, folder, slug function)]. A session folder belongs to the program whose folder slug it equals or
    extends with '-' (a lane or deeper directory); the longest matching slug wins, so canva-mbb is not canva.
    """
    folders = program_folders(root)
    found = {}
    available = []
    for name, folder, slug in sources:
        try:
            with os.scandir(folder) as it:
                names = [e.name for e in it if e.is_dir(follow_symlinks=False)]
        except OSError:
            available.append({'name': name, 'available': False})
            continue
        available.append({'name': name, 'available': True})
        slugs = sorted(((slug(path, home), program) for path, program in folders.items()), key=lambda pair: -len(pair[0]))
        for entry in names:
            program = next((p for s, p in slugs if entry == s or entry.startswith(s + '-')), None)
            if program is None:
                continue
            newest = _newest(Path(folder) / entry)
            if newest is None:
                continue
            record = found.setdefault(program, {'program': program, 'last': 0, 'by': {}})
            record['last'] = max(record['last'], newest)
            record['by'][name] = max(record['by'].get(name, 0), newest)
    iso_of = lambda t: time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(t))
    out = sorted(found.values(), key=lambda r: -r['last'])
    return [{'program': r['program'], 'last': iso_of(r['last']), 'by': {k: iso_of(v) for k, v in r['by'].items()}} for r in out], available


# ---- service -----------------------------------------------------------------------------------

class HuntMap:
    def __init__(self, root_snapshot, read_file, ledger, coverage, map_entries, bbh=None, home=None, runner=subprocess.run,
                 session_sources=None):
        self.root_snapshot = root_snapshot
        self.read_file, self.ledger, self.coverage, self.map_entries = read_file, ledger, coverage, map_entries
        self.bbh = Path(bbh) if bbh else None
        self.home = Path(home or os.path.expanduser('~'))
        self.runner = runner
        self.cache = OrderedDict()
        self.lock = threading.Lock()
        self.building = {}
        self.slots = threading.BoundedSemaphore(3)
        # Agent session folders (stat only); tests pass their own.
        self.session_sources = session_sources if session_sources is not None else [
            ('omp', self.home / '.omp' / 'agent' / 'sessions', omp_slug),
            ('claude', self.home / '.claude' / 'projects', claude_slug)]
        self.activity_cache = None

    def activity(self, root, refresh=False):
        with self.lock:
            cached = self.activity_cache
            if cached and cached[0] == str(root) and not refresh and time.time() - cached[1] < ACTIVITY_SECONDS:
                return cached[2]
        programs, sources = agent_activity(root, self.home, self.session_sources)
        result = {'programs': programs, 'sources': sources, 'computed_at': time.time(), 'cache_seconds': ACTIVITY_SECONDS}
        with self.lock:
            self.activity_cache = (str(root), time.time(), result)
        return result

    def _program_dir(self, root, program):
        family, _, name = program.partition('/')
        if family != 'web_bounty' or not NAME.fullmatch(name or '') or name.startswith('_'):
            return None
        path = Path(root) / family / name
        try:
            info = os.lstat(path)
        except OSError:
            return None
        return path if stat.S_ISDIR(info.st_mode) else None

    def _bbh_reason(self, root):
        if self.bbh is None:
            return 'bbh_disabled'
        # BBH reads its own default root ($HOME/Shared); only ask it when that is the Board's root.
        try:
            if Path(root).resolve() != (self.home / 'Shared').resolve():
                return 'root_mismatch'
        except OSError:
            return 'root_mismatch'
        return None

    def index(self, root, program, refresh=False):
        directory = self._program_dir(root, program)
        if directory is None:
            return None
        key = (str(root), program)
        with self.lock:
            cached = self.cache.get(key)
            if cached and not refresh and time.time() - cached.built_at < CACHE_SECONDS:
                self.cache.move_to_end(key)
                return cached
            event = self.building.get(key)
            owner = event is None
            if owner:
                event = self.building[key] = threading.Event()
        if not owner:
            event.wait(120)
            with self.lock:
                return self.cache.get(key)
        try:
            index = build_index(directory, program, self.read_file, self.ledger, self.coverage, self.map_entries)
            reason = self._bbh_reason(root)
            if reason is None and index.controls:
                index.bypass = bypass_board(self.bbh, directory.name, runner=self.runner)
            else:
                index.bypass = {'available': False, 'reason': reason or 'no_controls', 'rows': {}, 'suggested': None}
            with self.lock:
                self.cache[key] = index
                self.cache.move_to_end(key)
                while len(self.cache) > MAX_CACHED:
                    self.cache.popitem(last=False)
            return index
        finally:
            with self.lock:
                self.building.pop(key, None)
            event.set()

    def handle(self, handler, url):
        params = parse_qs(url.query, keep_blank_values=True)
        refresh = params.get('refresh', [''])[0] == '1'
        snapshot = self.root_snapshot()
        if snapshot is None:
            return handler.reply(200, {'root_instance': None, 'programs': [], 'warnings': ['root_unavailable']})
        root = snapshot[0]
        if not self.slots.acquire(blocking=False):
            return handler.reply(503, {'error': 'hunt_busy'}, {'Retry-After': '1'})
        try:
            if url.path == '/api/hunt/activity':
                if set(params) - {'refresh'}:
                    return handler.reply(400, {'error': 'invalid_hunt_request'})
                return handler.reply(200, {'root_instance': snapshot[2], **self.activity(root, refresh)})
            if url.path == '/api/hunt':
                programs = [p for p in params.get('program', []) if p]
                if len(programs) > MAX_PROGRAMS or len(set(programs)) != len(programs):
                    return handler.reply(400, {'error': 'invalid_hunt_request'})
                out = []
                for program in programs:
                    index = self.index(root, program, refresh)
                    out.append(overview(index) if index else {'program': program, 'missing': True})
                return handler.reply(200, {'root_instance': snapshot[2], 'programs': out, 'cache_seconds': CACHE_SECONDS})
            program = params.get('program', [''])[0]
            cls = params.get('class', [''])[0]
            if not program or not re.fullmatch(r'[a-z_]{1,60}', cls or ''):
                return handler.reply(400, {'error': 'invalid_hunt_request'})
            index = self.index(root, program, refresh)
            if index is None:
                return handler.reply(404, {'error': 'program_not_found'})
            if url.path == '/api/hunt/class':
                return handler.reply(200, {'root_instance': snapshot[2], **class_detail(index, cls)})
            target = params.get('target', [''])[0]
            if not target or len(target) > 2000:
                return handler.reply(400, {'error': 'invalid_hunt_request'})
            return handler.reply(200, {'root_instance': snapshot[2], **target_detail(index, cls, target)})
        finally:
            self.slots.release()
