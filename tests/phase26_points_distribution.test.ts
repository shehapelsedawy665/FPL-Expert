import { describe, expect, it } from "vitest";
import {
  buildPointsDistribution,
  scoreTenPlus,
} from "../services/points_distribution";

function row(round: number, points: number, minutes = 90) {
  return { round, minutes, total_points: points };
}

describe("points distribution", () => {
  it("builds floor, ceiling and probabilities from the player's own matches", () => {
    const history = [row(1, 2), row(2, 5), row(3, 12), row(4, 1), row(5, 8)];
    const distribution = buildPointsDistribution({ history, gw: 6 });
    expect(distribution.basis).toBe("player");
    expect(distribution.matches).toBe(5);
    expect(distribution.p10plus).toBeGreaterThan(0);
    expect(distribution.pleq2).toBeGreaterThan(0);
    expect(distribution.floor).toBeLessThan(distribution.ceiling);
    expect(distribution.expected).toBeGreaterThan(0);
  });

  it("reads only matches before the gameweek it is predicting", () => {
    const history = [row(1, 2), row(2, 5), row(3, 4), row(4, 3), row(5, 6)];
    const honest = buildPointsDistribution({ history, gw: 6 });
    const withFuture = buildPointsDistribution({ history: [...history, row(6, 20), row(7, 20)], gw: 6 });
    expect(withFuture.p10plus).toBeCloseTo(honest.p10plus, 9);
    expect(withFuture.expected).toBeCloseTo(honest.expected, 9);
  });

  it("falls back to the positional prior when the sample is too small", () => {
    const prior = [
      { points: 2, probability: 0.5 },
      { points: 6, probability: 0.5 },
    ];
    const distribution = buildPointsDistribution({ history: [row(1, 3)], gw: 2, prior });
    expect(distribution.basis).toBe("position_prior");
    expect(distribution.expected).toBeCloseTo(4, 6);
  });

  it("mixes in prior mass so an unseen outcome is not impossible", () => {
    const history = [row(1, 5), row(2, 6), row(3, 7), row(4, 5)];
    const pure = buildPointsDistribution({ history, gw: 5 });
    expect(pure.pleq2).toBe(0);
    const mixed = buildPointsDistribution({
      history,
      gw: 5,
      prior: [{ points: 0, probability: 1 }],
      priorWeight: 0.2,
    });
    expect(mixed.pleq2).toBeGreaterThan(0);
  });

  it("re-centres on an anchor without changing the spread", () => {
    const history = [row(1, 2), row(2, 6), row(3, 4)];
    const plain = buildPointsDistribution({ history, gw: 4 });
    const anchored = buildPointsDistribution({ history, gw: 4, meanAnchor: 8 });
    expect(anchored.expected).toBeCloseTo(8, 6);
    expect(anchored.ceiling - anchored.floor).toBeCloseTo(plain.ceiling - plain.floor, 6);
  });

  it("scores a probability against a base rate", () => {
    const score = scoreTenPlus([
      { probability: 0.1, hit: false },
      { probability: 0.9, hit: true },
      { probability: 0.2, hit: false },
      { probability: 0.8, hit: false },
    ]);
    expect(score.samples).toBe(4);
    expect(score.observedRate).toBeCloseTo(0.25, 6);
    expect(score.brier).toBeLessThan(score.baseRateBrier);
  });
});
