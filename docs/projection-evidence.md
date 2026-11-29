# Projection evidence

Every number here was produced by running the harness in this repository, on
public data, with the rules frozen between seasons. Nothing is tuned on the
season it is scored on.

## Data and split

- Seasons: 2020-21 to 2024-25 from the public Fantasy-Premier-League dataset
  (MIT licence). Local copy under `/tmp/fpl_seasons`.
- Scored seasons: 2022-23, 2023-24, 2024-25. Each one is held out: the
  projection used for it is fitted only on the other two.
- Rules (transfers, chips, squad shape) are fixed before the season and never
  read the season's results.

## Point-in-time check

`npx tsx scripts/simulate_seasons.ts --leakcheck` compares, for every gameweek,
the projection the manager would have seen with the results of that gameweek and
later removed. Worst difference across 38 gameweeks and all three seasons:
0.000000. A positive control that reads the future on purpose moves the same
projection by 0.92 to 2.65 points, so the check can see a leak when there is one.

## Model comparison, ten seeds, chips as shipped

| Season | Shipped projection | Feature model |
| --- | --- | --- |
| 2022-23 | 1638.9 | 1820.2 |
| 2023-24 | 1806.9 | 1857.4 |
| 2024-25 | 2052.6 | 2050.4 |

The feature model is a per-position ridge regression on 28 point-in-time
features (form windows, per-90 rates, xGI, minutes security, team form, fixture
difficulty, price, ownership movement, last season's rates). It wins on rank
correlation against actual points, 0.325 against 0.291 for the shipped
projection, and on mean absolute error, 2.13 against 2.26.

## Benchmarks

Two ownership benchmarks, both built from the same public data.

| Season | Crowd, re-picked free every week | Crowd, legal squad, one free transfer a week |
| --- | --- | --- |
| 2022-23 | 2247 | 1778 |
| 2023-24 | 2227 | 1860 |
| 2024-25 | 2336 | 2102 |

The first one is not a manager: it re-picks the fifteen most-owned players every
gameweek for free and ignores the 100.0m budget. It is useful only as an upper
bound on what the crowd's information is worth, never as a target.

Against the legal crowd-follower the model is level: mean 1909 against 1913.

The public dataset has one row per player per fixture, so a double gameweek gives
a player two rows in one round. Merge them before scoring anything: an earlier
version of this benchmark did not, and under-counted the crowd by about 175
points a season.

## Rejected: minutes-security split

A two-stage projection (probability of starting, times points given a start) is
well calibrated - players it rates 80-100% started 87.6% of the time - but does
not beat the single model: rank correlation 0.327 against 0.325, and through the
simulator it loses 45 points a season. The single model already carries minutes
and start share as features, so the split adds variance without information.
`scripts/minutes_model.ts` keeps the measurement; `--minutes` is off by default.

## Where the points actually go

2024-25, one season. Our eleven lost 49 points to the best eleven we could have
fielded from the same fifteen; our captain lost 160, because we captained Salah
almost every week and hit the squad's top scorer 16 times in 38. The captain gap
is hindsight, so most of it is not recoverable, but it says the remaining
headroom is in ceiling and fixture targeting, not in team selection.

## Reactive chips

No chip is tied to a gameweek. In the simulator each chip is scored from the
squad the manager holds that week and the chip fires only when its gain clears a
bar: triple captain 9 projected points, bench boost 12, wildcard rebuild 12 and
not before GW4, free hit when three or more of the eleven have no fixture.

Reactive rules scored 1812.6 / 1829.2 / 2081.7 against 1807.0 / 1811.4 / 2083.2
for fixed-week timing, so they are not better - they are the same within noise,
and they are the ones that ship because they are honest about what the manager
can know. Chip timing swings totals by about 250 points, which is larger than
every projection improvement measured here.

## Availability, and everything tried around it (2026-27 work)

The public history only records who actually played, so availability is measured
from the last match a player has on record: minutes in it, and whether he got on
the pitch at all. Fitted on 2022-23+2023-24 and measured on held-out 2024-25
over 33 gameweeks, those two features take rank correlation from 0.325 to 0.362,
mean absolute error from 2.13 to 2.11 and top-fifteen mean points from 4.97 to
4.99. They ship in all three model files.

Everything else tried in the same round, on the three prior seasons with three
seeds, and rejected:

| Change | Result |
| --- | --- |
| Squad repair: wildcard when three or more of the fifteen blanked | First version spent the wildcard at GW3 in 2022-23 and lost 122.6. Counting only the eleven makes it never fire, totals unchanged. Ships off. |
| Gradient-boosted stumps (150 rounds, depth 1) vs the ridge | Rank correlation 0.339 vs 0.337, error 2.15 vs 2.11, top fifteen 4.73 vs 7.53. No gain. |
| Interaction features (form x fixture, xGI x fixture, minutes x fixture, start share x home) | 0.359 vs 0.362 correlation, top fifteen 5.02 vs 4.99. Neutral, reverted. |
| Captain must have played 45+ minutes last match | -9.3, -13.7, +12.0 by season. Mean -3.7. Off. |
| Captain score plus weight times recent ceiling | -21.0 on 2024-25 at weight 1, -23.0 at weight 2. Off. |
| Free-transfer gain bar raised from 0.5 to 1.5 | -52 on 2024-25, -77 on 2023-24. At 3.0, -148 and -331. Stays 0.5. |
| Bank free transfers to 3 or 5 | No effect: the manager spends them the week he gets them. |
| Wildcard not before GW6 | +84 (2023-24), +108 to +119 (2024-25), -173 (2022-23). Mean about +6 with that spread, so not shipped. |
| Triple captain bar 9 to 7, bench boost 12 to 10 | +10.4, 0.0, -3.7. Mean +2.2, inside noise. |

## The pace the target needs

His 2026-27 total at GW11 is 638, which is 58.0 a gameweek. Beating it by 60
points over eleven gameweeks means 698, or 63.5 a gameweek. The engine's three
held-out seasons average 54.6, 52.0 and 56.8 a gameweek. Every full season
measured here is below the pace the target asks for, so the remaining headroom
is in the projection itself and in the captaincy decision, not in the rules
wrapped around them.
