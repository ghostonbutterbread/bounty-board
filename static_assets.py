"""Static files and response compression (feat/board-perf).

* Responses of at least ``GZIP_MIN_BYTES`` are gzipped for clients that accept
  it. Over Tailscale the portfolio JSON (~19 MB on real data) dominated a load.
* Static files get a content ETag and are revalidated (``304``). ``index.html``
  links every local script and stylesheet with ``?v=<content version>``, and a
  request carrying the current version is cacheable for a year, so a reload
  downloads only what changed since the last visit.

Files are read through the server's own ``read_file`` on every request (no
symlinks, regular files only, size cap), so this changes no access rule; only
hashes and gzipped copies are kept, keyed by content.
"""
import gzip
import hashlib
import re
import threading
from collections import OrderedDict

GZIP_MIN_BYTES = 1024
GZIP_LEVEL = 3
COMPRESSIBLE = ('text/', 'application/javascript', 'application/json', 'image/svg+xml', 'application/xml')
# <script ... src="/x.js"> and <link ... href="/x.css"> with a local absolute path and no query.
LOCAL_ASSET = re.compile(rb'(<(?:script|link)\b[^>]*?\s(?:src|href)=")(/[A-Za-z0-9_./-]+\.(?:js|css))(")')


def accepts_gzip(values):
    """True when an ``Accept-Encoding`` header list admits gzip (RFC 9110 qvalues)."""
    gzip_q = star_q = None
    for value in values:
        for item in value.split(','):
            name, _, params = item.strip().partition(';')
            name = name.strip().lower()
            q = 1.0
            for param in params.split(';'):
                key, _, raw = param.strip().partition('=')
                if key.strip().lower() == 'q':
                    try:
                        q = float(raw.strip())
                    except ValueError:
                        q = 0.0
            if name in ('gzip', 'x-gzip'):
                gzip_q = q
            elif name == '*':
                star_q = q
    if gzip_q is not None:
        return gzip_q > 0
    return star_q is not None and star_q > 0


def gzip_bytes(data):
    return gzip.compress(data, compresslevel=GZIP_LEVEL, mtime=0)


def compressible(content_type):
    return bool(content_type) and content_type.startswith(COMPRESSIBLE)


class Asset:
    __slots__ = ('data', 'version', 'etag', '_gzipped', '_owner')

    def __init__(self, data, version, owner):
        self.data = data
        self.version = version
        # Weak: the gzip and identity bodies share it (RFC 9110 8.8.1); it still changes with the content.
        self.etag = f'W/"{version}"'
        self._gzipped = None
        self._owner = owner

    @property
    def gzipped(self):
        if self._gzipped is None:
            self._gzipped = self._owner.gzipped(self.version, self.data)
        return self._gzipped


class StaticAssets:
    def __init__(self, root, read_file, max_gzipped=256):
        self.root = root  # callable: the static directory, read at each request
        self.read_file = read_file
        self._lock = threading.Lock()
        self._gzipped = OrderedDict()
        self.max_gzipped = max_gzipped

    def get(self, relative):
        """The file's bytes and version; raises like ``read_file`` when it is not servable."""
        data = self.read_file(self.root(), relative)
        return Asset(data, hashlib.sha256(data).hexdigest()[:20], self)

    def gzipped(self, version, data):
        with self._lock:
            hit = self._gzipped.get(version)
            if hit is not None:
                self._gzipped.move_to_end(version)
                return hit
        packed = gzip_bytes(data)
        with self._lock:
            self._gzipped[version] = packed
            while len(self._gzipped) > self.max_gzipped:
                self._gzipped.popitem(last=False)
        return packed

    def versioned(self, html):
        """``html`` with ``?v=<version>`` added to each local script/stylesheet link that can be served."""
        def link(match):
            try:
                version = self.get(match.group(2).decode('ascii').lstrip('/')).version
            except (OSError, ValueError, UnicodeError):
                return match.group(0)
            return match.group(1) + match.group(2) + b'?v=' + version.encode('ascii') + match.group(3)
        return LOCAL_ASSET.sub(link, html)
