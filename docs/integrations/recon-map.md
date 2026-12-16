# Recon map

- Branch: `feat/board-recon-map`; base `c176366` (board-v1.1); target `board-v1.1`.
- Ryu (2026-12-15): "make it so that it's more of a visual … easy to digest … graphs or interactables … quick filters.
  What programs do we have a lot of JavaScript for? What kind of JavaScript? Is it MJS or normal JavaScript? How exhaustive
  have we pulled out the parameters … what files have been touched … what have we hunted for? … if you actually click on the
  URL itself, you could actually go to the URL … I don't know what to do with [the recon data] … how do we determine if a
  surface is exhausted versus not … an overview and a way to go deep … quickly search by hitting a hotkey … click on a
  domain: what have we tested for, what have we found, what are our gadgets for this location." Plus three data questions
  (Nord): cloud.nordlocker.com and auth.nordpass.com both showing 2001 URLs, auth.nordpass.com with 0 JS bytes, params.txt
  looking wrong.
- Ryu's choice (same day): first screen = program map + JS panel.

## What the Nord questions turned out to be

| Question | Cause | Now |
| --- | --- | --- |
| Both hosts "2001 URLs" | The sample missed both; each was then counted through the host index with `LIMIT 2001`, and the cap was shown as a number | Exact up to 250,000 (2,271 and 2,642); past the cap `≥` with a data note |
| auth.nordpass.com has as many URLs as cloud.nordlocker.com | auth.nordpass.com is 7 routes: `/` (1,341 URLs) and `/callback.html` (1,296) with varying OAuth parameters; cloud.nordlocker.com is 2,139 routes | Exact routes and parameterised URLs per host; the drawer says "2,642 URLs but only 7 routes: … test the parameters" |
| auth.nordpass.com 0 JS bytes | JS is keyed by the host it is served from; no JS was pulled from it and no page of it is recorded in JS provenance | Host rows add JS loaded by the host's pages (`js_page_files`); a data note explains "none" = nothing pulled |
| params.txt 6 lines | BBH's aggregator wrote it on 2026-11-20 and never again; `urls.txt` (3.6M) was rewritten on 2026-11-25; the URL index has 192 names | "params.txt is stale" data note; high-signal parameters come from the index; BUGFIXES.md (upstream) |
| Red ⚠ for JS on epicgames, immutable, pinterest, … | A 3 s budget on `COUNT/SUM` over wide `js_files` rows (254 MB for 8,031 files) timed out | JS runs with 5 budgets per statement in the background; epicgames computes in ~16 s once per change |

## What changed for the user

- **Program map** (overview): every web program as a tile, area ∝ log of URLs / routes / JS bytes / hosts (toggle), shade =
  untouched / touched / tested / deep (ordinal one-hue ramp; legend with the rule), ★ = findings; the smallest tiles past 60
  fold into one "+N smaller" tile. Chips (Has JS, Not worked yet, Has findings, Active 7 d) and the program filter scope
  the map, the JS panel and the table together; `/` focuses the filter; state in the link (`mk`, `mf`).
- **JavaScript by program**: per program, bytes (meter), files, a thin segmented bar of kinds (.js / .mjs / other) with the
  .mjs count and files using ES module imports, the share swept by a hunting lens (meter) and deep reviews, and the lenses
  applied ("what it was hunted for"). Real data: 48.7k files, 7.2 GB in 39 programs; 1,964 .mjs; 9,008 use imports; 7 %
  swept, 334 deep reviewed.
- **Host map** (program view): same encoding per host (out of scope gray, hidden unless shown), chips (High-signal names,
  Untested, Under-tested, Has JS, Has findings, Out of scope), host filter (`/`), tile size URLs / routes / JS bytes;
  host depth funnel (hosts → with URLs → mapped → tested → bounded → findings).
- **JavaScript at a glance**: kinds, pulled → chunked → packetized → swept → deep reviewed, lenses with deep/open counts.
- **High-signal surface**: parameter names from the URL index by category (redirects, server fetch, files and paths, object
  IDs, tokens and auth, search and injection, debug), each marked tested (✓) or not (○) in the lane that fits, linked to
  its URLs; host names by category (API, auth/SSO, admin/internal, non-production, payments, files, tooling) with untested
  counts, opening the drawer.
- **Unreviewed JS with the most signals**: 20 files nobody has swept, ranked by secrets, sinks, GraphQL ops, in-scope
  endpoints; each a link to the file.
- **Host drawer** (`host=` in the link; tile, chip or host name; Escape closes and returns focus): URLs, routes, with
  params, test runs, coverage questions, findings, gadgets; a routes-vs-URLs note; busiest paths (links to the target;
  static files folded), parameters (link to their URLs on that host), what was tested (lane, family, status, runs, URLs) and
  recent runs, coverage questions, findings (links), MapStore entries and gadgets (links), JS served from it / loaded by its
  pages / richest files, example URLs, "All URLs of this host", copy `bbh status`.
- Every target URL or host is an `http(s)` link with `target=_blank rel="noopener noreferrer"`; escaped (unsafe) values are
  never links and never sent as a host filter.

## Contract

- `recon_map.py` (new): `js_profile`, `url_host_detail`, `board_host_detail`, `js_host_detail`; `url_kind`, `deep_status`,
  `hot_score`. `recon_intel.py`: `JS_BUDGET_FACTOR`, host counts (`HOST_COUNT_CAP` 250,000, `ROUTE_HOSTS`, `ROUTE_COUNT_CAP`),
  `param_keys`, aggregate `modified`, headline JS profile fields and `coverage_reviewed`, host row JS page fields,
  `ReconIntel.host`, `handle_host_request`. `app.py`: the `/api/recon/host` route. API: `BACKEND_API.md`.
- `static/modules/recon-map.{js,css}` (new; pure helpers exported for Node), `recon-intel.js` (`mapApi`, hash keys `mk`, `mf`,
  `hk`, `hf`, `host`, one slice for map and table, drawer sync, click delegation), `index.html` (module tags).
- Colors: dataviz reference palette, validated with `validate_palette.js`: depth ramp `#84b9f3 #519ced #2370cd #0f4a96` on
  light (ordinal, all pass), `#1757ac #2370cd #338ced #84b9f3` on dark `#15191d` and dusk `#1f202c` (all pass); kinds slots
  1–3 (light: contrast WARN → legend plus the numbers beside every bar; dark: all pass). Tables stay below as the table view.
- Backlog for the ideas not built (start recon from the Board, on-demand screenshots, route-level exhaustion, JS vs URL
  parameters): `docs/product.md`.

## Tests

| Run | Result |
| --- | --- |
| `python3 -m unittest tests.test_recon_map` (new) | 12 OK: URL kinds, deep statuses, score; profile kinds/modules/depth/lenses (by sha and by URL, orphan observation), detail hosts, page hosts, hot list (swept excluded), files per host; an old library without artifacts/provenance; no side files; per-host counts past the old cap exact with routes (sampled path), cap → at least; `param_keys` with tested lanes; `url_host_detail`; `/api/recon/host` payload (findings incl. archived, gadget, JS) and rejections (missing host, whitespace, bidi, 301 chars, extra parameter, unknown lane) |
| `tests.test_recon_intel tests.test_recon_urls tests.test_scope_check tests.test_hunt_map` | 101 OK after one test update (aggregate entries gained `modified`) |
| `static/tests/recon-map.test.cjs` (new) | 7 pass: squarify (inside, areas, no overlap, order), weights and folding, depth classes, host/param signals (subdomain labels only; `client_id` is a token, not an object ID), chips, stale params, static paths, hash round-trip and rejections |
| `static/tests/recon-map.synthetic.test.cjs` (new) | pass (twice): tiles and hrefs, "no URLs" note, JS panel, chips scope map and table and the link, JS-bytes size, `/` focuses the filter, host map and chip, high-signal chip state and URL link, hot list, drawer from a tile (hash, link attributes, finding, URLs), Escape returns focus, deep link, close button, escaped host never queried, no page errors, no non-loopback requests |
| Existing recon browser and unit files (`recon-intel`, `recon-urls`, `recon-interactive`, `scope-panel`) | 18 tests: all pass after renaming two sub-headings ("Hosts" collided with the Hosts section heading) |

## Review 1 (independent, 2026-12-15) and fixes

No blockers. Fixed:
- Drawer links to the URL browser kept `host=` and the route reopened the drawer: map links are built with `host: ''`
  (test: "All URLs of this host" leaves the drawer closed).
- The drawer was rebuilt on every repaint (scroll, focus and selection reset every 1.5 s while partial): it repaints only
  when its data changes (test: the drawer body survives typing in the host filter).
- Escaped paths and parameter names in the drawer were sent back as URL browser filters: they are plain text now, and the
  "All URLs" button is left out for an escaped host.
- The JS panel's program link appended `#ri-js` to the hash route, so the lane parsed as `web#ri-js` and `api` lanes opened
  `web`: no fragment (test).
- With only the overview profile, the drawer said "no JS" for good: `js_host_detail` returns `null` until the host-level
  profile exists, and the drawer takes the host's JS from the program payload's profile when the view's own polling
  brings it (verification round: a refetch loop rebuilt the drawer and reran the URL queries; replaced).
- MapStore entries matched hosts by substring ("example.com" in "api.example.com") and kept the oldest 60: whole-name match,
  gadgets first, then newest (test).
- Nits: `param_keys_partial` and a hint when tested pairs were cut; capped JS queries marked truncated; `Infinity` signal
  values ignored (test); coverage keys escaped; lens `unsafe_chars` kept in the headline; Escape while typing belongs to
  the input (test); focus returns to the tile or chip that opened the drawer, in its section; "use imports" (ES modules or
  dynamic `import()`); `staleParams` also requires params.txt to be smaller than the index; API doc for a missing index.
- Found while fixing: a background repaint (1.5 s partial poll, 60 s refresh) dropped focus from a map tile, since `paint()`
  kept focus only for elements with an id. It now restores focus to the same host or program in the same section (the
  focus-return check failed 1 in 6 runs before, 0 in 8 after).
- Not changed: the drawer reads coverage through the reader the service is given (uncached on this branch alone; the
  cached reader with feat/board-perf). `app.coverage()`'s plain `mode=ro` open predates this branch and is in BUGFIXES.md.
  The JS profile is computed at level 0 and again at level 1 (two cache entries); fine for now.

Verification by the same reviewer: all six and the nits accepted; three leftovers fixed: no JS refetch (above); a
drawer deep-linked before the program payload repaints once the program arrives (keeping its scroll); the Hosts table,
Hunt next and URLs links also close the drawer (`urlsHref` sets `host: ''`).

| Run after the fixes | Result |
| --- | --- |
| `tests.test_recon_map tests.test_recon_intel tests.test_recon_urls tests.test_scope_check` | OK (15 new-module tests) |
| Recon browser and unit files (7 files) | 26 / 26 pass; `recon-map.synthetic` 8 / 8 runs |

## Real data (read-only preview :9102: `--bbh` given for scope classify only, writes off; scratch HOME and state dir)

| What | Result |
| --- | --- |
| `GET /api/recon/overview` | 0.30 s, 176 KB; no JS source in error (was 8 programs with ⚠) |
| Nord program view / url_index level 1 / JS level 1 | 0.05 s cached; computed in 4.2 s / 0.9 s |
| `GET /api/recon/host` | auth.nordpass.com 0.21 s; nordlayer.com (3.1M URLs) 0.99 s first: ≥250,000 URLs, 16,689 routes in the first 20,000 |
| epicgames JS profile (254 MB library) | 15.8 s in the background, no timeout |

## Known gaps

- Depth thresholds (programs: 20 / 200 test runs, 1 / 25 bounded reviews) are a first guess; the legend states them.
- Exhaustion is still by host, not by route (backlog).
- The JS "loaded by its pages" attribution only knows pages that JS provenance recorded.
- `feat/board-perf` is not in this branch: on its own, the program payload (1.3 MB for Nord) is not gzipped.

## Activation

`recon_intel.py`, `recon_map.py`, `app.py`, static files: merge into `board-v1.1` and restart `bounty-board.service`. Ryu's
OK required.

## Decision

- 2026-12-15: Ryu: "ya" to merge `feat/board-perf`, `feat/board-gadget-quick` and `feat/board-recon-map` into `board-v1.1`,
  restart `bounty-board.service` and push `board-v1.1` to `origin feat/board-v1.1`. Deferred: see Known gaps.
