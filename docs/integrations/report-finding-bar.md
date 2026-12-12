# Report finding bar

- Branch: `feat/board-report-finding-bar`; base `1e3aa2d` (board-v1.1); target `board-v1.1`.
- Ryu (2026-12-11): "we should be able to set that the report is submitted and everything else we can set from the dashboard in the actual report editor … somewhere it looks clean and make sense ux wise".

## What changed for the user

- A **finding bar** above the report editor, spanning the editor and the artifacts column: `Finding <FID> <title>` on the left; **Submission**, **Severity**, **Class**, **Status**, the report's **N/A** mark and a **⋯** menu on the right. It wraps to two rows on a narrow panel.
- Submission, Severity and Status open the dashboard's own pill pickers; Class opens its class dialog. Marking a report submitted is two clicks: the Submission pill, then Submitted (then Valid or Duplicate when the platform answers).
- ⋯ is the dashboard's finding menu without what the bar already shows: Open finding, Open finding in new tab, **Submission details and reference…** (the ledger-actions dialog, which records the platform report number), **Severity rationale…** (new small dialog, same write as the Findings table), Move to Gadgets/MapStore, Copy ID, Delete (archive). An archived finding shows an Archived badge, its pickers are disabled, and ⋯ offers Restore and Delete permanently.
- A report that maps to no finding gets a one-line "No finding" bar with only the N/A mark. Generated navigation pages get no bar.
- Every write is the dashboard's: same endpoints, `expected_revision` conflict checks (a finding changed elsewhere is refused, not overwritten), toasts with Undo, nothing sent to a platform. Without the BBH writer the values show and the pickers say why they are off.

## Contract

- `/api/data` / lane reports: every listed report and packet file gains `finding_fid` and `finding_match` (`report_path`, `evidence_path`, `packet`, `legacy`, or both null). The rule moved from `search_index` to `report_packets.map_finding` / `unique_fids`, so Recent, Submissions and the editor agree; a packet file carries its main report's finding.
- `BoardFindingActions` gains `statusPills`, `classDialog`, `actionsMenu(trigger, entry, {onReport, inline, extra, restoreFocus})` and `isArchived`; `menuItems` takes those options (the dashboard's menus are unchanged). `BoardLedgerActions` exports `openSubmissionDialog`.
- `app.js`: `#report-finding-host` before `.report-workspace` (live editor) or after the picker (classic editor); kept across renders like the editor host; `data-fbar` joins the focus keys restored after a render.

## Tests

| Run | Result |
| --- | --- |
| `python3 -m unittest tests.test_report_packets tests.test_search tests.test_report_index_synthetic tests.test_evidence_artifacts` | 71 OK (new: lane reports map findings exactly like Recent; packet files follow their main; the two indexes share `map_finding`) |
| `static/tests/report-finding.synthetic.test.cjs` (new; in `npm test`) | 7 pass: placement and values; submission + result, severity + Undo, status (archive not offered) with focus kept; class dialog, rationale, submission reference, menu items, Copy ID, Open finding; archive locks the pickers, Restore; stale finding refused; legacy, unlinked and navigation reports, N/A; read-only explanation; narrow panel |
| Full `npm test` | 352 tests, 339 pass, 13 fail; none from this branch. The 9 known base failures, plus: packet-files switcher new-tab URL (fails on base 1e3aa2d too), report-links-recent new-tab/`waitForFunction` timeouts (base: 5 fail alone), settings page new-tab URL `about:blank` (base: 3/3 fail alone), report-nav "rereads the open report" (flake: 3/3 pass alone on branch and base) |
| `tests/safe_suite.py` | 983 run, 4 failures: the known load flakes (`test_config` acknowledgement, retention cached count x2, stalled viewer) |

`tests/recent_actions_fixture.py` takes a `-live` mode suffix (live editing on).

## Known gaps

- The bar is not sticky; scrolled deep into a long report, scroll up to reach it (the sticky editor bar was already full).
- A report whose FID occurs more than once in the ledger, or that several findings own, maps to nothing (same as Recent); it gets the "No finding" bar.
