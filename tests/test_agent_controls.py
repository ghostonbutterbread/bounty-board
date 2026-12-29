"""Agent controls (Ryu, 2026-12-11): named models, reasoning effort, permission modes, Update Claude.

The reviewed "ask" policy must stay byte-for-byte what it was; "auto" and "bypass" may only drop the
ask rules and allow their own mode. Synthetic data, the fake CLI and the fake model upstream only.
"""
import http.client
import json
import os
import shutil
import sys
import threading
import time
import stat
import unittest
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import terminal_agent_cli as cli  # noqa: E402
import terminal_report_agent as ra  # noqa: E402
import terminal_sandbox as sb  # noqa: E402
import terminal_service as ts  # noqa: E402
from tests import fake_model_upstream as fu  # noqa: E402
from tests import terminal_fixture as fx  # noqa: E402
from tests.terminal_ws_client import Client  # noqa: E402
from tests.test_terminal_report_agent import BOARD, FAKE_CLI, ORIGIN, write_token  # noqa: E402


def stat_mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)

# The policy reviewed in r1/r2/rv2 (docs/integrations/report-agent.md): "ask" must not drift.
REVIEWED_ASK_PERMISSIONS = {
    'ask': ['Bash', 'WebFetch', 'WebSearch', 'mcp__*'],
    'deny': ['Edit(//home/sandbox/.claude/**)', 'Edit(//home/sandbox/.claude.json)', 'Read(//tmp/bb-auth)'],
    'allow': ['Read(//home/sandbox/.report-agent/**)'],
    'defaultMode': 'acceptEdits',
    'additionalDirectories': ['/home/sandbox/.report-agent'],
    'disableAutoMode': 'disable',
    'disableBypassPermissionsMode': 'disable',
}


class PolicyPerModeTests(unittest.TestCase):
    def policy(self, mode):
        return cli.ClaudeAdapter().managed_settings(mode)

    def test_ask_is_the_reviewed_policy(self):
        self.assertEqual(self.policy('ask')['permissions'], REVIEWED_ASK_PERMISSIONS)
        self.assertEqual(self.policy('ask'), cli.ClaudeAdapter().managed_settings())
        self.assertNotIn('skipAutoPermissionPrompt', self.policy('ask'))
        self.assertNotIn('skipDangerousModePermissionPrompt', self.policy('ask'))

    def test_auto_and_bypass_only_drop_the_ask_rules_and_allow_their_own_mode(self):
        common = {k: v for k, v in self.policy('ask').items() if k != 'permissions'}
        for mode, default, disabled, skip in (('auto', 'auto', 'disableBypassPermissionsMode', 'skipAutoPermissionPrompt'),
                                              ('bypass', 'bypassPermissions', 'disableAutoMode', 'skipDangerousModePermissionPrompt')):
            with self.subTest(mode=mode):
                policy = self.policy(mode)
                rules = policy.pop('permissions')
                self.assertIs(policy.pop(skip), True)
                if mode == 'auto':   # facts about the container, on top of Claude Code's own; never an allow rule
                    told = policy.pop('autoMode')
                    self.assertEqual(set(told), {'environment'})
                    self.assertEqual(told['environment'][0], '$defaults')
                self.assertEqual(policy, common, 'hooks, MCP, managed-only rules and env are the same in every mode')
                self.assertEqual(rules['deny'], REVIEWED_ASK_PERMISSIONS['deny'], 'deny rules stay')
                self.assertEqual(rules['allow'], REVIEWED_ASK_PERMISSIONS['allow'])
                self.assertNotIn('ask', rules)
                self.assertEqual(rules['defaultMode'], default)
                self.assertEqual(rules[disabled], 'disable', 'the other mode stays off')
                self.assertEqual(len(rules), 5)
        self.assertTrue(self.policy('ask')['allowManagedPermissionRulesOnly'])
        with self.assertRaises(cli.CliError):
            self.policy('yolo')

    def test_prompt_wording_follows_the_mode(self):
        template = ra.PROMPT_TEMPLATE.read_text()
        task = ra.validate_task({'kind': 'ask', 'text': 'hi'})
        ask = ra.render_prompt(template, 'r.md', task, 'ask')
        self.assertEqual(ask, ra.render_prompt(template, 'r.md', task))
        self.assertIn('Every shell command and web request asks Ryu first; that is expected, and his yes is the approval '
                      'for a live run.', ask)
        self.assertIn("2. Then ask to run the PoC end to end. The approval prompt shows; wait for Ryu's yes. Send", ask)
        for mode in ('auto', 'bypass'):
            text = ra.render_prompt(template, 'r.md', task, mode)
            self.assertNotIn('{{', text)
            self.assertIn('That is not approval for a live run.', text)
            self.assertIn('Ask Ryu in this chat and wait for his yes before the first request to the target', text)
            self.assertNotIn('The approval prompt shows', text)
        self.assertIn('Playwright (Python and Node) with Chromium is installed', ask)


class ControlsServiceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = fx.tmp_base('controls')
        cls.root = fx.make_root(cls.base)
        cls.cert, cls.key = fu.make_cert(cls.base / 'tls')
        cls.upstream = fu.FakeUpstream(cls.cert, cls.key)
        cls.token = cls.base / 'login-token'
        write_token(cls.token)
        cls.hub = ra.ReportAgentHub(enabled=True, root=cls.root, state_dir=cls.base / 'state', clis={'claude': str(FAKE_CLI)},
                                    token_file=cls.token, relay_upstream=('127.0.0.1', cls.upstream.port),
                                    relay_ssl_context=fu.client_context(cls.cert), stop_grace=2.0)
        cls.server = ts.make_service(cls.root, port=0, allowed_origins=[ORIGIN], allowed_users=['ryu@example.test'],
                                     state_dir=cls.base / 'state', backend=sb.LocalBackend(cls.base / 'local'), reap_interval=0,
                                     min_free_memory=0, report_agent=cls.hub)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.upstream.close()
        shutil.rmtree(cls.base, ignore_errors=True)

    def tearDown(self):
        self.request('POST', '/terminal/api/agent/stop', {'selector': fx.selector()})
        self.hub.clis['claude'] = str(FAKE_CLI)

    def request(self, method, path, body=None, csrf=True):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=60)
        headers = {'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'}
        data = json.dumps(body).encode() if body is not None else b''
        if body is not None:
            headers['Content-Type'] = 'application/json'
            if csrf:
                headers['X-Requested-With'] = 'Bounty-Board'
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for key, value in {**headers, 'Content-Length': str(len(data))}.items():
            conn.putheader(key, value)
        conn.endheaders(data)
        response = conn.getresponse()
        payload = json.loads(response.read())
        conn.close()
        return response.status, payload

    def start(self, **extra):
        return self.request('POST', '/terminal/api/agent/start', {'selector': fx.selector(), 'task': {'kind': 'ask', 'text': 'hi'}, **extra})

    def argv_of_run(self):
        headers = {'Host': BOARD, 'Origin': ORIGIN, 'Tailscale-User-Login': 'ryu@example.test'}
        client = Client(self.port, f'/terminal/ws?{urlencode({**fx.selector(), "kind": "agent"})}', headers)
        try:
            client.wait_output('READY')
            line = next(l for l in bytes(client.output).decode('utf-8', 'replace').splitlines() if l.startswith('ARGV '))
            return json.loads(line[5:]), bytes(client.output).decode('utf-8', 'replace')
        finally:
            client.close()

    def policy_now(self):
        session = self.server.manager.get(fx.selector())
        return json.loads((self.hub.policy_dir(session) / 'managed-settings.json').read_text())

    def test_start_uses_the_saved_mode_and_effort_or_a_per_run_override(self):
        self.assertEqual(self.request('POST', '/terminal/api/agent/config',
                                      {'cli': 'claude', 'model': 'claude-opus-5', 'permissions': 'bypass', 'effort': 'max'})[0], 200)
        try:
            status, info = self.start()
            self.assertEqual(status, 200, info)
            self.assertEqual((info['model'], info['permissions'], info['effort']), ('claude-opus-5', 'bypass', 'max'))
            argv, out = self.argv_of_run()
            self.assertEqual(argv[:5], ['--model', 'claude-opus-5', '--effort', 'max', '--dangerously-skip-permissions'])
            self.assertIn('skips permission prompts', ' '.join(out.split()), 'the prompt says what the mode means')
            self.assertEqual(self.policy_now(), cli.ClaudeAdapter().managed_settings('bypass'))
            self.request('POST', '/terminal/api/agent/stop', {'selector': fx.selector()})
            # Per-run override, back to the reviewed policy: after bypass that needs a new sandbox.
            self.assertEqual(self.start(permissions='ask', effort='low')[1]['error'], 'start_over_needed')
            self.request('POST', '/terminal/api/agent/forget', {'selector': fx.selector(), 'reset': True})   # Start over
            status, info = self.start(permissions='ask', effort='low')
            self.assertEqual((status, info['permissions'], info['effort']), (200, 'ask', 'low'))
            argv, _ = self.argv_of_run()
            self.assertEqual(argv[:4], ['--model', 'claude-opus-5', '--effort', 'low'])
            self.assertNotIn('--dangerously-skip-permissions', argv)
            self.assertNotIn('--permission-mode', argv)
            self.assertEqual(self.policy_now(), cli.ClaudeAdapter().managed_settings('ask'))
            self.request('POST', '/terminal/api/agent/stop', {'selector': fx.selector()})
            status, info = self.start(permissions='auto')
            argv, _ = self.argv_of_run()
            self.assertEqual(argv[4:6], ['--permission-mode', 'auto'])
            self.assertEqual(self.policy_now()['permissions']['defaultMode'], 'auto')
            self.request('POST', '/terminal/api/agent/stop', {'selector': fx.selector()})
            for bad in ({'permissions': 'yolo'}, {'effort': 'ultra'}, {'permissions': 1}, {'effort': None}):
                self.assertEqual(self.start(**bad)[0], 400, bad)
        finally:
            self.request('POST', '/terminal/api/agent/config',
                         {'cli': 'claude', 'model': 'claude-opus-5-5', 'permissions': 'ask', 'effort': 'high'})

    def test_a_stricter_run_needs_a_new_sandbox_after_auto_or_bypass(self):
        """Review: a bypass run can leave a background job or a planted ~/.claude/CLAUDE.md behind; an "ask"
        (or "auto") run in that same sandbox would inherit it. The service refuses until the sandbox is reset."""
        sel = fx.selector()
        status, info = self.start(permissions='auto')
        self.assertEqual((status, info['permissions']), (200, 'auto'))
        self.request('POST', '/terminal/api/agent/stop', {'selector': sel})
        self.assertEqual(self.start(permissions='auto')[0], 200, 'same mode again is fine')
        self.request('POST', '/terminal/api/agent/stop', {'selector': sel})
        self.assertEqual(self.start(permissions='bypass')[0], 200, 'fewer checks is fine')
        self.request('POST', '/terminal/api/agent/stop', {'selector': sel})
        for stricter in ('auto', 'ask'):
            status, payload = self.start(permissions=stricter)
            self.assertEqual((status, payload['error'], payload['used']), (409, 'start_over_needed', 'bypass'), stricter)
            self.assertIn('Start over', payload['message'])
        session = self.server.manager.get(sel)
        self.assertEqual(json.loads((self.hub.policy_dir(session) / 'managed-settings.json').read_text())['permissions']['defaultMode'],
                         'bypassPermissions', 'a refused start does not touch the policy')
        self.server.manager.reset(sel)   # the drawer's Reset: a new container, but the saved conversation remembers
        self.assertEqual(self.start(permissions='ask')[1]['error'], 'start_over_needed')
        self.assertEqual(self.request('POST', '/terminal/api/agent/forget', {'selector': sel, 'reset': True})[0], 200)   # Start over
        status, info = self.start(permissions='ask')
        self.assertEqual(status, 200, info)
        self.assertEqual(info['permissions'], 'ask')
        self.assertEqual(self.policy_now(), cli.ClaudeAdapter().managed_settings('ask'))

    def test_reconfigure_restarts_the_running_agent_with_continue(self):
        """Ryu: change a running agent's model, reasoning or mode in place. The CLI restarts with --continue (same
        conversation); only a mode change sends a message (the new approval rules)."""
        sel = fx.selector()
        self.request('POST', '/terminal/api/agent/forget', {'selector': sel, 'reset': True})
        self.assertEqual(self.start()[0], 200)
        self.argv_of_run()
        status, info = self.request('POST', '/terminal/api/agent/reconfigure', {'selector': sel, 'model': 'claude-opus-5', 'effort': 'low'})
        self.assertEqual(status, 200, info)
        self.assertEqual((info['model'], info['effort'], info['permissions'], info['state'] in ('working', 'waiting', 'starting')),
                         ('claude-opus-5', 'low', 'ask', True))
        argv, _ = self.argv_of_run()
        self.assertEqual(argv[:5], ['--continue', '--model', 'claude-opus-5', '--effort', 'low'])
        self.assertEqual(argv[-1], '{"mcpServers":{}}', 'no new message for a model or reasoning change')
        self.assertNotIn('--', argv)
        # A mode change: policy rewritten, the message tells the agent what changed.
        status, info = self.request('POST', '/terminal/api/agent/reconfigure', {'selector': sel, 'permissions': 'auto'})
        self.assertEqual((status, info['permissions'], info['model']), (200, 'auto', 'claude-opus-5'))
        argv, out = self.argv_of_run()
        self.assertEqual(argv[:7], ['--continue', '--model', 'claude-opus-5', '--effort', 'low', '--permission-mode', 'auto'])
        self.assertIn('permission mode to "Auto mode"', argv[-1])
        self.assertIn('That is not approval for a live run', argv[-1])
        self.assertEqual(self.policy_now()['permissions']['defaultMode'], 'auto')
        self.assertIn('runs in auto mode', ' '.join(out.split()), 'task.md is rendered for the new mode')
        # Nothing changed: no restart.
        before = self.server.manager.get(sel).agent
        self.assertEqual(self.request('POST', '/terminal/api/agent/reconfigure', {'selector': sel, 'permissions': 'auto'})[0], 200)
        self.assertIs(self.server.manager.get(sel).agent, before)
        # Stricter after auto: Reset first, and nothing is restarted.
        status, payload = self.request('POST', '/terminal/api/agent/reconfigure', {'selector': sel, 'permissions': 'ask'})
        self.assertEqual((status, payload['error']), (409, 'start_over_needed'))
        self.assertIs(self.server.manager.get(sel).agent, before)
        for bad in ({'selector': sel}, {'selector': sel, 'model': 'Bad Model'}, {'selector': sel, 'effort': 'ultra'},
                    {'selector': sel, 'permissions': 'yolo'}, {'selector': sel, 'cli': 'codex'}, {'selector': sel, 'model': 'default'}):
            self.assertEqual(self.request('POST', '/terminal/api/agent/reconfigure', bad)[0], 400, bad)
        self.request('POST', '/terminal/api/agent/stop', {'selector': sel})
        status, payload = self.request('POST', '/terminal/api/agent/reconfigure', {'selector': sel, 'model': 'claude-opus-5-5'})
        self.assertEqual((status, payload['error']), (409, 'no_agent'))
        self.request('POST', '/terminal/api/agent/forget', {'selector': sel, 'reset': True})

    def fake_transcript(self, sel):
        """What Claude Code writes in the sandbox (~/.claude/projects/-report/<id>.jsonl, here straight on the host)."""
        folder = self.hub.store.projects(sel, create=True) / '-report'
        folder.mkdir(exist_ok=True)
        (folder / 'conv.jsonl').write_text('{"type":"user"}\n')

    def test_saved_conversation_resume_list_rename_forget(self):
        """Ryu: agents persist over a restart. The conversation and settings are kept per report; Resume continues
        it; the Agents page lists running and saved agents, renames and cleans them up."""
        sel = fx.selector()
        self.request('POST', '/terminal/api/agent/forget', {'selector': sel, 'reset': True})
        self.assertEqual(self.start(model='claude-opus-5', effort='max')[0], 200)
        meta = self.hub.store.meta(sel)
        self.assertEqual((meta['cli'], meta['model'], meta['effort'], meta['permissions'], meta['task']['kind'], meta['selector']),
                         ('claude', 'claude-opus-5', 'max', 'ask', 'ask', sel))
        self.assertEqual(stat_mode(self.hub.store.folder(sel)), 0o700)
        self.assertEqual(stat_mode(self.hub.store.folder(sel) / 'meta.json'), 0o600)
        self.assertEqual(self.request('POST', '/terminal/api/agent/rename', {'selector': sel, 'name': 'SQLi PoC helper'})[1], {'name': 'SQLi PoC helper'})
        status, listing = self.request('GET', '/terminal/api/agents/sandbox')
        item = [i for i in listing['agents'] if i['selector'] == sel][0]
        self.assertEqual((item['name'], item['model'], item['sandbox']), ('SQLi PoC helper', 'claude-opus-5', 'running'))
        self.assertIn(item['state'], ('working', 'waiting', 'starting'))
        self.assertEqual(self.request('GET', '/terminal/api/agent/session?' + urlencode(sel))[1]['name'], 'SQLi PoC helper')
        # The service goes away (restart): the agent ends, its saved conversation stays.
        self.request('POST', '/terminal/api/agent/stop', {'selector': sel})
        self.fake_transcript(sel)
        again = ra.ReportAgentHub(enabled=True, root=self.root, state_dir=self.base / 'state', clis={'claude': str(FAKE_CLI)},
                                  token_file=self.token, template='x')
        try:
            self.assertEqual([m['selector'] for m in again.store.entries()], [sel], 'a new service still has it')
        finally:
            again.close()
        status, info = self.request('GET', '/terminal/api/agent/session?' + urlencode(sel))
        self.assertEqual((info['state'], info['stored']['model'], info['stored']['effort'], info['name']),
                         ('none', 'claude-opus-5', 'max', 'SQLi PoC helper'))
        item = [i for i in self.request('GET', '/terminal/api/agents/sandbox')[1]['agents'] if i['selector'] == sel][0]
        self.assertEqual((item['state'], item['saved']), ('stopped', True))
        # Resume: --continue with the saved settings and no new message; a mode change says so.
        status, info = self.request('POST', '/terminal/api/agent/resume', {'selector': sel})
        self.assertEqual((status, info['model'], info['effort']), (200, 'claude-opus-5', 'max'))
        argv, _ = self.argv_of_run()
        self.assertEqual(argv[:5], ['--continue', '--model', 'claude-opus-5', '--effort', 'max'])
        self.assertNotIn('--', argv)
        self.assertEqual(self.request('POST', '/terminal/api/agent/resume', {'selector': sel})[1]['error'], 'agent_running')
        self.request('POST', '/terminal/api/agent/stop', {'selector': sel})
        status, info = self.request('POST', '/terminal/api/agent/resume', {'selector': sel, 'permissions': 'auto', 'effort': 'low'})
        self.assertEqual((status, info['permissions'], info['effort']), (200, 'auto', 'low'))
        argv, _ = self.argv_of_run()
        self.assertIn('permission mode "Auto mode"', argv[-1])
        self.request('POST', '/terminal/api/agent/stop', {'selector': sel})
        self.assertEqual(self.request('POST', '/terminal/api/agent/resume', {'selector': sel, 'permissions': 'ask'})[1]['error'],
                         'start_over_needed', 'the conversation remembers the looser mode')
        for bad in ({'selector': sel, 'model': 'Bad Model'}, {'selector': sel, 'x': 1}, {}):
            self.assertEqual(self.request('POST', '/terminal/api/agent/resume', bad)[0], 400, bad)
        for bad in ({'selector': sel, 'name': 'x' * 81}, {'selector': sel, 'name': 'evil\u202ename'}, {'selector': sel}):
            self.assertEqual(self.request('POST', '/terminal/api/agent/rename', bad)[0], 400, bad)
        # Clean up: the conversation and its metadata go; resume then has nothing.
        self.assertEqual(self.request('POST', '/terminal/api/agent/forget', {'selector': sel})[0], 200)
        self.assertIsNone(self.hub.store.meta(sel))
        self.assertTrue(self.hub.store.projects(sel).is_dir() and not any(self.hub.store.projects(sel).iterdir()),
                        'the folder stays (a sandbox may have it mounted), empty')
        self.assertEqual(self.request('POST', '/terminal/api/agent/resume', {'selector': sel})[1]['error'], 'no_conversation')
        self.assertEqual(self.request('POST', '/terminal/api/agent/rename', {'selector': sel, 'name': 'x'})[1]['error'], 'no_agent')
        self.request('POST', '/terminal/api/agent/forget', {'selector': sel, 'reset': True})

    def test_cleanup_all_stops_agents_and_clears_conversations(self):
        sel, other = fx.selector(), fx.selector(fx.SECOND)
        for s in (sel, other):
            self.request('POST', '/terminal/api/agent/forget', {'selector': s, 'reset': True})
        self.assertEqual(self.start()[0], 200)
        self.assertEqual(self.request('POST', '/terminal/api/agent/start', {'selector': other, 'task': {'kind': 'ask', 'text': 'x'}})[0], 200)
        self.request('POST', '/terminal/api/agent/stop', {'selector': other})
        self.fake_transcript(other)
        self.assertEqual(self.request('POST', '/terminal/api/agents/cleanup', {'x': 1})[0], 400)
        status, result = self.request('POST', '/terminal/api/agents/cleanup', {})
        self.assertEqual((status, result['stopped'], result['cleared']), (200, 1, 2))
        self.assertEqual(self.request('GET', '/terminal/api/agents/sandbox')[1]['agents'], [])
        self.assertEqual(self.request('GET', '/terminal/api/agent/session?' + urlencode(sel))[1]['state'], 'none')
        self.assertIsNotNone(self.server.manager.get(sel), 'sandboxes (and their shells) stay')

    def test_conversation_is_mounted_and_linked_in_a_docker_sandbox(self):
        hub = self.hub
        session = type('S', (), {'id': 'abc123def456', 'sel': fx.selector(), 'agent': None, 'relay': None})()
        args = hub.run_args_extra(session)
        projects = hub.store.projects(fx.selector())
        self.assertIn(f'type=bind,source={projects.absolute()},target=/opt/report-agent/conversation', args)
        self.assertTrue(session.agent_mounts['conversation'])
        files, links = cli.ClaudeAdapter().home_files(['s'], conversation=True)
        self.assertEqual(links['.claude/projects'], '/opt/report-agent/conversation')
        self.assertNotIn('.claude/projects', cli.ClaudeAdapter().home_files(['s'])[1])
        hub.session_destroyed(session)

    def test_update_claude_runs_the_updater_once_and_reports_versions(self):
        status, result = self.request('POST', '/terminal/api/agent/update', {'cli': 'claude'})
        self.assertEqual(status, 200, result)
        self.assertEqual((result['ok'], result['exit_code'], result['changed']), (True, 0, False))
        self.assertIn('Successfully updated', result['output'])
        self.assertNotIn('\x1b', result['output'], 'terminal escapes are stripped')
        self.assertIn('clis', result['config'])
        # A native install: the version is the binary's file name; an update moves the symlink.
        versions = self.base / 'versions'
        versions.mkdir(exist_ok=True)
        for version in ('2.1.1', '2.1.2'):
            target = versions / version
            target.write_text(f'#!/bin/sh\nif [ "$1" = update ]; then ln -sfn {versions}/2.1.2 {self.base}/claude-link; '
                              f'echo "Successfully updated from 2.1.1 to version 2.1.2"; fi\n')
            target.chmod(0o755)
        link = self.base / 'claude-link'
        if link.is_symlink():
            link.unlink()
        link.symlink_to(versions / '2.1.1')
        self.hub.clis['claude'] = str(link)
        claude = {c['id']: c for c in self.request('GET', '/terminal/api/agent/config')[1]['clis']}['claude']
        self.assertEqual((claude['version'], claude['updatable']), ('2.1.1', True))
        status, result = self.request('POST', '/terminal/api/agent/update', {'cli': 'claude'})
        self.assertEqual((status, result['before'], result['after'], result['changed']), (200, '2.1.1', '2.1.2', True))
        self.assertEqual({c['id']: c for c in result['config']['clis']}['claude']['version'], '2.1.2')
        # A failing updater is reported, not hidden.
        fail = versions / 'fail'
        fail.write_text('#!/bin/sh\necho "Update failed: no network" >&2\nexit 3\n')
        fail.chmod(0o755)
        self.hub.clis['claude'] = str(fail)
        status, result = self.request('POST', '/terminal/api/agent/update', {'cli': 'claude'})
        self.assertEqual((status, result['ok'], result['exit_code']), (200, False, 3))
        self.assertIn('no network', result['output'])
        # One at a time; only known CLIs that can update; exact body; CSRF like every POST.
        self.hub.update_lock.acquire()
        try:
            self.assertEqual(self.request('POST', '/terminal/api/agent/update', {'cli': 'claude'})[1]['error'], 'update_running')
        finally:
            self.hub.update_lock.release()
        for body in ({'cli': 'codex'}, {'cli': 'nope'}, {'cli': 'claude', 'x': 1}, {}):
            self.assertEqual(self.request('POST', '/terminal/api/agent/update', body)[0], 400, body)
        self.assertEqual(self.request('POST', '/terminal/api/agent/update', {'cli': 'claude'}, csrf=False)[0], 403)
        self.hub.clis['claude'] = str(self.base / 'missing-claude')
        self.assertEqual(self.request('POST', '/terminal/api/agent/update', {'cli': 'claude'})[1]['error'], 'cli_unavailable')

    def test_an_old_saved_default_model_falls_back_to_a_named_one(self):
        path = self.base / 'state' / 'agent-settings.json'
        self.hub.settings.update(report_agent_model='default')
        try:
            self.assertEqual(json.loads(path.read_text())['report_agent_model'], 'default')
            self.assertEqual(self.request('GET', '/terminal/api/agent/config')[1]['selected']['model'], 'claude-opus-5-5')
        finally:
            self.hub.settings.update(report_agent_model='claude-opus-5-5')


if __name__ == '__main__':
    unittest.main()
