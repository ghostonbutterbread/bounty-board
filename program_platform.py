"""Which bounty platform a program is on, for the Recent and Submissions lists.

BBH agents/scope_puller.py records it as `platform` in <root>/scopes/<program>/
(scope-pull.json, also rules-of-engagement.json). Programs set up before that
folder existed keep the same files in <root>/<family>/<program>/scope/. When no
file names it, the program page the Engagement button found decides.

Read-only. A program nobody recorded a platform for is 'not_recorded': it stays in
the lists under that name. When that answer comes from a file that is there but
cannot be read, lookup() says so, and the index reports it as a warning.
"""
from urllib.parse import urlsplit

from finding_facets import PLATFORMS, PLATFORM_NOT_RECORDED
from scope_check import resolve_scope_dir
from scope_inventory import read_json, stat_sig

FILES = ('scope-pull.json', 'rules-of-engagement.json')
MAX_BYTES = 512 * 1024
KNOWN = frozenset(key for key, _ in PLATFORMS) - {PLATFORM_NOT_RECORDED}
HOSTS = {'hackerone.com': 'hackerone', 'bugcrowd.com': 'bugcrowd', 'app.intigriti.com': 'intigriti', 'yeswehack.com': 'yeswehack'}


def platform_key(value):
    """Facet key for a recorded platform name; a name without its own option is 'other'."""
    name = value.strip().lower() if isinstance(value, str) else ''
    if not name:
        return PLATFORM_NOT_RECORDED
    return name if name in KNOWN else 'other'


class ProgramPlatforms:
    """lookup(root, family, program) -> (key, failed). Files are re-read only when their stat changes."""

    def __init__(self, engagement_link):
        self._engagement_link = engagement_link  # (root, program directory) -> {url, source} or None
        self._cache = {}

    def lookup(self, root, family, program):
        own = root / family / program / 'scope'
        shared, _ = resolve_scope_dir(root, program)
        bases = [(shared, (root / 'scopes').resolve())] if shared is not None else []
        if own.is_dir() and not own.is_symlink():
            bases.append((own, own.resolve()))
        paths = [(base / name, inside) for base, inside in bases for name in FILES]
        policies = [base / 'testing-policy.md' for base in (shared, own) if base is not None]  # read by engagement_link
        signature = tuple((str(path), stat_sig(path)) for path in (*(path for path, _ in paths), *policies))
        key = (str(root), family, program)
        cached = self._cache.get(key)
        if cached is None or cached[0] != signature:
            cached = self._cache[key] = (signature, self._read(paths, root, root / family / program))
        return cached[1]

    def _read(self, paths, root, directory):
        failed = False
        for path, inside in paths:
            data, state = read_json(path, MAX_BYTES, inside)
            if data is None:
                failed = failed or state['state'] != 'missing'
                continue
            key = platform_key(data.get('platform'))
            if key != PLATFORM_NOT_RECORDED:
                return key, False
        link = self._engagement_link(root, directory)
        key = HOSTS.get(urlsplit(link['url']).hostname, PLATFORM_NOT_RECORDED) if link else PLATFORM_NOT_RECORDED
        return key, failed and key == PLATFORM_NOT_RECORDED
