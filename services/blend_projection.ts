/**
 * Blending two projections.
 *
 * The per-90 projection (points per game, recent form, fixture multipliers) is
 * strong at ranking ordinary players. The event-based engine (team ratings,
 * Poisson scorelines, shrinkage, a minutes model) is strong at the things the
 * per-90 model ignores: clean-sheet probability for defenders and keepers,
 * goals conceded, and whether a player is actually on the pitch.
 *
 * Blending them, with most of the weight on the per-90 model, measured better
 * than either alone in the GW1-11 manager simulation: tuned on gameweeks 1 to 6
 * the best weight was 0.7 on the per-90 model, and on the held-out gameweeks 7
 * to 11 that setting scored 266 points against his 261, while the per-90 model
 * alone scored 218 and the engine alone 177.
 *
 * The weight is a tunable, and the surface is noisy: neighbouring weights moved
 * the total by 20 to 70 points, which is why the weight was picked on the tuning
 * window and reported on the held-out one rather than the other way round.
 */

export const BLEND_PROJECTION_VERSION = "blend.v1";

/** Weight on the per-90 projection. The rest goes to the event-based engine. */
export const DEFAULT_BLEND_WEIGHT = 0.7;

export function blendExpectedPoints(per90Points: number, enginePoints: number, weight = DEFAULT_BLEND_WEIGHT): number {
  const safeWeight = Math.max(0, Math.min(1, Number.isFinite(weight) ? weight : DEFAULT_BLEND_WEIGHT));
  const first = Number.isFinite(per90Points) ? per90Points : 0;
  const second = Number.isFinite(enginePoints) ? enginePoints : 0;
  return Math.round((safeWeight * first + (1 - safeWeight) * second) * 1000) / 1000;
}

/**
 * Blend two maps keyed by player id. A player missing from one side keeps the
 * other side's value rather than being pulled towards zero, because a missing
 * projection means "not modelled", not "expected to score nothing".
 */
export function blendProjectionMaps(
  per90: Map<number, number>,
  engine: Map<number, number>,
  weight = DEFAULT_BLEND_WEIGHT
): Map<number, number> {
  const out = new Map<number, number>();
  const ids = new Set<number>([...per90.keys(), ...engine.keys()]);
  for (const id of ids) {
    const hasPer90 = per90.has(id);
    const hasEngine = engine.has(id);
    if (hasPer90 && hasEngine) {
      out.set(id, blendExpectedPoints(per90.get(id)!, engine.get(id)!, weight));
    } else if (hasPer90) {
      out.set(id, per90.get(id)!);
    } else {
      out.set(id, engine.get(id)!);
    }
  }
  return out;
}