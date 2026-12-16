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

## Known gaps

- Several selected findings get no Gadget choice (one gadget at a time; each needs its own Requires).
- The capability fields cannot be edited from the Board after the move (BBH `map_store.py` has no edit); "Full form…" is the
  place to fill everything up front.

## Activation

Static files only: merge into `board-v1.1` and restart `bounty-board.service` (or reload the page after merge). Ryu's OK required.

## Decision

Pending.
