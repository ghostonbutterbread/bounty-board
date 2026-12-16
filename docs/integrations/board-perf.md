# Board performance

- Branch: `feat/board-perf`; base `c176366` (board-v1.1); target `board-v1.1`.
- Ryu (2026-12-15): "I would love optimization for this platform … make the load times quicker … especially because we have a
  ton of data … optimize every part of this application in terms of load times."

## Measured before (real data, `~/Shared`, 110 programs, 6,014 reports, 9,824 coverage questions)

| What | Before |
| --- | --- |
| `GET /api/data` (writer mode, as the service runs) | 5.3 s cold, 1.8 s warm; 19.1 MB of JSON, never compressed |
| Of the warm 1.8 s | report listing 1.19 s (the `os.walk` + `pathlib` walk alone 0.76 s for 8,039 files; `scandir` lists them in 0.06 s), coverage 0.37 s, ledgers 0.12 s, MapStore 0.11 s |
| Static files | ~1 MB of scripts and styles, no validator, downloaded on every load |
| Browser, dashboard shown (local / 40 Mbit, 30 ms throttle) | 2.7 s / 8.3 s, 21 MB transferred, every load |
| A large program's Coverage tab (pinterest, 3,050 questions) | one 1.7 s main-thread task: every question rendered with every field |

## What changed for the user

- The dashboard and workspace load in well under a second after the first visit: about 0.85 s on a local reload, about 1.7–2.2 s
  over a 40 Mbit, 30 ms link (was 8.3 s), with 3.4 MB transferred instead of 21 MB.
- A server restart no longer makes the first load slow: the caches fill in the background at start.
- Coverage and MapStore lists show their first 100 records with "Show N more" and "Show all"; every record stays reachable and
  "Open observation" still opens the right entry in later batches.

## Contract

- `read_cache.py`: `SignatureCache` (thread-safe LRU) and `memo(cache, key, paths, compute, cacheable=None)`. A value is reused only while every
  file it came from has the same device, inode, mode, size, mtime and ctime (`lstat`). It is never stored when a file changed
  within 2 s of the computation (timestamps are tick-coarse; a same-size rewrite in one tick would look unchanged) or while it
  was being computed. `PRESENCE` paths (SQLite `-shm`, which readers touch through a shared mapping) count by existence only.
- `app.py`:
  - `ledger_cached`, `map_entries_cached`, `coverage_cached`: the read paths only (`discover`, `/api/lane`, `/api/lane-reports`,
    Hunt, Recon intel, Primitives). Every write path and its read-back still call `ledger`, `map_entries` and `coverage`.
    Warnings a source produced are cached with it and repeated on every hit.
  - `reports()`: `_walk_reports` (one `scandir` per directory, strings, same entries and order as before: symlinks skipped,
    directories and files sorted, `onerror` per unlistable directory) and `_report_facts` (readable / generated navigation /
    generated report marker, read once per file version; an `OSError` read is not cached). Output is identical: on real data the
    branch and the running service returned byte-identical `programs` apart from the preview's separate N/A state.
  - `send_body`: gzip (level 3) for responses ≥ 1 KiB with a text, JavaScript or JSON type when `Accept-Encoding` admits it.
  - Static files: `static_assets.py` (`StaticAssets`, `accepts_gzip`). `index.html` stays `no-store` and gets `?v=<sha256[:20]>`
    on each local script/stylesheet link; a matching `v` is `immutable` for a year, anything else `no-cache` with an `ETag` and
    `304`. Files are still read through `read_file` on every request; only hashes and gzipped copies are kept.
  - `server.warm_read_caches()`: one background `discover` at start, called by `main()` only (not by test servers).
- `static/app.js`: `batched(id, items, renderItem)` for `recordList` and `observations` (100 per batch); `style.css` `.batch-more`.
- Docs: `BACKEND_API.md` (compression and caching headers), `README.md` (run section).

## Tests

| Run | Result |
| --- | --- |
| `python3 -m unittest tests.test_perf` | 16 OK: walk equivalence with the old `os.walk` walk (symlinked dir and file, dangling link, FIFO, `..md`, `.md`, `x.`, `A.MD`, nested order), `onerror`; memo reuse, same-size rewrite with the old mtime restored, same-tick rewrite under the default guard, change during compute, presence paths, LRU bound; cached ledger/map/coverage equal and follow changes, warnings repeated; report kind follows content; one read per file version; gzip only when accepted (`br, gzip;q=0.8` yes, `gzip;q=0, *` no); index versioning and `no-store`; immutable vs `no-cache`, `304`, a changed file answers `200`; PNG not gzipped; traversal 404; `Accept-Encoding` qvalues |
| `tests.test_hunt_map tests.test_primitives tests.test_recon_intel tests.test_perf` | 86 OK |
| `tests.test_backend … test_mapstore_detail` (14 modules) | 208 run, 1 failure: `test_real_bbh_metadata_write_on_disposable_fixture`, the real-BBH test the safe suite excludes (BBH `manual_hunter` now asks a CONFIRMED finding for "Attacker gets/needs/Proof"; unrelated) |
| `tests.test_config` | the known base failure (`artifact_root=/mnt/bounty` is mounted on this host); `serve_forever` is still called once |
| `static/tests/perf.synthetic.test.cjs` (new) | pass: 100 → 200 → 250 records, focus after Show all, "Open observation" on record 229, Coverage batches, `/api/data` gzipped, every script `?v=` |
| Latency/progressive browser files (7 files, 33 tests) | after the fix below: same 4 failures on the branch and on unmodified `c176366` (`workspace-latency-root`: `getByLabel('Program')` matches two elements, strict mode) |

| `tests/safe_suite.py` (full) | 1016 run, 26 skipped, 3 failures, all known on base: `test_config` acknowledgement (`/mnt/bounty` mounted), retention cached count, terminal stalled viewer |
| Full `npm test` files (`--test-timeout=180000`, `PLAYWRIGHT_BROWSERS_PATH`) | 361 tests, 351 pass, 10 fail: the 4 `workspace-latency-root` base failures above, and 6 in artifact-uploads, drafts, report-nav, report-packets, sandbox-ports, sandbox-terminal (settings page). Those six files rerun on unmodified `c176366` and on the branch: the same 5 fail on both; report-nav passed on the rerun (flaky). No branch-only failure |

A first run failed six latency tests: the fixture replaces `app.map_entries` with a two-argument barrier and the cached wrapper
passed three. The wrapper now calls `map_entries(lane, w)` when there are no extra fields, as before.

## Review 1 (independent, 2026-12-15) and fixes

No blockers. Fixed:
- Transient read failures were cached until the file changed (a locked rollback-journal coverage database, EMFILE, EIO):
  `memo(..., cacheable=)`; a source whose warning ends in `_unavailable_or_invalid` is read again next time (tests: a held
  `BEGIN EXCLUSIVE`, then rollback, returns the data; a mocked EMFILE ledger read is retried).
- The tests barely reached the cache (fresh fixtures are always inside the 2 s guard): new tests with the guard patched
  cover MapStore and coverage equality and change, a same-size update of a rollback-journal coverage database, WAL commits,
  a same-size report rewrite with the old mtime restored (ctime alone), extra MapStore fields cached apart, uncacheable
  values, and the guard really storing nothing. `tests.test_perf`: 23 OK.
- "Show all" collapsed on any re-render: expansion is remembered per program, lane and list (browser test: Refresh keeps
  250 records open).
- The warm-up used the configured root, the phased readers the canonical one: it now warms the configured root (writer-mode `/api/data`, how the service runs) and the canonical one when it differs (verification round nit).
- Every static 200 gzipped the file even when it was not sent gzipped: the gzipped copy is made only when sent.
- One strong ETag for gzip and identity bodies, and no `*` or `W/` handling: weak ETags; `If-None-Match` accepts `*` and
  weak tags.
- Memory: the warm caches hold 42.4 MB (tracemalloc after one real-data `discover`; 351 source entries, 5,882 report
  facts). Preview RSS 192 MB vs the service's 152 MB.

Verification by the same reviewer: all six accepted (the new tests fail against cache variants that ignore signatures,
ctime, or never store); the warm-up nit above fixed.

## Real data (read-only preview, :9101, probe-only fake BBH for writer mode, scratch HOME and state dir)

| What | After |
| --- | --- |
| `GET /api/data` | 1.85 s first (cold facts), then 0.40–0.47 s; 0.50–0.55 s gzipped to 3.35 MB |
| `discover` warm / JSON encode | 0.22 s / 0.16 s |
| Browser reload, dashboard shown | 0.85 s (`/api/data` 0.73 s of it; scripts from cache) |
| Throttled 40 Mbit, 30 ms | 2.2 s first visit, 1.7 s reload (was 8.3 s both), 4.0 / 3.4 MB |
| pinterest Coverage tab | no long task (was 1.7 s) |
| `/api/primitives` | 0.26–0.30 s warm (was 0.5–1.5 s) |

## Known gaps

- `/api/data` still sends every lane's coverage questions (11.6 MB raw, ~1.8 MB gzipped) because the writer-mode client has
  no lazy lane endpoint (`/api/lane` is off with a writer). Making coverage lazy is the next step if loads need to shrink further.
- The JSON encode (0.16 s) and gzip (0.13 s) run per request; a cached encoded response would need a whole-snapshot signature.
- Recon intel's JS-library timeouts on large libraries are handled on `feat/board-recon-map`.

## Activation

`app.py`, `read_cache.py`, `static_assets.py`, `static/app.js`, `static/style.css`: merge into `board-v1.1` and restart
`bounty-board.service` alone. Ryu's OK required.

## Decision

- 2026-12-15: Ryu: "ya" to merge `feat/board-perf`, `feat/board-gadget-quick` and `feat/board-recon-map` into `board-v1.1`,
  restart `bounty-board.service` and push `board-v1.1` to `origin feat/board-v1.1`. Deferred: see Known gaps.
