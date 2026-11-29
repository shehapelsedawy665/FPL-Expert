import { describe, expect, it } from "vitest";
import {
  buildTeamLookup,
  fitLambdas,
  impliedProbabilities,
  marketLambdas,
  normalizeTeamName,
  parseFootballDataCsv,
  poissonMatchProbabilities,
} from "../services/market_odds";

const CSV = `Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,FTR,B365H,B365D,B365A,B365>2.5,B365<2.5
E0,15/08/2026,12:30,Liverpool,Bournemouth,2,1,H,1.36,5.50,8.00,1.53,2.50
E0,16/08/2026,15:00,Man City,Tottenham,3,0,H,1.45,4.80,6.50,1.60,2.38
`;

describe("market odds", () => {
  it("parses the football-data CSV", () => {
    const matches = parseFootballDataCsv(CSV);
    expect(matches).toHaveLength(2);
    expect(matches[0].homeTeam).toBe("Liverpool");
    expect(matches[0].homeWin).toBeCloseTo(1.36);
    expect(matches[0].over25).toBeCloseTo(1.53);
  });

  it("removes the bookmaker margin", () => {
    const probabilities = impliedProbabilities(1.36, 5.5, 8.0);
    const total = probabilities.home + probabilities.draw + probabilities.away;
    expect(total).toBeCloseTo(1, 6);
    expect(probabilities.home).toBeGreaterThan(0.6);
  });

  it("fits Poisson means that reproduce the market probabilities", () => {
    const match = parseFootballDataCsv(CSV)[0];
    const market = impliedProbabilities(match.homeWin, match.draw, match.awayWin);
    const lambdas = fitLambdas(match);
    expect(lambdas.home).toBeGreaterThan(lambdas.away);
    const model = poissonMatchProbabilities(lambdas.home, lambdas.away);
    expect(Math.abs(model.home - market.home)).toBeLessThan(0.02);
    expect(Math.abs(model.away - market.away)).toBeLessThan(0.02);
    // A heavy favourite should carry a realistic goal expectation.
    expect(lambdas.home).toBeGreaterThan(1.5);
    expect(lambdas.home).toBeLessThan(3.0);
  });

  it("maps football-data names onto FPL team ids", () => {
    const lookup = buildTeamLookup([
      { id: 14, name: "Liverpool", short_name: "LIV" },
      { id: 15, name: "Man City", short_name: "MCI" },
      { id: 19, name: "Spurs", short_name: "TOT" },
      { id: 18, name: "Nott'm Forest", short_name: "NFO" },
    ]);
    expect(lookup.get(normalizeTeamName("Liverpool"))).toBe(14);
    expect(lookup.get(normalizeTeamName("Man City"))).toBe(15);
    expect(lookup.get(normalizeTeamName("Tottenham"))).toBe(19);
    expect(lookup.get(normalizeTeamName("Nott'm Forest"))).toBe(18);
  });

  it("keys market lambdas by fixture and reports unmatched teams", () => {
    const matches = parseFootballDataCsv(CSV);
    const lookup = buildTeamLookup([
      { id: 14, name: "Liverpool" },
      { id: 3, name: "Bournemouth" },
      { id: 15, name: "Man City" },
    ]);
    const { byFixture, unmatched } = marketLambdas(matches, lookup);
    expect(byFixture.has("14-3")).toBe(true);
    expect(unmatched).toEqual(["Man City v Tottenham"]);
  });
});
