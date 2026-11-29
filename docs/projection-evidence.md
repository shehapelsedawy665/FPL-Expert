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

## Structural defending, and why the level cannot be calibrated (2026-27 work)

The projection was cheap on defenders and keepers in the 2024-25 holdout: their
actual average was 2.32 and 2.87 points a game against 2.06 and 2.60 projected,
while midfielders landed exactly (2.87 against 2.87). Four structural features
were added to price the defensive side of the fixture directly: goals expected
against this opponent (own defence blended with the opponent's scoring rate,
venue-adjusted), the clean-sheet probability that follows, the points that
probability pays by position, and expected save points for keepers.

Held-out 2024-25, same model with and without them, by position:

| Position | Correlation | Error | Top fifteen |
| --- | --- | --- | --- |
| GK | 0.263 to 0.258 | 1.96 to 1.97 | 4.07 to 4.07 |
| DEF | 0.306 to 0.305 | 2.04 to 2.05 | 3.33 to 3.60 |
| MID | 0.304 to 0.303 | 2.06 to 2.06 | 8.07 to 8.53 |
| FWD | 0.258 to 0.264 | 2.80 to 2.76 | 4.93 to 5.33 |

Ranking quality is flat and the top of each position improves. Through the season
harness the three seasons move to 2097.7, 1964.7 and 2192.7 from 2074.3, 1976.0
and 2159.7, which is +45 over three seasons.

The level gap does not generalise. A calibration fitted on a season the model
never saw (fit 2022-23, score 2023-24) asks for keepers 0.81, defenders 1.02,
midfielders 1.06, forwards 1.16 - keepers scaled down, the opposite of what
2024-25 shows. Applied to 2024-25 it costs 74 points. A running in-season
calibration loses 40.7, 18.4 and 11.7. Both are rejected, so no fixed level
correction ships.

On the 2026-27 replay, which is observed rather than blind, the structural
features take the total from 544 to 508 over GW1-11. The prior-season gain did
not carry over. Recorded as it happened, not acted on: acting on it would mean
tuning on the season that is supposed to be the test.

## Which statistics carry signal (scripts/stat_study.ts)

Two questions: how much rank information each shipped feature holds on its own,
and whether dropping or adding one changes the held-out result. Fitted on two
seasons, scored on the season after them, 6-6.7k player-gameweek rows.

Held-out 2024-25, per-gameweek rank correlation of each statistic against the
points it is meant to predict:

| Statistic | Correlation |
| --- | --- |
| pointsPerGame5 | 0.237 |
| fplExpectedPoints5 | 0.231 |
| blankLast | -0.215 |
| price | 0.209 |
| minutesLast | 0.209 |
| startShare5 | 0.190 |
| pointsPer90_5 | 0.185 |
| xgi90_5 | 0.164 |
| bonus90_5 | 0.157 |

Every candidate statistic outside the shipped list lands below those:
goal involvement per 90 over five 0.172, start rate over three 0.168, bonus per
90 over three 0.152, minutes trend 0.119, ownership change over one 0.061, xGI
per 90 over three 0.000, fixture count 0.001. Shorter windows are not better than
five.

Multivariate, held-out 2024-25 (baseline correlation 0.363, error 2.13, top
fifteen 4.93) and held-out 2023-24 (0.382, 2.17, 4.97):

- Dropping any single shipped feature moves error by at most 0.02, and the
  direction is not consistent between the two seasons. The features named as
  worth removing in one season are different from the other.
- Adding any candidate moves error by 0.00 and correlation by at most 0.001.
  None is added.

So the linear model is at its ceiling for this input set, and more of the same
kind of feature is not where the remaining points are. That matches the two other
structural attempts that failed: the gradient-boosted model (0.339 against 0.337)
and the interaction terms (neutral). The next real gain has to come from a
different input, not a different weighting of the ones available.

## Defensive contribution, paid as a rule (scripts/dc_study.ts)

From 2025-26 a defender earns two points for ten or more clearances, blocks,
interceptions and tackles in a match, and a midfielder or forward two for twelve
or more. Every season the model is fitted on predates the rule, so no fitted
weight can carry it, and that is the likeliest cause of the defender gap the
over/under study found. The public 2022-25 match files carry no action counts, so
the history cannot be rescored under current rules. The term is therefore paid
from the player's own recent matches: two points times the share of his last five
appearances where he cleared the bar, keepers excluded.

How often the bar is cleared, from the data itself:

| Season | Defender | Midfielder | Forward |
| --- | --- | --- | --- |
| 2025-26 | 20.8% | 11.0% | 0.6% |
| 2026-27 to date | 21.6% | 8.5% | 0.2% |

So the term is worth about 0.42 points a game to a defender and 0.2 to a
midfielder, and the rule has not changed between the two seasons.

Fitted on 2022-23 + 2023-24, scored on 2025-26 GW21-38 (3.4k rows):

| | Correlation | Error | Top fifteen | Bias |
| --- | --- | --- | --- | --- |
| Without | 0.320 | 2.14 | 4.48 | -0.36 |
| With | 0.330 | 2.21 | 4.68 | 0.00 |

By position, without to with: defenders 0.304 to 0.315 correlation and -0.52 to
0.00 bias; midfielders 0.322 to 0.350 and -0.22 to +0.13; forwards 0.243 to 0.251;
keepers unchanged, correctly, since the rule does not pay them. Error rises
slightly because the term moves 62% of defender appearances away from a zero the
rule did not pay, while ranking and the level both improve.

Through the full-season harness on 2025-26 (3 seeds, reactive chips, rules as
shipped): 1755 points without the term, 1955 with it, range 1950-1958. On
2024-25, which predates the rule, both runs give 2193.5 exactly, so the term is
inert where the rule does not exist.

On the 2026-27 replay, which is observed rather than blind, GW1-11 goes from 508
to 482. That is the opposite direction to the 2025-26 result and it is reported
as measured. The 2025-26 evidence is 38 gameweeks over three seeds; the replay is
eleven gameweeks of one run.

The term's effect on ranking is close to nothing, which is the part that decides
selection. On the 2026-27 in-season window (GW6-11, 1.3k rows) it moves the
primary model's error from 2.145 to 2.195, its bias from -0.471 to -0.157, its
rank correlation from 0.321 to 0.306, and its top fifteen from 4.81 to 4.74. On
2025-26 held out it moves the same three the other way (0.320 to 0.330, top
fifteen 4.48 to 4.68). The level is corrected in both; the ordering is not.

So the honest read is: the level bias is real and the rule term fixes it, but the
ordering is unchanged, and a season total built on an unchanged ordering is a coin
flip - plus 200 on one season, minus 28 on another. It stays behind
FPL_STRUCTURAL_DC and is not shipped as the default.

## Building points from components (scripts/component_study.ts)

Expected points assembled from the player's own five-match rates, priced under
the current rules: appearance points, goals at the position's value, assists,
clean-sheet chance times the position's clean-sheet value, saves over three,
bonus, minus the goals-conceded penalty. Scored on 2025-26 GW21-38, against a
ridge fitted on 2022-23 + 2023-24:

| Build | Correlation | Error | Bias | Top fifteen |
| --- | --- | --- | --- | --- |
| Ridge | 0.320 | 2.14 | -0.36 | 4.48 |
| Components only | 0.198 | 2.46 | +0.40 | 3.96 |
| Ridge plus half the components | 0.306 | 2.76 | +1.29 | 4.53 |

The component build gets the level roughly right and the ordering badly wrong:
0.198 against 0.320. That is the opposite failure to the defensive-contribution
term, which fixed the level and left the ordering alone. Mixing them helps
neither. A hand-built component sum is not a substitute for the fitted model, and
fitting each component separately is a much larger build whose only precedent
here - the gradient-boosted model - did not beat the ridge.

## Planning transfers over several gameweeks (--planner)

The transfer rule judged a move on the next gameweek alone. The planner version
adds the following gameweeks, each one the same projection scaled by that
gameweek's scheduled fixture difficulty and venue, with a blank gameweek scoring
nothing. It reads no future result: fixtures are known in advance and the
projection is the one the manager already has.

Two seasons where the model is cleanly out of sample (fitted on 2022-23 +
2023-24), two seeds each:

| Season | One gameweek | Three | Five |
| --- | --- | --- | --- |
| 2024-25 | 2193.5 | 2076.5 | 2140.0 |
| 2025-26 | 1754 | 1801 | 1771 |
| Mean | 1973.8 | 1938.8 | 1955.5 |

Three gameweeks is worse by 35 on average and five by 18, and the two seasons
disagree in sign at both settings. The single-gameweek rule stays. The
approximation is also thin: it knows nothing about who else will be available
later, about free transfers rolling, or about a chip landing inside the horizon.

## Recency weighting (scripts/recency_study.ts)

Fitted on 2022-23 and 2023-24 with the later season weighted up, scored on
2024-25 and 2025-26. If newer seasons mattered more, the held-out seasons should
improve as the weight rises.

| Weight on 2023-24 | 2024-25 correlation / error / top fifteen | 2025-26 correlation / error / top fifteen |
| --- | --- | --- |
| 1 | 0.359 / 2.11 / 5.00 | 0.315 / 2.17 / 4.73 |
| 2 | 0.362 / 2.11 / 4.82 | 0.318 / 2.16 / 4.91 |
| 3 | 0.360 / 2.11 / 4.82 | 0.317 / 2.17 / 4.80 |
| 5 | 0.358 / 2.11 / 4.74 | 0.313 / 2.17 / 4.71 |
| 8 | 0.355 / 2.11 / 4.73 | 0.309 / 2.17 / 4.74 |

Rank correlation moves by three thousandths at best and turns down past a weight
of three. Through the season harness at weight 2: 2024-25 2193.5 to 2169.5,
2025-26 1754 to 1806. The two seasons disagree in sign, so it is noise. Not
shipped.

## Bookmaker odds as a clean-sheet estimate (scripts/odds_study.ts)

Free odds from football-data.co.uk: B365 match prices and the over/under 2.5 line,
converted to goal expectations by solving a Poisson model for the total and the
split, then read as the chance the opponent fails to score. Calibration on the
seasons used: implied 0.242 against 0.234 actual clean sheets in 2024-25, and
0.262 against 0.255 in 2025-26.

For keepers and defenders, per-gameweek rank correlation against their points:

| Season | Our structural estimate | Odds |
| --- | --- | --- |
| 2024-25 | 0.153 | 0.204 |
| 2025-26 | 0.137 | 0.163 |

The odds are the better single signal. In the fitted model they are redundant
anyway, because team form and fixture difficulty already carry most of what they
say:

| Season | Without | Added | Replacing our estimate |
| --- | --- | --- | --- |
| 2024-25 | 0.363 / 2.13 / 4.93 | 0.365 / 2.13 / 4.88 | 0.364 / 2.13 / 4.83 |
| 2025-26 | 0.323 / 2.18 / 4.56 | 0.324 / 2.18 / 4.66 | 0.324 / 2.18 / 4.64 |

No setting wins both seasons on both measures, so the odds stay out of the model.
Worth keeping the scraper in mind for the one place they would clearly help: a
gameweek where our own team-form estimate is thin, which is the opening weeks.
