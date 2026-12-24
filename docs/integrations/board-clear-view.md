# Board: what needs you first

- Branch `feat/board-clear-view`, base `cf34adf` (`board-v1.1`), target `board-v1.1`.
- Intent (Ryushe): quickly ingest and understand the data, move between kinds of data, open things linked to each other, edit reports.
- Contract: README "what needs you", "Linked", "A report opens on its text". Static files and tests only; no Python, API or stored-preference change.
- Rules kept: partial data is labelled partial; low-count or crowded surfaces are folded with their count shown, never dropped; Report state stays visible.
- Fallbacks: without `overview.js`, `linked.js` or `filter-bar.js` the Board opens and names what is missing.
- Also fixed: full screen editing sat under the top bar when the page was at its top.
- Activation: merging serves the files at once; restart `bounty-board.service` in the same step. Do not restart the terminal service.
- Remove this file before integration.
