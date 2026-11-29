import { describe, expect, it } from "vitest";
import {
  meanAbsoluteError,
  spearmanCorrelation,
  topNOverlap,
} from "../services/backtest_metrics";

describe("meanAbsoluteError", () => {
  it("averages the absolute misses", () => {
    expect(
      meanAbsoluteError([
        { predicted: 5, actual: 3 },
        { predicted: 2, actual: 4 },
      ])
    ).toBe(2);
  });

  it("returns zero for no rows instead of NaN", () => {
    expect(meanAbsoluteError([])).toBe(0);
  });
});

describe("spearmanCorrelation", () => {
  it("is 1 for a perfect ordering", () => {
    expect(spearmanCorrelation([1, 2, 3, 4], [10, 20, 30, 40])).toBe(1);
  });

  it("is -1 for the exact reverse", () => {
    expect(spearmanCorrelation([1, 2, 3, 4], [40, 30, 20, 10])).toBe(-1);
  });

  it("does not divide by zero on tiny inputs", () => {
    expect(spearmanCorrelation([1], [2])).toBe(0);
  });
});

describe("topNOverlap", () => {
  it("counts how many predicted picks landed in the actual top N", () => {
    const rows = [
      { id: 1, predicted: 9, actual: 9 },
      { id: 2, predicted: 8, actual: 1 },
      { id: 3, predicted: 1, actual: 8 },
    ];
    expect(topNOverlap(rows, 2)).toBe(1);
  });

  it("returns zero for an empty shortlist request", () => {
    expect(topNOverlap([{ id: 1, predicted: 1, actual: 1 }], 0)).toBe(0);
  });
});
