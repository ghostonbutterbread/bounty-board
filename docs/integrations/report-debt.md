# Report state: confirmed findings with no linked report

- Branch: `feat/board-report-debt`, from `8376052` on `board-v1.1`. Target: `board-v1.1` (the local name for the remote `beta` lane). Implementation commit `8292337`.
- Request (Ryu): a sumsub finding (D06, CSV formula injection) was confirmed and ingested but never written up, so it never appeared on the Board and no submission existed. Asked for the gap to be closed so a submission gets created when a vulnerability is found, and for the Board to stop hiding that debt.

## Intent

The Recent and Submissions lists enumerate report **files** under a lane's `reports/` and map each to a finding (`app.py` `reports()`, `search_index.py`, `finding_facets.py`). A confirmed finding whose only packet file is an unpopulated `EVIDENCE.md` is classified as evidence and skipped, so it has **no row at all** in the views used to track submissions - not a row marked "not submitted". The per-row "No report" marker (`finding-actions.js` `reportInfo`) already existed, but only inside the finding's own lane, so nothing answered "which confirmed findings, anywhere, have no report?".

## Contract

No API, server or stored-value change. `/api/data` already returns every program's findings and every loaded lane's report listing, so the roll-up is computed in the browser from data the page holds.

- `static/app.js` `reportGroups(entries)`: groups dashboard entries whose `BoardFindingGroups.ledgerGroup(finding) === 'confirmed'` by `reportIdFor(lane, finding)` into `none` ("No report") and `linked` ("Report linked"). Same determination as the existing row marker, so the panel and the marker cannot disagree.
- A lane is judged only when `Array.isArray(lane.reports)` and `reportsIncomplete(lane)` is false. An unloaded, missing or unreadable report index yields no verdict, so it is never counted as debt.
- Rendered by the existing `breakdown('report', ...)` / `drill()` pair in a new `Report state` panel after `Submission records`. Selecting a row lists the findings by program with the usual row decoration (severity and submission pills, report markers, context menu), because `drill()` emits the standard `.frow` rows.
- Honours the dashboard's existing scope controls: the program selector, "Show archived", "Show gadgets, unproven and unconfirmed" and the All records / Not submitted filter all narrow `entries` before grouping, and the hint says when it is showing not-submitted records only.

## Evidence

- `static/tests/report-debt.synthetic.test.cjs` (new, synthetic API, no real backend or writes): asserts the hint names one debt finding, the rows are `No report 1` / `Report linked 1`, and expanding `No report` lists only the unlinked confirmed finding, by program. It covers the three negatives that matter: a linked confirmed finding, an unconfirmed finding with no report, and a confirmed finding in a lane whose report index did not load. PASS.
- Regression, same command: `dashboard-coverage.synthetic.test.cjs` + `data-availability.synthetic.test.cjs` 4/4 PASS (both drive the dashboard; the second serves a file map without `finding-groups.js`, which the new code path tolerates because its lanes hold no findings). `finding-actions.synthetic.test.cjs` + `ui-redesign.synthetic.test.cjs` 20/20 PASS, including "dashboard breakdown lists findings by program".
- Run with `TMPDIR=/tmp/cb CHROME_BIN=/home/ryushe/.local/bin/chromium` and `--test-timeout=120000`; `/usr/bin/google-chrome` does not exist on this host and a long `TMPDIR` aborts Chrome (see `BUGFIXES.md`).
- Not run: the full `npm test`. `BUGFIXES.md` records it as red on `board-v1.1` independent of feature work.

## Blockers and limits

- The panel counts only findings whose `review_tier` is in the canonical confirmed vocabulary. A finding confirmed in prose with a free-text tier is not counted; recorded in `BUGFIXES.md` (observed on `lululemon/web` D06) with the fix candidate, since the write path is BBH's.
- This makes debt visible; it does not create the report. The forcing function that writes the report in the same run as the finding belongs to BBH's finding-capture policy and is being proposed separately as a skill seed.

## Activation boundary

Read-only display on the existing dashboard. No new endpoint, no writer requirement, nothing to enable, and no change to any ledger or report file.

## Decision (2026-12-10)

**Accepted and merged into `board-v1.1`.** Ryu directed the promotion after the audit; this dossier is retired on the lane in the cleanup commit that follows the merge.

Outstanding deferred test, carried forward rather than resolved here: the full `npm test` has not been run on this work. `BUGFIXES.md` records the suite as red on `board-v1.1` independent of feature work, so a red result would not be attributable to this change and a green one is not reachable until that is repaired. The condition that should trigger it is the first run after the suite is green on the lane; the command is `npm test` from the repository root with `TMPDIR=/tmp/cb CHROME_BIN=/home/ryushe/.local/bin/chromium`. The five targeted suites that cover this change were run and pass (above).

The paired forcing function landed separately, outside this repository: the finding-capture policy now makes capture complete only at ledger entry + populated `EVIDENCE.md` + registered FID-named report (`ai-policies` `a5d7e72`, `skills/security/core/general-security-testing-policy/references/finding-capture-and-goal-mode.md`). This panel surfaces existing debt; that rule stops new debt. Neither replaces the other.
