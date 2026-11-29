import { describe, expect, it } from "vitest";
import {
  buildRivalComparison,
  summariseTransfers,
  type PlayerLookup,
} from "../services/rival_service";

const lookup: PlayerLookup = {
  1: { name: "Raya", position: "GK", team: "ARS", points: 60, cost: 5.5 },
  2: { name: "Gabriel", position: "DEF", team: "ARS", points: 88, cost: 6.2 },
  3: { name: "Salah", position: "MID", team: "LIV", points: 140, cost: 13.1 },
  4: { name: "Haaland", position: "FWD", team: "MCI", points: 150, cost: 14.8 },
  5: { name: "Palmer", position: "MID", team: "CHE", points: 120, cost: 10.9 },
  6: { name: "Watkins", position: "FWD", team: "AVL", points: 95, cost: 8.9 },
};

function pick(element: number, extra: Record<string, any> = {}) {
  return {
    element,
    position: extra.position ?? element,
    multiplier: extra.multiplier ?? 1,
    is_captain: extra.is_captain ?? false,
    is_vice_captain: false,
    element_type: extra.element_type ?? 3,
  };
}

const myPicks = [pick(1), pick(2), pick(3), pick(4, { is_captain: true, multiplier: 2 })];
const rivalPicks = [pick(1), pick(2), pick(5), pick(4, { is_captain: true, multiplier: 2 })];

describe("buildRivalComparison", () => {
  const comparison = buildRivalComparison({
    rival: {
      id: 6107556,
      name: "AntshWgry",
      player_first_name: "Hossam",
      player_last_name: "Elesawy",
      summary_overall_points: 678,
      summary_event_points: 14,
      active_chip: null,
    },
    rivalPicks,
    myPicks,
    myTotalPoints: 644,
    lookup,
    gameweek: 12,
    rivalTransfers: [
      { event: 11, element_in: 5, element_out: 6 },
      { event: 12, element_in: 2, element_out: 3 },
    ],
  });

  it("identifies the rival and the gap to me", () => {
    expect(comparison.rival_id).toBe(6107556);
    expect(comparison.team_name).toBe("AntshWgry");
    expect(comparison.manager_name).toBe("Hossam Elesawy");
    expect(comparison.points_gap).toBe(34);
  });

  it("picks out their captain", () => {
    expect(comparison.captain?.name).toBe("Haaland");
  });

  it("lists only the players they own and I do not, best first", () => {
    expect(comparison.only_rival.map((row) => row.name)).toEqual(["Palmer"]);
  });

  it("lists only the players I own and they do not", () => {
    expect(comparison.only_me.map((row) => row.name)).toEqual(["Salah"]);
  });

  it("lists the shared players", () => {
    expect(comparison.shared.map((row) => row.name).sort()).toEqual(["Gabriel", "Haaland", "Raya"]);
  });

  it("orders the squad by position then points", () => {
    expect(comparison.squad.map((row) => row.position)).toEqual(["GK", "DEF", "MID", "FWD"]);
  });

  it("works without my team, leaving the gap and my differentials empty", () => {
    const solo = buildRivalComparison({
      rival: { id: 1, name: "Solo" },
      rivalPicks,
      myPicks: null,
      lookup,
      gameweek: 12,
    });
    expect(solo.points_gap).toBeNull();
    expect(solo.only_me).toEqual([]);
    // Without my squad every rival player counts as a differential.
    expect(solo.only_rival).toHaveLength(4);
  });

  it("falls back to a readable name for unknown players", () => {
    const unknown = buildRivalComparison({
      rival: { id: 2, name: "Mystery" },
      rivalPicks: [pick(999)],
      lookup,
      gameweek: 12,
    });
    expect(unknown.squad[0].name).toBe("Unknown player");
  });
});

describe("summariseTransfers", () => {
  it("shows the newest moves first and respects the limit", () => {
    const rows = summariseTransfers(
      [
        { event: 9, element_in: 3, element_out: 5 },
        { event: 12, element_in: 4, element_out: 6 },
        { event: 11, element_in: 2, element_out: 1 },
      ],
      lookup,
      2
    );
    expect(rows).toEqual([
      { event: 12, player_in: "Haaland", player_out: "Watkins" },
      { event: 11, player_in: "Gabriel", player_out: "Raya" },
    ]);
  });

  it("returns an empty list when the rival made no moves", () => {
    expect(summariseTransfers([], lookup)).toEqual([]);
  });
});
