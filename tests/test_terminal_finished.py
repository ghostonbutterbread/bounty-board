"""Reading the end of a finished agent's conversation (terminal_finished.py)."""
import json
import os
import re
import shutil
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import terminal_finished as tf  # noqa: E402
from tests import terminal_fixture as fx  # noqa: E402

SESSION = '0f0e0d0c-1111-4222-8333-444455556666'


def said(role, text, **extra):
    return {'type': role, 'timestamp': '2026-12-20T10:00:00.000Z', 'message': {'role': role, 'content': text}, **extra}


class FinishedTests(unittest.TestCase):
    def setUp(self):
        self.base = fx.tmp_base('finished')
        self.addCleanup(shutil.rmtree, self.base, True)

    def write(self, records, folder='-tmp-x', name=SESSION):
        path = self.base / 'projects' / folder / f'{name}.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(''.join(r if isinstance(r, str) else json.dumps(r) + '\n' for r in records))
        return path

    def test_only_what_people_and_the_agent_said(self):
        path = self.write([
            said('user', 'Look at D1'), said('user', '<system-reminder>machinery</system-reminder>'), said('user', 'meta', isMeta=True),
            said('assistant', 'a subagent', isSidechain=True), said('user', 'summary', isCompactSummary=True),
            said('assistant', [{'type': 'thinking', 'thinking': 'secret'}, {'type': 'text', 'text': 'Found\x1b[31m it'}, {'type': 'tool_use', 'name': 'Bash'}]),
            said('user', [{'type': 'tool_result', 'content': 'output'}]), {'type': 'system', 'content': 'x'}, 'not json\n',
            said('assistant', '<b>Done</b>', timestamp='2026-12-20T11:00:00.000Z'), '{"type": "assist'])
        last = tf.last_messages(path)
        self.assertEqual([(m['role'], m['text']) for m in last['messages']], [('ryu', 'Look at D1'), ('agent', 'Found[31m it'), ('agent', '<b>Done</b>')])
        self.assertEqual(last['finished'], 1797764400)

    def test_long_transcripts_are_read_from_the_end_and_long_messages_are_cut(self):
        path = self.write([said('user', 'FIRST ' + 'x' * tf.TAIL_BYTES), *[said('assistant', f'answer {i}') for i in range(20)], said('assistant', 'y' * 9000)])
        messages = tf.last_messages(path)['messages']
        self.assertEqual(len(messages), tf.MESSAGES_MAX)
        self.assertEqual((messages[-1]['cut'], len(messages[-1]['text'])), (True, tf.MESSAGE_CHARS))
        self.assertNotIn('FIRST', json.dumps(messages))

    def test_nothing_said_and_unreadable(self):
        self.assertIsNone(tf.last_messages(self.write([said('user', [{'type': 'tool_result', 'content': 'x'}])])))
        with self.assertRaises(OSError):
            tf.last_messages(self.base / 'missing.jsonl')

    def test_finding_transcripts(self):
        cwd = self.base / 'work dir'
        cwd.mkdir()
        slug = re.sub(r'[^A-Za-z0-9]', '-', str(cwd))
        path = self.write([{'type': 'mode'}, said('user', 'hi', cwd='/elsewhere'), said('user', 'hi', cwd=str(cwd))], folder=slug)
        projects = self.base / 'projects'
        self.assertEqual(tf.session_transcript(projects, SESSION), path)
        self.assertEqual(tf.session_cwd(path), str(cwd))
        for bad in (None, '../' + SESSION, SESSION + '/x', 'uuid-a', SESSION.upper(), SESSION[:-1] + '9'):
            self.assertIsNone(tf.session_transcript(projects, bad), bad)
        shutil.rmtree(cwd)
        self.assertIsNone(tf.session_cwd(path), 'the folder is gone')
        newer = self.write([said('user', 'x')], name='newer')
        os.utime(path, (1, 1))
        (projects / slug / 'link.jsonl').symlink_to('/etc/passwd')
        self.assertEqual(tf.newest_transcript(projects), newer)
        self.assertIsNone(tf.newest_transcript(self.base / 'none'))


if __name__ == '__main__':
    unittest.main()
