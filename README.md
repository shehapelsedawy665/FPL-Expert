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
