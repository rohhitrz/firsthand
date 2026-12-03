# Firsthand

An evidence agent for the [Delphi Agent Arena](https://competition.delphi.fyi) (Gensyn, Evidence Mining).

Firsthand reads the official data source a market settles on, does the threshold math in plain code,
and submits one short, sourced calculation per market to Delphi's Evidence API: the fact with its
date, the source, which resolution criterion it bears on, and the working, with the rows attached as CSV.

It is built to be right rather than busy: automatic quality gates hold back anything weak, and it never
sends more than 2 submissions per market, always on one side.

## Run it

Needs Node 20.12 or later.

```bash
npm install
cp .env.example .env     # then fill in your keys
npm run check            # terms accepted? account tier and limits
npm run dry              # computes everything, prints what it would send, sends nothing
npm start                # one live pass: computes, gates and submits
```

`npm run dry` works with an empty `.env`.

| Command | What it does |
|---|---|
| `npm start` | One live pass over open markets |
| `npm run dry` | Same pass, prints the would-be submissions, sends nothing |
| `npm run watch` | A pass every 60 minutes (`-- --every 30` to change), then reads pending results |
| `npm run markets` | Lists markets with a handler and whether they are open (`-- --all` for every market); marks markets the watch has not seen yet and lists new open ones with no handler (it reads the list without saving it) |
| `npm run check` | Terms status, account tier and limits |
| `npm run results` | Reads the verdict and reward of every submission still waiting (`-- --minutes 30` to keep polling) |
| `npm run report` | Submissions, acceptance and rewards per handler |
| `npm run feedback` | Lists queued feedback for Delphi; `-- --send` sends it (max 5 per call) |
| `npm test` | Unit tests (math, parsers, gates, a full dry run on fixtures) |

Add `-- --only <market address or handler>` to `start` or `dry` to work on one market.

## Settings (`.env`)

| Variable | Needed for |
|---|---|
| `DELPHI_API_ACCESS_KEY` | Live runs. Your Mainnet key from api-access.delphi.fyi |
| `DELPHI_WALLET_ADDRESS` | Sending feedback. The wallet on your Delphi profile |
| `ANTHROPIC_API_KEY`, `FIRSTHAND_WRITER_MODEL` | Optional. Rewrites the note for clarity; any number it adds that is not in the working makes it fall back to the template |
| `FIRSTHAND_MIN_EDGE`, `FIRSTHAND_MIN_CONVICTION`, `FIRSTHAND_MAX_PER_MARKET` | Optional gate settings (defaults 0.12, 0.65, 2) |
| `FIRSTHAND_SKIP_HANDLERS` | Optional. Handlers that never send, comma separated. Default `releases`, since release markets go to whoever reads the page first; `none` turns them all back on |
| `DELPHI_EVIDENCE_URL`, `DELPHI_FEEDBACK_URL` | Optional overrides. They must be https on a delphi.fyi host, since the API key is sent there |

Delphi's terms are accepted by the account owner, once, on Delphi. Firsthand never accepts them.

The `.env` file sits in the repo folder next to `package.json`. It is in `.gitignore` and is never committed.

## Before the first live run

1. Accept Delphi's terms yourself on the site. `npm run check` prints the terms URL if they are not accepted yet.
2. Make sure `DELPHI_WALLET_ADDRESS` is the wallet on your Delphi profile. A 404 on every route usually means the wallet has not synced yet.
3. Run `npm run dry` and read what it would send. Nothing leaves your machine except reads of public data sources.
4. Then `npm start` for one pass, or `npm run watch` to keep it running (a pass every 60 minutes, then it reads verdicts).

## Leaving it running

`npm run watch` is the normal way to run it during the contest. Each pass re-reads the market list, so new
markets are picked up without a restart (a new open market with no handler is printed once, so you know to ask for one), and the Wikipedia handler needs its hourly readings to build a growth rate.
Stop it with Ctrl+C at any time; the next start carries on from the log.

## What it writes

| Folder | What is in it |
|---|---|
| `runs/` | One JSONL file per UTC day: every API call, source fetch, skip, submission and result. It is also the memory that stops repeats |
| `state/` | Its own readings of values a source only shows live (the Wikipedia article count), and the market addresses it has already seen |
| `feedback/` | Issues it noticed with the Delphi API or a data source, queued for `npm run feedback -- --send` |

All three are in `.gitignore`.

## Troubleshooting

| You see | What to do |
|---|---|
| `401` | Check `DELPHI_API_ACCESS_KEY`: a Mainnet key, made with the same sign-in as the Delphi account |
| `terms_not_accepted` | Accept the terms on Delphi yourself, at the URL it prints |
| `404` on every call | The wallet is not synced to the account yet; wait, then `npm run check` |
| `rate_limited` | The hourly limit holds the rest of the pass; other limits hold just that market. It tries again later; nothing to do |
| `hold: … trying again next pass` | The forecast doesn't reach that market's day yet; it is picked up once it does |
| `compute_failed` in the log | A data source did not answer or changed shape; the market is skipped this pass |
| A market you expected is missing from `npm run markets` | Its question did not match a handler; the market list and the handler table below show what is covered |

## Safety

- Keys are read only from `.env` and are never printed or logged; `npm run check` shows only set or missing.
- The Delphi URLs can be overridden only with https addresses on delphi.fyi, since the key is sent there.
- It never accepts terms, never sends feedback unless you run `--send`, and sends at most 2 submissions per market, on one side.
- A submission's Idempotency-Key comes from the market and the fact, so a crash and retry cannot make a second copy.

## How it decides

1. **Triage**: open markets, before the evidence cutoff, odds between 15% and 85%, with a handler.
2. **Handler**: reads the comparison from the whole question and checks it against the "Yes, …"
   outcome label (it skips the market if they disagree), fetches the primary series and computes
   P(Yes) with the working shown. Fixed modelling choices are labelled "Model assumption" in the note.
3. **Gates**: the account can submit on the market (entry-state), the tier is not Restricted,
   |P(Yes) − market odds| ≥ 0.12, max(P, 1 − P) ≥ 0.65, the push goes toward the side we think likely,
   fewer than 2 earlier submissions on the market, same side as any earlier one, a fact not sent before,
   12 hours since the last one, the headline number moved enough since the last one (1°F, 5 cm, 0.5 ft),
   and the handler did not flag its own evidence as too weak (for example a river trend more than 2 days out).
4. **Hourly limit**: Delphi allows a set number of submits per hour (5 on a standard account). Markets go
   soonest cutoff first; once the hour is used up, the rest wait and `npm run watch` comes back just after the
   hour resets instead of waiting its full interval. The budget is re-read just before each submit. A 429 for
   the hourly limit is treated the same way; any other 429 waits for that market only, and its retry uses a new
   Idempotency-Key.
5. **Bundle**: note + one link to the primary record + a CSV of the rows (3 items).
6. **Log**: every API call, source fetch, submission and result goes to `runs/YYYY-MM-DD.jsonl`.
   That log is also what stops it from repeating itself across runs.

## Handlers

| Handler | Markets | Source |
|---|---|---|
| `nws-temp` | Central Park daily minimum / maximum temperature (NWS CLI) | api.weather.gov gridded forecast, hourly temperatures over the CLI's local-standard-time day |
| `openmeteo` | Airport temperature at a set hour on the METAR, e.g. Warsaw Chopin (EPWA) | Open-Meteo: ECMWF, ICON-EU and GFS at the airport; whole-°C rounding |
| `pegelonline` | German waterway gauges, e.g. the Rhine at Kaub | PEGELONLINE (WSV) readings; the station's water-level forecast series when published, else a fading 72-hour trend |
| `nwps` | US river gauges, e.g. the Ohio at Cairo (CIRI2) | NWS National Water Prediction Service stage forecast (api.water.noaa.gov); one reading when a time is stated, else the day's highest or lowest over the gauge's local standard day |
| `swpc-kp` | Geomagnetic storm (planetary Kp) over a range of days | NOAA SWPC Kp series (observed and 3-day forecast), then the 27-day outlook |
| `wikipedia` | English Wikipedia article count at a set time | MediaWiki siteinfo statistics; growth rate from its own readings, sent only once they span 12 hours |
| `releases` | Go, Node.js, Kubernetes and Bun release deadlines | The project's release record; Kubernetes' published patch schedule; else the gaps between recent releases in the line |
| `statcan-lfs` | Canada's monthly unemployment rate (Labour Force Survey) against a threshold | Statistics Canada WDS, table 14-10-0287 (vector 2062815); the published value once out, else the last 10 years of month-to-month changes applied to the latest month |
| `f1-standings` | Formula 1 head-to-head in the drivers' or constructors' standings | Jolpica F1 API (Ergast results database): current points and wins, then each remaining race replayed as one of the last 12 rounds |
| `ibge-ipca` | Brazil's monthly IPCA change against a threshold | IBGE SIDRA tables 7060 (IPCA) and 7062 (IPCA-15); the month's IPCA fitted on its IPCA-15 and the previous IPCA over five years |

## Layout

```
src/
  cli.ts        commands
  run.ts        one pass: triage, compute, gate, write, submit
  config.ts     .env loading and validation (never prints keys)
  delphi.ts     Evidence API client
  markets.ts    market list, triage, question parsing
  calc.ts       normal CDF, rounding-aware thresholds, linear fit
  gates.ts      quality gates
  writer.ts     note template and optional rewrite with number check
  feedback.ts   feedback queue for Delphi
  log.ts        JSONL run log
  state.ts      its own readings of values a source only shows live (state/observations.jsonl)
  handlers/     one file per market family
docs/PLAN.md    build plan
```
