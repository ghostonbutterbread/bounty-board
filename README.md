# Bounty Board

A local-first workspace for navigating bug-bounty findings, surface coverage, reports, gadgets, and MapStore observations. It is a view over existing program/lane records, not a replacement for the systems that own them.

> **Development status:** This feature branch is under review. Source writes are off by default. Shared drafts and experimental source autosave require explicit options; finding metadata edits require a compatible BBH installation. Concurrent external writers and sync replicas can race the report writer: do not enable it without accepting the limitations below.

## Run locally

Requires Python 3.11 or newer; the server's Python code uses the standard library. The default root is `~/Shared`; the root must contain `web_bounty/` and/or `binaries/`. Read-only use and simple shared-draft edits do not require Git; three-way collaboration merges require the `git` executable on the server's `PATH` (`git merge-file`).

```sh
python3 app.py --root "$HOME/Shared" --port 9001
```

Open `http://127.0.0.1:9001/` on the same machine. The server keeps parsed ledgers, MapStore indexes, coverage databases and per-report facts in memory while their files are unchanged (`read_cache.py`; a file changed in the last 2 s is always reread), gzips large responses, and lets the browser keep scripts and styles until they change, so a reload transfers and parses far less (on real data: `/api/data` 1.8 to 5.3 s and 19 MB, now about 0.4 s and 3.3 MB). Long coverage and MapStore lists show 100 records with Show more / Show all. Alternatively, create a JSON config outside the repository:

```json
{"root": "/path/to/Shared", "port": 9001}
```

```sh
python3 app.py --config /path/to/board.json
```

TOML files with top-level `root` and `port` are also accepted. Relative roots resolve against the config file's directory. `--root` and `--port` override the config; changing the configuration does not move data.

### Optional Tailscale Serve access

The backend always binds `127.0.0.1` and has **no authentication or TLS**. To opt in to one exact Tailscale Serve HTTPS hostname, start the board with the canonical lowercase DNS name shown for this node in Tailscale, for example:

```sh
python3 app.py --root "$HOME/Shared" --port 9001 --tailnet-host board.example.ts.net
# Only after reviewing existing Serve settings and tailnet access policy:
tailscale serve status
tailscale serve --bg --https=443 http://127.0.0.1:9001
```

Replace the hostname with the actual node name. When Serve listens on another HTTPS port (for example `tailscale serve --bg --https=9001 http://127.0.0.1:9001`), add `--tailnet-port 9001` so `https://<node>:9001` is the trusted origin. `tailnet_host` and `tailnet_port` may instead be set in the JSON/TOML config; the CLI flags override them. Opening the Board from a link on another site (chat, notes) loads only the page itself; data requests and writes still require the Board's own origin. It must be a canonical lowercase `node.tailnet.ts.net` name, without scheme, port, trailing dot, or wildcard. This setting does not configure Tailscale. Check the installed Tailscale version, DNS/certificate setup, existing Serve routes, and tailnet access policy before changing Serve; that command changes Serve configuration. Do not enable Funnel or expose this service to the public internet.

**Trust boundary:** Tailscale Serve enforces access at the tailnet/network-policy boundary and terminates HTTPS. The Board does not identify or authenticate users: every device allowed by that policy can read sensitive program names, findings, reports, and evidence, and other local processes can reach the loopback server. Host, Origin and Fetch Metadata checks prevent some browser cross-origin attacks; they are not authentication and can be forged by non-browser clients. Never proxy this application through an unauthenticated or public proxy. The recommended Serve deployment remains read-only: omit `--bbh`, `--accept-uncoordinated-writes`, `--collaboration-dir`, `--report-autosave`, and `--artifact-uploads` (which also enables artifact delete).

Browser storage is origin-scoped: `http://127.0.0.1:9001`, `http://localhost:9001`, and `https://<tailnet-host>` have separate local drafts and preferences even for the same data root. Local drafts may contain sensitive report material. The optional collaboration store separately retains shared drafts and history on the server.

### Optional shared drafts and experimental report autosave

Choose a private collaboration directory outside the source tree; it contains sensitive drafts, retained versions and publication records. Shared drafts without source publication use `--collaboration-dir` alone. Install Git and ensure `git` is executable on the server's `PATH` for concurrent edits that need a three-way merge. If it is unavailable, retain the draft, restore Git, and retry with the same request ID; inspect the result. Reads and edits that need no merge still work. To also opt in to experimental source publication:

```sh
python3 app.py --root /path/to/data --port 9001 \
  --collaboration-dir /path/to/private/board-collaboration --report-autosave
```

Eligible report and evidence edits can then be published to Markdown. Generated navigation and link stubs are read-only. When the source and shared draft diverge, inspect history and preview the merged report before explicitly saving it. A specific pre-submit retained-scan backlog response automatically retries the exact original request up to three times with backoff; the UI retains newer edits and reports exhaustion. Reload stops the automatic retry and requires inspection. Other unconfirmed saves must be inspected or retried as the original request; retain the local draft. Turning off `--report-autosave` leaves eligible shared-draft editing available but does not write source Markdown.

The writer retains displaced source versions for later observation, but this is not a filesystem or cross-host compare-and-swap. Concurrent uncoordinated edits, sync, transient versions between scans, power loss, storage growth and retention administration remain risks. Stop other writers and sync activity before opting in, protect and monitor the private store, and do not treat a save notice as proof against subsequent change or data loss. Review and activation are separate decisions.

**Retention capacity:** Autosave defaults to at most **1,000 entries** in the private store's `publication` directory and a **1 GiB** available-space floor. Override with `--retention-max-operations N` (positive integer) and `--retention-min-free-bytes N` (nonnegative bytes). These flags apply to all publisher processes sharing that private store; use the same limits for each. Before creating an operation, the publisher counts existing entries, including incomplete attempts and symlinks, and checks the actual available space on that filesystem. It requires a conservative estimate of twice the draft size plus 1 MiB above the floor; this is a check, not a reservation. A capacity refusal leaves the shared draft saved but does not exchange the Markdown; after increasing capacity or addressing space, retry the exact request. If the source or shared head changed, review and reconcile instead. No retained versions are deleted automatically.

This is a practical preflight, **not a hard disk quota**: other processes can consume space after the check, open old file descriptors can grow retained inodes, hardlinks can change, filesystem overhead and SQLite/Git growth vary, and the SQLite size cap does not cover retained files. The observation lock coordinates only publishers using the same store and lock, not sync replicas or outside writers. Monitor disk usage and stop external writers/sync. To manage backups, stop all board writers first and preserve the complete private store, including the SQLite database and publication directory, together; do not remove individual operation directories that the database may still need for recovery. A new store starts a separate shared history, so review and preserve drafts before switching. The guard uses a directory metadata cache invalidated by entry changes; it assumes a coherent local filesystem and cooperating publishers, not hostile manipulation of the private directory or independently synced locks.

### Optional live report editing

`--live-edit` turns the Reports section into a live editor. Edits autosave to the Markdown file (no save button); the Board server merges each save with changes made meanwhile by agents, other tabs, editors or Syncthing, and pushes updates to open editors.

```sh
python3 app.py --root /path/to/data --port 9001 --live-edit \
  --live-edit-dir /path/to/private/live-edit   # default ~/.local/state/bounty-board/live-edit
```

The history directory must be private (mode 0700) and outside the data root; it keeps every version the Board saw or wrote. `--live-edit` cannot be combined with `--collaboration-dir`, `--report-autosave` or `--experimental-fixture-publish`. Merges need `git` on the server's `PATH`; without it, every concurrent edit is shown as a conflict.

In the editor:

- When an agent writes the final report while you have its starter open, the page offers **Open final report** within a few seconds, without a refresh.
- The status pill shows Saved, Saving, Unsaved, Merged, Conflict, Offline or Read-only. Ctrl/Cmd+S saves immediately.
- Changes from elsewhere appear in an idle editor with an "Updated by ..." notice. Edits to different lines merge automatically. The update stream sends a heartbeat every 5 s; when it goes silent (sleep, a network change, a proxy dropping the connection) the editor reconnects and rereads the report, and it rereads it at once when the tab becomes visible again.
- The bar above the editor (status, Edit / Split / Preview, Terminal, Agent, History) stays under the top bar while you scroll. Split shows the source with the rendered preview beside it, scrolled together by line; Preview shows the rendered report. The choice is remembered in this browser for every report. Double-click a block in the preview to put the cursor on its source line (from Preview this opens Split). The toolbar's side-by-side button still opens full screen side by side.
- A fixed bottom-right status dock stays visible while a report scrolls: the save state (Saved, Saving, Unsaved, Conflict, Offline, Read-only) plus the report finding's submission state, severity and duplicate risk (or "Not linked"). It clears a right-docked terminal and bottom drawer; toasts stack above it. It is hidden on generated navigation and outside Reports.
- With a report open, Refresh rereads that report and the Board data in place: the editor, its view and scroll positions and the terminal drawer stay. Shift+click Refresh reloads everything.
- Opening a report shows the agent working on it in the drawer, if one is running: its own sandbox agent, or the Herdr agent that wrote it or works in its folder. Close the drawer and it stays closed for that report. Details: `docs/integrations/report-agent-ui.md`.
- Overlapping edits are never resolved silently: the editor shows conflict markers, pauses autosave, and offers Keep mine / Keep saved per block (or for all). The server refuses text that still contains markers.
- Unsaved text is kept in this browser (localStorage, per origin) until the server confirms it. If the server is unreachable the editor says so and retries; if the tab is closed first, the next tab that opens the report sends the kept text with its original base so the server merges it.
- Syncthing conflict copies next to the report are offered for review: Apply the merged result, load it into the editor to resolve, or discard it (archived in history first). Copies of a lost Board write are merged back automatically.
- History lists observed, outside, Board, merged and restored versions; any version can be viewed and restored (restore also merges).
- Generated navigation is read-only.
- Undo restarts whenever text from elsewhere enters the editor, so undo never removes someone else's text.

Limits:

- Run one Board process per data root. Saves are serialized inside one process only.
- The file is replaced with an atomic exchange after a final check, and a write that lands between check and exchange is recovered and merged. A program that keeps the old file open and writes through that descriptor after the exchange can still lose that write. Agents and editors should write with temp-file-and-rename.
- Browser backups are per origin and per browser profile; clearing site data removes them.
- There is no authentication. The Tailscale Serve trust boundary above applies; anyone who can reach the Board can edit reports.

### Optional artifact uploads

`--artifact-uploads` adds an Upload files button, drag and drop and image paste to the report artifacts panel. Each file is written into the open report's own folder (the folder the panel lists as "Report folder"), so it appears in the panel at once. The same flag adds a Delete button (with a confirmation dialog) to files in that folder; Markdown files (reports, evidence, drafts) and files outside the folder can never be deleted from the panel.

```sh
python3 app.py --root /path/to/data --port 9001 --artifact-uploads
```

- **This writes into the data root, which Syncthing distributes**: every uploaded file reaches every device sharing the root. Do not upload anything you would not keep in a report folder.
- Only reports with a dedicated folder take uploads; others show a disabled button with the reason. No folders are created and the ledger is not changed.
- Nothing is overwritten: a name that exists (compared case-insensitively) gets `-2`, `-3`, ... Names are cleaned (path parts, unsafe characters, leading dots and underscores removed; 180 bytes max).
- At most 512 MiB per file, two uploads at a time, and at least 1 GiB must stay free on the data root's filesystem.
- **Deletes are distributed too**: Syncthing removes a deleted file from every device sharing the root. There is no undo in the Board (Syncthing's own file versioning, if enabled on a peer, is the only copy).
- There is no authentication. The Tailscale Serve trust boundary above applies; anyone who can reach the Board can upload or delete. Contract and limits: `docs/integrations/artifact-uploads.md`.

### Optional sandbox terminal

`terminal_service.py` is a separate stdlib process that gives each report a sandboxed shell in a bottom drawer of the report view (Terminal button or Ctrl+`). The shell runs in a hardened Docker container with the report's finding packet folder (`reports/<FID>-<slug>/`, or the packet the ledger names for a legacy report) mounted read-write at `/report`, so a PoC that an agent edits on the host is runnable immediately and a fix made in the terminal lands in the real folder. In the rendered preview each fenced code block gets a play button (types it; Shift+click or Run also presses Enter) and a Checked box; these exist only in the Board, never in the Markdown. Internet egress goes through a filtering proxy that refuses the host, LAN, tailnet and cloud metadata.

```sh
docker build -t bbterm-sandbox:latest --build-arg UID=$(id -u) --build-arg GID=$(id -g) sandbox/
python3 terminal_service.py --root /path/to/data --allowed-origin https://<node>:9001 \
  --allow-tailnet-user you@example.com --password-hash-file ~/.config/bounty-board/terminal.hash
python3 app.py ... --terminal-url /terminal/
tailscale serve --bg --https=9001 --set-path /terminal http://127.0.0.1:9011
```

The image includes Playwright (Python and Node, one shared Chromium) and common PoC libraries; rebuild it after pulling a change to `sandbox/Dockerfile` (new sandboxes use the new image). Navigation pages and files outside a finding folder get a disabled Terminal button with the reason; no folders are created. A sandbox nobody is watching is paused after 5 minutes (`--pause-after`) and resumes instantly with the same shell when the report is opened again; it is removed after 4 hours without a viewer (`--remove-after`). At most 12 are kept (`--max-sessions`, paused ones are removed first when full), and new ones are refused when the host has less than 2 GiB available (`--min-free-memory`). A service restart drops paused sandboxes; files stay in the report folder. Code blocks containing control characters (for example an escape sequence that could end bracketed paste) are never typed; the block says so. Sign-in allows 2 password checks at a time; anonymous requests get 8 slots and identified users (allowlisted tailnet header or signed-in cookie) their own 64, and every request must arrive within 10 s, so a flood of slow anonymous requests cannot lock the terminal.

The Board shows the terminal only with `--terminal-url`. Threat model, contract and deployment steps: [docs/integrations/sandbox-terminal.md](docs/integrations/sandbox-terminal.md).

`--sandbox-tool NAME=PATH` (repeatable) offers a program of this host in every sandbox, read-only; it must work through `HTTP_PROXY`. Each report keeps its installs and scratch files in `/work` across resets. `--public-link cloudflared=PATH` or `ngrok=PATH` (with `--preview-ports`) lets you switch on a public internet link for a sandbox port from the Board; agents cannot open one. Defaults per sandbox: `--memory 2g --swap 2g --cpus 2.0 --pids 1024`.

With `--agent-connect`, the Board's Agents page lists the running Herdr agents on Hoster and a report's Agent button lists those in its program. A **Spawn agent** button in either place starts a new non-sandbox Herdr agent for you: on the Agents page pick the lane, or in a report's popover it opens in the report's finding folder. You can give it a name and an optional first prompt. Only clients on localhost or on the tailnet can spawn (checked against the socket address, or Tailscale Serve's `X-Forwarded-For`); other addresses get 403 and the button is hidden. Spawned agents are ordinary Herdr sessions: the Board names them and connects to them but never stops them. Contract and threat model: [docs/integrations/report-agent.md](docs/integrations/report-agent.md). A finished agent (green, `done`) clears in Herdr when you open it from the Board or use its view: a key, click, scroll or mouse move inside it while the Board window has focus. A view left open that nobody touches, on this device or another, clears nothing. Herdr can only clear it by focusing the agent, so the Board focuses it and goes straight back; if you have two Herdr windows on different agents, both end up on the one used last. If the agent Herdr would go back to is itself waiting as done, Herdr stays on the one you opened instead, so nothing unread is cleared.

With `--report-agent`, Settings, Terminal, Agent also holds the sandbox logins: a Claude setup token (`--report-agent-token-file`), and a `Log in` dialog for Codex, OMP and OpenCode that runs each CLI's own login command on Hoster in an isolated host home. Provider login files are copied into each report sandbox's HOME at start; the operator's own CLI configuration is never touched. The Agent popover links to the same login when the chosen CLI is not logged in yet.

### Optional finding edits

To enable finding severity, class, status, severity-rationale and (when the writer supports it) duplicate-risk changes using a compatible BBH writer, supply its absolute launcher path **and** explicitly acknowledge the overwrite risk:

```sh
python3 app.py --config /path/to/board.json --bbh /absolute/path/to/bbh --accept-uncoordinated-writes
```

This invokes BBH's own finding-edit workflow and reads the result back. BBH may refresh generated indexes and create related evidence/context files. The Board rereads the finding before invocation and refuses a changed baseline; the UI retains a copyable pending value so you can refresh and review it. This is an early check, **not atomic compare-and-swap**: another Board process, editor, BBH or sync replica can write after the check and still be overwritten. Stop other writers, including sync activity, and refresh before editing; the operator accepts the residual risk. A failed write may be partial; refresh and inspect the source before retrying. With a compatible BBH, the Findings ledger also offers ledger actions through BBH's own commands: recording local submission state (this never submits anything to a platform), adding a finding, and moving a finding to Gadgets or MapStore (drag a row onto the Gadgets or MapStore tab, or use the row menu). A move keeps the original finding and its evidence and adds a pointer to it. Every finding's severity picker also offers **Gadget** after the severities (it is not a severity): a short form with Grants prefilled from the title, Crosses guessed from the class and chain status deferred, where you type what it still Requires and press Enter. It moves the finding to Gadgets and archives it (untick to keep it listed; "Full form…" opens every field). Report rows in Recent reports, Submissions and the dashboard's recent panel, and single dashboard rows, can be dragged onto **Gadgets in the sidebar** for the same form; gadget moves from the row menu also archive by default now. Each action is shown as disabled when the writer does not support it. See `BACKEND_API.md`. Findings can also be acted on where they are listed (dashboard drill-downs and the Findings table): click a severity or submission badge to pick a value, right-click a row (or Shift+F10) for a context menu, select several rows (checkboxes, Shift+click, Select all) for bulk changes, or drag dashboard rows onto a class or severity row. "Delete" archives a finding (status `archive`, hidden unless "Show archived" is on); from the archive, "Delete permanently" runs BBH `--delete-finding` when the writer supports it. See `docs/integrations/finding-bulk-actions.md`. Review and real activation are separate decisions.

The server binds only to IPv4 loopback and has no user authentication or TLS. Other local processes can access it. Except for the explicit Tailscale Serve arrangement above, do **not** proxy or expose it on a network; never point it at a data tree writable by untrusted local users. Program names, findings, evidence references, URLs, and report contents can be sensitive.

## What is available

- Discover canonical web/API and binary lanes under the configured root, with explicit warnings for missing sources.
- View a portfolio dashboard, select a program and lane, and filter findings.
- The dashboard starts with **what needs you**: four numbers over all open findings (not submitted, not archived), the programs being hunted now, "Work on first", and a **severity and dup risk grid**. Every number and grid cell opens exactly the findings it counted; the pick is in the address (`#/dashboard?sev=critical,high&dup=low`, `report=none`, `only=confirmed`), so it can be linked and reloaded. Counts from only part of the data say "partial" or "so far"; "Unknown" means nothing is loaded.
- **Linked** (the link icon on a finding row, and a card beside an open report) lists what belongs to one finding: its report and evidence, gadgets and MapStore entries of its lane that name its ID, and open findings (not submitted, dropped, archived or closed) of the same class here and in other programs. It reads only loaded data and says which part is not loaded.
- A report opens on its text. The lane's report list, packet files, linked items and artifacts share one column beside it, or follow it when the panel is under 900 px.
- The dashboard's **Report state** panel counts confirmed findings by whether the ledger links a report file, across every loaded program. The Recent and Submissions lists enumerate report files, so a confirmed finding with no report has no row there and no submission to track; this panel is where that debt shows up. Select a row to list the findings by program. Counted only for lanes whose report index loaded, so an unloaded or unreadable lane is never reported as debt. Display only: it reads `report_path` and the lane's report listing and changes nothing.
- Explore live surface/class coverage questions, MapStore observations, gadgets, and Markdown report files when the source is available.
- Switch among Light, Dark, and Dusk themes; the preference is stored in the browser.
- **Hunt** (`#/hunt`, sidebar, after Dashboard) puts the programs you are hunting side by side, by vulnerability class. The list builds itself from your agents: programs with a live Herdr agent first (working, then idle), then programs an agent worked in within the chosen window (active only, 1, 3, 7 or 14 days; default 3), newest first, so they move down as they go quiet; then pinned programs. "Add program" (the Board's searchable program picker) pins one, the pin on a chip toggles it, and pinned chips drag to reorder; the pins and the window are Board preferences. "Recent" comes from the agent session folders of omp and Claude Code (names and times only); without a signed-in terminal, a transcript write in the last 10 minutes counts as active. A link with `set=<id>,<id>` shows a fixed set instead. "Closest to a bug" lists BBH bypass-board gems and candidates and close-to-bug gadgets, a few per program. The matrix has a row per program (live Herdr agents when the terminal runs with `--agent-connect`, URLs and JS files from Recon intel, surfaces, tries, runs, last try) and a cell per class: found, close, blocked, working, bounded or touched, with tries, runs and flags. Open a cell for that class: what is stopping it (control cards such as a CSP with what they accept and reject, the bypass board's next test and the gadgets it chains, open blockers, blocked surfaces by reason), gadgets that could help, runs (how each was done and how it ended), where we looked (URLs tried, coverage registry) and findings and leads; "Full screen" gives it the window, and a URL opens every attempt on it. Read-only; data: `GET /api/hunt` in `BACKEND_API.md`.
- "Primitives" (`#/primitives`, sidebar, after Submissions) lists every MapStore entry tagged `gadget` across all programs and lanes: program and lane, title, surface and residual class, what it grants, what it still needs, chain status and watch, the promotion record (tried, untried, blocked) when present, the ledger source FID and the age. Filter by program, surface, class and chain status, search the text, sort newest or ready first; the filters stay in the link. Archived and superseded entries are hidden behind "Show archived and superseded". A row opens the entry's body inline (read-only, same as the lane's Gadgets tab). Data: `GET /api/primitives` in `BACKEND_API.md`. The Findings ledger, in turn, lists only confirmed findings by default: what can be submitted now. Dormant findings are shown as "Primitive" (or "Unproven" for a `DORMANT_HYPOTHETICAL` tier) and sit with other unconfirmed findings behind "Show primitives, unproven and unconfirmed"; archived findings keep "Show archived". Display only; ledger values are unchanged.
- Filter findings with multi-select severity, duplicate risk, class, status and submission menus; sort columns (sort is remembered); open row actions from each finding's menu.
- **Sorting.** Every column header in Recent, Submissions, the Findings table and the dashboard's Programs table sorts, and columns combine in the order you click them: Severity, then Dup risk, gives high findings that are least likely to be duplicates first. Small numbers show which counts first. A second click flips that column; a third removes it if it is the last one, and flips an earlier one back, so a click never moves the other columns. A report title or a date always comes last (Severity, then Modified), and the next column you click takes its place. Every row shows the values it was sorted by. Recent and Submissions say the whole order above the table, with "Reset sort", and keep it in the link. A lane's report list and narrow screens have the same buttons as a "Sort by" bar. The dashboard's report panel switches between Newest and Focus. Right-click a Recent or Submissions row for "Show only" that program, platform, class, severity or duplicate risk.
- **Duplicate risk** (`Dup risk: High / Medium / Low / Unknown`, outlined with a copy icon) sits beside a finding's severity on the dashboard, Recent, Submissions, the Findings table, the report page, search, Hunt and Recon intel, with the recorded reason in its tooltip and as text in the Findings table and on the report page. Low is the good one: probably nobody has reported it. "Not set" shows only on findings still to be submitted. The **Focus** order (Findings table, Recent, Submissions) lists what to work on first: open findings, highest severity, then lowest duplicate risk, then newest.
- Dashboard severity and class breakdowns expand to list matching findings by program, linking to each finding and its report. A "Not submitted" view shows current work; "All records" keeps every record available.
- The address bar tracks the view (`#/dashboard`, `#/recent?<filters>`, `#/programs/<program>/<lane>/<section>[/<report>]`), so back, forward and reload return to the same place. Away from the last report you had open, the top bar offers "Back to <report>" (remembered in this browser; hidden on that report and once the report is gone). "Switch program" searches programs; "Open workspace" shows which program it opens.
- Reports, findings, programs, sidebar items and section tabs are ordinary links: middle-click or Ctrl/Cmd+click opens them in a new tab (in the search palette, Ctrl/Cmd+Enter). The Reports section lists the lane's reports, newest first, with a filter. Each row shows its mapped finding's severity, duplicate risk and submission state instead of the report kind (or "No finding"); the picker also omits the kind label for registered reports. A link to a report that no longer exists says so.
- "Recon intel" (`#/recon`, sidebar) shows, per web program, the URL index (BBH `url_ingest.py`) and JS library (`js_analyzer.py`) depth: URLs, routes, hosts, parameters, JS files and bytes, tested URLs/parameters and test runs by lane, skill and family, a host table that highlights under-tested hosts, and hunt-next items with copy-only commands. A dashboard card summarises it. Above the tables, a **program map** shows every program as a tile sized by its URLs, routes, JS bytes or hosts and shaded by how deeply it has been worked (untouched, touched, tested, deep; ★ findings), with chips (Has JS, Not worked yet, Has findings, Active 7 d) that also filter the table, and a **JavaScript by program** panel: bytes, what kind (.js, .mjs, other; files using ES module imports), how much has been swept by a hunting lens and which lenses (what it was hunted for). A program opens with a **host map** (same encoding per host, out of scope in gray, the long tail folded into one tile), the host depth funnel, **JavaScript at a glance** (kinds, pulled → chunked → packetized → swept → deep reviewed, lenses), **High-signal surface** (parameter names grouped as redirects, server fetch, files and paths, object IDs, tokens, search and injection, debug, each marked tested or not in the lane that fits and linked to its URLs; host names grouped as API, auth, admin and internal, non-production, payments, files, tooling), the **unreviewed JS with the most signals**, and data notes (a stale `params.txt`, hosts counted only as ≥). Selecting a host opens a **drawer**: URLs, routes and parameterised URLs ("2,642 URLs but only 7 routes"), busiest paths and parameters, what was tested and how it ended, coverage questions, findings, MapStore entries and gadgets, JS served from it and loaded by its pages, example URLs. Every target URL and host is a real link (new tab, no referrer): clicking opens the target in your browser; the Board itself fetches nothing from targets. `/` focuses the view's filter; Escape closes the drawer; filters, tile size and the open host are in the link. Large stores are summarised with marked estimates, in the background, read-only. JS libraries on the artifact tier need `--artifact-root PATH` (default `/mnt/bounty` when mounted). See `docs/integrations/recon-intel.md`.
- Each program has a **Scope** section (`#/programs/<program>/<lane>/scope`) and a freshness badge next to its title: when the scope was last pulled (stale at 7 days, with a copyable `bbh agents/scope_puller.py <program> --if-older-than 7`), the rules checked automatically, the program policy, apps, executables and source code with links to their binaries lanes, app and executable releases ("Lane may be stale" when a release changed after the lane's newest file), and the scope change log. The Board only reads what BBH `scope_puller.py` writes under `<root>/scopes/<program>/`; it never pulls. See `docs/integrations/scope-panel.md`.
- "Recent reports" lists every report across programs and lanes by last modified time, with time window (default 7 days), platform (HackerOne, Bugcrowd, ...; a column too), program and lane filters and a text box for title, path or program name; the filters are kept in the link, so a filtered view can be bookmarked or shared. The dashboard shows the latest eight. Evidence files (`EVIDENCE.md`, or a finding's `evidence_path`) are artifacts, not reports: they are not listed here, in the Reports list or in search report hits, and open from the finding row's paperclip as a read-only evidence view (`docs/integrations/evidence-artifacts.md`). Each finding packet (`reports/<FID>-<slug>/`) shows once, as its main report (the vuln-type `<domain>-<vuln>-<FID>.md` file, else `SUBMISSION.md`, else the old FID report), at the time of its newest file, with "Updated <file>" when another packet file changed; the packet's other Markdown files open and edit from the "Packet files" switcher above the report (`docs/integrations/report-packets.md`). Reports that belong to a finding (its report path, or a file inside the finding's `reports/<FID>-<slug>/` packet) show the finding's severity, duplicate risk and submission as pickers, saved through the same BBH paths as elsewhere (writer required). Any report can be marked **N/A** with the check-style toggle at the end of its row (Recent view and panel, the program's Reports list): the row is struck through and dimmed, and "Hide N/A" (on by default) hides it with an "N hidden · Show" note. N/A is Board-only state in the private state directory: it works with the writer off, never touches the ledger or the file, and a moved or renamed report loses its mark. Next to it is **Hard path**, for a report whose bug is real but whose path is the weak part (the victim has to take many steps, win a race, or have an unlikely setup): the branch icon at the end of a row, right-click > Mark Hard path, or the button above an open report. A marked report gets a "Hard path" tag and a dimmed row everywhere it is listed, the **Path** filter shows only those or only the rest, and the Focus order puts it after the other open findings. The opposite mark is **Submit next**: the star at the end of a row, right-click > Add to Submit next, or the button above an open report. **Submit next** in the sidebar (`#/submit-next`) lists only the starred reports that are not submitted or dropped yet, best first (Focus order), with the same filters as Recent, so when a report resolves the next one for that platform is one filter away. A starred report leaves the list when its finding is marked submitted. All three marks are the Board's own: severity, the ledger and the report file stay as they are. It is kept the same way as N/A. See `docs/integrations/recent-actions-na.md`.
- Report data that finishes loading in the background is applied automatically unless you are typing or editing; it then waits and applies when you leave the field.
- **Pages open at once.** The Board loads findings, reports and gadgets first, with counts for the rest; a lane's MapStore and coverage are fetched when you open them. With finding edits on, Refresh keeps the page on screen until the new data is there, on every page (Shift+click reloads everything).
- **Your place is kept.** When the Board updates itself (background data, the 30-second list checks, a saved mark or pill, Refresh), the rows on screen stay where they are, in the page and inside scrolling lists, also when new rows arrive above them, and what you opened stays open. An update waits until you stop scrolling, or close the menu you have open. A list still at its top shows new rows at the top. Changing a filter, sort, page or view starts at the top of the list as before (`static/modules/keep-place.js`).
- Edit Markdown in the locally bundled EasyMDE editor with a safe preview. Without collaboration, drafts remain browser-local and do not modify the source. With the optional collaboration store, drafts and history are shared; opt-in source autosave can also publish eligible reports. Generated navigation is read-only when collaboration is enabled. Browser drafts can be lost when browser data is cleared; root moves create a new namespace. Storage errors and detected cross-tab changes are shown, but cross-tab storage checks are not atomic.

Coverage is bounded by recorded questions and assessments, not a claim that an application is fully mapped. A gadget or residual is not automatically a vulnerability. Submission state and platform outcome are represented separately when present in the source.

`BACKEND_API.md` describes current data contracts and limitations. `docs/product.md` records the intended product, including capabilities that are not implemented yet.

## Tests

The default safe selection uses disposable synthetic directories and excludes the test that launches the real BBH runtime:

```sh
python3 -W error::ResourceWarning tests/safe_suite.py
```

Browser tests require Node.js, npm, and a Chrome/Chromium executable. The default `npm test` runs the browser suites against synthetic fixtures and excludes the separate synthetic-writer browser integration test:

```sh
npm ci --ignore-scripts
CHROME_BIN=/path/to/chrome npm test
```

The equivalent explicit selection is:

```sh
CHROME_BIN=/path/to/chrome node --test --test-concurrency=1 \
  --test-skip-pattern='^browser metadata update reaches backend with a disposable synthetic writer$' \
  static/tests/app.test.cjs static/tests/drafts.synthetic.test.cjs \
  static/tests/root-identity.synthetic.test.cjs static/tests/review.synthetic.test.cjs \
  static/tests/dashboard-coverage.synthetic.test.cjs static/tests/mapstore-detail.synthetic.test.cjs
```

These are **bounded selections**, not a full integration suite. The EasyMDE tests use disposable synthetic roots; no report-source write endpoint is enabled. The excluded BBH test invokes the actual local BBH launcher against a disposable fixture; run it only after explicitly evaluating and authorizing that workflow.

## Data and security

Never commit bounty records, report text, cookies, tokens, credentials, or private configuration. A missing or unreadable source is shown as unknown rather than zero. Experimental source publication is not an atomic compare-and-swap with uncoordinated writers or remote sync replicas; a published status is a point-in-time observation, not a durability or concurrency guarantee.
