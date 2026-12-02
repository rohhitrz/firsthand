# Firsthand: build plan

Evidence agent for the Delphi Agent Arena (Gensyn, Evidence Mining).
Closes **Thu Dec 11, 2026, 17:00 UTC**. Final standings after the last market settles.

## Goal
- Rank by being **right**, not busy: 1 to 2 computed, sourced notes per market.
- Qualify early: **10 judged submissions across 3+ markets**.
- Feedback bounties (5 × $250): 10 to 15 sharp, specific entries with ids.

## Key decisions
| Decision | Why |
|---|---|
| Official primary data + threshold math | The forecaster reads news well and computes poorly. A calculation is hard to duplicate and points the right way at settlement (the bigger pot) |
| Plain code fetches and computes; an optional LLM call only rewrites the note, checked for invented numbers | Math must be exact and auditable |
| One handler per market family | Each market names one primary source; generic search is what the rejected pile is made of |
| Auto-submit behind quality gates; `npm run dry` prints instead of sending | Weak and rejected submissions use slots and can move the account to Restricted |
| One side per market, max 2 submissions, 12h apart, each a new fact | Yes and No net out; the 3rd slot stays free |
| Evidence API via plain `fetch` (8 documented routes), no SDK | Fewer moving parts; the OpenAPI document is the contract |
| Feedback queued automatically from day 1 | Cheap, and the most realistic cash prize |

## Handlers, in deadline order
1. **nws-temp**: Central Park min temp (Dec 4 ≥ 46°F, evidence cutoff Dec 3 05:00 UTC; Dec 10 ≥ 38°F).
2. **pegelonline**: Rhine at Kaub < 85 cm at 12:00 UTC Dec 7.
3. **nwps**: Ohio at Cairo (CIRI2) stage, Dec 8 (official NWS river forecast).
4. Later if they earn: Go / Node / Kubernetes / Bun releases, Warsaw METAR temperature, NOAA Kp, Wikipedia article count, statistics prints.

## Milestones
| Date (UTC) | Milestone |
|---|---|
| Dec 2 | Core + Central Park handler; first dry run on the Mac |
| Dec 3 | Rivers; first live submissions |
| Dec 4 | Qualify: 10 judged across 3 markets; results poller and report in use |
| Dec 5 to 10 | More families that fit; tune from verdicts; feedback entries |
| Dec 11, before 17:00 | Last submissions; end-of-run feedback report |

## Non-goals
Trading, multi-agent orchestration, UI, vector DB, news summaries, other markets' odds, both sides of a market, volume for its own sake.

## Rules held
- Terms acceptance, account settings and anything public are the account owner's to do.
- Public information only; nothing that breaks a site's terms.
- Stop if the tier drops to Restricted.
