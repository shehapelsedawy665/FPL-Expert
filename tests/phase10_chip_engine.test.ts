import { describe, expect, it } from "vitest";
import {
  CHIP_ENGINE_VERSION,
  CHIP_THRESHOLDS,
  deriveChipAvailability,
  evaluateChips,
  halfOfSeason,
  selectBestLegalXi,
  selectBestSquad,
  summariseChips,
  type PoolPlayer,
} from "../services/chip_engine";

function player(
  id: number,
  element_type: number,
  xpts: number,
  now_cost = 50,
  team_id = id % 20
): PoolPlayer {
  return { player_id: id, element_type, xpts, now_cost, team_id };
}

describe("chip engine version", () => {
  it("exposes a version string", () => {
    expect(CHIP_ENGINE_VERSION).toBe("chip-engine.v1");
  });
});

describe("halfOfSeason", () => {
  it("splits the season at gameweek 19", () => {
    expect(halfOfSeason(1)).toBe(1);
    expect(halfOfSeason(19)).toBe(1);
    expect(halfOfSeason(20)).toBe(2);
    expect(halfOfSeason(38)).toBe(2);
  });
});

describe("deriveChipAvailability", () => {
  it("reports every chip as available before any are played", () => {
    const chips = deriveChipAvailability(null, 13);
    expect(chips).toHaveLength(4);
    expect(chips.every((chip) => chip.available)).toBe(true);
    expect(chips.every((chip) => chip.detail === "Not used yet this season")).toBe(true);
  });

  it("marks a used chip as unavailable and records the gameweek", () => {
    const chips = deriveChipAvailability(
      { chips: [{ name: "bboost", event: 9, time: "2026-10-20T10:00:00Z" }] },
      13
    );
    const benchBoost = chips.find((chip) => chip.chip === "BENCH_BOOST")!;
    expect(benchBoost.available).toBe(false);
    expect(benchBoost.used_events).toEqual([9]);
    expect(benchBoost.detail).toContain("GW9");
  });

  it("lets a wildcard come back in the second half of the season", () => {
    const usedFirstHalf = deriveChipAvailability({ chips: [{ name: "wildcard", event: 8 }] }, 13);
    expect(usedFirstHalf.find((chip) => chip.chip === "WILDCARD")!.available).toBe(false);

    const usedSecondHalf = deriveChipAvailability({ chips: [{ name: "wildcard", event: 8 }] }, 25);
    expect(usedSecondHalf.find((chip) => chip.chip === "WILDCARD")!.available).toBe(true);
  });

  it("ignores chip names it does not recognise", () => {
    const chips = deriveChipAvailability({ chips: [{ name: "mystery", event: 4 }] }, 13);
    expect(chips.every((chip) => chip.used_events.length === 0)).toBe(true);
  });
});

describe("selectBestLegalXi", () => {
  const pool: PoolPlayer[] = [
    player(1, 1, 4),
    player(2, 1, 3),
    player(3, 2, 9),
    player(4, 2, 8),
    player(5, 2, 7),
    player(6, 2, 6),
    player(7, 2, 5),
    player(8, 2, 1),
    player(9, 3, 10),
    player(10, 3, 9.5),
    player(11, 3, 9),
    player(12, 3, 8),
    player(13, 3, 7),
    player(14, 3, 2),
    player(15, 4, 11),
    player(16, 4, 10),
    player(17, 4, 9),
    player(18, 4, 8),
  ];

  it("returns eleven players with the best keeper and the top outfield picks", () => {
    const result = selectBestLegalXi(pool);
    expect(result.players).toHaveLength(11);
    expect(result.players[0].player_id).toBe(1);
    const ids = result.players.map((p) => p.player_id);
    expect(ids).toContain(15);
    expect(ids).toContain(9);
    expect(result.points).toBeGreaterThan(0);
  });

  it("respects the formation minimums", () => {
    const result = selectBestLegalXi(pool);
    const defenders = result.players.filter((p) => p.element_type === 2).length;
    const midfielders = result.players.filter((p) => p.element_type === 3).length;
    const forwards = result.players.filter((p) => p.element_type === 4).length;
    expect(defenders).toBeGreaterThanOrEqual(3);
    expect(defenders).toBeLessThanOrEqual(5);
    expect(midfielders).toBeGreaterThanOrEqual(2);
    expect(midfielders).toBeLessThanOrEqual(5);
    expect(forwards).toBeGreaterThanOrEqual(1);
    expect(forwards).toBeLessThanOrEqual(3);
  });

  it("handles an empty pool without throwing", () => {
    const result = selectBestLegalXi([]);
    expect(result.players).toHaveLength(0);
    expect(result.points).toBe(0);
  });
});

describe("selectBestSquad", () => {
  const pool: PoolPlayer[] = [];
  let id = 100;
  for (const position of [1, 2, 3, 4]) {
    for (let index = 0; index < 12; index += 1) {
      id += 1;
      pool.push(player(id, position, 10 - index * 0.5, 40 + index * 5, index % 15));
    }
  }

  it("builds a fifteen player squad within the budget", () => {
    const result = selectBestSquad(pool, 1000);
    expect(result.players).toHaveLength(15);
    expect(result.spend).toBeLessThanOrEqual(1000);
  });

  it("keeps the 2/5/5/3 shape", () => {
    const result = selectBestSquad(pool, 1000);
    const count = (position: number) =>
      result.players.filter((p) => p.element_type === position).length;
    expect(count(1)).toBe(2);
    expect(count(2)).toBe(5);
    expect(count(3)).toBe(5);
    expect(count(4)).toBe(3);
  });

  it("never takes more than three players from one club", () => {
    const tightPool: PoolPlayer[] = [];
    for (let index = 0; index < 30; index += 1) {
      tightPool.push(player(200 + index, [1, 2, 3, 4][index % 4], 20 - index * 0.1, 45, 7));
    }
    const result = selectBestSquad(tightPool, 2000);
    const fromClubSeven = result.players.filter((p) => p.team_id === 7).length;
    expect(fromClubSeven).toBeLessThanOrEqual(3);
  });
});

describe("evaluateChips", () => {
  const availability = deriveChipAvailability({ chips: [{ name: "3xc", event: 6 }] }, 13);

  it("recommends playing the bench boost when the bench projects well", () => {
    const [wildcard, freeHit, benchBoost, tripleCaptain] = evaluateChips({
      gameweek: 13,
      availability,
      current_xi_points: 50,
      bench_points: 13,
      captain_points: 8,
      best_xi_points: 56,
      best_squad_points: 54,
    });
    expect(benchBoost.status).toBe("PLAY_NOW");
    expect(benchBoost.estimated_gain).toBe(13);
    expect(wildcard.status).toBe("SAVE");
    expect(freeHit.status).toBe("CONSIDER");
    expect(tripleCaptain.status).toBe("USED");
    expect(tripleCaptain.available).toBe(false);
  });

  it("uses the thresholds it publishes", () => {
    const [, , , tripleCaptain] = evaluateChips({
      gameweek: 13,
      availability: deriveChipAvailability(null, 13),
      current_xi_points: 50,
      bench_points: 2,
      captain_points: CHIP_THRESHOLDS.TRIPLE_CAPTAIN.play_now,
      best_xi_points: 51,
      best_squad_points: 51,
    });
    expect(tripleCaptain.status).toBe("PLAY_NOW");
  });

  it("reports no data when the pool projections are missing", () => {
    const [wildcard, freeHit] = evaluateChips({
      gameweek: 13,
      availability: deriveChipAvailability(null, 13),
      current_xi_points: 50,
      bench_points: 3,
      captain_points: 6,
      best_xi_points: null,
      best_squad_points: null,
    });
    expect(wildcard.status).toBe("NO_DATA");
    expect(freeHit.status).toBe("NO_DATA");
    expect(wildcard.estimated_gain).toBeNull();
  });

  it("summarises the chips worth acting on", () => {
    const recommendations = evaluateChips({
      gameweek: 13,
      availability: deriveChipAvailability(null, 13),
      current_xi_points: 50,
      bench_points: 13,
      captain_points: 8,
      best_xi_points: 62,
      best_squad_points: 70,
    });
    const summary = summariseChips(recommendations);
    expect(summary.play_now.map((chip) => chip.chip)).toContain("BENCH_BOOST");
    expect(summary.play_now.map((chip) => chip.chip)).toContain("FREE_HIT");
    expect(summary.play_now.map((chip) => chip.chip)).toContain("WILDCARD");
  });

  it("refuses to triple a captain with no fixture", () => {
    const [, , , tripleCaptain] = evaluateChips({
      gameweek: 13,
      availability: deriveChipAvailability(null, 13),
      current_xi_points: 50,
      bench_points: 3,
      captain_points: 9,
      best_xi_points: 52,
      best_squad_points: 52,
      captain_has_fixture: false,
    });
    expect(tripleCaptain.status).toBe("SAVE");
    expect(tripleCaptain.reason).toContain("no fixture");
  });

  it("refuses the bench boost when part of the bench has no fixture", () => {
    const [, , benchBoost] = evaluateChips({
      gameweek: 13,
      availability: deriveChipAvailability(null, 13),
      current_xi_points: 50,
      bench_points: 14,
      captain_points: 6,
      best_xi_points: 52,
      best_squad_points: 52,
      bench_without_fixture: 2,
    });
    expect(benchBoost.status).toBe("SAVE");
    expect(benchBoost.reason).toContain("2 of your bench");
  });

  it("plays the free hit when three of the eleven have no fixture", () => {
    const [, freeHit] = evaluateChips({
      gameweek: 13,
      availability: deriveChipAvailability(null, 13),
      current_xi_points: 50,
      bench_points: 3,
      captain_points: 6,
      best_xi_points: 52,
      best_squad_points: 52,
      starting_xi_without_fixture: 3,
    });
    expect(freeHit.status).toBe("PLAY_NOW");
    expect(freeHit.reason).toContain("free hit is for");
  });

  it("holds the wildcard before the gameweek it is willing to rebuild in", () => {
    const [wildcard] = evaluateChips({
      gameweek: 2,
      availability: deriveChipAvailability(null, 2),
      current_xi_points: 50,
      bench_points: 3,
      captain_points: 6,
      best_xi_points: 80,
      best_squad_points: 90,
      wildcard_earliest_gw: 4,
    });
    expect(wildcard.status).toBe("SAVE");
    expect(wildcard.reason).toContain("GW4");
  });
});

