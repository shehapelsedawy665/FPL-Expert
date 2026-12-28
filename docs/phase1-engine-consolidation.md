# Phase 1 — Engine consolidation

Decision (approved 28 Dec 2026): the application's engine is the only production
decision engine. The old message logic becomes a verification tool. Nothing was
copied from one side to the other, and no model weight was changed.

## What the two engines actually are

| | Application engine | Message engine |
| --- | --- | --- |
| Where it lives | `services/` (features, minutes, expected points, calibration, decision engine, transfer engine, chip engine) | the assistant's own reasoning in the chat message |
| Inputs | official FPL API: bootstrap, fixtures, per-player match history, availability status | the same FPL API, read and interpreted by hand |
| Minutes | explicit model (`expected_minutes_model.ts`), per-player start probability | assumed full start unless the player was flagged |
| Selection | exhaustive search over every legal formation, bench order by autosub utility, captain/vice by joint expectation | one hand-picked eleven |
| Transfers | exhaustive 0/1-transfer search over every legal move, 5-gameweek horizon | one named move, compared by eye |
| Reproducible | yes, from the stored snapshot | no: the numbers were never stored |

That last row is the root cause of the whole problem: the message numbers could
not be re-derived, so two different answers could both be "right" and nobody
could tell which.

## The five GW18 disagreements

Numbers are the live app output for team 4107702 on 28 Dec 2026, and the numbers
from the message that went to the user that evening.

### 1. Evanilson 3.87 (app) vs 6.20 (message)

The app prices him at **70.7 expected minutes** and a **0.83 start probability**
(`player_diagnostics`), so his per-90 rates are multiplied by roughly 0.79 of a
full match, and a share of his points is priced as bench-level. The message
priced a full start against a good fixture. Cause: **minutes probability
shrink**. This is the largest single gap and it is the mechanism the app exists
to apply.

### 2. Transfer: HOLD (app) vs Hill → Bogle (message)

The app searched every legal one-transfer move exhaustively and found the best
move worth **0 net points** over the horizon, so it holds and rolls the free
transfer. The message recommended the move on a **1.4 point** edge over five
gameweeks. Cause: **noise threshold**. The app's own documented error is 2.195
points mean absolute error per player-gameweek (`docs/projection-evidence.md`),
so a 1.4-point edge is inside the noise. The plan now states the threshold
explicitly (`TRANSFER_NOISE_THRESHOLD = 1.0`) rather than hiding it.

### 3. Vice-captain: De Cuyper (app) vs Evanilson (message)

The app maximizes the **joint expectation of the captain/vice pair** including
autosub cover, which prefers the most likely to play: De Cuyper projects 6.02
with a 0.94 appearance probability. The message took the second-highest raw
projection. Cause: **joint pair expectation vs raw points**.

### 4. First bench: Belloumi (app) vs Calafiori (message)

The app orders the bench by **autosub utility**, not by raw points: Belloumi
comes on with 99% appearance probability, Calafiori 90%. Their projections
(3.78 vs 3.21) point the same way, but the ordering rule is the mechanism and it
holds even when raw points disagree. Cause: **autosub utility ordering**.

### 5. Bench Boost 9.51 (app) vs 11.7 (message)

Two compounding causes. First, **bench composition**: the message planned the
Hill → Bogle transfer, so Hill sat on the bench; the app holds, so the bench is
Dubravka, Belloumi, Calafiori, Diop. Second, **no minutes weighting**: the
message's figure was a hand sum (the chat shows the arithmetic: Dubravka 0, Hill
4.3, Diop 3.7, Belloumi 3.3). The app sums the same bench it would field after
minutes weighting. Cause: **bench composition + minutes shrink**.

## Where they agreed, and why that matters

Both engines produced a 3-4-3, the same ten outfield starters, and Haaland as
captain. Two independent methods converging on the shape of the team is
evidence the engine is not wild; the disagreements are all in the places where
the message skipped a model (minutes, search, noise, pair expectation).

## What changed in the code

- `services/gameweek_plan.ts`: one plan contract, built from the app engine.
- `services/plan_comparison.ts`: the verification tool. Post the picks and
  numbers a message carried, get back every disagreement with its mechanism.
  Exposed at `POST /api/gameweek-plan/verify`.
- `services/history_store.ts` + `migrations/001_phase1_history.sql`: every plan
  is stored before the deadline, so tomorrow's comparison is against what was
  actually said, not against a memory of it.

## The rule going forward

The app engine decides. The message engine may only disagree in writing, with
the mechanism named. If a message and the plan disagree, the plan wins unless
the message names a fact the plan does not have (a press-conference injury, a
late team-news change) — and that fact then has to be entered as availability
intel so the next plan includes it.
