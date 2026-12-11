# Report navigation, sticky report bar, Split view and live updates

- **Status:** feature, review-ready (not merged)
- **Branch:** `feat/board-report-nav`; base `board-v1.1` @ `5e1b840`.
- **Intended integration target:** `board-v1.1` (the coordinator merges; activation is a separate decision).
- **Last updated:** 2026-12-11
- **Commits:** feature `4e33a82` (code, tests, screenshots, this dossier); a dossier-only follow-up records the Python suite result. Recovery checkpoint: `4e33a82` on `feat/board-report-nav`.
- **Owner surfaces:** `static/modules/report-return.js|css` (new), `static/modules/live-editor.js|css`, `static/app.js` (renderer line marks, Refresh, sticky bars, non-live heading row, double-click helpers), `static/style.css`, `static/modules/report-artifacts.js` (one listener), `app.py` (live stream heartbeat), `static/index.html` (one module line), `package.json` (test added to `npm test`), tests.
- Not touched: `static/modules/report-agent.js`, `static/modules/sandbox-terminal.js`, `terminal_*.py` (a parallel branch edits them). No hook in them was needed.

## Intent

Ryushe's requests, short:

1. "A Back to Report button": after leaving a report for the dashboard, ledger, gadgets, settings or another section, offer a way back to the last report you had open, remembered across reloads.
2. "The Terminal, Agent and History buttons get stuck so you can always click them" while scrolling a long report.
3. "A better way to preview": preview without scrolling to the top, and edit while previewing.
4. (Added scope) "When agents update the report it doesn't seem to be live updated. I have to click Refresh, and that refresh resets the entire page." Find the cause, fix it, and make Refresh reread what the open report view shows without resetting it.

## What changed for the user

### Back to report (top bar)

- Every report shown in a program's Reports section (live or not, packet files included) becomes "the last report". Anywhere else, the top bar shows `Back to <report title>` (reply icon, title truncated with a tooltip). It is a real link to `#/programs/<program>/<lane>/reports/<report>` (middle-click opens a new tab).
- Hidden on that report (and on its route while the lane's reports load), before any report was opened, and when the report is known to be gone: its program or lane is gone, the lane's report list is loaded and complete and no longer lists it, or the data root changed. While a lane's report list is not loaded yet (phased load) the link is shown.
- Stored in `localStorage['bounty-board-last-report:v1']` = `{program, lane, report, title, root}` (per origin, this browser). It is navigation state like the current terminal dock, not a synced preference: the server's preference store validates an explicit key list, and syncing this would need a backend change for little gain. Each tab keeps its own last report; a reload or a new tab starts from the last one opened in any tab.

### Sticky report bar

- Live editor: the bar (status pill, view modes, Terminal, Agent, History) is `position: sticky` under the top bar. `--report-bar-top` in `style.css` is `--topbar-h` plus `--term-space-top` (a top-docked terminal); on phones the top bar scrolls away and the bar sticks at the top edge. While it floats over the text it gets `.is-stuck` (raised surface, border, `--shadow-md`; set by `app.js` for any `[data-sticky-bar]`). It sits below EasyMDE's full screen layers. `.live-editor` became a column flexbox, because a grid item can only stick inside its own row.
- History opens as a panel under the bar (absolute, at most 70 vh, scrolls; Esc closes it and returns focus to History) instead of below the editor, so it shows where you are.
- Non-live report view: the `Reports` heading is now a sticky `.report-bar` row. The terminal module already places Terminal (and the agent module Agent) right after that heading, so both stick with it with no change to those modules.
- Checked in light, dark and dusk at 1440x900 and on a 390x844 phone (two rows, no horizontal overflow).

### Edit / Split / Preview

- A segmented control in the bar: **Edit** (source only, as before), **Split** (source with the rendered preview beside it, inside the page), **Preview** (the rendered report). The choice is remembered in `localStorage['bounty-board-report-view:v1']` and applied to every report opened, also after a reload. Only a click on the control changes the remembered view.
- Split and Preview use fixed-height panes that fill the window below the sticky bar and the editor toolbar (less a bottom-docked terminal) and scroll on their own. On phones Split stacks the preview under the source.
- Split scrolls by line, not by percentage: the renderer marks every block with its source line (`data-line`), and both panes keep the same line at the top. Scrolling the source moves the preview; a scroll you make in the preview (wheel, touch, keys, scrollbar) moves the source. Preview re-renders, the terminal's block bars and page re-renders never move the source.
- Switching views keeps your place: the line at the top of what you were reading stays at the top.
- **Double-click to edit**: double-clicking a block in the preview puts the cursor on its source line and selects the double-clicked word when the line contains it (inside a code block, the exact line). From Preview this opens Split, with the source line placed where the block was. The Board-only block bars (play, Run, Checked, Convert) are ignored.
- Board-only controls: the panes are still EasyMDE's `.editor-preview-side` / `.editor-preview-full`, so the terminal decorates them through `registerBlockAction` as before. Nothing is copied, and the controls never enter the Markdown.
- The toolbar keeps Preview (eye) and side-by-side. The side-by-side button still opens **full screen** side by side (a focus mode; the terminal dock tests depend on it). Leaving full screen with Esc while side by side lands in Split. F9 toggles Split.
- The side preview is now rendered on text changes only. EasyMDE re-rendered it on every CodeMirror `update`, which includes every scroll frame, so the terminal's block bars were rebuilt while scrolling.
- Non-live view: it already shows source and preview side by side; double-clicking `#report-preview` puts the cursor on the source line there too.

### Live updates from agents (added scope)

**Reproduction.** In the synthetic live fixture an outside write (temp file and rename, in place, and same-size in place) reached the editor in about 0.1 to 0.3 s in every state: Edit, Preview, full screen side by side, editor focused or not. The file watcher, the merge path and the client logic work while the update stream is healthy.

**Cause found.** The client reconnected the update stream only when `EventSource` reported an error. A connection that dies without closing (laptop sleep and wake, a network or Tailscale path change, a proxy dropping it) never errors: the page keeps a stream that delivers nothing, and every later change is missed until a reload. The server's `: keep-alive` comments could not reveal this, because EventSource never shows comments to the page. Reproduced with a loopback proxy that freezes open connections (nothing passes either way, nothing closes): on unmodified `board-v1.1` (`git archive 5e1b840`) the editor still showed the old text 20 s after the write; on this branch it caught up after 2.7 s (0.5 s test heartbeat). This matches "it only updates after Refresh" for a Board used over Tailscale from another machine. The production path itself was not observed (the running service was left alone).

**Fix.**

- Server (`app.py`): the stream starts with `event: hello` and `{"heartbeat": 5}` and sends `event: ping` every 5 s (`LIVE_HEARTBEAT`; `server.live_heartbeat` for tests) instead of an invisible comment. Older clients ignore both events.
- Client (`live-editor.js`): every event marks the stream alive; three missed heartbeats (about 16 s) count as dead and the stream is reopened. Every reopen rereads the report and says "Updated with changes saved elsewhere" when something changed. The tab becoming visible, window focus, `online` and a back/forward-cache restore reread the open report at once (and reopen a silent stream).
- Merge and conflict rules are unchanged: remote text is still applied only to a clean editor; a dirty one merges on its next save.

**Still not pushed live** (unchanged): only the open report file is watched. A new packet file, a packet's new main report, ledger changes and new reports reach the page through Refresh (below), the artifacts panel's own 4 s poll, or the Recent list's poll.

### Refresh without resetting the page (added scope)

- With a live report open, Refresh no longer blanks the page. It rereads the report at once (and reopens its stream), the artifacts panel reloads its list, and the Board data is fetched in the background (`/api/data?phase=complete&root_instance=...`; a server with a metadata writer answers with its ordinary full scan). The new data is applied in place: the editor session, its view, the CodeMirror and preview scroll positions, the window scroll, the terminal drawer with its tabs, and focus stay. A short "Refreshed" toast confirms it. If you are typing when the data arrives it waits ("New reports are ready...") like the other background loads.
- **Shift+click Refresh** reloads everything as before. Other views (dashboard, ledger, settings, the non-live editor) keep the full reload. A changed data root, an unexpected answer or a 409 falls back to the full reload; a busy portfolio scan or another failure shows a toast and leaves the page as it was. The button's tooltip says which one it does.
- Fixed on the way: a render takes the editor node out of the page and puts it back, which resets the scroll positions inside it. That never showed while the editor grew with its text; with fixed-height panes it would jump to the top on every background update. CodeMirror's position and the preview panes' are restored after each render, and re-rendering the preview keeps its first visible block in place (restoring the raw `scrollTop` drifted by the height of the terminal's block bars through the browser's scroll anchoring).

## Decisions for Ryu

1. **The last report is the last report shown**, including the one the Reports tab opens by default in a program. Alternative: only reports opened by an explicit click or link, which needs click tracking across several modules.
2. **Back to report sits in the top bar** (left of search): one link, no history list.
3. **Split is inside the page; the toolbar's side-by-side stays full screen.** That leaves two ways to get side by side, kept so nothing existing changes. Option: make the toolbar button open Split and drop full screen.
4. **Edit stays the default view** until you pick another, so nothing changes for anyone who never touches the control.
5. **Double-click** (not a single click) jumps to the source, so single clicks, text selection and the block buttons keep working. From Preview it opens Split rather than Edit, so the text you were reading stays visible.
6. **History became a panel under the bar.** In a stuck bar, History used to open at the end of the editor, off screen.
7. **Heartbeat 5 s, dead after three missed** (about 16 s); visibility and focus reread at once. Cost: one small event per open report every 5 s.
8. **In-place Refresh only on an open live report.** Elsewhere the full reload stays; refreshing every view in place is a possible follow-up.

## Tests and runs

New and changed tests: `static/tests/report-nav.synthetic.test.cjs` (8 browser tests, added to `npm test`; screenshots when `REPORT_NAV_SCREENSHOT_DIR` is set), `tests/test_live_api.py` (the stream test reads events; new `test_event_stream_sends_visible_heartbeats`), `tests/live_browser_fixture.py` (`LIVE_HEARTBEAT` environment variable).

- Sticky bar: after scrolling to the end, Terminal, Agent, History, Split and the status pill are on screen and not covered, in light, dark and dusk; the bar is opaque and sits under the top bar; History opens in view and closes on Esc; Terminal opens from the stuck bar and the bar stays clear of the bottom drawer; phone 390x844: bar at the top edge, all controls reachable, no horizontal overflow.
- Non-live: the Reports row with Terminal and Agent sticks; double-click in `#report-preview` selects `token33` on its source line with the editor focused.
- Views: Split inside the page (no full screen), panes side by side and inside the window, the stored value; 9 block bars and 9 Convert buttons in the side preview and none in the text; typing shows in the preview; scrolling the source brings the same line to the top of the preview; a wheel scroll in the preview brings its top line into the source; another report and a reload open in Split; Preview with 9 block bars; Edit; the toolbar's side-by-side still opens and leaves full screen.
- Double-click: from Preview a paragraph opens Split with the cursor and selection on `token30` on its line, focused, the line on screen, the stored view unchanged; a code block line (`echo loop-$i`); a block bar does nothing.
- Refresh: the same editor node and terminal instance, the drawer open, Split kept, window, editor and preview scroll kept, a new report appears in the list, the agent's appended text shows, no skeleton; Shift+click rebuilds the editor (still in Split).
- Back to report: hidden before any report and on the report; `Back to report.md` with the report route on the dashboard and Settings and after a reload; clicking returns; another report replaces it; deleting it and reloading the data hides it.
- Live updates (a proxy that can freeze connections, 0.5 s heartbeat): outside writes (rename and in place) show in Edit, Split and Preview, focused and not (12 writes); after freezing the stream, a write is caught up with the notice.
- Catch-up (default heartbeat): with the stream frozen nothing arrives; `visibilitychange` rereads the report; Refresh rereads it and keeps the editor node.

Runs on this machine (shared with other agents, load average 4 to 13), serially, `TMPDIR=/tmp/bbnav NODE_PATH=$PWD/node_modules CHROME_BIN=/opt/google/chrome/chrome node --require ./static/tests/isolate-home.cjs --test --test-concurrency=1 --test-timeout=300000 <files>`:

| Command | Result |
| --- | --- |
| `report-nav`, `live-editor`, `report-agent`, `review`, `sandbox-terminal`, `ui-redesign`, `integrated-workspace` synthetic tests in one run | 68 pass, 0 fail (8, 10, 6, 17, 18, 7, 2), 259 s |
| After the last changes (full Preview font, screenshot waits, a phone check for Back to report): `report-nav`, `live-editor`, `sandbox-terminal-filter` | 23 pass, 0 fail |
| `python3 -m unittest tests.test_live_api tests.test_live_editing` | 38 tests OK |
| Dead-stream reproduction (scratch script, frozen proxy, 0.5 s heartbeat) on `git archive 5e1b840` and on this branch | base: not updated after 20 s; branch: updated after 2.7 s |
| `python3 tests/safe_suite.py` | stopped after 167 of about 960 tests (it would pass its 30-minute cap on this loaded machine): 166 ok, 1 fail, `test_config.ConfigCliTest.test_main_forwards_explicit_acknowledgement`, a known `board-v1.1` failure listed in `BUGFIXES.md`. The Python changed here (the `app.py` stream and `tests/test_live_api.py`) is covered by the 38 tests above |

`npm test` as a whole was not run (about 45 files; one browser suite at a time on a shared machine); the files above cover what this branch touches.

Screenshots (synthetic fixture data, checked by eye):

- `docs/integrations/report-nav-bar-{light,dark}.png`: a long report scrolled to the end, the bar stuck under the top bar.
- `docs/integrations/report-nav-split-{light,dark}.png`: Split with the synced preview and the block bars.
- `docs/integrations/report-nav-back-{light,dark}.png`: the top bar with Back to report.
- `docs/integrations/report-nav-phone-light.png`: phone, the bar stuck at the top edge.

Regenerate: `REPORT_NAV_SCREENSHOT_DIR=$PWD/docs/integrations node --test --test-concurrency=1 static/tests/report-nav.synthetic.test.cjs`.

## Known gaps

- The production failure path (Tailscale Serve, sleep and wake) was not observed directly; the dead-stream mechanism was reproduced with a synthetic freezing proxy. If updates still stop after deploying, look at `/api/live/events` in the browser's network panel (a `ping` every 5 s) and at `journalctl --user -u bounty-board`.
- Packet-level changes (new packet files, a new main report, ledger state) still need Refresh; the live stream watches the open file only.
- Split's scroll sync maps block start lines; inside a very long paragraph or code block it interpolates linearly.
- Double-click selects the double-clicked word in the source only when that exact text is on the line; text changed by inline markup falls back to the start of the line.
- Only Chromium was driven (Playwright); Firefox was not. Sticky positioning and scroll anchoring are standard there.
- `tests/test_live_api.py` under `-W error::ResourceWarning` reports the fixture-preferences temporary directory at exit; the same happens on unmodified `board-v1.1` (recorded in `BUGFIXES.md`).

## Activation boundary

No service restart and no change to the running Board or `~/Shared`. Deploying the branch to the Board service is a separate decision.
