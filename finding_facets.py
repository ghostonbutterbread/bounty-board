"""Facet keys for a finding: submission bucket, severity, duplicate risk and class.

One mapping, two sides: GET /api/recent-reports (the Recent and Submissions
lists) filters server-side with this module (search_index.py); the browser
uses static/modules/filter-bar.js (`BoardFilterBar.keys`) to tell, right after
a pill edit, whether a row still matches the list's filter. Both run the
shared cases in static/tests/facet-cases.json, so "Duplicate" or "Not
submitted" means the same thing on both sides. Display only: nothing here
writes a ledger.
"""
import taxonomy

NONE = 'none'  # the report maps to no finding

SUBMISSIONS = (('not_submitted', 'Not submitted'), ('submitted', 'Submitted, awaiting result'), ('valid', 'Valid'),
               ('duplicate', 'Duplicate'), ('dropped', 'Dropped'), ('other', 'Other'), (NONE, 'No linked finding'))
SEVERITIES = (('exceptional', 'Exceptional'), ('critical', 'Critical'), ('high', 'High'), ('medium', 'Medium'),
              ('low', 'Low'), ('info', 'Info'), ('unknown', 'Unknown'), (NONE, 'No linked finding'))
SEVERITY_RANK = {key: rank for rank, (key, _) in enumerate(SEVERITIES)}
# How likely the finding is a duplicate of a report the program already has.
# "Not set": nobody assessed it. "Unknown": someone looked and had no data.
DUPLICATE_RISKS = (('high', 'High'), ('medium', 'Medium'), ('low', 'Low'), ('unknown', 'Unknown'), ('not_set', 'Not set'),
                   (NONE, 'No linked finding'))
# Best to work on first: a likely duplicate goes last, no answer sits between.
DUPLICATE_RISK_RANK = {'low': 0, 'medium': 1, 'unknown': 2, 'not_set': 2, 'high': 3, NONE: 4}
UNCLASSIFIED = 'unclassified'
# The bounty platform a program is on (program_platform.py): a property of the program, not of a finding.
PLATFORM_NOT_RECORDED = 'not_recorded'
PLATFORMS = (('hackerone', 'HackerOne'), ('bugcrowd', 'Bugcrowd'), ('intigriti', 'Intigriti'), ('yeswehack', 'YesWeHack'),
             ('other', 'Other'), (PLATFORM_NOT_RECORDED, 'Not recorded'))
# The Board's "Hard path" mark on a report (app.ReportHardPathState): a real bug that is unlikely to land.
HARD_PATHS = (('unmarked', 'Not marked hard'), ('marked', 'Hard path'))
# Submission states that mean "not submitted yet" (finding-actions.js submission()).
NOT_SUBMITTED = frozenset({'', 'not_submitted', 'not submitted', 'none', 'draft', 'unsubmitted'})
RESULTS = frozenset({'valid', 'duplicate'})
ARCHIVED = frozenset({'archive', 'archived'})


def _text(value):
    return value.strip().lower() if isinstance(value, str) else ''


def submission_key(finding):
    """Bucket key for a finding dict ({submission: {state, result}, submission_status}), or 'none' for None."""
    if finding is None:
        return NONE
    nested = finding.get('submission') if isinstance(finding.get('submission'), dict) else {}
    result = _text(nested.get('result'))
    if result in RESULTS:
        return result
    state = _text(nested.get('state')) or _text(finding.get('submission_status'))
    if state in NOT_SUBMITTED:
        return 'not_submitted'
    if state in ('submitted', 'dropped'):
        return state
    return 'other'


def severity_key(finding):
    if finding is None:
        return NONE
    return taxonomy.normalize_severity(finding.get('severity'))['value'].lower()


def duplicate_risk_key(finding):
    """Missing, null and '' are all "not set"; an unrecognised value counts as unknown, never as a level."""
    if finding is None:
        return NONE
    value = finding.get('duplicate_risk')
    if value is None or (isinstance(value, str) and not value.strip()):
        return 'not_set'
    key = _text(value)
    return key if key in ('high', 'medium', 'low') else 'unknown'


def focus_rank(finding, severity=None, hard_path=False):
    """Sort tuple for the Focus order, before newest first: findings still to be submitted, then the others
    (submitted, valid, duplicate, dropped or archived), then reports with no finding; within each, reports
    marked "Hard path" last, then severity highest first, then duplicate risk low, medium, unknown or not set, high.
    severity: its severity_key, when already known."""
    if finding is None:
        done = 2
    else:
        done = int(submission_key(finding) != 'not_submitted' or _text(finding.get('status')) in ARCHIVED)
    return (done, int(hard_path), SEVERITY_RANK[severity or severity_key(finding)],
            DUPLICATE_RISK_RANK[duplicate_risk_key(finding)])


def class_info(finding):
    """{raw, category, subclass, label, subclass_label} for a finding, or None for None.

    `label` is the category label alone ("Cross-Site Scripting"); the subclass
    label is separate so the UI can mute it."""
    if finding is None:
        return None
    raw = finding.get('class_name', finding.get('class'))
    if isinstance(raw, dict):  # an item.finding from /api/recent-reports: {raw, category, ...}
        raw = raw.get('raw')
    result = taxonomy.normalize_class(raw if isinstance(raw, str) else None)
    category, subclass = result['category'], result['subclass']
    label = result['label'].split(' > ')[0]
    sub_label = result['label'].split(' > ', 1)[1] if ' > ' in result['label'] else None
    return {'raw': raw if isinstance(raw, str) else None, 'category': category, 'subclass': subclass,
            'label': label, 'subclass_label': sub_label}


def class_key(finding):
    info = class_info(finding)
    return NONE if info is None else info['category']


def class_options():
    """[(key, label)] for every taxonomy category, then Unclassified and No linked finding."""
    rules = taxonomy._get()['rules']
    return [(c['id'], c['label']) for c in rules['categories']] + [
        (UNCLASSIFIED, rules['unclassified']['label']), (NONE, 'No linked finding')]


def class_sort(key, label):
    """Sort tuple for the Class order: labels A to Z, Unclassified then No linked finding last."""
    return (2 if key == NONE else 1 if key == UNCLASSIFIED else 0, label.lower())


# `order` of /api/recent-reports: one of SOLO_ORDERS alone, or columns most significant first, each in its
# first direction or reversed with a leading "-": ["severity", "-duplicate_risk"]. A date (DATE_ORDERS) or a
# title can close the list: ["severity", "oldest"]. static/modules/sort-stack.js builds the same list from
# clicks on the column headers; both sides run the cases in static/tests/facet-cases.json ("orders").
DATE_ORDERS = ('newest', 'oldest')
SOLO_ORDERS = (*DATE_ORDERS, 'focus')
ORDER_COLUMNS = ('severity', 'duplicate_risk', 'submission', 'platform', 'class', 'program', 'lane', 'title')
_SUBMISSION_RANK = {key: i for i, (key, _) in enumerate(SUBMISSIONS)}
_PLATFORM_LABELS = dict(PLATFORMS)
# Highest first: what was not assessed goes last, instead of between high and medium.
_DUPLICATE_RISK_HIGH_FIRST = {'high': 0, 'medium': 1, 'low': 2, 'unknown': 3, 'not_set': 3, NONE: 4}


def parse_order(values):
    """The `order` list, checked; ValueError for an unknown, repeated or wrongly combined column."""
    order = list(values) or ['newest']
    columns = [v.removeprefix('-') for v in order]
    if order[0] in SOLO_ORDERS and len(order) == 1:
        return order
    leading = columns[:-1] if order[-1] in DATE_ORDERS else columns
    if (not leading or len(set(columns)) != len(columns) or any(c not in ORDER_COLUMNS for c in leading)
            or 'title' in columns[:-1]):
        raise ValueError('invalid order')
    return order


def order_with_ties(order):
    """The columns that decide a column order: the chosen ones, then severity (highest first) and duplicate
    risk (lowest first) unless chosen. Newest first settles what is left. A closing date settles it instead."""
    if order[-1] in DATE_ORDERS:
        return order[:-1]
    columns = {v.removeprefix('-') for v in order}
    return [*order, *(c for c in ('severity', 'duplicate_risk') if c not in columns)]


def order_key(column, reverse, value, class_labels=None):
    """(missing, rank) for one row's value in one column. Rows without a value (no linked finding, unknown
    severity, unclassified, platform not recorded) come last in both directions; text columns are reversed by the caller."""
    if column == 'severity':
        return (2 if value == NONE else 1 if value == 'unknown' else 0, SEVERITY_RANK[value] * (-1 if reverse else 1))
    if column == 'duplicate_risk':
        return 0, (_DUPLICATE_RISK_HIGH_FIRST if reverse else DUPLICATE_RISK_RANK)[value]
    if column == 'submission':
        return int(value == NONE), _SUBMISSION_RANK[value] * (-1 if reverse else 1)
    if column == 'platform':
        return int(value == PLATFORM_NOT_RECORDED), _PLATFORM_LABELS[value].lower()
    if column == 'class':
        return class_sort(value, (class_labels or {}).get(value, value))
    return 0, value.lower()
