"""Artifact uploads: store files sent from the artifacts panel in a report's folder.

Opt-in (``--artifact-uploads``). One request carries one file as the raw body
(``application/octet-stream``; no multipart). The target is the report's
dedicated folder exactly as ``report_artifacts.associate()`` decides it at
request time (association rule 1, ``report_folder``), so an uploaded file
shows up in the same panel. Nothing is created but the file itself: no
folders, no ledger writes, and nothing is ever overwritten or replaced.

Placement: the body is streamed into ``.syncthing.board-<hex>.tmp`` (Syncthing
never indexes it, the root's ``.stignore`` ignores ``*.tmp``) created with
``O_CREAT|O_EXCL|O_NOFOLLOW`` inside the folder, which is opened by walking
descriptors with ``O_NOFOLLOW`` from the data root. After fsync the staged
inode is hard-linked to its final name (``linkat`` fails instead of
replacing), the staged name is removed and the directory is fsynced. Name
choice and linking run under one process lock so two uploads in this process
never pick names that differ only in case; a file created meanwhile by another
writer makes ``linkat`` fail and the next suffix is tried.

Contract: docs/integrations/artifact-uploads.md.
"""
import ctypes
import errno
import os
import re
import secrets
import select
import socket
import stat
import threading
import unicodedata
from pathlib import PurePosixPath
from urllib.parse import parse_qs, urlsplit

import report_artifacts as ra

MAX_UPLOAD_BYTES = 512 * 1024 * 1024
DEFAULT_FREE_FLOOR = 1024 * 1024 * 1024
MAX_CONCURRENT = 2
CHUNK = 64 * 1024
READ_TIMEOUT = 60
NAME_MAX_BYTES = 180
# Refusals after the trust gate drain a small body so the browser reads the
# JSON reply instead of a connection reset; larger bodies close unread.
DRAIN_LIMIT = 1024 * 1024
# Refusals for larger bodies reply first and then discard the declared body
# (never more than the size cap) before closing, so the client reads the
# reply rather than a connection reset. Bounded in time and in how many run
# at once; past either bound the connection just closes.
DISCARD_SECONDS = 300
MAX_DISCARDS = 4
# The data root's .stignore ignores these, so a file named like this would be
# saved but never reach other devices.
_SYNC_IGNORED = ('.tmp', '.crdownload')
MAX_SUFFIX = 9999
_UNSAFE = set('/\\:*?"<>|')
_WINDOWS_RESERVED = re.compile(r'(con|prn|aux|nul|com[0-9]|lpt[0-9])', re.I)
_LINK_UNSUPPORTED = {errno.EPERM, errno.EOPNOTSUPP, errno.ENOTSUP, errno.EXDEV, errno.EMLINK}


class UploadError(Exception):
    def __init__(self, status, code, **extra):
        super().__init__(code)
        self.status, self.code, self.extra = status, code, extra


class Uploads:
    """Per-server upload state: limits, concurrency slots and the placement lock."""

    def __init__(self, max_bytes=MAX_UPLOAD_BYTES, free_floor=DEFAULT_FREE_FLOOR, concurrent=MAX_CONCURRENT,
                 read_timeout=READ_TIMEOUT):
        self.max_bytes = max_bytes
        self.free_floor = free_floor
        self.read_timeout = read_timeout
        self.slots = threading.BoundedSemaphore(concurrent)
        self.discards = threading.BoundedSemaphore(MAX_DISCARDS)
        self.place_lock = threading.Lock()


def upload_state(uploads, found):
    """The ``upload`` block of the artifact list response.

    ``delete`` is true when the panel may offer Delete on some rows (the same
    opt-in flag covers upload and delete); each entry's ``deletable`` says
    which (see ``mark_deletable``)."""
    if uploads is None:
        return {'enabled': False, 'reason': 'disabled', 'max_bytes': None, 'delete': False}
    if not found.get('folder'):
        return {'enabled': False, 'reason': 'no_report_folder', 'max_bytes': uploads.max_bytes, 'delete': False}
    return {'enabled': True, 'reason': None, 'max_bytes': uploads.max_bytes, 'delete': True}


def free_bytes(dir_fd):
    info = os.statvfs(dir_fd)
    return info.f_bavail * info.f_frsize


def _utf8_cut(text, limit):
    data = text.encode('utf-8')
    if len(data) <= limit:
        return text
    return data[:max(limit, 0)].decode('utf-8', errors='ignore')


def sanitize_name(raw):
    """Turn a browser-supplied file name into a safe single path component.

    Fixable problems are fixed (path parts, unsafe or control characters,
    leading dots/underscores, length); only names that cannot be trusted at
    all (NUL, undecodable text) raise ``UploadError(400, 'invalid_name')``."""
    if not isinstance(raw, str) or '\0' in raw:
        raise UploadError(400, 'invalid_name')
    try:
        raw.encode('utf-8')
    except UnicodeError:
        raise UploadError(400, 'invalid_name') from None
    name = unicodedata.normalize('NFC', re.split(r'[/\\]', raw)[-1])
    # Control, format (bidi overrides, zero-width) and line/paragraph separators.
    name = ''.join('_' if ch in _UNSAFE or unicodedata.category(ch) in ('Cc', 'Cf', 'Zl', 'Zp') else ch for ch in name)
    original_ext = _extension(name.lstrip('._ '))
    name = name.lstrip('._ ').rstrip('. ')
    if not name:
        return 'upload' + original_ext
    ext = _extension(name)
    stem = name[:len(name) - len(ext)] if ext else name
    if not stem:
        stem, ext = name, ''
    head, dot, rest = stem.partition('.')
    if _WINDOWS_RESERVED.fullmatch(head.rstrip(' ')):
        # CON, NUL, COM1... (before the first dot) cannot exist on Windows sync peers.
        stem = head.rstrip(' ') + '_' + dot + rest
    return _sync_safe(_fit(stem, ext))


def _sync_safe(name):
    """``capture.tmp`` -> ``capture_tmp``: Syncthing ignores those suffixes here."""
    for suffix in _SYNC_IGNORED:
        if name.lower().endswith(suffix):
            return name[:-len(suffix)] + '_' + name[-len(suffix) + 1:]
    return name


def _extension(name):
    ext = PurePosixPath(name).suffix if name else ''
    # Keep a plausible extension only (short, no spaces).
    return ext if 1 < len(ext.encode('utf-8')) <= 24 and ' ' not in ext else ''


def _fit(stem, ext, suffix=''):
    """``stem + suffix + ext`` within NAME_MAX_BYTES, cutting the stem first."""
    room = NAME_MAX_BYTES - len((suffix + ext).encode('utf-8'))
    if room < 1:
        ext = ''
        room = NAME_MAX_BYTES - len(suffix.encode('utf-8'))
    cut = _utf8_cut(stem, room).rstrip('. ') or 'upload'
    return cut + suffix + ext


def candidates(name):
    """``name``, then ``stem-2.ext``, ``stem-3.ext``, ..."""
    yield name
    ext = _extension(name)
    stem = name[:len(name) - len(ext)] if ext and len(name) > len(ext) else name
    if not ext or len(name) <= len(ext):
        ext = ''
    for number in range(2, MAX_SUFFIX + 1):
        yield _fit(stem, ext, f'-{number}')


def _fold(name):
    return unicodedata.normalize('NFC', name).casefold()


def _taken(dir_fd):
    return {_fold(entry) for entry in os.listdir(dir_fd)}


def _rename_noreplace(dir_fd, source, target):
    """renameat2(RENAME_NOREPLACE): fails with FileExistsError instead of replacing."""
    libc = ctypes.CDLL(None, use_errno=True)
    try:
        fn = libc.renameat2
    except AttributeError as exc:
        raise OSError(errno.ENOSYS, 'renameat2 unavailable') from exc
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    if fn(dir_fd, os.fsencode(source), dir_fd, os.fsencode(target), 1):  # RENAME_NOREPLACE
        err = ctypes.get_errno()
        raise (FileExistsError if err == errno.EEXIST else OSError)(err, os.strerror(err))


def _place(uploads, dir_fd, staged, name):
    """Give the staged inode its final name without replacing anything. Returns the name."""
    with uploads.place_lock:
        taken = _taken(dir_fd)
        for candidate in candidates(name):
            if _fold(candidate) in taken:
                continue
            try:
                os.link(staged, candidate, src_dir_fd=dir_fd, dst_dir_fd=dir_fd, follow_symlinks=False)
                return candidate
            except FileExistsError:
                taken.add(_fold(candidate))  # created meanwhile by another writer
            except OSError as error:
                if error.errno not in _LINK_UNSUPPORTED:
                    raise
                # No hard links on this filesystem: check again, then rename in
                # place with RENAME_NOREPLACE. Only where that is unsupported too
                # does a plain rename remain, which could replace a file another
                # process creates in the instant after the check.
                if _fold(candidate) in _taken(dir_fd):
                    taken.add(_fold(candidate))
                    continue
                try:
                    _rename_noreplace(dir_fd, staged, candidate)
                except FileExistsError:
                    taken.add(_fold(candidate))
                    continue
                except OSError as rename_error:
                    if rename_error.errno not in (errno.ENOSYS, errno.EINVAL, errno.ENOTSUP, errno.EOPNOTSUPP):
                        raise
                    os.rename(staged, candidate, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
                return candidate
    raise UploadError(409, 'name_unavailable')


def _hung_up(connection):
    """True when the client has closed its end (a cancelled upload), without taking anything it sent."""
    try:
        waiting = select.poll()
        waiting.register(connection, select.POLLIN)
        if not waiting.poll(0):
            return False  # open and quiet: waiting for the answer (a recv would wait for the socket's timeout)
        return connection.recv(1, socket.MSG_PEEK) == b''
    except OSError:
        return True


def store(uploads, dir_fd, name, length, rfile, cancelled=None):
    """Stream ``length`` bytes from ``rfile`` into the folder. Returns the final name.

    ``cancelled()`` is asked once the whole body is here: a client that hung up
    before the answer was told the upload is cancelled, so nothing is kept.
    """
    staged = f'.syncthing.board-{secrets.token_hex(6)}.tmp'
    fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o666, dir_fd=dir_fd)
    try:
        try:
            remaining = length
            while remaining:
                try:
                    chunk = rfile.read(min(CHUNK, remaining))
                except (socket.timeout, TimeoutError, ConnectionError, OSError):
                    chunk = b''
                if not chunk:
                    raise UploadError(400, 'incomplete_body')
                view = memoryview(chunk)
                while view:
                    view = view[os.write(fd, view):]
                remaining -= len(chunk)
            os.fsync(fd)
        finally:
            os.close(fd)
        if cancelled is not None and cancelled():
            raise UploadError(400, 'incomplete_body')
        final = _place(uploads, dir_fd, staged, name)
        os.fsync(dir_fd)
        return final
    finally:
        try:
            os.unlink(staged, dir_fd=dir_fd)
        except FileNotFoundError:
            pass  # renamed into place by the no-hard-link fallback


def _selector(handler, families):
    try:
        params = parse_qs(urlsplit(handler.path).query, keep_blank_values=True, max_num_fields=8)
    except ValueError as error:  # too many fields
        raise ra.ArtifactError('invalid selector') from error
    bound = 'root_instance' in params
    needed = {'family', 'program', 'lane', 'path', 'name'} | ({'root_instance'} if bound else set())
    if set(params) != needed or any(len(v) != 1 for v in params.values()):
        raise ra.ArtifactError('invalid selector')
    family, program, lane, path = (params[k][0] for k in ('family', 'program', 'lane', 'path'))
    if (family not in families or lane not in families[family] or not program or program.startswith('_') or
            program in ('.', '..') or '/' in program or '\0' in program):
        raise ra.ArtifactError('invalid selector')
    ra._clean_parts(path)
    return family, program, lane, path, params['name'][0], (params['root_instance'][0] if bound else None)


def _gate(handler):
    headers = handler.headers
    lengths = headers.get_all('Content-Length', [])
    types = headers.get_all('Content-Type', [])
    if (not handler.trusted_request(require_origin=True) or
            headers.get_all('X-Requested-With', []) != ['Bounty-Board'] or
            len(types) != 1 or types[0].strip().lower() != 'application/octet-stream' or
            headers.get_all('Transfer-Encoding') or
            len(lengths) != 1 or not re.fullmatch(r'[0-9]{1,15}', lengths[0].strip())):
        return None
    return int(lengths[0].strip())


def handle_upload(handler, uploads, root, root_snapshot, families):
    """``POST /api/report-artifact-upload``. ``handler`` is the Board request handler."""
    length = None
    body_read = False
    holding = False  # an upload slot is held (released once, by refuse or finally)
    timeout = handler.connection.gettimeout()

    def refuse(status, payload, extra=None):
        # The body is unread: drain a small one so the reply reaches the
        # browser and the connection stays usable. A larger one gets the reply
        # first and is then discarded before closing, so the browser does not
        # see a reset instead of the reply.
        nonlocal body_read, holding
        if not body_read and length is not None and length <= DRAIN_LIMIT:
            try:
                handler.connection.settimeout(5)
                body_read = len(handler.rfile.read(length)) == length
            except OSError:
                pass
            finally:
                try:
                    handler.connection.settimeout(timeout)
                except OSError:
                    pass
        if body_read:
            return handler.reply(status, payload, extra)
        handler.close_connection = True
        handler.reply(status, payload, {**(extra or {}), 'Connection': 'close'})
        # A refused upload must not keep its upload slot while the body is
        # discarded, or a stalled client blocks other uploads for minutes.
        if holding:
            holding = False
            uploads.slots.release()
        if length and uploads.discards.acquire(blocking=False):
            try:
                handler.wfile.flush()
                _discard(handler, length, uploads.read_timeout)
            except OSError:
                pass
            finally:
                uploads.discards.release()
                try:
                    handler.connection.settimeout(timeout)
                except OSError:
                    pass
        return None

    if uploads is None:
        handler.close_connection = True
        return handler.reply(404, {'error': 'uploads_disabled'}, {'Connection': 'close'})
    declared = _gate(handler)
    if declared is None:
        handler.close_connection = True
        return handler.reply(403, {'error': 'untrusted_origin'}, {'Connection': 'close'})
    if declared > uploads.max_bytes:
        handler.close_connection = True
        return handler.reply(413, {'error': 'too_large', 'max_bytes': uploads.max_bytes}, {'Connection': 'close'})
    length = declared
    try:
        family, program, lane, path, raw_name, root_instance = _selector(handler, families)
    except ra.ArtifactError:
        return refuse(404, {'error': 'artifact_not_found_or_unavailable'})
    try:
        name = sanitize_name(raw_name)
    except UploadError as error:
        return refuse(error.status, {'error': error.code})
    before = root_snapshot() if root_instance is not None else None
    if root_instance is not None and (not before or root_instance != before[2]):
        return refuse(409, {'error': 'root_changed'})
    if not uploads.slots.acquire(blocking=False):
        return refuse(503, {'error': 'uploads_busy'}, {'Retry-After': '2'})
    holding = True
    lane_fd = dir_fd = None
    try:
        try:
            lane_fd = ra.open_lane(before[0] if before else root, family, program, lane)
            found = ra.associate(lane_fd, family, program, lane, path)
        except (OSError, ValueError, UnicodeError, ra.ArtifactError):
            if before and root_snapshot() != before:
                return refuse(409, {'error': 'root_changed'})
            return refuse(404, {'error': 'artifact_not_found_or_unavailable'})
        folder = found['folder']
        if not folder:
            note = next((n for n in found['notes'] if n in ('folder_shared', 'folder_not_dedicated', 'flat_reports_root')), None)
            return refuse(409, {'error': 'no_report_folder', 'note': note})
        try:
            dir_fd = ra._open_dir(lane_fd, folder.split('/'))
        except OSError:
            return refuse(404, {'error': 'artifact_not_found_or_unavailable'})
        try:
            available = free_bytes(dir_fd)
        except OSError:
            available = 0
        if available < length + uploads.free_floor:
            return refuse(507, {'error': 'insufficient_storage'})
        handler.connection.settimeout(uploads.read_timeout)
        try:
            final = store(uploads, dir_fd, name, length, handler.rfile,
                          cancelled=lambda: _hung_up(handler.connection))
            body_read = True
        except UploadError as error:
            body_read = error.code != 'incomplete_body'
            if body_read:
                return handler.reply(error.status, {'error': error.code})
            handler.close_connection = True
            try:  # the client is usually gone already
                handler.reply(error.status, {'error': error.code}, {'Connection': 'close'})
            except OSError:
                pass
            return None
        except OSError as error:
            handler.close_connection = True
            if error.errno in (errno.ENOSPC, errno.EDQUOT):
                return handler.reply(507, {'error': 'insufficient_storage'}, {'Connection': 'close'})
            return handler.reply(500, {'error': 'upload_failed'}, {'Connection': 'close'})
        relative = f'{folder}/{final}'
        entry = _entry(lane_fd, family, program, lane, path, relative)
        entry['deletable'] = delete_refusal(uploads, found, entry) is None
        return handler.reply(201, {'artifact': entry, 'renamed': final != name, 'requested_name': name})
    finally:
        try:
            handler.connection.settimeout(timeout)
        except OSError:
            pass
        for fd in (dir_fd, lane_fd):
            if fd is not None:
                os.close(fd)
        if holding:
            holding = False
            uploads.slots.release()


def _discard(handler, length, read_timeout):
    """Read and drop up to ``length`` body bytes within DISCARD_SECONDS."""
    import time
    deadline = time.monotonic() + DISCARD_SECONDS
    remaining = length
    while remaining:
        left = deadline - time.monotonic()
        if left <= 0:
            return
        handler.connection.settimeout(min(read_timeout, left))
        chunk = handler.rfile.read(min(CHUNK, remaining))
        if not chunk:
            return
        remaining -= len(chunk)


def _entry(lane_fd, family, program, lane, path, relative):
    """The list entry for the new file (same shape as ``/api/report-artifacts``).

    Files the listing skips (``*.pyc``) or that fall past its caps are still
    saved; they get the same fields from the file itself and ``listed: false``."""
    try:
        found = ra.associate(lane_fd, family, program, lane, path)
        item = next((a for a in found['artifacts'] if a['relative'] == relative), None)
        if item is not None:
            return item
    except (OSError, ValueError, UnicodeError, ra.ArtifactError):
        found = {'folder': relative.rsplit('/', 1)[0]}
    name = relative.rsplit('/', 1)[-1]
    try:
        fd, info = ra.open_file(lane_fd, relative)
        os.close(fd)
        size, modified, version = info.st_size, int(info.st_mtime), ra.file_version(info)
    except ra.ArtifactError:
        size = modified = version = None
    is_sensitive = ra.sensitive(name)
    folder = found.get('folder') or ''
    return {'name': name, 'relative': relative,
            'display_path': relative[len(folder) + 1:] if folder and relative.startswith(folder + '/') else relative,
            'size': size, 'modified': modified, 'version': version, 'category': ra.category(name), 'sensitive': is_sensitive,
            'preview': ra.preview_kind(name, is_sensitive), 'source_reason': 'report_folder',
            'reasons': [{'reason': 'report_folder', 'detail': 'uploaded'}], 'referenced_elsewhere': False, 'listed': False}


# --------------------------------------------------------------- artifact delete
# ``POST /api/report-artifact-delete`` (feat/board-artifact-delete). Same opt-in
# flag as uploads. Only regular, non-Markdown files that the report's dedicated
# folder rule lists, and that no other finding names as its evidence, can be
# removed, one at a time, and only while their size, modified time and version
# (inode + ns mtime) still match what the panel showed. Contract:
# docs/integrations/artifact-uploads.md ("Delete").
MAX_DELETE_BODY = 4096
MARKDOWN = ('.md', '.markdown')


def delete_refusal(uploads, found, item):
    """Why ``item`` (a list entry of ``found``) cannot be deleted, or None.

    ``(404, 'artifact_not_found_or_unavailable')`` when it is not inside the
    report's dedicated folder (or there is none); ``(409, 'not_deletable')`` for
    Markdown (reports, evidence, drafts), dot names (staged uploads) and files
    inside the folder that the folder rule itself does not list."""
    if uploads is None:
        return 404, 'uploads_disabled'
    folder = found.get('folder')
    relative = item.get('relative') or ''
    if not folder or not relative.startswith(folder + '/'):
        return 404, 'artifact_not_found_or_unavailable'
    name = relative.rsplit('/', 1)[-1]
    if (relative == found.get('report') or name.lower().endswith(MARKDOWN) or name.startswith('.') or
            not any(r.get('reason') == 'report_folder' for r in item.get('reasons') or []) or
            # Another finding names this file (or its folder) as its evidence,
            # or the ledger cannot be read right now so that is unknown.
            item.get('referenced_elsewhere') or 'ledger_unreadable' in (found.get('notes') or [])):
        return 409, 'not_deletable'
    return None


def mark_deletable(uploads, found):
    """Add ``deletable`` to every entry of an ``associate()`` result (in place)."""
    for item in found.get('artifacts', []):
        item['deletable'] = delete_refusal(uploads, found, item) is None
    return found


def _delete_gate(handler):
    headers = handler.headers
    lengths = headers.get_all('Content-Length', [])
    types = headers.get_all('Content-Type', [])
    if (not handler.trusted_request(require_origin=True) or
            headers.get_all('X-Requested-With', []) != ['Bounty-Board'] or
            len(types) != 1 or types[0].strip().lower() != 'application/json' or
            headers.get_all('Transfer-Encoding') or
            len(lengths) != 1 or not re.fullmatch(r'[0-9]{1,4}', lengths[0].strip()) or
            int(lengths[0].strip()) > MAX_DELETE_BODY):
        return None
    return int(lengths[0].strip())


def _delete_selector(handler, families):
    try:
        params = parse_qs(urlsplit(handler.path).query, keep_blank_values=True, max_num_fields=8)
    except ValueError as error:  # too many fields
        raise ra.ArtifactError('invalid selector') from error
    bound = 'root_instance' in params
    needed = {'family', 'program', 'lane', 'path', 'artifact'} | ({'root_instance'} if bound else set())
    if set(params) != needed or any(len(v) != 1 for v in params.values()):
        raise ra.ArtifactError('invalid selector')
    family, program, lane, path, artifact = (params[k][0] for k in ('family', 'program', 'lane', 'path', 'artifact'))
    if (family not in families or lane not in families[family] or not program or program.startswith('_') or
            program in ('.', '..') or '/' in program or '\0' in program):
        raise ra.ArtifactError('invalid selector')
    ra._clean_parts(path)
    ra._clean_parts(artifact)
    return family, program, lane, path, artifact, (params['root_instance'][0] if bound else None)


def _expected(raw):
    """The ``{size, modified, version}`` body (the list entry's values), or None."""
    import json
    try:
        body = json.loads(raw)
    except (ValueError, UnicodeError):
        return None
    if not isinstance(body, dict) or set(body) != {'size', 'modified', 'version'}:
        return None
    values = (body['size'], body['modified'])
    if any(type(v) is not int or v < 0 for v in values):
        return None
    if not isinstance(body['version'], str) or not re.fullmatch(r'[0-9]{1,24}-[0-9]{1,24}', body['version']):
        return None
    return (*values, body['version'])


def remove(uploads, lane_fd, folder, relative, size, modified, version):
    """Unlink ``relative`` (inside ``folder``) if it is still the file the panel saw.

    The parent is reached by an ``O_NOFOLLOW`` descriptor walk, the name is
    checked with ``lstat`` relative to it, and the check and unlink run under
    ``place_lock`` so an upload cannot pick the name in between. Raises
    ``UploadError``."""
    if not relative.startswith(folder + '/'):
        raise UploadError(404, 'artifact_not_found_or_unavailable')
    parts = relative.split('/')
    with uploads.place_lock:
        try:
            parent = ra._open_dir(lane_fd, parts[:-1])
        except OSError:
            raise UploadError(404, 'artifact_not_found_or_unavailable') from None
        try:
            try:
                info = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                raise UploadError(404, 'artifact_not_found_or_unavailable') from None
            if (not stat.S_ISREG(info.st_mode) or info.st_size != size or int(info.st_mtime) != modified or
                    ra.file_version(info) != version):
                raise UploadError(409, 'changed')
            try:
                os.unlink(parts[-1], dir_fd=parent)
            except FileNotFoundError:
                raise UploadError(404, 'artifact_not_found_or_unavailable') from None
            except IsADirectoryError:  # swapped for a directory after the check
                raise UploadError(409, 'changed') from None
            os.fsync(parent)
        finally:
            os.close(parent)


def handle_delete(handler, uploads, root, root_snapshot, families):
    """``POST /api/report-artifact-delete``. ``handler`` is the Board request handler."""
    if uploads is None:
        handler.close_connection = True
        return handler.reply(404, {'error': 'uploads_disabled'}, {'Connection': 'close'})
    length = _delete_gate(handler)
    if length is None:
        handler.close_connection = True
        return handler.reply(403, {'error': 'untrusted_origin'}, {'Connection': 'close'})
    timeout = handler.connection.gettimeout()
    try:
        handler.connection.settimeout(10)
        raw = handler.rfile.read(length)
    except OSError:
        raw = b''
    finally:
        try:
            handler.connection.settimeout(timeout)
        except OSError:
            pass
    if len(raw) != length:
        handler.close_connection = True
        return handler.reply(400, {'error': 'incomplete_body'}, {'Connection': 'close'})
    try:
        family, program, lane, path, artifact, root_instance = _delete_selector(handler, families)
    except ra.ArtifactError:
        return handler.reply(404, {'error': 'artifact_not_found_or_unavailable'})
    expected = _expected(raw)
    if expected is None:
        return handler.reply(400, {'error': 'invalid_body'})
    before = root_snapshot() if root_instance is not None else None
    if root_instance is not None and (not before or root_instance != before[2]):
        return handler.reply(409, {'error': 'root_changed'})
    lane_fd = None
    try:
        try:
            lane_fd = ra.open_lane(before[0] if before else root, family, program, lane)
            found = ra.associate(lane_fd, family, program, lane, path)
        except (OSError, ValueError, UnicodeError, ra.ArtifactError):
            if before and root_snapshot() != before:
                return handler.reply(409, {'error': 'root_changed'})
            return handler.reply(404, {'error': 'artifact_not_found_or_unavailable'})
        item = next((a for a in found['artifacts'] if a['relative'] == artifact), None)
        if item is None:
            return handler.reply(404, {'error': 'artifact_not_found_or_unavailable'})
        refusal = delete_refusal(uploads, found, item)
        if refusal:
            return handler.reply(refusal[0], {'error': refusal[1]})
        try:
            remove(uploads, lane_fd, found['folder'], artifact, *expected)
        except UploadError as error:
            return handler.reply(error.status, {'error': error.code})
        except OSError:
            return handler.reply(500, {'error': 'delete_failed'})
        return handler.reply(200, {'deleted': artifact})
    finally:
        if lane_fd is not None:
            os.close(lane_fd)
