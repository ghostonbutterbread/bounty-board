# Close-to-bug tag age integration dossier

- **Status:** review-ready
- **Owner:** Claude Code session for Ryushe
- **Branch:** feat/close-tag-age
- **Base commit:** c977b61
- **Intended integration target:** `board-v1.1` (pushed as origin `beta`)
- **Last updated:** 2026-12-02
- **Owning feature branch/ref:** feat/close-tag-age
- **Latest immutable recovery checkpoint:** the feature commit on this branch
- **Feature implementation commit(s):** the feature commit on this branch
- **Inspiration / canonical references:** Ryushe asked for the board to show how long each close-to-bug gadget has been tagged so stale ones stand out (BBH bbc16543 added the same age to goal plans).

## Intent

Make an untested close-to-bug tag visible as it ages.

## Implemented contract

- `GET /api/primitives` items carry `close_since`: the latest MapStore `tag_history` event that added close-to-bug, else the entry timestamp, else null; `null` for untagged gadgets. `tag_history` is read but not returned.
- Gadgets view: the close badge reads `Close to a bug · <N>d` (or `today`); at 14+ days it adds `· stale`, a warning style and a title asking to run the test or clear the tag. The close chip shows `<N> stale` when any are. The "Close to a bug first" sort orders tagged gadgets oldest tag first.
- Non-claims: nothing is written; the 14-day threshold is a view constant (`STALE_DAYS`).

## Evidence and review

- `python3 -m unittest tests.test_primitives` (16 OK), `static/tests/primitives*.test.cjs` (11 pass).
- Full Python safe suite: 957 run; 4 failures that also fail or flake on unmodified board-v1.1 (collaboration TMPDIR, config CLI, retention capacity, stalled viewer).

## Blockers and deferred work

None.

## Interruption / resume handoff

- **Exact resume point:** merge into `board-v1.1` with `--no-ff`, retire this dossier, push `board-v1.1:beta`, restart `bounty-board.service` (Python change), delete the branch.
