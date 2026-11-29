import { describe, expect, it } from "vitest";
import {
  buildLeagueComparison,
  isMiniLeague,
  sortLeaguesForDisplay,
  type LeagueComparison,
} from "../services/league_service";

const rows = [
  { entry: 11, entry_name: "Reds", player_name: "Ali", rank: 1, last_rank: 1, total: 733, event_total: 23 },
  { entry: 22, entry_name: "Blues", player_name: "Mona", rank: 2, last_rank: 4, total: 722, event_total: 41 },
  { entry: 4107702, entry_name: "Sedawy", player_name: "Shehap", rank: 3, last_rank: 5, total: 700, event_total: 60 },
  { entry: 44, entry_name: "Kop", player_name: "Omar", rank: 4, last_rank: 3, total: 690, event_total: 30 },
  { entry: 55, entry_name: "Toon", player_name: "Nada", rank: 5, last_rank: 5, total: 640, event_total: 22 },
];

describe("isMiniLeague", () => {
  it("counts only leagues the manager joined or created", () => {
    expect(isMiniLeague({ league_type: "x" })).toBe(true);
    expect(isMiniLeague({ league_type: "s" })).toBe(false);
    expect(isMiniLeague(null)).toBe(false);
  });
});

describe("buildLeagueComparison", () => {
  const comparison = buildLeagueComparison(
    { id: 137837, name: "El Heee5oooo", league_type: "x", rank_count: 38 },
    rows,
    4107702
  );

  it("finds rank, total and gap to the leader", () => {
    expect(comparison.rank).toBe(3);
    expect(comparison.total).toBe(700);
    expect(comparison.leader_total).toBe(733);
    expect(comparison.gap_to_leader).toBe(33);
  });

  it("reports rank movement from last week", () => {
    expect(comparison.rank_movement).toBe(2);
  });

  it("lists the teams directly above with their gap", () => {
    expect(comparison.ahead.map((rival) => rival.team_name)).toEqual(["Blues", "Reds"]);
    expect(comparison.ahead[0].gap).toBe(22);
  });

  it("lists the teams directly below with a negative gap", () => {
    expect(comparison.behind.map((rival) => rival.team_name)).toEqual(["Kop", "Toon"]);
    expect(comparison.behind[0].gap).toBe(-10);
  });

  it("handles a league the manager is not in", () => {
    const other = buildLeagueComparison({ id: 1, name: "Other", league_type: "x" }, rows, 999);
    expect(other.rank).toBeNull();
    expect(other.ahead).toEqual([]);
    expect(other.gap_to_leader).toBeNull();
  });
});

describe("sortLeaguesForDisplay", () => {
  it("puts the tightest gap first", () => {
    const make = (name: string, gap: number | null): LeagueComparison => ({
      league_id: 1,
      name,
      is_mini_league: true,
      rank: 1,
      rank_count: 10,
      total: 100,
      leader_total: gap === null ? null : 100 + gap,
      gap_to_leader: gap,
      rank_movement: 0,
      ahead: [],
      behind: [],
    });
    const sorted = sortLeaguesForDisplay([make("Far", 90), make("Close", 5), make("Unknown", null)]);
    expect(sorted.map((item) => item.name)).toEqual(["Close", "Far", "Unknown"]);
  });
});
