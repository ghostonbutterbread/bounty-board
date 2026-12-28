"""Primitives: MapStore gadget entries across every program and lane (GET /api/primitives).

A primitive is a MapStore entry tagged ``gadget`` in a lane's
``recon/maps/map.jsonl``. This module lists them for the whole portfolio, with
the Capability block (grants, requires, crosses, chain status and watch,
residual fields), any promotion record (tried, untried, blocked lines) and the
``Source: ledger <program>/<lane> <FID>`` line parsed from each entry's body.

Read-only and bounded:
  * Discovery is the app's own: known families and lanes only, underscore
    programs skipped, symlinked family/program/lane directories skipped (an
    alias such as ``nord-security -> nord-security-mbb`` is listed once, under
    its real name). Lanes are also de-duplicated by resolved path.
  * Each index is read through ``app.map_entries`` (5 MB cap, whole index
    refused when invalid). Lines listing the same path twice are merged before
    the tag check: the last line wins. Entries without a path are kept as they
    are (they have no body).
  * At most MAX_ENTRIES items are returned, newest first; ``truncated`` says
    when more exist. Each body is opened component-wise without following
    symlinks and at most MAX_BODY_BYTES are read; at most MAX_TOTAL_BODY_BYTES
    are read per request, after which bodies are skipped (``body: skipped``).
  * ``close_since`` is when a close-to-bug gadget got the tag: the latest
    ``tag_history`` event that added it, else the entry's own timestamp (the
    tag was set by the write). ``tag_history`` itself is not returned.
  * Every body is still opened that way on each request, but one whose file has
    not changed is not read and parsed again (kept in memory, MAX_ENTRIES bodies).
  * Nothing is written, cached on disk or executed. Archived and superseded
    entries are included and flagged by their own fields; hiding them is a
    display decision (static/modules/primitives.js).
"""
import codecs
import os
import re
import stat
import threading
import time
from pathlib import Path

from read_cache import SignatureCache, stat_signature

MAX_ENTRIES = 2000
MAX_BODY_BYTES = 64 * 1024
MAX_TOTAL_BODY_BYTES = 32 * 1024 * 1024
MAX_VALUE_CHARS = 1000
MAX_LIST_ITEMS = 20
CAPABILITY_KEYS = ('grants', 'requires', 'crosses', 'crosses_detail', 'chain_status', 'chain_watch',
                   'residual_class', 'disclosed_by', 'composes_with')
PROMOTION_KEYS = ('tried', 'untried', 'blocked')
CHAIN_STATUSES = ('ready', 'deferred', 'watch')
EXTRA_INDEX_FIELDS = ('superseded_by', 'tag_history', 'needs', 'gives', 'headline')
CLOSE_TAG = 'close-to-bug'

_FIELD_LINE = re.compile(r'^[ \t]*[-*][ \t]+([a-z_]+)[ \t]*:[ \t]?(.*)$')
_SOURCE_LINE = re.compile(r'^[ \t]*Source:[ \t]*ledger[ \t]+(\S+)[ \t]+(\S+)')
_FID = re.compile(r'[A-Za-z][A-Za-z0-9_-]{0,39}')
_LEDGER_REF = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,199}/[A-Za-z0-9][A-Za-z0-9._-]{0,39}')


def _clip(value):
    value = value.strip()
    return value if len(value) <= MAX_VALUE_CHARS else value[:MAX_VALUE_CHARS - 1] + '…'


def chain_key(value):
    """ready, deferred or watch from a recorded chain_status (first word); other or none otherwise."""
    if not value:
        return 'none'
    word = re.split(r'[^a-z]', value.strip().lower(), maxsplit=1)[0]
    return word if word in CHAIN_STATUSES else 'other'


def parse_body(text):
    """Capability fields, promotion lines and the ledger source from an entry body.

    Capability keys keep their first occurrence; tried/untried/blocked keep
    every occurrence (up to MAX_LIST_ITEMS each). Absent keys are omitted.
    """
    capability, promotion, source = {}, {}, None
    for line in text.splitlines():
        match = _FIELD_LINE.match(line)
        if match:
            key, value = match.group(1), _clip(match.group(2))
            if key in CAPABILITY_KEYS and key not in capability and value:
                capability[key] = value
            elif key in PROMOTION_KEYS and value and len(promotion.setdefault(key, [])) < MAX_LIST_ITEMS:
                promotion[key].append(value)
            continue
        if source is None:
            match = _SOURCE_LINE.match(line)
            if match:
                ref, fid = match.group(1), match.group(2).rstrip('.,;:)')
                if _LEDGER_REF.fullmatch(ref) and _FID.fullmatch(fid):
                    source = {'ledger': ref, 'fid': fid}
    return {'capability': capability, 'promotion': {k: v for k, v in promotion.items() if v}, 'source': source}


def safe_body_path(path):
    """The same rule as GET /api/map-observation: relative, no empty/dot parts, ends in index.md."""
    if not isinstance(path, str) or not path or '\0' in path:
        return False
    parts = path.split('/')
    return all(part not in ('', '.', '..') for part in parts) and parts[-1] == 'index.md'


_BODIES = SignatureCache(2 * MAX_ENTRIES)


def read_body(base, relative, limit):
    """(parsed fields, bytes read, truncated) of one body, parsed once per file version."""
    key, opened, now = (str(base), relative, limit), [], time.time_ns()
    def known(file_stat):
        opened.append(stat_signature(file_stat))
        return _BODIES.get(key, opened[0])
    result = read_prefix(base, relative, limit, known)
    if len(result) == 3:
        return result
    data, truncated = result
    text = codecs.getincrementaldecoder('utf-8')().decode(data, final=not truncated)
    value = (parse_body(text), len(data), truncated)
    _BODIES.put(key, opened[0], value, now)
    return value


def read_prefix(base, relative, limit, known=None):
    """(bytes, truncated): at most ``limit`` bytes of a regular file, every component opened without following symlinks.

    ``known(stat)`` -> (hit, value) may answer for the opened file instead; ``value`` is then returned."""
    parts = relative.split('/')
    fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        file_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            file_stat = os.fstat(file_fd)
            if not stat.S_ISREG(file_stat.st_mode):
                raise ValueError('not a regular file')
            hit, value = known(file_stat) if known is not None else (False, None)
            if hit:
                return value
            with os.fdopen(file_fd, 'rb') as stream:
                file_fd = -1
                data = stream.read(limit + 1)
        finally:
            if file_fd != -1:
                os.close(file_fd)
    finally:
        os.close(fd)
    return data[:limit], len(data) > limit


_TERM = re.compile(r'[a-z0-9-]{1,40}(?:@(?:\*\.)?[a-z0-9.-]{1,253})?')


def chain_fields(row):
    """needs (alternatives of terms), gives (terms) and headline as MapStore wrote them, or None.

    Only the shapes are checked here; the words belong to BBH (agents/gadget_chain.py).
    """
    ok = lambda term: isinstance(term, str) and _TERM.fullmatch(term) is not None
    needs, gives, headline = row.get('needs'), row.get('gives'), row.get('headline')
    if not (isinstance(needs, list) and 0 < len(needs) <= 8 and all(
            isinstance(group, list) and 0 < len(group) <= 12 and all(ok(t) for t in group) for group in needs)):
        needs = None
    if not (isinstance(gives, list) and 0 < len(gives) <= 12 and all(ok(t) for t in gives)):
        gives = None
    if not (isinstance(headline, str) and headline.strip()):
        headline = None
    return {'needs': needs, 'gives': gives, 'headline': _clip(headline)[:120] if headline else None}


def close_since(row):
    """When close-to-bug was last added to this entry, or None when it does not carry the tag."""
    if CLOSE_TAG not in (row.get('tags') or []):
        return None
    history = row.get('tag_history')
    for event in reversed(history if isinstance(history, list) else []):
        if (isinstance(event, dict) and isinstance(event.get('added'), list) and CLOSE_TAG in event['added']
                and isinstance(event.get('timestamp'), str) and event['timestamp']):
            return event['timestamp']
    stamp = row.get('timestamp')
    return stamp if isinstance(stamp, str) and stamp else None


def _dated(item):
    return isinstance(item.get('timestamp'), str) and bool(item['timestamp'])


def collect(root, families, map_entries, *, max_entries=None, max_body_bytes=None, max_total_body_bytes=None):
    """Every gadget-tagged MapStore entry under ``root`` (the canonical data root), newest first."""
    max_entries = MAX_ENTRIES if max_entries is None else max_entries
    max_body_bytes = MAX_BODY_BYTES if max_body_bytes is None else max_body_bytes
    max_total_body_bytes = MAX_TOTAL_BODY_BYTES if max_total_body_bytes is None else max_total_body_bytes
    warnings, found, seen_lanes = [], [], set()
    lanes_scanned = 0
    for family, lane_names in families.items():
        base = root / family
        if base.is_symlink() or not base.is_dir():
            continue
        try:
            programs = sorted(base.iterdir())
        except OSError:
            warnings.append('discovery_incomplete')
            continue
        for program in programs:
            if program.name.startswith('_') or program.is_symlink() or not program.is_dir():
                continue
            try:
                lanes = sorted(program.iterdir())
            except OSError:
                warnings.append('discovery_incomplete')
                continue
            for lane in lanes:
                if lane.name not in lane_names or lane.is_symlink() or not lane.is_dir():
                    continue
                try:
                    real = lane.resolve(strict=True)
                except (OSError, RuntimeError):
                    continue
                if real in seen_lanes:
                    continue
                seen_lanes.add(real)
                lanes_scanned += 1
                lane_warnings = []
                rows = map_entries(lane, lane_warnings, extra_fields=EXTRA_INDEX_FIELDS)
                if rows is None:
                    if lane_warnings and lane_warnings[0] != 'map_missing':
                        warnings.append({'program': f'{family}/{program.name}', 'lane': lane.name,
                                         'warning': lane_warnings[0]})
                    continue
                merged = {}
                for index, row in enumerate(rows):
                    path = row.get('path')
                    key = path if isinstance(path, str) and path else ('', index)
                    merged.pop(key, None)  # the last line for a path wins, at its own position
                    merged[key] = row
                for row in merged.values():
                    if 'gadget' not in (row.get('tags') or []):
                        continue
                    since = close_since(row)
                    row = {key: value for key, value in row.items() if key != 'tag_history'}
                    row.update(chain_fields(row))
                    found.append({'program': f'{family}/{program.name}', 'family': family,
                                  'program_name': program.name, 'lane': lane.name, '_lane_dir': lane, **row,
                                  'close_since': since})
    # Newest first (ISO timestamps compare as text), ties by program, lane and path; undated last.
    found.sort(key=lambda item: (item['program'], item['lane'], str(item.get('path') or '')))
    dated = [item for item in found if _dated(item)]
    ordered = sorted(dated, key=lambda item: item['timestamp'], reverse=True) + [i for i in found if not _dated(i)]
    total = len(ordered)
    items, budget = [], max_total_body_bytes
    for item in ordered[:max_entries]:
        lane_dir = item.pop('_lane_dir')
        parsed = {'capability': {}, 'promotion': {}, 'source': None}
        path = item.get('path')
        if not isinstance(path, str) or not path:
            body = 'no_path'
        elif not safe_body_path(path):
            body = 'unavailable'
        elif budget <= 0:
            body = 'skipped'
        else:
            try:
                parsed, size, truncated = read_body(lane_dir, 'recon/maps/' + path, min(max_body_bytes, budget))
                budget -= size
                body = 'truncated' if truncated else 'ok'
            except FileNotFoundError:
                body = 'missing'
            except (OSError, ValueError, UnicodeError):
                body = 'unavailable'
        items.append({**item, **parsed, 'chain_key': chain_key(parsed['capability'].get('chain_status')),
                      'body': body})
    return {'items': items, 'total': total, 'returned': len(items), 'truncated': total > max_entries,
            'lanes_scanned': lanes_scanned, 'warnings': warnings,
            'limits': {'max_entries': max_entries, 'max_body_bytes': max_body_bytes,
                       'max_total_body_bytes': max_total_body_bytes}}


_slots = threading.BoundedSemaphore(2)


def handle_request(handler, url, root_snapshot, families, map_entries):
    """GET /api/primitives (no parameters)."""
    if url.query:
        return handler.reply(400, {'error': 'invalid_primitives_request'})
    if not _slots.acquire(blocking=False):
        return handler.reply(503, {'error': 'primitives_busy'}, {'Retry-After': '1'})
    try:
        before = root_snapshot()
        if before is None:
            return handler.reply(200, {'root_instance': None, 'items': [], 'total': 0, 'returned': 0,
                                       'truncated': False, 'lanes_scanned': 0, 'warnings': ['root_unavailable']})
        result = collect(Path(before[0]), families, map_entries)
        if root_snapshot() != before:
            return handler.reply(409, {'error': 'root_changed'})
        return handler.reply(200, {'root_instance': before[2], **result})
    finally:
        _slots.release()
