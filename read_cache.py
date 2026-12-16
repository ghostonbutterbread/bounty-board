"""Signature-keyed memo for values derived from source files (feat/board-perf).

The Board rereads every ledger, MapStore index, coverage database and report
on each portfolio load. Most of them have not changed since the last load, so
their parsed form is kept here and reused while the files it came from are
unchanged: same device, inode, type, size, mtime and ctime (``lstat``).

A value is stored only when it is safe to trust that signature later:

* none of its files changed while it was computed (signature reread after);
* none of its files changed within ``RACY_NS`` of the computation. File
  timestamps are only as fine as the kernel tick, so a same-size rewrite in the
  same tick would look unchanged; such recent files are always reread, like
  Git's "racily clean" index entries. ``ctime`` is used because the kernel sets
  it on every change, including Syncthing's ``utimes`` after a sync.

Callers use the cache only on read paths. Write paths (BBH invocation,
precheck and read-back) keep reading the source directly.
"""
import os
import threading
import time
from collections import OrderedDict

RACY_NS = 2_000_000_000
# A path whose presence and type matter but whose timestamps do not, for
# example SQLite's -shm file, which readers update through a shared mapping.
PRESENCE = 'presence'
_UNSTABLE = object()


def stat_signature(st):
    """Signature of one ``os.stat_result`` (from ``lstat`` or ``DirEntry.stat``)."""
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def path_signature(path, kind=None):
    """``lstat`` signature of a path; None when it does not exist; _UNSTABLE on another error."""
    try:
        st = os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        return _UNSTABLE
    if kind == PRESENCE:
        return ('present', st.st_mode)
    return stat_signature(st)


def racy(signature, now_ns):
    """True when a file in the signature changed too recently to trust its timestamps."""
    if signature is _UNSTABLE:
        return True
    if isinstance(signature, tuple) and len(signature) == 6 and all(isinstance(v, int) for v in signature):
        return signature[5] > now_ns - RACY_NS or signature[4] > now_ns - RACY_NS
    if isinstance(signature, tuple):
        return any(racy(part, now_ns) for part in signature if isinstance(part, tuple) or part is _UNSTABLE)
    return False


class SignatureCache:
    """Thread-safe LRU of ``key -> (signature, value)``."""

    def __init__(self, max_entries):
        self._lock = threading.Lock()
        self._items = OrderedDict()
        self.max_entries = max_entries
        self.hits = 0
        self.misses = 0

    def get(self, key, signature):
        with self._lock:
            item = self._items.get(key)
            if item is not None and item[0] == signature:
                self._items.move_to_end(key)
                self.hits += 1
                return True, item[1]
            self.misses += 1
            return False, None

    def put(self, key, signature, value, now_ns=None):
        if racy(signature, time.time_ns() if now_ns is None else now_ns):
            return False
        with self._lock:
            self._items[key] = (signature, value)
            self._items.move_to_end(key)
            while len(self._items) > self.max_entries:
                self._items.popitem(last=False)
        return True

    def clear(self):
        with self._lock:
            self._items.clear()

    def __len__(self):
        with self._lock:
            return len(self._items)


def memo(cache, key, paths, compute, cacheable=None):
    """``compute()`` once per unchanged set of ``paths`` (each a path or ``(path, PRESENCE)``).

    ``cacheable(value)`` False keeps a value out of the cache: a transient
    failure (a locked database, EMFILE, EIO) must be retried on the next read,
    not served until the file changes."""
    def signature():
        return tuple(path_signature(*p) if isinstance(p, tuple) else path_signature(p) for p in paths)
    before = signature()
    hit, value = cache.get(key, before)
    if hit:
        return value
    now = time.time_ns()
    value = compute()
    if signature() == before and (cacheable is None or cacheable(value)):
        cache.put(key, before, value, now)
    return value
