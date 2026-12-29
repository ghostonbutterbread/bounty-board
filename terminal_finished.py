"""The end of a finished agent's conversation, read from Claude Code's transcript on this host.

Two kinds of finished agents show on a report: its sandbox agent (transcript kept by
``terminal_report_agent.ConversationStore``) and the Hoster agent that wrote the report (the ledger's
``agent_session`` id, transcript in ``~/.claude/projects``). Reading is all this module does; continuing one
is ``ReportAgentHub.resume`` or ``ConnectHub.resume_writer``.

Transcript text is untrusted (a target's words can be in it): the Board shows it as plain text.
"""
import json
import os
import re
from datetime import datetime
from pathlib import Path

TAIL_BYTES = 1024 * 1024     # transcripts reach many MB; the end is in the last part
HEAD_BYTES = 256 * 1024
MESSAGES_MAX = 6
MESSAGE_CHARS = 6000
SESSION_RE = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
CONTROL = re.compile('[\x00-\x08\x0b-\x1f\x7f-\x9f]')


def _records(data):
    for line in data.split(b'\n'):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError:
            continue    # the first line of a tail is usually cut; a line still being written may be too
        if isinstance(record, dict):
            yield record


def _text(record):
    """What a person said or the agent answered in this record; '' for tools, thinking and machinery."""
    if record.get('isMeta') or record.get('isSidechain') or record.get('isCompactSummary'):
        return ''
    message = record.get('message')
    content = message.get('content') if isinstance(message, dict) else None
    if isinstance(content, list):
        content = '\n\n'.join(b['text'] for b in content
                              if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str))
    if not isinstance(content, str):
        return ''
    text = CONTROL.sub('', content).strip()
    return '' if text.startswith('<') and record.get('type') == 'user' else text   # injected notes, not typed text


def _when(record):
    try:
        return int(datetime.fromisoformat(str(record.get('timestamp')).replace('Z', '+00:00')).timestamp())
    except ValueError:
        return None


def last_messages(path):
    """{'finished': epoch seconds, 'messages': [{'role', 'text', 'cut'}]} from the end of a transcript, or None
    when nobody said anything in it. OSError when the file cannot be read."""
    with open(path, 'rb') as stream:
        size = os.fstat(stream.fileno()).st_size
        stream.seek(max(0, size - TAIL_BYTES))
        data = stream.read(TAIL_BYTES)
        modified = int(os.fstat(stream.fileno()).st_mtime)
    messages, finished = [], None
    for record in _records(data):
        if record.get('type') not in ('user', 'assistant'):
            continue
        finished = _when(record) or finished
        text = _text(record)
        if text:
            messages.append({'role': 'agent' if record['type'] == 'assistant' else 'ryu', 'text': text[:MESSAGE_CHARS],
                             'cut': len(text) > MESSAGE_CHARS})
    if not messages:
        return None
    return {'finished': finished or modified, 'messages': messages[-MESSAGES_MAX:]}


def newest_transcript(folder):
    """The most recently written main transcript below a ``projects`` folder (never a subagent's), or None."""
    best = None
    for project in _children(folder):
        for path in _children(project):
            if path.suffix == '.jsonl' and path.is_file() and not path.is_symlink():
                stamp = path.stat().st_mtime
                if best is None or stamp > best[0]:
                    best = (stamp, path)
    return best[1] if best else None


def _children(folder):
    try:
        return sorted(Path(folder).iterdir()) if Path(folder).is_dir() and not Path(folder).is_symlink() else []
    except OSError:
        return []


def session_transcript(projects, session_id):
    """The transcript of a Claude Code session on this host, or None."""
    if not isinstance(session_id, str) or not SESSION_RE.fullmatch(session_id):
        return None
    for project in _children(projects):
        path = project / f'{session_id}.jsonl'
        if path.is_file() and not path.is_symlink():
            return path
    return None


def session_cwd(path):
    """The folder ``claude --resume`` must run in for this transcript: the recorded working folder whose name
    Claude Code turned into the transcript's folder name. None when it is not recorded or is gone."""
    with open(path, 'rb') as stream:
        data = stream.read(HEAD_BYTES)
    for record in _records(data):
        cwd = record.get('cwd')
        if (isinstance(cwd, str) and os.path.isabs(cwd) and re.sub(r'[^A-Za-z0-9]', '-', cwd) == path.parent.name
                and os.path.isdir(cwd)):
            return cwd
    return None
