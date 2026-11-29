import { describe, expect, it } from "vitest";
import { blendExpectedPoints, blendProjectionMaps, DEFAULT_BLEND_WEIGHT } from "../services/blend_projection";

describe("blend projection", () => {
  it("weights the two projections and defaults to 0.7 on the per-90 model", () => {
    expect(DEFAULT_BLEND_WEIGHT).toBe(0.7);
    expect(blendExpectedPoints(10, 0)).toBeCloseTo(7, 5);
    expect(blendExpectedPoints(10, 0, 0.5)).toBeCloseTo(5, 5);
    expect(blendExpectedPoints(0, 10, 0)).toBeCloseTo(10, 5);
  });

  it("clamps a weight outside zero to one and survives bad numbers", () => {
    expect(blendExpectedPoints(10, 0, 5)).toBeCloseTo(10, 5);
    expect(blendExpectedPoints(10, 0, -2)).toBeCloseTo(0, 5);
    expect(blendExpectedPoints(Number.NaN, 4)).toBeCloseTo(1.2, 5);
  });

  it("blends two maps and keeps a player who appears in only one", () => {
    const blended = blendProjectionMaps(
      new Map([
        [1, 10],
        [2, 4],
      ]),
      new Map([
        [1, 2],
        [3, 9],
      ])
    );
    expect(blended.get(1)).toBeCloseTo(7.6, 5);
    expect(blended.get(2)).toBe(4);
    expect(blended.get(3)).toBe(9);
  });
});
