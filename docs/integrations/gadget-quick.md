# Quick gadget

- Branch: `feat/board-gadget-quick`; base `c176366` (board-v1.1); target `board-v1.1`.
- Ryu (2026-12-15): "when I click on a finding and I'm changing the severity, to be able to change it as a gadget … right
  now I can only set it as an NA … maybe I could just click and drag an item in, say, recent reports, into the gadgets and
  turn it into a gadget that way … when I find things and I see that it's a gadget, I can just quickly throw it in the gadgets."
- Ryu's choices (same day): a quick form, prefilled; the original finding archived.

## What changed for the user

- Every single-finding severity picker (Findings table, dashboard drill-downs and row pills, Recent reports, Submissions,
  the dashboard's recent panel, the report editor's finding bar, the context menu's "Change severity…") shows **Gadget**
  under "Not a bug on its own?" after the severities. It is not a severity: it opens the quick gadget form.
- Quick form: Grants (the finding title), Requires (focused, to type), Crosses (guessed from the class: SSRF
  `client->server-side fetch`, XSS `attacker origin->victim browser`, IDOR `user->another user's object`, …), chain status
  Deferred. Title, surface, tier, chain watch, tags, note and the "Would create" preview fold under "More fields". Enter
  saves; "Full form…" opens the full Move to Gadgets dialog. On success the dialog closes with a toast naming the new entry.
- "Archive the finding" is ticked by default for every gadget move (quick form and the full dialog from the row menu or a
  drag onto the lane's Gadgets tab); unticking keeps it listed. MapStore (non-gadget) moves are unchanged.
- The sidebar's **Gadgets** link is a drop target on every page: drag a Recent reports / Submissions / recent panel row
  that has a standard finding ID, a single dashboard drill-down row, or a Findings row onto it, and the quick form opens.

## Contract

- No server change: the form posts the existing `POST /api/finding/reclassify` (BBH `agents/map_store.py write`, then
  `manual_hunter --edit-finding` with `archive_original`).
- `static/modules/ledger-actions.js`: `openMoveDialog(entry, destination, {quick})`, `GADGET` (`gadget:move`),
  `gadgetGroup(entry)` (disabled with the writer's reason when reclassify is off), `openQuickGadget`, `gadgetGroupFor(id)` /
  `openQuickGadgetFor(id)` (current lane), `crossesGuess`, `setDraggedEntry(entry)` and `KEY_TYPE`; the drop handler also takes
  the sidebar link (`data-drop-target="gadgets"`, `data-drop-quick`), a key-typed row from another module, or one
  drill-down key (`BoardFindingActions.dragged()`).
- `static/modules/finding-actions.js`: `severityPills` adds the group for one entry; exports `dragged()`.
- `static/app.js`: the Findings table's inline severity picker adds the group.
- `static/modules/recent-reports.js`: rows with a standard FID are `draggable` (`data-recent-drag`); dragstart hands the
  entry (loaded, or the server's copy with its `metadata_revision`) to ledger-actions.
- `static/modules/ledger-actions.css`: the dashed Gadget pill, the folded fields, the sidebar target outline.

## Tests

| Run | Result |
| --- | --- |
| `static/tests/gadget-quick.synthetic.test.cjs` (new, 2 tests, run twice) | pass: picker shows Gadget under the heading; quick form prefill (Grants, Crosses for ssrf, Deferred), Requires focused, archive ticked, surface folded; Enter with Requires empty writes nothing; typing and Enter writes through the fake BBH (`map_store.py`, then `manual_hunter.py`), toast, dialog closed, entry tags `finding-d05, from-ledger, gadget`, finding `archive`, severity still `HIGH`. Recent row dragged onto the sidebar Gadgets opens the quick form; "Full form…" opens the full dialog with archive ticked; unticked archive leaves the status; a drop on another sidebar link does nothing |
| `tests/ledger_actions_browser_fixture.py` | `GADGET_REPORTS=1` gives D05 a report for the Recent list; other tests unaffected |
| After review 1: `gadget-quick` (3), `finding-actions`, `ledger-actions` | 22 / 22 pass. `finding-actions` "severity and submission pills…" and "Findings table severity uses the pills…" now expect the Gadget pill after the severities (they assert the exact pill list) |
| Related browser files (ledger-actions, finding-actions, recent-actions, report-finding, integrated-workspace, report-links-recent, recent-facets, primitives, gadget-quick, ui-redesign) | 62 tests: only the two pill-list tests above (fixed) and new-tab tests in `report-links-recent`. That file alone, branch twice vs base once, at load 22–25: base fails 1, 3, 7; branch run 1 fails 1, 4, 5 and run 2 fails 1, 3, 7: the known new-tab flakes, no branch-only failure |

## Review 1 (independent, 2026-12-15) and fixes

- Blocker: two `finding-actions` tests assert the exact pill list. Fixed (expected lists include Gadget).
- A Recent copy of a finding (its lane not loaded yet) carries `class: {raw, category, …}`; surface became `object-object`
  and Crosses the default. Fixed: `classOf` / `categoryOf` read the object; test with that shape.
- Drag state could leak when a row is repainted mid-drag (no `dragend`), so the next drag could open the form for the
  previous finding. Fixed: every `dragstart` resets the state (capture phase); a handed-over entry must match the
  `KEY_TYPE` payload of the drop; drill-down drags need their own data type (a leaked `dragKeys` no longer makes the
  sidebar accept text or links).
- Titles over 200 characters (hidden in quick mode) failed with a generic error. Fixed: cut to 200, checked in the form.
- Nits fixed: the disabled Gadget pill names the real reason (writer, still loading, no revision); "Full form…" keeps what
  was typed; the More summary lists every folded field; the test asserts no POST on an invalid Enter and that a
  multi-selection gets no Gadget choice (the old comment claimed it without checking).

## Review 1 verification (same reviewer)

Accepted: pill tests, drag state, titles, tests, disabled reason, summary. One regression found and fixed: `classOf`
read `class_name` first, but an inline class change (app.js `saveMetadata`) updates only `row.class`; it now reads
`row.class` first and derives the category from it (test: a row with `class: idor`, stale `class_name: ssrf`).
"Full form…" now carries every field, folded ones too (tags, note, tier, watch, crosses detail, residual fields; tested).
`gadget-quick` + `ledger-actions`: 9 / 9 pass.

## Known gaps

- Several selected findings get no Gadget choice (one gadget at a time; each needs its own Requires).
- The capability fields cannot be edited from the Board after the move (BBH `map_store.py` has no edit); "Full form…" is the
  place to fill everything up front.

## Activation

Static files only: merge into `board-v1.1` and restart `bounty-board.service` (or reload the page after merge). Ryu's OK required.

## Decision

- 2026-12-15: Ryu: "ya" to merge `feat/board-perf`, `feat/board-gadget-quick` and `feat/board-recon-map` into `board-v1.1`,
  restart `bounty-board.service` and push `board-v1.1` to `origin feat/board-v1.1`. Deferred: see Known gaps.
