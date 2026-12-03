# Gadget chain cards

- Branch: `feat/gadget-chain-cards`, stacked on `feat/close-tag-age` (`2c81ee1`), target `beta`
  (local `board-v1.1`).
- Intent: skim gadgets by what they need and give, search by chain direction, and see a program's
  chains. BBH `beta` (`d509c511`) added `needs`/`gives`/`headline` to MapStore gadgets and
  backfilled 618 of them.

## Contract

- `primitives.py`: reads `needs`, `gives`, `headline` from the index (shape-checked, else `null`).
- `static/modules/primitives.js`:
  - card: needs → gives pill (first alternative, short host, "+N more"), title = headline or the
    title without a `D02 primitive:` prefix; collapsed by default, a click shows Needs/Gives with
    full hosts, Where, Grants, Still needs, Crosses, Chains with, Chain watch, promotion record
    and the note. Gadgets without chain terms show a one-line grants preview.
  - search keywords: `get <word>` (gives it or a building block: XSS = HTML injection, CSP bypass,
    prototype pollution), `<word> can` / `could` / `with <word>` (needs it or what it provides on
    its host, and gives something beyond it), plain `<word>` (both, grouped). Synonyms such as
    idor, takeover, 2fa. Other text stays a text search.
  - chain map when one program is selected: per-word get/uses counts, chains (a gadget's gives
    meets another's needs on a compatible host and the next one adds something), wanted
    capabilities (needed, given by no gadget there) with what each would unlock.
- Words and implications mirror BBH `agents/gadget_chain.py`; unknown words show raw.

## Evidence

- `tests.test_primitives` 17 OK; `primitives.test.cjs` 12 pass; `primitives.synthetic.test.cjs` 2
  pass (pill, collapsed/expanded, headline, keywords, groups, chain map, wanted, phone width).
- Full browser suite on `feat/close-tag-age`: failures only in files this change does not touch;
  compared against an unmodified `board-v1.1` run (see the merge commit).

## Activation

- Merge `feat/close-tag-age` then this branch into `board-v1.1`, push to `beta`, restart
  `bounty-board.service` (Python changed).
