# Hunt set from agents

- Branch: `feat/board-hunt-agents`; base `9e28ae1` (board-v1.1); target `board-v1.1`.
- Ryu (2026-12-14): "for hunt pull in from active agents from herdr so that the programs i have active agents for pop up
  and then we can leave them for some time after as recents but they kind of move down the list".

## What changed for the user

- The Hunt list builds itself. Programs with a live Herdr agent come first (working, then idle), then programs an agent
  worked in within the window, newest first, so they sink as they go quiet and drop off at the window's end; then
  pinned programs. A window menu: active agents only, last day, 3 days (default), 7 days, 14 days, pinned only.
- Chips: a pulsing dot for working, a ring for idle, grey and fading with age for recent; the number of live agents;
  "now" or the age; a pin. "Add program" pins; the pin toggles; pinned chips drag to reorder. The matrix rows follow the
  same order; a row with no live agent shows "Agent <age> ago".
- A `set=` link still shows a fixed set ("Pin these" adds them to the pins).

## Contract

- `hunt_map.py`: `agent_activity`, `omp_slug`, `claude_slug`, `program_folders`; `HuntMap.activity` (30 s cache);
  `GET /api/hunt/activity` (`BACKEND_API.md`). Stat only: names and modification times of
  `~/.omp/agent/sessions/*` and `~/.claude/projects/*` (top-level entries of each matching folder).
- Herdr stays where it was: the terminal service's `GET api/agents/active?all=1`, read by the browser every 30 s. Herdr
  keeps no history, so "recent" comes from the session folders; they also stand in for "active" (a write in the last
  10 minutes) when the terminal is unavailable or signed out.
- Preferences: `bounty-board-hunt-set` now means pinned programs (existing values carry over); new
  `bounty-board-hunt-recent` (`active`, `1`, `3`, `7`, `14`, `off`).
- `static/modules/hunt.js`: `huntRows`, `programOf` (exported for tests), sources loaded before the matrix and polled
  every 30 s; the matrix reloads only when the set changes.

## Tests

| Run | Result |
| --- | --- |
| `python3 -m unittest tests.test_hunt_map` | 17 OK (new: slugs match the agents' folder names, latest per program with longest-slug, alias, ignored folders and subagent folder times, a missing source, cache and refresh, HTTP and 400, window preference) |
| `static/tests/hunt.test.cjs` | 7 pass (new: ordering live working/idle, recent window, pins, active-only, pinned-only, transcript stand-in for active, 24 cap, `programOf`) |
| `static/tests/hunt.synthetic.test.cjs` | pass: set from agents (active, recent, 10-day program left out), windows 14 / active / off, pin by picker and chip, drag pinned, unpin, pinned program stays in recent order, matrix order and "Agent 2 d ago", fixed link not saved, then the existing class panel checks |
| `tests/safe_suite.py` | 1000 run, 3 failures: `test_config` acknowledgement and retention cached count (known base), terminal ports `n1` (passes alone on branch and base `9e28ae1`) |
| Full `npm test` (`PLAYWRIGHT_BROWSERS_PATH`, `--test-timeout=180000`) | 360 tests, 345 pass, 15 fail: the 12 of the hunt-map run plus new-tab flakes. Alone, branch vs base: report-links-recent 4 vs 4, report-agent 0 vs 0, evidence-artifacts 1 vs 0 then 0, 0, 0 on three reruns (its Ctrl+click new-tab step) |
| Real data (read-only preview, :9101) | 16 ms for 32 programs; the six programs being hunted came first, then earlywarning, soundcloud, files.com |

## Known gaps

- Agents in a general folder (`web_bounty/` itself) count for no program.
- Other agent CLIs (codex and others) are not read for "recent"; their live Herdr agents still count as active.

## Activation

`hunt_map.py`, `app.py`, `user_preferences.py` and static files: merge into `board-v1.1` and restart
`bounty-board.service` alone. Ryu's OK required.

## Decision

- 2026-12-14: Ryu: "yes" to merge into `board-v1.1`, restart `bounty-board.service` and push to `origin feat/board-v1.1`.
  Deferred: none Board-side.
