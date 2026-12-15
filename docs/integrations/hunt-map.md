# Hunt map

- Branch: `feat/board-hunt-map`; base `bd92607` (board-v1.1); target `board-v1.1`.
- Ryu (2026-12-14): "we need a way to track what weve used on platforms ... rn I forget what ive looked at for programs."
  Wanted: per program, which classes were looked at (secrets, XSS), which runs, how they were run, the outcome;
  click through to the blockers for a class ("way more important to know what's stopping us", e.g. the CSP's
  structure), the URLs looked at, the techniques; the programs being hunted side by side with a searchable picker and
  drag and drop; what is running now (Herdr); the highest-signal items ("really close to getting XSS"); gadgets shown
  next to the blocker they could help past.

## What changed for the user

- Sidebar **Hunt** (`#/hunt`, after Dashboard). A hunting set of programs at the top: "Add program" opens the Board's
  searchable program picker, chips drag to reorder, x removes. Saved as the `bounty-board-hunt-set` preference; a link
  with `set=<id>,<id>` shows another set ("Save as my hunting set" adopts it).
- **Closest to a bug**: bypass-board gems first, then per program up to two candidates and two close-to-bug gadgets,
  round-robin so one program cannot fill the list; each with what getting past it gives, the next test, chance, chains.
- **Coverage by class** matrix: a row per program (live Herdr agents, URLs / JS / tested URLs from Recon intel,
  coverage surfaces, tries and runs, last try), a column per class with any record (most worked first, unclassified
  last). A cell says Found / Close / Blocked / Working / Bounded / Touched with tries, runs, flags and age.
- **Class panel** (open a cell; `p=`, `c=` in the link; Full screen with `full=1`, Esc leaves it):
  What's stopping us (control cards with BBH's state, next test, still-needs and chained gadgets, and on demand the
  observe rows "what it accepts and rejects" and bypass families; open blockers; blocked surfaces grouped by reason with
  reopen-when), Gadgets that could help (chained past this class's controls first, then close-to-bug), Runs (how,
  model, tries, URLs, outcome; open one for objective, mode, next step, skills, transports, latest outcomes), Where we
  looked (URLs tried with inputs and payload families, or the coverage registry), Findings and open leads, and the raw
  class values recorded (so "secrets" shows inside Data exposure / secrets). A URL (`t=`) lists every attempt on it.

## Contract

- New `hunt_map.py`; `GET /api/hunt`, `/api/hunt/class`, `/api/hunt/target` (documented in `BACKEND_API.md`). Reads
  attempts, goal-state, coverage, MapStore, control cards, blockers and the ledger of a program's `web`/`api` lanes into
  a 60 s in-memory index. With `--bbh` and the root at `$HOME/Shared`, runs `bbh agents/controls.py board --json
  --include-closed` once per index for programs with control cards (read-only BBH command, 0.1-0.4 s on real data).
- `app.py`: one `HuntMap` per server, three GET routes. `user_preferences.py` and `static/modules/user-preferences.js`:
  `bounty-board-hunt-set` (JSON list of at most 24 distinct ids).
- `static/app.js`: view `hunt` (route, breadcrumb, title, sidebar href, `state.huntQuery`), host `#hunt-host`.
  `static/modules/hunt.js` + `hunt.css` own the view. Live agents reuse the terminal service's
  `GET api/agents/active?all=1` (no terminal change); without `--agent-connect` or sign-in the matrix says why.
- No writes besides the preference. Nothing new on disk.

## Tests

| Run | Result |
| --- | --- |
| `python3 -m unittest tests.test_hunt_map` (new) | 13 OK: verdicts, class folding, placeholder timestamps, blockers folded by latest event, BBH overlay and chains, BBH failure keeps cards, no BBH call without cards, cache and refresh, program-name refusals, HTTP contract and 400/404s, preference validation |
| `static/tests/hunt.test.cjs` (new) | 6 pass: query round trip, saved set, columns, agents and recon depth matching, closest round-robin, age and outcomes |
| `static/tests/hunt.synthetic.test.cjs` (new, in `npm test`) | pass: sidebar, picker adds two programs (saved), matrix verdicts, closest, class panel sections and control rows, URL attempts (payload inert), Back, coverage tab, full screen and Esc, drag reorder and remove (saved), shared link not saved, no outside requests, preference writes only |
| Real data (read-only preview on :9101, six programs) | index 0.1-0.7 s per program including BBH; class answer under 50 ms, 190-660 KB |

| `tests/safe_suite.py` | 996 run, 5 failures, none in hunt code: `test_config` acknowledgement and retention cached count (fail the same alone on base `bd92607`), terminal `slow_request_heads` (load flake: passes alone on branch and base) |
| Full `npm test` (with `PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright`, `--test-timeout=180000`) | 359 tests, 347 pass, 12 fail, all on the known base list: artifact-uploads, drafts, report-links-recent x2, report-nav reread, packet switcher, sandbox-ports, sandbox-terminal settings, workspace-latency-root x3, workspace-latency. Alone, branch vs base: report-links-recent 1 vs 3 failures, sandbox-terminal 1 vs 1, workspace-latency-root 3 vs 3, workspace-latency 1 vs 1 |

Without `PLAYWRIGHT_BROWSERS_PATH`, about 50 browser tests that launch Playwright's bundled Chromium fail on base and branch alike
("Executable doesn't exist" under the isolated test HOME), and the live-editor file then hangs with no per-test timeout.

## Known gaps

- Only `web_bounty` `web`/`api` lanes, like the rest of the Board. Canva's class lanes (`canva/xss/attempts.jsonl`,
  `canva/ssrf/attempts`) and legacy `working/**/attempts*.jsonl` streams are not read.
- Record quality shows through, by design: attempts without `vuln_class` land in Unclassified (lululemon: about 1.3k);
  CSP and WAF facts that were written as tagged MapStore prose instead of control cards appear only as blocked-surface
  reasons, not as cards (canva has 5 cards but about 70 csp-tagged entries; sumsub has none). Fixing that is a
  skill/policy change (control-card capture, class on every attempt), not a Board change.
- "How the run was done" is inferred: method from the run-id prefix, model and agent from attempts' `ai_reviewed_by`,
  mode and outcome from `goal-state.json`. There is no run registry with model, harness and end time.
- The bypass board needs `--bbh` and the default root; elsewhere cards show without ranking or chains.
- Split view is the matrix itself (programs side by side); two class panels side by side is not built.
- Live agents need a signed-in terminal with `--agent-connect`; they are matched by working directory only.

## Activation

Only `app.py`, new Python and static files change: merge into `board-v1.1` and restart `bounty-board.service` alone
(the terminal service and its agents keep running). Ryu's OK required.

## Decision

- 2026-12-14: Ryu: "merge and restart pls". Merged into `board-v1.1` with `bounty-board.service` restarted (terminal
  service untouched). Deferred: the record-quality gaps above (attempt classes, control cards, run records) are
  skill/policy work, offered as a skill seed; nothing Board-side is pending.
