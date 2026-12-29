"""CLI registry for the report agent: which coding CLIs exist and how each runs in a sandbox.

Each entry has a label, the host binary (``--report-agent-cli ID=PATH``,
resolved through symlinks on the host when a session starts), the model
choices, and a sandbox adapter. Claude Code talks to the model relay
(``terminal_relay``), so its login never enters the container. Codex, OMP and
OpenCode use their normal login files copied into the sandbox HOME at start
(see ``terminal_agent_login.py``); their adapters do not use the relay.

Add a provider by adding a ``CliSpec`` with an adapter (argv, env, HOME files)
and a login command in ``terminal_agent_login.py``.
"""
import json
import os
import re
import stat

import terminal_relay

BIN_DIR = '/opt/report-agent'          # host binaries are mounted read-only here, one file per CLI id
SKILLS_DIR = '/opt/report-agent/skills'  # skill directories, read-only; HOME links to them
# The report's saved conversation (host <state>/report-agent/conversations/<key>/projects, read-write);
# ~/.claude/projects links to it, so Claude Code's transcripts survive sandbox resets and service restarts.
CONVERSATION_DIR = '/opt/report-agent/conversation'
SANDBOX_HOME = '/home/sandbox'
AGENT_DIR = SANDBOX_HOME + '/.report-agent'
TASK_FILE = AGENT_DIR + '/task.md'
PID_FILE = AGENT_DIR + '/agent.pid'
RELAY_PORT = 3129
INITIAL_PROMPT = f'Read {TASK_FILE} and follow it.'
# Never a real credential. The relay drops it and sets the real login on the host.
DUMMY_OAUTH_TOKEN = 'sk-ant-oat01-report-agent-relay-placeholder-not-a-credential'

MODEL_RE = re.compile(r'[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?')
CLI_ID_RE = re.compile(r'[a-z][a-z0-9-]{0,30}')
# Real skill names use letters, digits, '.', '_' and '-' (bounded; never '.' or '..' since the first is alnum).
SKILL_NAME_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}')

MANAGED_DIR = '/etc/claude-code'       # Claude Code's managed (enterprise) settings directory on Linux
# Every one of these asks Ryu in the Agent tab, whatever lower settings, skills or the agent itself say.
CLAUDE_ALWAYS_ASK = ['Bash', 'WebFetch', 'WebSearch', 'mcp__*']
# The only pre-approved rule: reading the task file. No Bash rule at all (an allow for a file the
# agent can write, such as poc.py --help, ran its code without asking: review r1).
CLAUDE_MANAGED_ALLOW = [f'Read(/{AGENT_DIR}/**)']
# The agent's own Claude Code config in the writable HOME: writes there would ask (outside the
# working dirs), but an approved one could still set non-permission settings (apiKeyHelper, env).
# Edit rules cover every file-editing tool (review r2 N3).
CLAUDE_MANAGED_DENY = [f'Edit(/{SANDBOX_HOME}/.claude/**)', f'Edit(/{SANDBOX_HOME}/.claude.json)',
                       # Ryu's test-account credential for a live run (the prompt's one-liner writes it). Read
                       # rules also govern Grep and Glob; the PoC reads it through Bash, which asks (review rv2 V4).
                       'Read(//tmp/bb-auth)']
CREDENTIAL_FILE = '/tmp/bb-auth'
# What auto mode's checker is told about where the agent runs. Facts only, no allow rule: without them it
# took an ordinary "pip install" for a change to Ryu's own machine and refused it.
CLAUDE_AUTO_ENVIRONMENT = [
    '$defaults',
    'Host containment: Claude Code runs in a disposable Docker container made for one bug bounty report, not on '
    'a person\'s machine. The container has no network of its own; everything goes through a filtering proxy that '
    'blocks the host, the LAN and the tailnet. It has no root access and is thrown away after a few hours. The only '
    'credential Ryu puts in it is a test-account value in /tmp/bb-auth.',
    'Packages: there is no internal package registry. pip install, npm install and npx fetch from the public PyPI '
    'and npm registries into /work or the home folder of this container only, which is their normal use here.',
]
# Flags that keep project settings, project skills and MCP servers out (verified with 2.1.331:
# /report/.claude/settings.json, /report/.claude/skills and /report/.mcp.json are ignored).
CLAUDE_FIXED_ARGS = ['--setting-sources', 'user', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']

# Named models (Ryu: "name what it is" instead of "Default model"). Full ids pin a version; the
# alias follows Claude Code's newest Opus. Custom ids stay possible for anything not listed.
CLAUDE_MODELS = (
    ('claude-opus-5-5', 'Opus 5.5'),
    ('claude-opus-5', 'Opus 5'),
    ('opus', 'Opus (newest)'),
    ('claude-fable-5-2', 'Fable 5.2'),
    ('claude-sonnet-5-5', 'Sonnet 5.5'),
    ('claude-sonnet-5', 'Sonnet 5'),
    ('claude-haiku-5-5', 'Haiku 5.5'),
)

# Permission modes. "ask" is the reviewed policy: every shell command, web request and MCP call
# asks Ryu in the Agent tab. "auto" is Claude Code's auto mode (its classifier approves routine
# actions and asks about risky ones). "bypass" is --dangerously-skip-permissions: nothing asks.
# In every mode the deny rules stay (the agent's own config, the credential file through file
# tools), lower settings cannot add rules, hooks and MCP servers stay off, and the sandbox, its
# egress filter and the model relay are unchanged.
PERMISSION_MODES = (
    ('ask', 'Ask before commands'),
    ('auto', 'Auto mode'),
    ('bypass', 'Skip all permission checks (dangerous)'),
)
PERMISSION_IDS = tuple(mode for mode, _ in PERMISSION_MODES)
DEFAULT_PERMISSIONS = 'ask'

# Reasoning effort (Claude Code --effort). Named, like the models, so every run says how hard it thinks.
EFFORT_LEVELS = (
    ('low', 'Low'),
    ('medium', 'Medium'),
    ('high', 'High'),
    ('xhigh', 'Extra high'),
    ('max', 'Max'),
)
EFFORT_IDS = tuple(level for level, _ in EFFORT_LEVELS)
DEFAULT_EFFORT = 'high'


class CliError(ValueError):
    pass


class ClaudeAdapter:
    """Claude Code in a report sandbox, talking to the model relay."""
    rule = terminal_relay.CLAUDE_RULE

    def argv(self, binary, model, permissions=DEFAULT_PERMISSIONS, effort=None, *, resume=False, prompt=INITIAL_PROMPT):
        """``resume``: continue the most recent conversation in /report (``--continue``), used to apply
        new settings to a running agent; ``prompt`` None then sends no new message."""
        args = [binary]
        if resume:
            args += ['--continue']
        if model != 'default':
            args += ['--model', model]
        if effort is not None:
            args += ['--effort', effort]
        if permissions == 'auto':
            args += ['--permission-mode', 'auto']
        elif permissions == 'bypass':
            args += ['--dangerously-skip-permissions']
        # --mcp-config takes several values, so the prompt goes after "--".
        return args + CLAUDE_FIXED_ARGS + (['--', prompt] if prompt else [])

    def managed_settings(self, permissions=DEFAULT_PERMISSIONS):
        """``/etc/claude-code/managed-settings.json``: generated by the host, mounted read-only.

        Verified with Claude Code 2.1.331 in the sandbox (a host-owned file on a
        read-only bind counts): the managed ``ask`` rule ("Rule Bash from
        enterprise managed settings says to ask") wins over ``allow: ["Bash"]``
        in user settings, in a settings file the agent rewrote itself, in project
        settings, and over a loaded skill's ``allowed-tools: [Bash]``.
        ``allowManagedPermissionRulesOnly`` makes Claude Code ignore every lower
        permission rule and the ``allowed-tools`` frontmatter of user and project
        skills; hooks and MCP servers are limited to managed ones (none).

        ``permissions`` (one of PERMISSION_IDS) picks the mode. "ask" is the policy above. "auto"
        and "bypass" drop the ask rules (they would still prompt for every command), allow only
        their own mode, and skip that mode's first-run confirmation (nobody could answer it in a
        sandbox started from the Board). Deny rules and every other key are the same in all modes.
        """
        if permissions not in PERMISSION_IDS:
            raise CliError(f'unknown permission mode {permissions!r}')
        rules = {
            'deny': list(CLAUDE_MANAGED_DENY),
            'allow': list(CLAUDE_MANAGED_ALLOW),
            'additionalDirectories': [AGENT_DIR],
        }
        extra = {}
        if permissions == 'ask':
            rules.update({'ask': list(CLAUDE_ALWAYS_ASK), 'defaultMode': 'acceptEdits',
                          'disableAutoMode': 'disable', 'disableBypassPermissionsMode': 'disable'})
        elif permissions == 'auto':
            rules.update({'defaultMode': 'auto', 'disableBypassPermissionsMode': 'disable'})
            extra['skipAutoPermissionPrompt'] = True
            extra['autoMode'] = {'environment': list(CLAUDE_AUTO_ENVIRONMENT)}
        else:
            rules.update({'defaultMode': 'bypassPermissions', 'disableAutoMode': 'disable'})
            extra['skipDangerousModePermissionPrompt'] = True
        return {
            'permissions': rules,
            **extra,
            'allowManagedPermissionRulesOnly': True,
            'allowManagedHooksOnly': True,
            'disableAllHooks': True,
            'allowManagedMcpServersOnly': True,
            'allowedMcpServers': [],
            'enableAllProjectMcpServers': False,
            'disableSkillShellExecution': True,
            'env': self.quiet_env(),
        }

    def quiet_env(self):
        return {key: value for key, value in self.env().items() if key.startswith(('DISABLE_', 'CLAUDE_CODE_DISABLE'))}

    def env(self):
        return {
            'ANTHROPIC_BASE_URL': f'http://127.0.0.1:{RELAY_PORT}',
            'CLAUDE_CODE_OAUTH_TOKEN': DUMMY_OAUTH_TOKEN,
            'DISABLE_AUTOUPDATER': '1',
            'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1',
            'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL': '1',
            'DISABLE_TELEMETRY': '1',
            'DISABLE_ERROR_REPORTING': '1',
        }

    def home_files(self, skills, version=None, conversation=False):
        """Files for the tmpfs HOME: {relative path: bytes} and {relative path: symlink target}.

        Keys discovered with Claude Code 2.1.331 against a fake upstream (see
        docs/integrations/report-agent.md, Evidence): onboarding done, /report
        trusted, the auto-mode offer seen, no marketplace auto-install (it
        would fetch from downloads.claude.ai). The permission policy is not
        here: it lives in ``managed_settings`` (read-only), because HOME is
        writable from the sandbox.
        """
        state = {
            'hasCompletedOnboarding': True,
            'hasSeenAutoDefaultNudge': True,
            'theme': 'dark',
            'autoUpdates': False,
            'officialMarketplaceAutoInstallAttempted': True,
            'officialMarketplaceAutoInstalled': False,
            'officialMarketplaceAutoInstallFailReason': 'policy_blocked',
            'projects': {'/report': {'hasTrustDialogAccepted': True, 'hasCompletedProjectOnboarding': True,
                                     'allowedTools': []}},
        }
        if version:
            state['lastOnboardingVersion'] = version
        settings = {'env': self.quiet_env()}  # convenience only; the managed file holds the policy
        files = {
            '.claude.json': json.dumps(state, indent=2).encode() + b'\n',
            '.claude/settings.json': json.dumps(settings, indent=2).encode() + b'\n',
        }
        # Docker would create a bind target's parents root-owned inside the tmpfs
        # HOME, and Claude Code must write ~/.claude, so the one skills tree is mounted
        # at SKILLS_DIR and ~/.claude/skills is a single link to it (Claude Code follows it).
        links = {'.claude/skills': SKILLS_DIR} if skills else {}
        if conversation:   # True: the sandbox mount; a path: where the test-only local backend keeps it
            links['.claude/projects'] = conversation if isinstance(conversation, str) else CONVERSATION_DIR
        return files, links


# The non-Claude adapters use the provider logins copied into the sandbox HOME;
# they do not talk through the Claude model relay.
DENY_RULE = terminal_relay.RelayRule(methods=set(), paths=set())


class OmpAdapter:
    """OMP (oh-my-pi) in a report sandbox, using its normal login files."""

    rule = DENY_RULE

    def argv(self, binary, model, permissions=DEFAULT_PERMISSIONS, effort=None, *, resume=False, prompt=INITIAL_PROMPT):
        args = [binary]
        if resume:
            args.append('--continue')
        if model and model != 'default':
            args += ['--model', model]
        if effort:
            args += ['--thinking', effort]
        args += ['--approval-mode', {'ask': 'always-ask', 'auto': 'write', 'bypass': 'yolo'}.get(permissions, 'always-ask')]
        if prompt:
            args.append(prompt)
        return args

    def env(self):
        return {}

    def home_files(self, skills, version=None, conversation=False):
        return {}, {}


class CodexAdapter:
    """Codex in a report sandbox, using its normal login files."""

    rule = DENY_RULE

    def argv(self, binary, model, permissions=DEFAULT_PERMISSIONS, effort=None, *, resume=False, prompt=INITIAL_PROMPT):
        args = [binary]
        if model and model != 'default':
            args += ['--model', model]
        if permissions == 'bypass':
            args += ['--dangerously-bypass-approvals-and-sandbox']
        else:
            # The container is already the sandbox; keep Codex's approval prompts.
            args += ['--sandbox', 'danger-full-access', '--ask-for-approval', 'on-request']
        if resume:
            args += ['resume', '--last']
        if prompt:
            args.append(prompt)
        return args

    def env(self):
        return {}

    def home_files(self, skills, version=None, conversation=False):
        return {}, {}


class OpenCodeAdapter:
    """OpenCode in a report sandbox, using its normal login files."""

    rule = DENY_RULE

    def argv(self, binary, model, permissions=DEFAULT_PERMISSIONS, effort=None, *, resume=False, prompt=INITIAL_PROMPT):
        args = [binary]
        if resume:
            args.append('--continue')
        if permissions == 'bypass':
            args.append('--auto')
        if prompt:
            args += ['--prompt', prompt]
        return args

    def env(self):
        return {}

    def home_files(self, skills, version=None, conversation=False):
        return {}, {}


class CliSpec:
    """``models``: ids, or (id, label) pairs shown in Settings and the popover. ``update_args``: the
    fixed arguments that update the CLI on Hoster (None: no update from the Board)."""

    def __init__(self, cli_id, label, models, *, default_model='default', custom_models=False, adapter=None,
                 reason=None, permission_modes=(DEFAULT_PERMISSIONS,), efforts=(), default_effort=None,
                 update_args=None):
        self.id, self.label = cli_id, label
        pairs = [m if isinstance(m, tuple) else (m, 'CLI default' if m == 'default' else m) for m in models]
        self.models = tuple(model for model, _ in pairs)
        self.model_labels = dict(pairs)
        self.default_model = default_model
        self.custom_models = custom_models
        self.adapter = adapter
        self.reason = reason if adapter is None else None
        self.permission_modes = tuple(permission_modes)
        self.efforts = tuple(efforts)            # empty: the CLI has no effort flag
        self.default_effort = default_effort
        self.update_args = tuple(update_args) if update_args else None

    def valid_permissions(self, value):
        return isinstance(value, str) and value in self.permission_modes

    def valid_effort(self, value):
        return (value is None and not self.efforts) or (isinstance(value, str) and value in self.efforts)

    @property
    def sandbox_ready(self):
        return self.adapter is not None

    def valid_model(self, model):
        if not isinstance(model, str):
            return False
        if model == 'default' and model not in self.models:
            return False  # named models only (an old saved "default" falls back to default_model)
        return model in self.models or (self.custom_models and MODEL_RE.fullmatch(model) is not None)


REGISTRY = {spec.id: spec for spec in (
    CliSpec('claude', 'Claude Code', CLAUDE_MODELS, default_model='claude-opus-5-5', custom_models=True,
            adapter=ClaudeAdapter(), permission_modes=PERMISSION_IDS, efforts=EFFORT_IDS, default_effort=DEFAULT_EFFORT,
            update_args=('update',)),
    CliSpec('codex', 'Codex', ('default',), custom_models=True, adapter=CodexAdapter(),
            permission_modes=('ask', 'bypass')),
    CliSpec('omp', 'OMP', ('default',), custom_models=True, adapter=OmpAdapter(),
            permission_modes=PERMISSION_IDS, efforts=EFFORT_IDS, default_effort=DEFAULT_EFFORT),
    CliSpec('opencode', 'OpenCode', ('default',), adapter=OpenCodeAdapter(), permission_modes=('ask', 'bypass')),
)}
DEFAULT_CLI = 'claude'


def parse_pair(value, what, name_re):
    """'NAME=PATH' from a repeatable flag."""
    name, sep, path = value.partition('=')
    if not sep or not name_re.fullmatch(name) or not path or not os.path.isabs(path):
        raise CliError(f'{what} must look like NAME=/absolute/path: {value}')
    return name, path


def parse_cli_flags(values):
    """``--report-agent-cli ID=PATH`` values -> {id: path}; ids must be in REGISTRY."""
    out = {}
    for value in values:
        cli_id, path = parse_pair(value, '--report-agent-cli', CLI_ID_RE)
        if cli_id not in REGISTRY:
            raise CliError(f'unknown CLI id {cli_id!r} (known: {", ".join(sorted(REGISTRY))})')
        if cli_id in out:
            raise CliError(f'--report-agent-cli {cli_id} given twice')
        out[cli_id] = path
    return out


def parse_skill_flags(values):
    """``--report-agent-skill NAME=PATH`` -> {name: path}. Symlinked skill directories are refused."""
    out = {}
    for value in values:
        name, path = parse_pair(value, '--report-agent-skill', SKILL_NAME_RE)
        if name in out:
            raise CliError(f'--report-agent-skill {name} given twice')
        check_skill_dir(path)
        if re.search(r'[,"\x00-\x1f]', path):
            raise CliError(f'skill path cannot contain a comma, quote or control character: {name}')
        out[name] = path
    return out


def check_skill_dir(path):
    try:
        info = os.lstat(path)
    except OSError as error:
        raise CliError(f'skill directory {path}: {error.strerror}') from None
    if stat.S_ISLNK(info.st_mode):
        raise CliError(f'skill directory {path} is a symlink (refused)')
    if not stat.S_ISDIR(info.st_mode):
        raise CliError(f'skill directory {path} is not a directory')
    return info


def resolve_binary(path):
    """Resolve symlinks on the host; the result must be an executable regular file
    whose path Docker's --mount syntax can carry. Returns the real path or raises CliError."""
    if not path:
        raise CliError('not configured')
    real = os.path.realpath(path)
    try:
        info = os.stat(real)
    except OSError:
        raise CliError('binary not found') from None
    if not stat.S_ISREG(info.st_mode) or not os.access(real, os.X_OK):
        raise CliError('binary is not an executable file')
    if re.search(r'[,"\x00-\x1f]', real):
        raise CliError('binary path contains a comma, quote or control character')
    return real


VERSION_RE = re.compile(r'\d+\.\d+\.\d+')


def binary_version(real):
    """The version a native install names its binary file after (``~/.local/share/claude/versions/2.1.346``),
    or None. Never runs the binary."""
    name = os.path.basename(real or '')
    return name if VERSION_RE.fullmatch(name) else None


# -- skills: read-only copies without permission-widening frontmatter ---------------------

# A skill's frontmatter can widen what runs without asking (allowed-tools pre-approves tools while
# the skill is loaded; hooks and MCP servers run code). Copies keep only name and description.
SKILL_COPY_MAX = 64 * 1024 * 1024
SKILL_FILES_MAX = 2000
# The whole generated tree (every skill of --report-agent-skills-dir plus --report-agent-skill).
TREE_MAX_BYTES = 256 * 1024 * 1024
TREE_MAX_FILES = 20000


def check_skills_dir(path):
    """``--report-agent-skills-dir``: a real directory (not a symlink) owned by this user and not
    writable by others. Group-writable is accepted (Hoster's umask 002). Raises CliError."""
    try:
        info = os.lstat(path)
    except OSError as error:
        raise CliError(f'skills directory {path}: {error.strerror}') from None
    if stat.S_ISLNK(info.st_mode):
        raise CliError(f'skills directory {path} is a symlink (refused)')
    if not stat.S_ISDIR(info.st_mode):
        raise CliError(f'skills directory {path} is not a directory')
    if info.st_uid != os.getuid():
        raise CliError(f'skills directory {path} is owned by another user')
    if info.st_mode & 0o002:
        raise CliError(f'skills directory {path} is writable by other users')
    return info


def _inside(path, real_root):
    return path == real_root or path.startswith(real_root.rstrip('/') + '/')


def discover_skills(skills_dir, root, log, identities=None):
    """{name: real source directory} for every top-level entry of ``skills_dir`` that is a
    directory, or a symlink to one, with a top-level regular SKILL.md. A top-level symlink is
    resolved once; its target must be a directory owned by this user and outside ``root``.
    Everything else is skipped with one log line (names and reasons only, never contents)."""
    try:
        check_skills_dir(skills_dir)
        names = sorted(os.listdir(skills_dir))
    except (CliError, OSError) as error:
        log(f'skills dir not used: {error}')
        return {}
    real_root = os.path.realpath(str(root))
    out, skipped = {}, 0
    for name in names:
        full = os.path.join(skills_dir, name)

        def skip(reason):
            nonlocal skipped
            skipped += 1
            log(f'skills dir: skipped {name!r}: {reason}')
        if not SKILL_NAME_RE.fullmatch(name):
            skip('name not allowed')
            continue
        try:
            info = os.lstat(full)
            target = os.path.realpath(full) if stat.S_ISLNK(info.st_mode) else full
            target_info = os.lstat(target)
        except OSError:
            skip('broken link')
            continue
        if not stat.S_ISDIR(target_info.st_mode):
            skip('not a directory')
            continue
        if target_info.st_uid != os.getuid():
            skip('owned by another user')
            continue
        if _inside(os.path.realpath(target), real_root):
            skip('inside the Board data root')
            continue
        try:
            if not stat.S_ISREG(os.lstat(os.path.join(target, 'SKILL.md')).st_mode):
                raise OSError
        except OSError:
            skip('no top-level SKILL.md')
            continue
        out[name] = target
        if identities is not None:
            identities[name] = (target_info.st_dev, target_info.st_ino)   # copy_skill re-checks this
    log(f'skills dir: {len(out)} skills found, {skipped} skipped')
    return out


def strip_frontmatter(text):
    """SKILL.md text whose YAML frontmatter is rewritten to only ``name`` and ``description``
    (quoted), so no spelling of ``allowed-tools``, hooks or MCP servers (quoted or explicit
    keys, a BOM, block scalars) survives in the copy. The body is kept byte for byte.

    No frontmatter: returned as is (minus a leading BOM). A frontmatter block that does not
    close, or a name/description this reader cannot parse, raises CliError and the skill is
    skipped rather than mounted with keys it could not check (review r2 N1).
    """
    text = text.lstrip('\ufeff')
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].rstrip('\r\n') != '---':
        return text
    close = next((i for i in range(1, len(lines)) if lines[i].rstrip('\r\n') == '---'), None)
    if close is None:
        raise CliError('skill frontmatter has no closing ---')
    fields, index = {}, 1
    while index < close:
        line = lines[index].rstrip('\r\n')
        index += 1
        match = re.match(r'(name|description)[ \t]*:(.*)$', line)
        if not match:
            continue
        key, value = match.group(1), match.group(2).strip()
        if key in fields:
            raise CliError(f'skill frontmatter repeats {key}')
        if re.fullmatch(r'[|>][+-]?[0-9]?', value):
            block = []
            while index < close and (not lines[index].strip() or lines[index][:1] in ' \t'):
                block.append(lines[index].strip())
                index += 1
            value = ('\n' if value[0] == '|' else ' ').join(part for part in block).strip()
        elif value.startswith('"'):
            try:
                value = json.loads(value)
            except ValueError:
                raise CliError(f'skill frontmatter {key} is not a simple quoted string') from None
        elif value.startswith("'"):
            if len(value) < 2 or not value.endswith("'"):
                raise CliError(f'skill frontmatter {key} is not a simple quoted string')
            value = value[1:-1].replace("''", "'")
        if not isinstance(value, str):
            raise CliError(f'skill frontmatter {key} is not a string')
        fields[key] = value
    head = ['---\n'] + [f'{key}: {json.dumps(fields[key])}\n' for key in ('name', 'description') if key in fields]
    return ''.join(head) + '---\n' + ''.join(lines[close + 1:])


# Never copied into the tree, at any depth (review rv2 V1): version-control metadata (a worktree's
# .git is a file naming a host path) and every other dot-directory. On Ghost's 208 skills the only
# dot-directories were .git (409 files, 1 skill) and .pytest_cache (4 files, 1 skill); no skill needs one.
VCS_NAMES = frozenset({'.git', '.hg', '.svn', '.bzr', 'CVS'})


def skipped_entry(name, mode):
    """True for an entry the tree never holds: VCS metadata (file or folder) or a dot-directory."""
    return name in VCS_NAMES or (stat.S_ISDIR(mode) and name.startswith('.'))


def skill_signature(path):
    """What a copy depends on: every kept entry's relative path, type, mode, link count, size and
    mtime (symlinks not followed; VCS metadata and dot-directories left out, as in copy_skill)."""
    entries = []
    for folder, dirs, files in os.walk(path, followlinks=False):
        kept = []
        for name in sorted(dirs + files):
            full = os.path.join(folder, name)
            info = os.lstat(full)
            if skipped_entry(name, info.st_mode):
                continue
            if name in dirs:
                kept.append(name)
            entries.append((os.path.relpath(full, path), info.st_mode, info.st_nlink, info.st_size, info.st_mtime_ns))
        dirs[:] = [d for d in dirs if d in kept]
    info = os.lstat(path)
    return repr((info.st_ino, info.st_mtime_ns, entries))


def copy_skill(src, dest, expect=None, log=None):
    """Copy a skill folder into ``dest`` (new) and return (bytes, files) copied.

    Walked from a directory handle opened with O_NOFOLLOW|O_DIRECTORY whose device and inode must
    equal ``expect`` (what discovery checked), with every open below it relative to its parent's
    handle, so a folder swapped for a symlink after the checks is refused (review rv2 V6). Kept:
    regular files and folders. Skipped: symlinks, FIFOs, sockets and devices (lstat first, then a
    non-blocking open and an fstat check, so nothing can block: rv2 V2), VCS metadata and
    dot-directories (rv2 V1), and files with more than one link or not readable by others (rv2 V6;
    one log line each, the relative name only). SKILL.md files are stripped; dirs 0755, files 0644;
    size and count capped."""
    say = log or (lambda message: None)
    skill = os.path.basename(src)
    try:
        root_fd = os.open(src, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise CliError(f'skill {skill}: the folder could not be opened (a symlink or gone)') from None
    totals = [0, 0]
    try:
        info = os.fstat(root_fd)
        if expect is not None and (info.st_dev, info.st_ino) != tuple(expect):
            raise CliError(f'skill {skill}: the folder changed after it was checked')
        os.mkdir(dest, 0o755)
        _copy_dir(root_fd, dest, '', skill, totals, say)
    finally:
        os.close(root_fd)
    return totals[0], totals[1]


def _copy_dir(dir_fd, dest, rel, skill, totals, say):
    for name in sorted(os.listdir(dir_fd)):
        path = f'{rel}{name}'
        try:
            info = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        except OSError:
            continue
        if skipped_entry(name, info.st_mode):
            continue
        if stat.S_ISDIR(info.st_mode):
            try:
                sub = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)
            except OSError:
                continue
            try:
                again = os.fstat(sub)
                if (again.st_dev, again.st_ino) != (info.st_dev, info.st_ino):
                    continue
                os.mkdir(os.path.join(dest, name), 0o755)
                _copy_dir(sub, os.path.join(dest, name), path + '/', skill, totals, say)
            finally:
                os.close(sub)
            continue
        if not stat.S_ISREG(info.st_mode):
            continue  # symlink, FIFO, socket or device: never opened
        if info.st_nlink > 1:
            say(f'skill {skill!r}: skipped {path!r}: more than one hard link')
            continue
        if not info.st_mode & 0o004:
            say(f'skill {skill!r}: skipped {path!r}: not readable by others')
            continue
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd)
        except OSError:
            continue
        with os.fdopen(fd, 'rb') as stream:
            got = os.fstat(fd)
            if (not stat.S_ISREG(got.st_mode) or (got.st_dev, got.st_ino) != (info.st_dev, info.st_ino)
                    or got.st_nlink > 1 or not got.st_mode & 0o004):
                continue
            data = stream.read(SKILL_COPY_MAX + 1)
        totals[0] += len(data)
        totals[1] += 1
        if totals[0] > SKILL_COPY_MAX or totals[1] > SKILL_FILES_MAX:
            raise CliError(f'skill {skill} is too large to copy')
        if name == 'SKILL.md':
            try:
                data = strip_frontmatter(data.decode('utf-8')).encode('utf-8')
            except UnicodeError:
                raise CliError(f'skill {skill} has a SKILL.md that is not UTF-8') from None
        out = os.open(os.path.join(dest, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        with os.fdopen(out, 'wb') as stream:
            stream.write(data)
