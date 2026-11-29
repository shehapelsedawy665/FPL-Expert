import { describe, expect, it } from "vitest";
import {
  bandPrior,
  buildTeamRatings,
  cleanSheetProbability,
  expectedConcededDeduction,
  expectedGoalsForFixture,
  poissonPmf,
  projectPlayerFixture,
  rateFromMatches,
  seasonPrior,
  shrunkRate,
  shrunkStartShare,
  MatchSample,
  TeamMatchSample,
} from "../services/xp_engine";

function sample(overrides: Partial<MatchSample>): MatchSample {
  return {
    round: 1,
    minutes: 90,
    starts: 1,
    xg: 0,
    xa: 0,
    goals: 0,
    assists: 0,
    bonus: 0,
    saves: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    defensive_contribution: 0,
    yellow_cards: 0,
    red_cards: 0,
    ...overrides,
  };
}

describe("xp engine: Poisson layer", () => {
  it("gives a probability distribution that sums to one", () => {
    let total = 0;
    for (let k = 0; k <= 20; k += 1) total += poissonPmf(k, 1.4);
    expect(total).toBeCloseTo(1, 6);
  });

  it("lowers the clean-sheet chance as expected goals rise", () => {
    expect(cleanSheetProbability(0.5)).toBeGreaterThan(cleanSheetProbability(1.5));
    expect(cleanSheetProbability(1.5)).toBeGreaterThan(cleanSheetProbability(3));
    expect(cleanSheetProbability(0)).toBeCloseTo(1, 6);
  });

  it("raises the expected conceded deduction with more expected goals", () => {
    expect(expectedConcededDeduction(2.4)).toBeGreaterThan(expectedConcededDeduction(1.0));
    expect(expectedConcededDeduction(0)).toBe(0);
  });
});

describe("xp engine: team ratings", () => {
  const samples: TeamMatchSample[] = [];
  for (let i = 0; i < 10; i += 1) {
    samples.push({ team: 1, opponent: 2, wasHome: i % 2 === 0, xgFor: 2.2, xgAgainst: 0.8, goalsFor: 2, goalsAgainst: 1, round: i + 1 });
    samples.push({ team: 2, opponent: 1, wasHome: i % 2 === 1, xgFor: 0.8, xgAgainst: 2.2, goalsFor: 1, goalsAgainst: 2, round: i + 1 });
  }

  it("rates a stronger attack above a weaker one", () => {
    const ratings = buildTeamRatings(samples);
    expect(ratings.attack.get(1)!).toBeGreaterThan(ratings.attack.get(2)!);
    expect(ratings.defence.get(1)!).toBeLessThan(ratings.defence.get(2)!);
  });

  it("gives the home side more expected goals in the same fixture", () => {
    const ratings = buildTeamRatings(samples);
    const fixture = expectedGoalsForFixture(1, 2, ratings);
    expect(fixture.home).toBeGreaterThan(fixture.away);
  });

  it("keeps ratings near one when the sample is tiny", () => {
    const ratings = buildTeamRatings([
      { team: 1, opponent: 2, wasHome: true, xgFor: 4, xgAgainst: 0, goalsFor: 4, goalsAgainst: 0, round: 1 },
    ]);
    expect(ratings.attack.get(1)!).toBeLessThan(2.2);
    expect(ratings.attack.get(1)!).toBeGreaterThan(1);
  });

  it("falls back to sane defaults with no matches", () => {
    const ratings = buildTeamRatings([]);
    expect(ratings.leagueAverageGoals).toBeGreaterThan(0.5);
    expect(ratings.homeAdvantage).toBeGreaterThan(1);
  });
});

describe("xp engine: player rates", () => {
  it("shrinks a small sample towards the prior", () => {
    const prior = 0.2;
    const oneHotMatch = [sample({ xg: 1.2 })];
    const rate = shrunkRate(oneHotMatch, (row) => row.xg, prior);
    expect(rate).toBeLessThan(1.2);
    expect(rate).toBeGreaterThan(prior);
  });

  it("shrinks a start share towards the prior", () => {
    const share = shrunkStartShare([sample({ starts: 1 })], 0.4);
    expect(share).toBeGreaterThan(0.4);
    expect(share).toBeLessThan(1);
  });

  it("uses last season as the prior when this season is thin", () => {
    const prior = seasonPrior(4, 140, {
      minutes: 2700,
      xg: 18,
      xa: 5,
      bonus: 20,
      saves: 0,
      starts: 30,
      dc: 10,
      matches: 30,
    });
    expect(prior.xg90).toBeGreaterThan(0.4);
    expect(prior.startShare).toBeCloseTo(1, 5);
  });

  it("falls back to a position and price band with no history", () => {
    const premium = bandPrior(4, 140);
    const cheap = bandPrior(4, 45);
    expect(premium.xg90).toBeGreaterThan(cheap.xg90);
    expect(premium.startShare).toBeGreaterThan(cheap.startShare);
  });
});

describe("xp engine: player projection", () => {
  const rates = rateFromMatches([], {
    xg90: 0.6,
    xa90: 0.25,
    startShare: 0.9,
    bonus90: 0.4,
    saves90: 0,
    dc90: 0.2,
  });

  it("scores a striker higher against a weak defence than a strong one", () => {
    const easy = projectPlayerFixture({
      position: 4,
      rates,
      goalsFor: 2.4,
      goalsAgainst: 0.8,
      teamGoalsPerMatch: 1.5,
    });
    const hard = projectPlayerFixture({
      position: 4,
      rates,
      goalsFor: 0.9,
      goalsAgainst: 2.2,
      teamGoalsPerMatch: 1.5,
    });
    expect(easy.expected_points).toBeGreaterThan(hard.expected_points);
  });

  it("gives a keeper clean-sheet points that fall with expected goals against", () => {
    const keeperRates = rateFromMatches([], {
      xg90: 0,
      xa90: 0,
      startShare: 0.95,
      bonus90: 0.1,
      saves90: 2.6,
      dc90: 0,
    });
    const easy = projectPlayerFixture({ position: 1, rates: keeperRates, goalsFor: 1.5, goalsAgainst: 0.6, teamGoalsPerMatch: 1.5 });
    const hard = projectPlayerFixture({ position: 1, rates: keeperRates, goalsFor: 1.5, goalsAgainst: 2.6, teamGoalsPerMatch: 1.5 });
    expect(easy.expected_points).toBeGreaterThan(hard.expected_points);
    expect(hard.expected_conceded).toBeGreaterThan(easy.expected_conceded);
  });

  it("keeps a bench player's projection well below a starter's", () => {
    const starter = projectPlayerFixture({ position: 3, rates, goalsFor: 1.5, goalsAgainst: 1.2, teamGoalsPerMatch: 1.5 });
    const benchRates = { ...rates, startShare: 0.15 };
    const bench = projectPlayerFixture({ position: 3, rates: benchRates, goalsFor: 1.5, goalsAgainst: 1.2, teamGoalsPerMatch: 1.5 });
    expect(bench.expected_points).toBeLessThan(starter.expected_points);
    expect(bench.probability_start).toBeLessThan(0.3);
  });
});
