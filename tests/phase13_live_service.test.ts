import { describe, expect, it } from "vitest";
import {
  elementsStillToPlay,
  scoreLiveSquad,
  sortLiveTable,
  teamsStillToPlay,
  type LiveLookup,
} from "../services/live_service";

const lookup: LiveLookup = {
  1: { name: "Raya", position: "GK", team: "ARS", averagePoints: 4 },
  2: { name: "Salah", position: "MID", team: "LIV", averagePoints: 7 },
  3: { name: "Haaland", position: "FWD", team: "MCI", averagePoints: 8 },
  4: { name: "Bench", position: "DEF", team: "EVE", averagePoints: 2 },
};

const picks = [
  { element: 1, multiplier: 1, is_captain: false },
  { element: 2, multiplier: 1, is_captain: false },
  { element: 3, multiplier: 2, is_captain: true },
  { element: 4, multiplier: 0, is_captain: false },
];

describe("scoreLiveSquad", () => {
  it("doubles the captain and keeps the bench separate", () => {
    const result = scoreLiveSquad({
      entryId: 1,
      teamName: "Mine",
      picks,
      stats: {
        1: { points: 6, minutes: 90, bonus: 1 },
        2: { points: 9, minutes: 90, bonus: 2 },
        3: { points: 12, minutes: 90, bonus: 3 },
        4: { points: 5, minutes: 90, bonus: 0 },
      },
      lookup,
    });
    expect(result.total).toBe(39);
    expect(result.bench_points).toBe(5);
    expect(result.captain_points).toBe(12);
    expect(result.played_count).toBe(4);
    expect(result.projected_total).toBe(39);
  });

  it("projects season averages for players whose team has not played", () => {
    const result = scoreLiveSquad({
      entryId: 1,
      teamName: "Mine",
      picks,
      stats: {
        1: { points: 6, minutes: 90, bonus: 1 },
        2: { points: 0, minutes: 0, bonus: 0 },
        3: { points: 0, minutes: 0, bonus: 0 },
      },
      lookup,
      toPlay: new Set([2, 3]),
    });
    expect(result.total).toBe(6);
    expect(result.to_play_count).toBe(2);
    // 6 + Salah 7 + Haaland 8 doubled
    expect(result.projected_total).toBe(29);
  });

  it("handles an empty squad without throwing", () => {
    const result = scoreLiveSquad({ entryId: 2, teamName: "Empty", picks: [], stats: {}, lookup });
    expect(result.total).toBe(0);
    expect(result.players).toEqual([]);
  });
});

describe("sortLiveTable", () => {
  it("puts the highest points first", () => {
    const rows = [
      { team_name: "B", total: 10 } as any,
      { team_name: "A", total: 20 } as any,
      { team_name: "C", total: 10 } as any,
    ];
    expect(sortLiveTable(rows).map((row) => row.team_name)).toEqual(["A", "B", "C"]);
  });
});

describe("fixture helpers", () => {
  const fixtures = [
    { event: 12, team_h: 1, team_a: 2, finished: true, started: true },
    { event: 12, team_h: 3, team_a: 4, finished: false, started: false },
    { event: 13, team_h: 5, team_a: 6, finished: false, started: false },
  ];

  it("collects the teams still to play in that gameweek only", () => {
    expect([...teamsStillToPlay(fixtures, 12)].sort()).toEqual([3, 4]);
  });

  it("maps those teams back to their players", () => {
    const players = [
      { id: 10, team: 3 },
      { id: 11, team: 4 },
      { id: 12, team: 1 },
    ];
    expect([...elementsStillToPlay(players, new Set([3, 4]))].sort()).toEqual([10, 11]);
  });
});
