# FPL Expert

Fantasy Premier League analysis app: player ratings, expected minutes and points, multi-gameweek projections, a Starting XI and bench-order optimizer, captain and vice-captain picks, a constrained transfer engine, price-movement signals, a chip planner, a live deadline countdown, and a press-room intel screen.

Server-rendered Express app with Nunjucks templates and a TypeScript service layer. No database: it reads the public FPL API on each request and caches responses for 5 minutes.

## Requirements

- Node.js 22 or newer
- npm 10 or newer

## Install and run

```bash
npm ci
npm run dev
```

Then open http://localhost:3000.

For a production-style start:

```bash
npm run build
npm start
```

## Environment

Copy `.env.example` to `.env` and fill what you need:

| Variable | Required | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | No | Enables the Gemini-based press-conference extractor on the Press Room page. Without it the app falls back to a rule-based offline parser. |
| `PORT` | No | Port to listen on. Defaults to 3000. |

## Pages

| Path | What it does |
| --- | --- |
| `/` | Home |
| `/players` | All players with scores, filters and search |
| `/player/:id` | Single player detail |
| `/my-team?team_id=...` | Imports a public FPL team and shows squad analysis, starting XI, bench order, captain picks, chip recommendations and transfer suggestions. The team ID is remembered in a cookie, so the plain `/my-team` works after the first visit |
| `/press-room` | Paste manager press-conference quotes to flag likely absences |
| `/expert-hub` | Aggregated expert recommendations |

## API

`/api/health`, `/api/players`, `/api/player/:id`, `/api/my-team`, `/api/projections`, `/api/transfers`, `/api/transfers/sequential`, `/api/prices/movers`, `/api/expert/recommendations`, `/api/intel/press-conference`, `/api/intel/news-feed`, `/api/intel/overrides`, `/api/deadline`, `/api/chips`.

`/api/deadline` returns the next gameweek and how long is left before its deadline.
`api/chips?team_id=...` returns the four chip recommendations for that squad.

## Tests

```bash
npm test
```

320 tests across 18 files. Note: four of the integration test files call the live FPL API, so the suite needs network access and can fail if FPL changes its data.

## Data source and limits

- Data comes from the public FPL API (`fantasy.premierleague.com/api`). No FPL login is used, so only public data is read: your team's picks, bank and free transfers are public for any team ID.
- Automated use of FPL data is restricted by FPL's terms. This is a personal tool, not a product to redistribute.
- Chip *recommendations* are modelled (see below), but the transfer engine still does not simulate playing a chip: `chips_implemented: "NONE"` in `/api/transfers` remains true.
- Chip recommendations compare expected points, they do not predict the future. Thresholds live in `services/chip_engine.ts` (`CHIP_THRESHOLDS`) and the per-season allowance table next to it, so they are easy to tune if FPL changes the rules.
- Prediction intervals are not implemented; point projections are single values.
- Press-room availability overrides live in memory only and reset on restart.

## Chips

`services/chip_engine.ts` answers one question per chip: play it this gameweek, keep it for later, or it is already gone.

- **Triple Captain** gain is the captain's projected points, because the extra multiplier adds exactly one more copy of them.
- **Bench Boost** gain is the projected points of the four bench players.
- **Free Hit** gain is the best legal XI from the whole player pool minus your current XI.
- **Wildcard** gain is the best 15 inside your squad value minus your current XI.

The pool is projected without every player's full match history, which pulls its numbers down, so its best XI is rescaled to your own squad's projection before it is compared. Availability comes from the FPL entry history endpoint (`/entry/{id}/history/`), which lists the chips already played.

## Accuracy

Two scripts measure the projections against real results, both walk-forward: every prediction for a gameweek uses only the gameweeks before it.

```bash
npx tsx scripts/backtest_walkforward.ts 12   # error and ordering, all players
npx tsx scripts/backtest_picks.ts 12         # what the picks actually scored
```

Measured on the finished gameweeks 4 to 11 of 2026/27 (8 gameweeks, 231 to 343 eligible players each):

| | Average points per pick | Hit rate (5+ points) | Blank rate (2 or fewer) |
| --- | --- | --- | --- |
| Model top ten | 4.66 | 41.3% | 45.0% |
| Naive points-per-game top ten | 3.91 | 36.3% | 53.8% |
| Differentials (outside the top 30 by prior points) | 3.84 | 32.5% | 52.5% |
| Every eligible player | 2.59 | | |

The model beat the naive baseline by 0.75 points per pick and the average player by 2.07. It beat the naive baseline in 5 of the 8 gameweeks and lost in 3 (GW6, GW8, GW10).

Ordering: rank correlation over all eligible players is 0.34. Within the ten picks it is close to zero (-0.07), which is expected: once you are down to ten similar high projections, the order between them is noise.

Prediction error on the picks is 4.67 points for the model against 4.97 for the naive baseline. That is the honest scale of the problem: one player's score in one gameweek is noisy.

Ownership is not published point-in-time. The differential row above therefore uses a prior-information definition (outside the top 30 by points scored before that gameweek) rather than today's ownership, which would leak the future. The script also reports an ownership-based split for comparison; it is labelled as biased and is not the headline.

Limits worth repeating: eight gameweeks is a small sample, the tuning window was two gameweeks, and none of this is a promise of future points.

### What if the model had managed the team?

`npx tsx scripts/simulate_model_manager.ts 4107702 4 11` starts from the real GW4 squad and then, every gameweek, makes the model's decisions using only earlier data: up to N free transfers (no hits), a legal XI, the highest-projected starter as captain, bench auto-subs when a starter does not play. It scores each gameweek with the real points and compares against the real team.

Measured over GW4 to GW11:

| | Points GW4-11 | Season total after GW11 | Estimated overall rank |
| --- | --- | --- | --- |
| Real team (net of one -4 hit) | 440 | 638 | about 3.3M |
| Model, 1 transfer per gameweek | 392 | 590 | about 5.7M |
| Model, no transfers | 386 | 584 | about 6.1M |
| Model, 2 transfers per gameweek | 409 | 607 | about 4.9M |

Captaincy was the biggest single gap: the real captains scored 50 across the eight gameweeks, the model's picks would have scored 38. The projection ranks players by average points with a fixture nudge, so it has no view of ceiling; captaining a steady defender is a symptom of that.

Rank is read from the public Overall league standings (points against position), which puts 644 points at rank 3,010,241 today. Assumptions are in the script header: no chips, today's prices (FPL has no point-in-time price endpoint), no hits, and one transfer per gameweek for the headline run.

## Captaincy and the model as a full manager

`services/captaincy_model.ts` scores a captain from per-90 expected goals and assists, minutes security, clean-sheet rate, saves and the fixture (home or away and FPL difficulty), with a positional preference so a steady defender does not take the armband from a striker. My Team uses it for the captain recommendation whenever fixture context is available, and falls back to the expert score when it is not.

Two scripts measure it, both walk-forward:

```bash
npx tsx scripts/captaincy_tuning.ts /tmp/fpl_hist.json   # captaincy alone, train and held out
npx tsx scripts/simulate_from_gw1.ts /tmp/fpl_hist.json  # full season from GW1
```

Captaincy alone, choosing only the armband among the eleven players he actually started:

| | GW4-7 (tuning) | GW8-11 (held out) | total |
| --- | --- | --- | --- |
| Projection used before this change | 20 | 13 | 33 |
| Captaincy model | 27 | 14 | 41 |
| Highest points so far | 20 | 10 | 30 |
| His own captain picks | 30 | 20 | 50 |

The model beat the old projection on both windows, but the ceiling tilt itself is inside the noise: the same model without the tilt scored 20 and 17. Most of the gain is the per-90 expected-goals inputs and the fixture context.

The model as a full manager, one free transfer per gameweek, no hits, no chips, bench auto-subs on:

| | Points | Against |
| --- | --- | --- |
| From his real GW4 squad | 380 | his 440 |
| From his real GW4 squad, 2 transfers per gameweek | 430 | his 440 |
| From scratch at GW1 (squad built on last season's data) | 553 | his 638 |

So the captaincy model helps (the same simulation with the old projection scored 392 and 409) and the full-manager comparison is still behind him.

Version 2 of the GW1 simulation (scripts/simulate_from_gw1.ts) builds the initial fifteen to maximise the STARTING ELEVEN's expected points rather than the fifteen-man total, judges transfers by how much they improve the eleven, and gives players with no Premier League history a positional and price-based prior so they can be picked. That took the GW1 run from 528 to 553 (tuning window GW1-6: 310 against his 377; held out GW7-11: 243 against his 261).

The honest limit, measured: playing the same squad with hindsight on the armband and the eleven was worth 645 points, which is his level, not a clear margin. Its own bench scored almost nothing all season, so the shortfall is captaincy plus the weeks its eleven differed from the best one, not squad depth. A clear margin over a decent human manager is not available from public prior data over eleven gameweeks, and the scripts say so rather than tuning until the number looks good.

## What other FPL projection tools do, and what this one could reproduce

I read the public methodology pages of the tools that publish one, then implemented the parts that need only free data. Sources, all read on 29 November 2026:

- FPL Review, "Massive Data Model" and "xMins (Expected Minutes)": https://docs.fplreview.com/the-model/projections/massive-data-model/ and https://docs.fplreview.com/the-model/projections/xmins/
- FPL Toolkit, "How the FPL projections are made": https://www.fpltoolkit.co.uk/projections/methodology
- FPL Analytics, "How our xP model works": https://fplanalyticsdashboard.com/news/how-our-xp-model-works
- FPL Wire, "How fplwire predicts FPL points": https://www.fplwire.com/how-fplwire-predicts-fpl-points-our-expected-points-model-explained/
- fplanalytic, "Methodology": https://fplanalytic.com/methodology
- Open source, for example https://github.com/daniel-mehta/fpl-forecast and https://github.com/callumfm/dixon-coles

What is public in those pages: the shape of the model (team attack and defence ratings, Poisson scorelines, player per-90 rates with a four-match half-life shrunk towards a prior worth three matches, minutes modelled separately from quality, points assembled event by event under the FPL rules), the validation protocol (walk-forward, Spearman rank correlation, CRPS), and headline results. FPL Analytics, for example, reports a rank correlation of 0.286 against 0.158 for season points-per-game.

What is proprietary or unavailable to us: bookmaker expected goals and anytime-scorer prices, press-conference and team-news parsing, elite managers' ownership, bonus tables fitted on last season's match events, machine-learned ensembles and human overrides. None of that is behind a free API.

`services/xp_engine.ts` implements the public part: team ratings fitted on team expected goals derived from the player match histories and shrunk towards the league average, Poisson scorelines for clean sheets and goals conceded, recency-weighted player rates with shrinkage, a separate minutes model, and event-by-event scoring including the 60-minute appearance point and the goals-conceded deduction.

Measured honestly, in the same GW1-11 simulation and protocol as above (tuned on GW1-6, held out GW7-11):

| Projection | Points GW1-11 | Against his 638 |
| --- | --- | --- |
| Per-90 rates with fixture multipliers (the current app model) | 553 | -85 |
| Event-based engine, first version | 396 | -242 |
| Event-based engine, after fixing the share and scale of team goals | 349 | -289 |

So the public method, implemented without the market and news inputs, did not beat the simpler model: its squads never contained a player above 7.2m, because without odds, team news and a fitted bonus model it undervalues the top of the range. That is a real finding, not a tuning failure: the pieces that make the commercial tools better are exactly the pieces we cannot get for free. The engine is kept in the repository with tests because it is the right skeleton to build on if a free odds source is ever wired in, but the app still ships the per-90 projection.

## Docker

```bash
docker build -t fpl-expert .
docker run -p 3000:3000 -e GEMINI_API_KEY= fpl-expert
```

## Layout

```
server.ts            Express app, routes and page rendering
services/            FPL API client, rating engine, minutes/points models,
                     projections, transfer engines, price predictor, intel
templates/           Nunjucks pages
static/              Stylesheet and small client script
tests/               Vitest suites, one per build phase
scripts/             Ad-hoc audit and validation scripts
attached_assets/     Original build prompts kept for project history
```
