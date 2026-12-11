# Agent controls: named models, reasoning, permission modes, Update Claude, the writer, drawer layout, sandbox tools

- Branch: `feat/board-agent-controls`; base `board-v1.1` at `5e1b840`; target `board-v1.1` (local integration lane; merge `--no-ff`, then retire this dossier in an immediate cleanup commit, as for earlier features).
- Companion BBH branch: `feat/ledger-agent-session` in `~/worktrees/bbh-ledger-agent-session` (base `origin/beta` `be0dfe6f`, commit `4a475805`), target BBH `beta`. It records the writing agent on ledger findings; the Board side here reads it. Neither needs the other to work: without the BBH change no finding has `agent_session` and the writer block does not show.
- Sibling Board branch (separate dossier): `feat/board-report-nav` (Back to report, sticky report bar, preview, live updates, refresh).

## Intent (Ryu, 2026-12-11)

1. "When we write the report and add the ledger, automatically say what agent was there, so we can auto-attach the correct agent", and a more interactive way to get to it.
2. "Model: default model doesn't make sense. Name what it is: Opus, Opus 5, Opus 5.5."
3. "A way to enable or set auto mode or dangerous permissions. I'd like both."
4. "We need a reasoning setting: agents all think the same; set a default reasoning."
5. "Update Claude from the agent." "Select the model and the reasoning right there, and also set auto mode: come to the agent and do everything with it."
6. "Going to Settings (or another report) and coming back resets the drawer to the Terminal; keep the layout I had."
7. "The sandbox agent has no Playwright, so it cannot do PoCs. Agents should be able to use any tool they need in the sandbox."

## What changed for the user

### Settings, Terminal card, Agent section

- **Default agent** row: CLI, **Model** (named: Opus 5.5, Opus 5, Opus (newest), Fable 5.2, Sonnet 5.5, Sonnet 5, Haiku 5.5, Custom...), **Reasoning** (Low, Medium, High, Extra high, Max; default High), **Permissions** (Ask before commands, Auto mode, Skip all permission checks (dangerous)). One Save for all four, "Saved for every device". Picking a non-ask mode shows what it does under the row (the dangerous one in the warning tone).
- **Claude Code on Hoster** row: "Claude Code 2.1.346 on Hoster" and **Update Claude**. It runs `claude update` on Hoster and says "Updated X to Y. New agents use it; a running sandbox picks it up after Reset.", "Already up to date (X).", or the failure with the updater's last lines.
- "Default model" is gone. A saved `default` from before reads as Opus 5.5.

### Agent popover

- The start form has the same four selects (defaults from Settings, per run). When the choice differs from Settings, **Make default** saves it ("Saved as the default for every device."). A non-ask mode shows its note under the selects.
- **Agent that wrote this report** (when BBH recorded it): a highlighted block above the running agents with the agent's row, a "Same session" (green: the session that added the finding) or "Same pane" (amber: same pane and CLI, but the session id differs or was not recorded) badge, "Recorded <when>" (tooltip: recorded by BBH when the agent added the finding) and **Open its session** (opens a connect tab, as a row click does). It is listed even when the agent works outside the program, and not listed twice. When it is not running: "It is not running in Herdr now (Claude, pane w2A:p1W)." or "It ran in another Herdr session (...)".
- The Agent button shows a small green dot (and says so in its tooltip) while the writer is running. The list is fetched once quietly per report for this.
- The live section and the Agent tab meta say what the run uses: "Claude Code · Opus 5.5 · Extra high reasoning · Auto mode · started 1 min ago", with a mode-specific line ("Auto mode: it approves routine commands itself and asks only about risky ones. It still asks you before a live run.").
- Footer: "Claude Code 2.1.346 on Hoster · Update Claude" (same action as Settings).

### Drawer layout per report

- The drawer remembers each report's active tab (Terminal, Agent or a connect tab) in `sessionStorage` (like the current dock; 50 reports). Connect tabs are remembered per report too (at most 4). Coming back from Settings, another report or a reload re-registers them and selects the remembered tab as soon as it exists (the Agent tab after the first session poll). Until then, at most 4 s, the shell does not attach behind it; if the Agent session is gone, the drawer falls back to Terminal right after that poll.

### Sandbox tools

- `sandbox/Dockerfile`: Playwright 1.66.0 for Python and Node sharing one Chromium in `/opt/ms-playwright`, `libatomic1` (Playwright's bundled Node), and python3 pip, venv, httpx, bs4, lxml, websocket-client, PyJWT, cryptography, PyYAML, sqlite3. `PIP_BREAK_SYSTEM_PACKAGES=1` so `pip install --user` works (HOME is a 128 MiB tmpfs). The prompt tells the agent to launch Chromium with the sandbox proxy (`HTTPS_PROXY`), the only way out.
- With "Skip all permission checks" the agent can use all of it without asking, inside the unchanged sandbox (no network but the filtering proxy, read-only root, cap-drop ALL, host UID).

## Contract (backend)

Full shapes in [`report-agent.md`](report-agent.md) (Routes, Agent item, Permission policy):

- `GET/POST /api/agent/config`: `permissions` and `effort` added (POST optional), `model_labels`, `permissions`, `efforts`, `default_effort`, `version`, `updatable` per CLI, `permission_modes` and `effort_levels` lists. Defaults: `claude-opus-5-5`, `ask`, `high`.
- `POST /api/agent/start`: optional `permissions` and `effort`; the session info carries both.
- `POST /api/agent/update {cli: "claude"}`: new.
- `GET /api/agents/active?<selector>`: `author` and per-item `author_match`; `match: "author"`.
- Argv: `--model M --effort E` and `--permission-mode auto` or `--dangerously-skip-permissions`, before the fixed args.
- Policy: per sandbox folder `managed/<session id>/managed-settings.json`, rewritten before each CLI start. `ask` is the reviewed policy byte for byte (`tests/test_agent_controls.py` pins it). `auto`: no ask rules, `defaultMode: auto`, bypass still disabled, `skipAutoPermissionPrompt`. `bypass`: no ask rules, `defaultMode: bypassPermissions`, auto disabled, `skipDangerousModePermissionPrompt`. Deny rules (the agent's own Claude config, `/tmp/bb-auth` through file tools), managed-only rules, no hooks, no MCP: unchanged in every mode.
- Prompt: `{{PERMISSIONS}}` and `{{LIVE_APPROVAL}}`. `ask` renders exactly the old text. In `auto`/`bypass` the agent is told a prompt is not approval for a live run and must ask Ryu in the chat before the first request to the target.

## Activation

- Board and terminal service restart (static files are served from the checkout, but the terminal service holds the Python code).
- Sandbox image: `docker build -t bbterm-sandbox:latest --build-arg UID=$(id -u) --build-arg GID=$(id -g) sandbox/` (about 2 GB; new sandboxes use it, running ones keep the old image until Reset or removal).
- BBH: merge `feat/ledger-agent-session` into BBH `beta` (runtime checkout). Only findings added after that carry `agent_session`.

## Tests and evidence

Runs on Hoster, 2026-12-11, serially, `TMPDIR=/tmp/bbra` (a long TMPDIR breaks the AF_UNIX relay tests), load 4 to 11 (other agents and the image build).

| Run | Result |
| --- | --- |
| `python3 -W error::ResourceWarning -m unittest tests.test_agent_controls tests.test_terminal_report_agent tests.test_terminal_connect tests.test_review_r1_permission_settings tests.test_review_r2_minors tests.test_review_rv2 tests.test_terminal_agent_login tests.test_terminal_skills_tree tests.test_terminal_relay tests.test_review_r2_relay_lifetime` | 107 OK (1 skipped) |
| `tests.test_terminal_service` | 2 HardeningTests fail (`test_slow_request_heads...`, `test_stalled_viewer_is_dropped`): the same on unmodified `board-v1.1` (`BUGFIXES.md`, load-dependent) |
| `BBTERM_TEST_IMAGE=bbterm-sandbox:agent-tools-test BBTERM_DOCKER_TESTS=1 BBTERM_CLAUDE_BIN=~/.local/bin/claude python3 -m unittest tests.test_terminal_agent_docker` (real Claude Code 2.1.346, fake upstream, the new image) | 9 OK; test_07 policy evidence unchanged; test_08 "bypass: Bash ran without a prompt, Read of /tmp/bb-auth denied, no accept dialog", "auto: started without a dialog, reached the model", "ask again in the same sandbox: Bash asks"; no `bbterm-test-*` container left |
| `static/tests/report-agent.synthetic.test.cjs` | 8 pass (2 new: agent controls; writer and layout) |
| `report-agent-review.synthetic`, `report-agent-scan-coverage`, `sandbox-terminal-filter` | 3, 1, 5 pass |
| `sandbox-terminal.synthetic` | 17 pass, 1 fail in the serial run ("password sign-in when the tailnet identity is not allowlisted": `openReport` timed out at load 11); alone, twice: pass |
| Image: `docker build -t bbterm-sandbox:agent-tools-test ... sandbox/` | built, 2.62 GB (was 757 MB) |
| Playwright under the sandbox's own flags (`--network none --read-only --cap-drop ALL --security-opt no-new-privileges`, host UID, pids 256, 1 GiB, tmpfs /tmp and HOME, `HTTPS_PROXY` set; `docker run --rm ... bbterm-sandbox:agent-tools-test` with a Python and a Node script that launch Chromium and render a `data:` page) | Python Chromium 160.0.8195.19 launched with the proxy option and rendered a page; Node Playwright too; httpx, bs4, lxml, websocket, jwt, cryptography, yaml, requests import; pip runs |
| BBH `feat/ledger-agent-session`: `pytest agents/test_agent_session.py agents/test_me_ledger.py agents/test_manual_hunter.py agents/test_manual_hunter_atomic.py` (runtime venv linked read-only) | all new and changed tests pass; `test_agent_import_records_agent_session` fails with the `manual_hunter.py` change reverted (red/green); the 6 `test_manual_hunter_atomic` failures are identical on unmodified `beta` |

Not run: the full `npm test` (about 45 files on a shared box) and a live Chromium request through the real egress proxy (the Docker tests' proxy refuses every name by design). Deferred check after the image is deployed: in a report's Terminal tab, `python3 -c "..."` Playwright `goto('https://example.com')` with `proxy={'server': os.environ['HTTPS_PROXY']}` returns the page.

Screenshots (synthetic fixture, regenerate with `REPORT_AGENT_SCREENSHOT_DIR=$PWD/docs/integrations node --test --test-concurrency=1 --test-name-pattern="agent controls|writer and layout" static/tests/report-agent.synthetic.test.cjs`): `report-agent-ui-controls-settings-{light,dark}.png`, `report-agent-ui-controls-popover-{light,dark}.png`, `report-agent-ui-writer-{light,dark}.png`.

## Review round (5e1b840..3469755, independent read-only review)

| Finding | Fix | Test |
| --- | --- | --- |
| 1 (high) A start that matched the tab's copy of the default sent no `permissions`; Convert never did. After the default changed elsewhere (another device or tab), a run shown as "Ask" started with the server's new default, possibly bypass. A one-off popover pick also stayed for later reports. | Every start (popover and Convert) sends `cli`, `model`, `permissions` and `effort` exactly as shown; the popover refreshes the config (30 s cache) when it opens; the form returns to the saved default on a report change and after each start. | browser: start bodies now carry all four (`popover start...`, `Convert...`, `agent controls`) |
| 2 (medium) After an auto or bypass run, a stricter run in the same sandbox could inherit what that run left (a background job still holding the relay and proxy, a planted `~/.claude/CLAUDE.md`); a leftover CLI whose `docker exec` client died could still run while the policy was rewritten. | The sandbox records the weakest mode it ran (`permissions_used`); a stricter start answers 409 `sandbox_reset_needed` ("Reset the sandbox..."); Reset (a new container) clears it. A previous agent still alive in the container is ended (same HUP/TERM/KILL by recorded pid as Stop) before the policy is rewritten. | `test_agent_controls.test_a_stricter_run_needs_a_new_sandbox_after_auto_or_bypass`; Docker `test_08` (refused, Reset, then Bash asks) |
| 3 (low) Nothing checked that the container reads the policy the host wrote (a replaced folder would leave the bind on a deleted directory and Claude Code with no managed settings). | After writing the policy, `docker exec cat /etc/claude-code/managed-settings.json` must equal the bytes written, else 500 `policy_not_mounted` and no start. | Docker `test_01`, `test_07`, `test_08` start through the check |
| 4 (low) A pane match accepted a record without a Herdr session; the badge claimed "same pane and CLI" when BBH records no CLI (non-Claude agents). | A pane match needs the recorded Herdr session to equal the service's; the response says `cli_recorded` and the badge's tooltip says when the CLI was not recorded. A recorded session id still names its agent anywhere (the ledger is the user's own agents' data; nothing attaches without a click and attach is checked against Herdr). | `test_terminal_connect` writer test: pane without Herdr session, no CLI recorded |
| 5 (low) A tampered `sessionStorage` entry (non-string `title`/`agent`) could throw in the report view and drop its Agent button. | Restored entries keep only strings, at most 4, inside try/catch; `registerConnect` checks the drawer API. | covered by the layout browser test (valid entries); the guard is code review |

The reviewer found the update endpoint (same auth, Origin and CSRF gate as other POSTs; fixed argv; lock; bounded escaped output), the per-sandbox policy folders (random id, written under the session lock, read-only host-owned bind) and the JS report-change handling fine.

## Known gaps

- The writer is matched only for findings BBH adds after its change; older findings have no record. Reports written straight to Markdown without a ledger add have no writer either.
- OMP sets no session id in its environment, so an OMP writer is matched by pane and CLI only ("Same pane"). A pane that closed and was reused by another agent of the same CLI is a false hint; the badge says so.
- Auto mode needs Claude Code's classifier calls through the model relay (`POST /v1/messages`, already allowed); it was checked to start without a dialog, not for its approval decisions (the fake upstream cannot play the classifier).
- In `bypass` the agent can read `/tmp/bb-auth` through the shell without asking (the file-tool deny stays). The Settings hint says so.
- Update Claude changes the binary for every Claude Code process on Hoster that starts afterwards (the native installer swaps the symlink), not only the sandbox.
- Unsaved Settings picks are reset when the Board's data finishes loading (pre-existing, `BUGFIXES.md`).

## Decisions for Ryu

1. Default reasoning is High and the default model Opus 5.5 (named, so a run always says what it used). Change both in Settings.
2. Auto and dangerous modes are a Settings default and a per-run choice in the popover; the default stays "Ask before commands".
3. In auto and dangerous modes the prompt still makes the agent ask you in the chat before the first live request to the target (a permission prompt is no longer your approval). Say if you want that dropped too.
4. Update Claude runs on Hoster for everyone, not per sandbox, and does not reset running sandboxes.
5. The writer block shows a pane-only match as "Same pane" rather than hiding it.
6. (Review) After an auto or bypass run, starting a stricter run needs a Reset of that report's sandbox (the shell restarts too); the popover says so. Alternative: reset automatically on such a start.
