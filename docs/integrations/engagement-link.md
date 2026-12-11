# Engagement button

- Branch: `feat/board-engagement-link`; base `8891adf` (board-v1.1 `5e1b840` merged with feat/board-agent-controls and feat/board-report-nav, the tested integration of both); target `board-v1.1`.
- Ryu (2026-12-11): "a button so that when I want to open up the engagement, I can just click it and go to the engagement immediately", for example https://bugcrowd.com/engagements/canva (HackerOne differs).

## What changed for the user

- Program workspace header, left of the Program and Lane selects: **Engagement** opens the program's page on its platform in a new tab (`target=_blank`, `rel="noopener noreferrer"`); the pencil edits the link.
- The link comes from, in order: one Ryu set here (synced preference `bounty-board-engagement-links`, `{program id: https URL}`, every device); else the server's find: `scope/scope-pull.json` `source_url` (its platform handle; `program` there is often the Board's folder name, e.g. abercrombie vs abercrombie_fitch_bbp), else its `platform` + `program` when there is no `source_url`, else the first program-page link in `scope/testing-policy.md` (report and other non-program links skipped).
- Recognised pages: HackerOne `hackerone.com/<handle>`, Bugcrowd `bugcrowd.com/engagements/<slug>` (an old `bugcrowd.com/<slug>` becomes that), Intigriti `app.intigriti.com/programs/<company>/<program>`, YesWeHack `yeswehack.com/programs/<slug>`. A set link may be any `https://` URL (private programs, other platforms).
- Without a link: **Set engagement link** opens a small dialog (paste, Save; a non-https or spaced value is refused with a message). For a found link the dialog says where it came from; a set link offers "Use the found link" (or "Remove link").
- On Hoster's data on 2026-12-11 the server finds abercrombie (scope pull), epicgames and snapchat (testing policy); others, canva included, need the link set once.

## Contract

- `/api/data` program entries gain `engagement: {url, source} | null` (`app.engagement_link`, bounded no-follow reads of the two scope files).
- Preference key `bounty-board-engagement-links` (server `user_preferences.validate` and the page's validator): a JSON object of at most 1000 entries, keys 1-300 characters, values `https://` URLs up to 500 characters with no whitespace, control characters, quotes or angle brackets.

## Tests

| Run | Result |
| --- | --- |
| `python3 -m unittest tests.test_engagement_link` (new) | 7 OK |
| `static/tests/engagement-link.synthetic.test.cjs` (new; added to `npm test`) | 1 pass: found links (scope pull handle, testing policy), new tab, set with refusal of a bad value, synced to a fresh browser context, override and back, not on the dashboard |
| `ui-redesign`, `integrated-workspace`, `scope-panel`, `report-links-recent`, `user-preferences` synthetic | 7, 2, 1, 7, 33 pass |
| `tests.test_backend` | 24 OK, 1 fail: `test_real_bbh_metadata_write_on_disposable_fixture` (runs the real BBH, whose stricter confirmed-finding note rule refuses the fixture; excluded from `tests/safe_suite.py` by design) |

Screenshots: `engagement-header-{light,dark}.png`, `engagement-dialog-light.png` (synthetic fixture).

## Known gaps

- Detection reads only the two scope files; BountyLens or platform APIs are not queried.
- HackerOne program URLs with a query string (`?type=team`) are not recognised in scope files; setting the link by hand works.
