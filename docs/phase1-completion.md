# Phase 1 completion — single source of truth and data foundation

Branch `feat/fpl-expert-final`. `main` untouched. No dashboard redesign, no PWA,
no model weight changed, no scheduled wake or message path touched.

## 1. What changed

| Area | Change |
| --- | --- |
| One plan | `services/gameweek_plan.ts` builds the authoritative Gameweek Plan from the app engine's own output. Nothing in it predicts: it composes the decision engine, transfer engine and chip engine that already existed. |
| One endpoint | `GET /api/gameweek-plan` (JSON, or `?format=text` for the message workflow) |
| Verification | `services/plan_comparison.ts` + `POST /api/gameweek-plan/verify`: the old message logic as an independent comparison, with a named mechanism per disagreement |
| History | `services/history_store.ts` (Postgres, or append-only files when no database), `migrations/001_phase1_history.sql` |
| Duplicate messages | `POST /api/gameweek-plan/message-log` refuses a second send of the same plan, gameweek and channel |
| Projections defect | `services/projection_filters.ts`: `team_id` is a club id (1-20), an FPL entry id is read as an entry. An empty upstream feed now returns 503 instead of an empty list. |
| Chip expiry | `services/chip_engine.ts`: every chip has a first-half and a second-half copy (`stop_event 19`, `start_event 20`), so an unused first-half Free Hit is lost at the GW19 deadline and a fresh copy unlocks for GW20 |
| Test pollution | `services/overrides_store.ts` no longer writes the availability ledger under test. The suite was writing a fake "Saka ruled out" on player id 1 into `data/availability.json`, which the next real boot loaded and applied to a fit player. |

## 2. What was preserved

All 460 original tests, unchanged, still pass. Every existing page and endpoint
is untouched: `/my-team`, `/api/transfers` (its input construction was extracted
into `buildLiveTransferResult` and is now shared with the plan, same code), the
press room, leagues, live, catchup, insights, model performance, rankings. The
scheduled wake → message path is not modified.

## 3. Database schema

`migrations/001_phase1_history.sql`, applied to a separate database (`fpl_expert`)
in the free Neon project. Tables: `gameweek_plans`, `player_predictions`,
`captaincy_predictions`, `captaincy_actuals`, `transfer_recommendations`,
`chip_decisions`, `actual_player_results`, `model_versions`, `data_sources`,
`message_deliveries`, plus the view `prediction_vs_actual`. Append-only: a
trigger rejects any `UPDATE` on `player_predictions`, and a plan's identity is
its content hash, so a new model version writes new rows.

## 4. Endpoint specification

`GET /api/gameweek-plan?team_id=…[&format=text]`

Returns: gameweek, deadline, engine/model version, data freshness (snapshot id,
prediction gameweek, cutoff, fetch time, age, stale flag), formation, starting XI
with expected points / minutes / start probability / confidence / fixture per
player, bench order with roles, captain, vice-captain, expected points (XI,
captain bonus, bench, total), transfers (decision, out, in, gain, hit cost,
horizon, noise threshold, within-noise flag, reason), chip recommendation with
its expiry gameweek and all four chip decisions, injury and rotation warnings,
confidence score and label with drivers, source (`live` / `last_known_good`).

`POST /api/gameweek-plan/verify` with `{ team_id, message_plan }` returns the
disagreements between a message and the authoritative plan.
`POST /api/gameweek-plan/message-log` with `{ team_id, gameweek, channel }`
returns `{ duplicate }`.

## 5. Rollback

1. `git revert <phase1 commits>` on `feat/fpl-expert-final` — no other branch is involved.
2. Drop the database: `DROP DATABASE fpl_expert;` (the other databases in the
   Neon project are untouched).
3. Unset `DATABASE_URL` to return to the file store (`data/history`), or delete
   `data/history` to start the history clean.
4. Remove the two new dependencies (`pg`, `@types/pg`) if the database is abandoned.

## 6. Cost

Neon free tier (existing project, separate database, no new account, no card).
No hosting bill: nothing is deployed. If a host is added later, the free tier
that sleeps when idle still works because the plan falls back to the last saved
snapshot.

## 7. Known limits

- Actual results are not imported yet: `actual_player_results` exists and is
  keyed for idempotent import, but the scheduled import is a Phase 2 item.
- The plan is persisted when the endpoint is called. Something has to call it
  before the deadline; that is the message workflow's job and it is not
  automated yet.
- Chip copies are modelled from the API's `stop_event`/`start_event` fields, not
  from a season-specific constant, so a rule change needs a re-read of the feed.
- Model weights are unchanged (fitted 29 Nov on GW1-11). Recalibration needs an
  out-of-sample run; the harness exists (`scripts/backtest_walkforward.ts`) and
  no claim of improved accuracy is made here.
