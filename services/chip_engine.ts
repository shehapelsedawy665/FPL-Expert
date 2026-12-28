/**
 * Chip decision engine.
 *
 * FPL managers hold four chips: Wildcard, Free Hit, Bench Boost and Triple
 * Captain. The rest of the app already projects expected points for every
 * player, so this module turns those projections into a plain "play it now /
 * save it" call for each chip, with the gain it expects.
 *
 * Everything here is pure: no network, no globals. The chip numbers stay
 * traceable to the inputs that produced them, and the rules are testable.
 */

export const CHIP_ENGINE_VERSION = "chip-engine.v1";

export type ChipName = "WILDCARD" | "FREE_HIT" | "BENCH_BOOST" | "TRIPLE_CAPTAIN";

export type ChipStatus = "PLAY_NOW" | "CONSIDER" | "SAVE" | "USED" | "NO_DATA";

export const CHIP_LABELS: Record<ChipName, string> = {
  WILDCARD: "Wildcard",
  FREE_HIT: "Free Hit",
  BENCH_BOOST: "Bench Boost",
  TRIPLE_CAPTAIN: "Triple Captain",
};

export const CHIP_ORDER: ChipName[] = ["WILDCARD", "FREE_HIT", "BENCH_BOOST", "TRIPLE_CAPTAIN"];

/**
 * How many times each chip can be played in a season. Wildcards come one per
 * half of the season; the rest are single use. FPL changes these from time to
 * time, so they live in one table instead of being spread through the logic.
 */
export const CHIP_ALLOWANCE: Record<ChipName, { per_season: number; per_half: boolean }> = {
  WILDCARD: { per_season: 2, per_half: true },
  FREE_HIT: { per_season: 2, per_half: true },
  BENCH_BOOST: { per_season: 2, per_half: true },
  TRIPLE_CAPTAIN: { per_season: 2, per_half: true },
};

/**
 * Chip copies expire with the half of the season.
 *
 * The official API states it per chip: every chip has a first-half copy with
 * `stop_event: 19` and a second-half copy with `start_event: 20`. So an unused
 * first-half Free Hit is lost at the GW19 deadline (not at the end of the
 * season), and a fresh copy of every chip unlocks for GW20.
 */
export const CHIP_FIRST_HALF_END = 19;
export const CHIP_SECOND_HALF_START = 20; 


/** Expected-point gains at which a chip is worth playing or worth watching. */
/**
 * When a chip is worth playing, in projected points.
 *
 * The triple captain and bench boost bars come from the GW1-11 manager
 * simulation (scripts/simulate_v4.ts): a manager that plays the triple captain
 * once the captain projects 9 or more and the bench boost once the bench projects
 * 12 or more scored 699.6 points over ten seeds against 606.0 with no chips and
 * 631.5 with chips timed like his. The wildcard bar is the rebuild gain that
 * rule used, 12 projected points, and it is not allowed before GW4 because a
 * wildcard before any match has been played rebuilds on priors alone.
 */
export const CHIP_THRESHOLDS = {
  WILDCARD: { play_now: 12, consider: 8 },
  FREE_HIT: { play_now: 10, consider: 6 },
  BENCH_BOOST: { play_now: 12, consider: 8 },
  TRIPLE_CAPTAIN: { play_now: 9, consider: 6 },
} as const;

const FPL_CHIP_NAME_MAP: Record<string, ChipName> = {
  wildcard: "WILDCARD",
  freehit: "FREE_HIT",
  bboost: "BENCH_BOOST",
  "3xc": "TRIPLE_CAPTAIN",
};

export interface ChipAvailability {
  chip: ChipName;
  label: string;
  available: boolean;
  used_events: number[];
  detail: string;
  /** Last gameweek the current copy can be played in; null when it does not expire. */
  expires_after_gameweek?: number | null;
  /** Gameweek from which the current copy is playable (second-half copies). */
  unlocks_at_gameweek?: number | null;
  /** Plain sentence about when the copy dies; null when it does not. */
  expiry_note?: string | null;
}

export interface PoolPlayer {
  player_id: number;
  web_name?: string;
  element_type: number;
  team_id?: number;
  now_cost: number;
  xpts: number;
}

/** First or second half of the season, used for the wildcard allowance. */
export function halfOfSeason(gameweek: number): 1 | 2 {
  return gameweek <= 19 ? 1 : 2;
}

function normaliseChipName(raw: any): ChipName | null {
  const key = String(raw || "").trim().toLowerCase();
  return FPL_CHIP_NAME_MAP[key] || null;
}

/**
 * Works out which chips are still available from the FPL entry history
 * (`/entry/{id}/history/` returns a `chips` array of `{ name, event, time }`).
 */
export function deriveChipAvailability(
  history: Record<string, any> | null | undefined,
  currentGameweek: number,
  options: { firstHalfEnd?: number } = {}
): ChipAvailability[] {
  const firstHalfEnd = Number.isFinite(options.firstHalfEnd) ? Number(options.firstHalfEnd) : CHIP_FIRST_HALF_END;
  const used: Record<ChipName, number[]> = {
    WILDCARD: [],
    FREE_HIT: [],
    BENCH_BOOST: [],
    TRIPLE_CAPTAIN: [],
  };

  const rawChips = Array.isArray(history?.chips) ? history!.chips : [];
  for (const entry of rawChips) {
    const chip = normaliseChipName(entry?.name);
    const event = Number(entry?.event);
    if (chip && Number.isFinite(event) && event > 0) {
      used[chip].push(event);
    }
  }

  const half: 1 | 2 = currentGameweek <= firstHalfEnd ? 1 : 2;

  return CHIP_ORDER.map((chip) => {
    const rule = CHIP_ALLOWANCE[chip];
    const usedEvents = used[chip].slice().sort((a, b) => a - b);
    const usedInHalf = usedEvents.filter((event) =>
      half === 1 ? event <= firstHalfEnd : event > firstHalfEnd
    ).length;
    const usedCount = rule.per_half ? usedInHalf : usedEvents.length;
    const allowance = rule.per_half ? rule.per_season / 2 : rule.per_season;
    const available = usedCount < allowance;
    const detail = usedEvents.length
      ? `Used in GW${usedEvents.join(", GW")}`
      : "Not used yet this season";

    // An unused first-half copy dies at the first-half deadline; a second-half
    // copy is playable from the gameweek after it.
    const expiresAfter = half === 1 ? firstHalfEnd : null;
    const unlocksAt = half === 1 ? null : firstHalfEnd + 1;

    return {
      chip,
      label: CHIP_LABELS[chip],
      available,
      used_events: usedEvents,
      detail,
      expiry_note:
        available && expiresAfter
          ? `This copy must be played by the GW${expiresAfter} deadline or it is lost.`
          : null,
      expires_after_gameweek: available ? expiresAfter : null,
      unlocks_at_gameweek: available ? unlocksAt : null,
    };
  });
}

function byPointsDesc(a: PoolPlayer, b: PoolPlayer): number {
  return b.xpts - a.xpts;
}

function normalisePool(pool: PoolPlayer[]): PoolPlayer[] {
  return (pool || [])
    .filter((p) => p && Number.isFinite(Number(p.xpts)) && Number.isFinite(Number(p.now_cost)))
    .map((p) => ({
      ...p,
      xpts: Number(p.xpts),
      now_cost: Number(p.now_cost),
      element_type: Number(p.element_type),
    }))
    .filter((p) => [1, 2, 3, 4].includes(p.element_type) && p.now_cost > 0)
    .sort(byPointsDesc);
}

/**
 * Best legal starting XI from a player pool, ignoring budget: one keeper,
 * at least 3 defenders, 2 midfielders and 1 forward, at most 5/5/3 outfield.
 */
export function selectBestLegalXi(pool: PoolPlayer[]): { points: number; players: PoolPlayer[] } {
  const players = normalisePool(pool);
  const keeper = players.find((p) => p.element_type === 1) || null;
  const outfield = players.filter((p) => p.element_type !== 1);

  const maxPerPosition: Record<number, number> = { 2: 5, 3: 5, 4: 3 };
  const minPerPosition: Record<number, number> = { 2: 3, 3: 2, 4: 1 };
  const counts: Record<number, number> = { 2: 0, 3: 0, 4: 0 };
  const chosen: PoolPlayer[] = [];

  const canStillReachMinimum = (position: number, slotsLeft: number): boolean => {
    const needed = Object.keys(minPerPosition)
      .map(Number)
      .reduce((total, pos) => total + Math.max(0, minPerPosition[pos] - counts[pos]), 0);
    return needed <= slotsLeft;
  };

  for (const player of outfield) {
    if (chosen.length >= 10) break;
    const position = player.element_type;
    const slotsLeft = 10 - chosen.length;
    if (counts[position] >= maxPerPosition[position]) continue;
    // Keep enough slots free to satisfy the minimums elsewhere.
    const slotsAfter = slotsLeft - 1;
    const neededAfter = Object.keys(minPerPosition)
      .map(Number)
      .reduce(
        (total, pos) =>
          total + Math.max(0, minPerPosition[pos] - (counts[pos] + (pos === position ? 1 : 0))),
        0
      );
    if (neededAfter > slotsAfter) continue;
    if (!canStillReachMinimum(position, slotsAfter)) continue;
    chosen.push(player);
    counts[position] += 1;
  }

  // Safety net: if the greedy pass could not fill the XI, take the best legal
  // leftovers for the positions that are still short.
  if (chosen.length < 10) {
    for (const position of [2, 3, 4]) {
      const stillNeeded = Math.max(0, minPerPosition[position] - counts[position]);
      for (const player of outfield) {
        if (chosen.length >= 10 || counts[position] >= minPerPosition[position]) break;
        if (player.element_type !== position) continue;
        if (chosen.includes(player)) continue;
        chosen.push(player);
        counts[position] += 1;
      }
      void stillNeeded;
    }
  }

  const squad = keeper ? [keeper, ...chosen] : [...chosen];
  const points = squad.reduce((total, player) => total + player.xpts, 0);
  return { points: Number(points.toFixed(2)), players: squad };
}

/**
 * Best 15-man squad inside a budget (in tenths of a million, as FPL stores
 * prices), respecting 2/5/5/3 and the three-players-per-club limit.
 */
export function selectBestSquad(
  pool: PoolPlayer[],
  budgetTenths: number
): { points: number; players: PoolPlayer[]; spend: number } {
  const players = normalisePool(pool);
  const slots: Array<{ element_type: number; count: number }> = [
    { element_type: 1, count: 2 },
    { element_type: 2, count: 5 },
    { element_type: 3, count: 5 },
    { element_type: 4, count: 3 },
  ];

  const cheapest: Record<number, number> = {};
  for (const slot of slots) {
    const prices = players
      .filter((p) => p.element_type === slot.element_type)
      .map((p) => p.now_cost);
    cheapest[slot.element_type] = prices.length ? Math.min(...prices) : 0;
  }

  let remainingBudget = Number(budgetTenths);
  const chosen: PoolPlayer[] = [];
  const clubCounts: Record<number, number> = {};

  const cheapestForRemaining = (remainingSlots: Array<{ element_type: number }>): number =>
    remainingSlots.reduce((total, slot) => total + (cheapest[slot.element_type] || 0), 0);

  const remainingSlots: Array<{ element_type: number }> = [];
  for (const slot of slots) {
    for (let i = 0; i < slot.count; i += 1) {
      remainingSlots.push({ element_type: slot.element_type });
    }
  }

  for (let index = 0; index < remainingSlots.length; index += 1) {
    const target = remainingSlots[index];
    const slotsAfter = remainingSlots.slice(index + 1);
    const reserve = cheapestForRemaining(slotsAfter);
    const positionPlayers = players.filter((p) => p.element_type === target.element_type);

    let picked: PoolPlayer | null = null;
    for (const player of positionPlayers) {
      if (chosen.includes(player)) continue;
      const club = Number(player.team_id ?? -1);
      if (club >= 0 && (clubCounts[club] || 0) >= 3) continue;
      if (player.now_cost + reserve > remainingBudget) continue;
      picked = player;
      break;
    }

    // If nothing fits the budget, fall back to the cheapest legal option so the
    // squad is still complete and the estimate stays honest.
    if (!picked) {
      const affordable = positionPlayers
        .filter((p) => !chosen.includes(p))
        .filter((p) => {
          const club = Number(p.team_id ?? -1);
          return club < 0 || (clubCounts[club] || 0) < 3;
        })
        .sort((a, b) => a.now_cost - b.now_cost || b.xpts - a.xpts);
      picked = affordable[0] || null;
    }

    if (!picked) continue;
    chosen.push(picked);
    remainingBudget -= picked.now_cost;
    const club = Number(picked.team_id ?? -1);
    if (club >= 0) clubCounts[club] = (clubCounts[club] || 0) + 1;
  }

  const spend = chosen.reduce((total, player) => total + player.now_cost, 0);
  const startingXi = selectBestLegalXi(chosen);
  return {
    points: startingXi.points,
    players: chosen,
    spend: Number(spend.toFixed(1)),
  };
}

export interface ChipContext {
  gameweek: number;
  availability: ChipAvailability[];
  current_xi_points: number;
  bench_points: number;
  captain_points: number;
  best_xi_points: number | null;
  best_squad_points: number | null;
  /**
   * Fixture facts, when the caller has them. A chip is scored on the squad the
   * manager actually holds this gameweek, and a player with no fixture scores
   * nothing whatever his projection says, so these override the projection.
   */
  captain_has_fixture?: boolean;
  starting_xi_without_fixture?: number;
  bench_without_fixture?: number;
  /** Gameweek before which a wildcard rebuild is meaningless: before any match
   * has been played there is nothing but priors to rebuild on. */
  wildcard_earliest_gw?: number;
}

export interface ChipRecommendation {
  chip: ChipName;
  label: string;
  status: ChipStatus;
  available: boolean;
  used_events: number[];
  estimated_gain: number | null;
  reason: string;
  /** Last gameweek this chip copy can be played in, when it expires. */
  expires_after_gameweek?: number | null;
}

function statusFor(chip: ChipName, gain: number): ChipStatus {
  const thresholds = CHIP_THRESHOLDS[chip];
  if (gain >= thresholds.play_now) return "PLAY_NOW";
  if (gain >= thresholds.consider) return "CONSIDER";
  return "SAVE";
}

/**
 * Turns projected points into one recommendation per chip. Gains are always
 * compared against the squad the manager already has, so "gain" means the
 * extra expected points the chip buys this gameweek.
 */
export function evaluateChips(context: ChipContext): ChipRecommendation[] {
  const availability = context.availability || [];
  const byChip: Record<string, ChipAvailability> = {};
  for (const item of availability) byChip[item.chip] = item;

  return CHIP_ORDER.map((chip) => {
    const evaluated = evaluateOne(chip, byChip[chip], context);
    const info = byChip[chip];
    const expires = evaluated.available && info ? info.expires_after_gameweek ?? null : null;
    const note = evaluated.available && info ? info.expiry_note : null;
    return {
      ...evaluated,
      expires_after_gameweek: expires,
      reason: note ? `${evaluated.reason} ${note}`.trim() : evaluated.reason,
    };
  });
}

function evaluateOne(chip: ChipName, info: ChipAvailability | undefined, context: ChipContext): ChipRecommendation {
  {
    const available = info ? info.available : true;
    const usedEvents = info ? info.used_events : [];
    const label = CHIP_LABELS[chip];

    if (!available) {
      return {
        chip,
        label,
        status: "USED" as ChipStatus,
        available: false,
        used_events: usedEvents,
        estimated_gain: null,
        reason: info?.detail || "Already used this season",
      };
    }

    return buildRecommendation(chip, label, usedEvents, context);
  }
}

function buildRecommendation(
  chip: ChipName,
  label: string,
  usedEvents: number[],
  context: ChipContext
): ChipRecommendation {
  {
    let gain: number | null = null;
    let reason = "";

    if (chip === "TRIPLE_CAPTAIN") {
      gain = Number(context.captain_points.toFixed(2));
      reason = `Captain projects ${gain.toFixed(1)} xPts, so the extra multiplier adds about ${gain.toFixed(1)}.`;
    } else if (chip === "BENCH_BOOST") {
      gain = Number(context.bench_points.toFixed(2));
      reason = `Your bench projects ${gain.toFixed(1)} xPts this gameweek.`;
    } else if (chip === "FREE_HIT") {
      if (context.best_xi_points === null) {
        return {
          chip,
          label,
          status: "NO_DATA" as ChipStatus,
          available: true,
          used_events: usedEvents,
          estimated_gain: null,
          reason: "Player projections are unavailable, so the gain cannot be estimated.",
        };
      }
      gain = Number((context.best_xi_points - context.current_xi_points).toFixed(2));
      reason = `The best legal XI from the whole pool projects ${context.best_xi_points.toFixed(
        1
      )} xPts against your ${context.current_xi_points.toFixed(1)}.`;
    } else {
      if (context.best_squad_points === null) {
        return {
          chip,
          label,
          status: "NO_DATA" as ChipStatus,
          available: true,
          used_events: usedEvents,
          estimated_gain: null,
          reason: "Player projections are unavailable, so the gain cannot be estimated.",
        };
      }
      gain = Number((context.best_squad_points - context.current_xi_points).toFixed(2));
      reason = `A rebuilt squad inside your budget projects ${context.best_squad_points.toFixed(
        1
      )} xPts against your ${context.current_xi_points.toFixed(1)}.`;
    }

    // Fixture gates. These come after the gain because a projection is an
    // average over players who may not play at all this gameweek.
    let status = statusFor(chip, gain);
    const blanks = (count: number | undefined) => (Number.isFinite(count) ? Math.max(0, Number(count)) : 0);

    if (chip === "TRIPLE_CAPTAIN" && context.captain_has_fixture === false) {
      status = "SAVE";
      reason = `Your captain has no fixture this gameweek, so tripling him adds nothing.`;
    } else if (chip === "BENCH_BOOST" && blanks(context.bench_without_fixture) > 0) {
      const missing = blanks(context.bench_without_fixture);
      status = "SAVE";
      reason = `${missing} of your bench ${missing === 1 ? "has" : "have"} no fixture this gameweek, so the bench cannot score in full.`;
    } else if (chip === "FREE_HIT" && blanks(context.starting_xi_without_fixture) >= 3) {
      const missing = blanks(context.starting_xi_without_fixture);
      status = "PLAY_NOW";
      reason = `${missing} of your eleven have no fixture this gameweek, which is what the free hit is for.`;
    } else if (
      chip === "WILDCARD" &&
      Number.isFinite(context.wildcard_earliest_gw) &&
      context.gameweek < Number(context.wildcard_earliest_gw)
    ) {
      status = "SAVE";
      reason = `A wildcard before GW${context.wildcard_earliest_gw} rebuilds on last season's numbers alone, so it waits.`;
    }

    return {
      chip,
      label,
      status,
      available: true,
      used_events: usedEvents,
      estimated_gain: gain,
      reason,
    };
  }
}

export function summariseChips(recommendations: ChipRecommendation[]): {
  play_now: ChipRecommendation[];
  consider: ChipRecommendation[];
} {
  return {
    play_now: recommendations.filter((item) => item.status === "PLAY_NOW"),
    consider: recommendations.filter((item) => item.status === "CONSIDER"),
  };
}
