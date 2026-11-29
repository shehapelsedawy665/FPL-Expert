/**
 * Small, dependency-free scoring helpers for the walk-forward backtest.
 * Pure functions so the maths itself can be unit tested.
 */

export function meanAbsoluteError(pairs: Array<{ predicted: number; actual: number }>): number {
  if (pairs.length === 0) return 0;
  const total = pairs.reduce((sum, pair) => sum + Math.abs(pair.predicted - pair.actual), 0);
  return Math.round((total / pairs.length) * 1000) / 1000;
}

function ranks(values: number[]): number[] {
  const order = values
    .map((value, index) => ({ value, index }))
    .sort((a, b) => a.value - b.value);
  const result = new Array<number>(values.length).fill(0);
  for (let position = 0; position < order.length; position += 1) {
    result[order[position].index] = position + 1;
  }
  return result;
}

/** Spearman rank correlation: how well the ordering matches, from -1 to 1. */
export function spearmanCorrelation(predicted: number[], actual: number[]): number {
  if (predicted.length !== actual.length || predicted.length < 2) return 0;
  const rankPredicted = ranks(predicted);
  const rankActual = ranks(actual);
  const n = predicted.length;
  let sumSquared = 0;
  for (let index = 0; index < n; index += 1) {
    const diff = rankPredicted[index] - rankActual[index];
    sumSquared += diff * diff;
  }
  const rho = 1 - (6 * sumSquared) / (n * (n * n - 1));
  return Math.round(rho * 1000) / 1000;
}

/** How many of the predicted top N landed in the actual top N. */
export function topNOverlap(
  rows: Array<{ id: number; predicted: number; actual: number }>,
  n: number
): number {
  if (rows.length === 0 || n <= 0) return 0;
  const predictedTop = [...rows].sort((a, b) => b.predicted - a.predicted).slice(0, n);
  const actualTop = new Set(
    [...rows].sort((a, b) => b.actual - a.actual).slice(0, n).map((row) => row.id)
  );
  return predictedTop.filter((row) => actualTop.has(row.id)).length;
}
