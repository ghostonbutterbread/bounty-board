# Primitives view and Findings default integration dossier

- **Status:** accepted; merged into `beta` (local `board-v1.1`) on 2026-12-01 and retired from the target in the merge commit
- **Owner:** Bounty Board maintainers
- **Branch:** `feat/board-primitives`
- **Base commit:** `63f3f4f` (local `board-v1.1` tip, which the live `bounty-board.service` runs). `origin/beta` has since moved to `a614046` (user preferences); not merged here.
- **Intended integration target:** `board-v1.1` (then `beta`, following the branch's usual merge path)
- **Last updated:** 2026-12-01
- **Owning feature branch/ref:** `feat/board-primitives`
- **Latest immutable recovery checkpoint:** `1fb9728` (implementation, tests and docs; a later dossier-only commit may follow)
- **Feature implementation commit(s):** `1fb9728`
- **Inspiration / canonical references:** operator request: "a bounty board left item that allows me to view the primitives, that way I can see the primitives / see what we can push on, and then the ledger/reports are just what is immediately impactful that I can submit." Coordinator follow-up: the user sees "primitive", never "dormant" or "gadget".

## Intent

1. A sidebar **Primitives** view across every program and lane: what each primitive grants, what it still needs, its chain status and watch, its promotion record and its ledger source.
2. The **Findings ledger** shows what can be submitted now: confirmed findings by default, everything else behind toggles with visible counts.

Unchanged: ledger and MapStore data (nothing is written), `/api/data`, `/api/map-observation`, the lane Gadgets tab, dashboard counts.

## Implemented contract

- `GET /api/primitives` (`primitives.py`, documented in `BACKEND_API.md`): read-only, no parameters, same trust checks as every GET, two concurrent requests at most. Discovery as `/api/data` (symlinked programs skipped, lanes de-duplicated by resolved path), indexes through `app.map_entries` (one additive keyword, `extra_fields`, for `superseded_by`), duplicate paths merged with the last line winning before the tag check, 2,000 items, 64 KiB per body, 32 MiB of bodies per request, symlink-safe component-wise opens. Parses the Capability lines, `tried`/`untried`/`blocked` lines and the `Source: ledger <program>/<lane> <FID>` line.
- `static/modules/primitives.{js,css}`, route `#/primitives?program=&surface=&class=&chain=&q=&sort=&hidden=show`. Sidebar link after Submissions (icon `puzzle-piece`). Rows: title (opens the body inline via `/api/map-observation`, inert text like the Gadgets tab), chain badge, age, program/lane link to the lane's Gadgets section, surface, residual class, index status, source FID link to the ledger finding, Grants, Still needs (requires), Chain watch, Tried/Untried/Blocked when present. Chain chips with counts, facet selects with counts, text search, sort (newest, oldest, ready first, program), 100 rows then "Show more". Archived/superseded (status `archive`/`archived`/`superseded` or `superseded_by`) hidden behind "Show archived and superseded" with a "Hidden N" badge. User-facing text says "primitive", not "gadget".
- `static/finding-groups.js` (loaded before `app.js`, required by Node tests): `statusLabel` shows status `dormant` (or none with a `DORMANT_*` tier) as **Primitive**, or **Unproven** for `DORMANT_HYPOTHETICAL`; `ledgerGroup` = archived / confirmed / primitive / unproven / unconfirmed. An explicit status `confirmed` wins over a dormant tier (two real findings have `confirmed` + `DORMANT_ACTIVE`).
- `static/app.js` Findings ledger: lists `confirmed` by default; one toggle "Show primitives, unproven and unconfirmed" (badges "Primitive N", "Unproven N", "Unconfirmed N", persisted in `localStorage` like "Show archived"); "Show archived" unchanged and separate (its state is shared with the dashboard and finding actions). Status column, Status filter values, status sort, search and the row menu's "Show only status" use the label; the stored value (`<select>` value, PATCH value) stays `dormant`. A finding opened by link (search, dashboard drill-down, report) is always shown. Empty state names what is hidden with a one-click show. `static/modules/ledger-actions.js`: a finding added through BBH is highlighted so it stays visible although it is usually unconfirmed.

## Evidence and review

- Tests: `tests/test_primitives.py` (15), `static/tests/primitives.test.cjs` (7, pure helpers and label mapping), `static/tests/primitives.synthetic.test.cjs` (2 browser tests), all on `tests/primitives_fixture.py` (fictional data).
- `npm test` (2026-12-01, `CHROME_BIN=~/.local/bin/google-chrome`): branch 294 tests, 287 pass, 7 fail. Base `63f3f4f` (unmodified `git archive`): 285 tests, 278 pass, the same 7 fail (`artifact-uploads` upload/cancel, 6 in `collaboration-recovery-blockers`; see `BUGFIXES.md`).
- `python3 -W error::ResourceWarning tests/safe_suite.py`: branch 941 tests, failures 4, errors 1, skipped 23; base 926 tests, failures 2, errors 1, skipped 23. Every branch failure also fails on the base (deterministic: `test_config...explicit_acknowledgement`, `test_collaboration_api...fixture_publication`; load-dependent, reproduced on the base alone: `test_terminal_ports...per_ip_cap`, `test_report_retention_capacity...other_process_publication`). All 15 new tests pass.
- Manual (real `~/Shared`, second instance on 127.0.0.1:9123 from this worktree, no `--bbh`, `--live-edit`, uploads, collaboration or autosave, scratch `--state-dir`): `/api/primitives` 669 primitives in 30 programs and 81 lanes in about 0.2 s, 613 shown by default, 56 archived/superseded hidden; Ready 58, Deferred 119, Watch 271, Other 2, Not recorded 163; 100 with a ledger source FID, 2 with a promotion record; `nord-security` alias counted once as `nord-security-mbb`; POST and cross-site GET refused (403); no page errors or non-GET requests. Findings: abercrombie/web 2 confirmed shown (Primitive 9, Unconfirmed 1, Archived 7 behind toggles), epicgames/web 6 (Primitive 16, Unproven 4, Unconfirmed 1, Archived 6), iciparisxl/web 1 (the `confirmed` + `DORMANT_ACTIVE` finding), klaviyo/web none ("No confirmed findings in this lane."); "dormant" never shown. No new SQLite side files under `~/Shared`; instance stopped.
- Independent review: coordinator review of the diff (endpoint bounds, route wiring, label mapping) before merge; no defects found.
- Integration on `origin/beta` `a614046` (user preferences): conflicts in `static/app.js` (state init, change handler) and `package.json` (test list union). "Show primitives, unproven and unconfirmed" now persists like "Show archived": `bounty-board-show-unconfirmed` added to the preference allowlists (`user_preferences.py`, `static/modules/user-preferences.js`, `static/tests/preference-write-check.cjs`) and rehydrated on `board-preferences-ready`. The primitives browser tests now accept preference saves only (`assertPreferencesOnly`) instead of no writes. Merge result: `npm test` 327 tests, 320 pass, 7 fail (the same artifact-uploads and 6 collaboration-recovery-blockers failures as the base); `tests/safe_suite.py` 956 tests, failures 5, errors 1: the known base failures plus `test_terminal_service` hardening timing tests, which also fail intermittently on an unmodified `origin/beta` (`test_stalled_viewer_is_dropped` failed 1 of 2 isolated runs there; see `BUGFIXES.md`).

## Blockers and deferred work

- **Existing browser tests and the new Findings default:** 14 existing browser suites list unconfirmed fixture findings (`raw`, `Draft`, no status) in the Findings table. They now opt in with an init script setting `localStorage['bounty-board-show-unconfirmed']='true'` (the toggle's persisted state, as a user would): `app`, `dashboard-coverage`, `evidence-artifacts`, `finding-actions`, `integrated-workspace`, `ledger-actions`, `progressive-races`, `report-links-recent`, `report-packets`, `taxonomy-coverage`, `ui-redesign`, `workspace-latency`, `workspace-latency-root`. `metadata-root-recovery` (one test blocks storage) marks its single fictional finding `confirmed` instead. `recent-facets` expects the new sidebar item in its navigation order. No assertion was removed or weakened; `ledger-actions` gains a check that a newly added (unconfirmed) finding stays visible and highlighted with the default off.
- **origin/beta divergence:** `origin/beta` (`a614046`) is ahead of the base with user preferences; merge conflicts are possible in `static/app.js`, `app.py`, `package.json`. Trigger: integration into `beta`.
- Not done (out of scope): renaming the lane "Gadgets" tab, a per-entry deep link inside the Gadgets tab, server-side caching of `/api/primitives` (0.16 s on the real root today).

## Decision gates

- **Integration gate:** operator review of this branch; merge into `board-v1.1`.
- **Activation gate:** restart of `bounty-board.service` by the operator after merge.

## Decision record

- 2026-12-01: created on `feat/board-primitives` from `63f3f4f`; Primitives view, `/api/primitives`, Findings default and labels implemented in `1fb9728`. Resume point: operator review, then merge into `board-v1.1` and restart the service.
- 2026-12-01: accepted. Merged `--no-ff` onto `origin/beta` `a614046` with the integration changes above, pushed to `beta`, live service restarted from the main checkout. Deferred (not blocking): rename of the lane "Gadgets" tab, pending operator choice. Dossier removed from the target in the merge commit.
