# Column sorting and denser lists (feat/board-sortable-lists)

- **Intent:** Ryushe asked to click the Recent columns to sort, combine severity with duplicate risk, and for a pass over the Board for places where the same matters.
- **Base / target:** `d8c6f70` on `board-v1.1` / `board-v1.1` (pushed as `origin/feat/board-v1.1`).
- **Contract:** `static/modules/sort-stack.js` owns the click rules, labels and stored form; `finding_facets.parse_order` and `order_key` own the server order. Old links (`order=severity`) and stored single-column sorts keep working. `order` in `/api/recent-reports` now repeats.
- **Also:** severity rationale moved under the finding title and folds to two lines; report paths are one line; Python bytecode no longer counts as a packet's newest file.
- **Fallbacks:** without `sort-stack.js` the Board still opens and lists keep their own order. A tooltip on something focused off screen is no longer cancelled by the scroll to it.
- **Activation:** `app.py`, `search_index.py`, `finding_facets.py`, `user_preferences.py` and `report_packets.py` changed, so `bounty-board.service` restarts with the merge. The terminal service is untouched.
- **Verification:** see the merge commit.
