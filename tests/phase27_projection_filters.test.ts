import { describe, expect, it } from "vitest";
import { classifyProjectionFilter, filterProjectionPlayers } from "../services/projection_filters";

const players = [
  { id: 1, team: 1, element_type: 1 },
  { id: 2, team: 1, element_type: 2 },
  { id: 3, team: 15, element_type: 4 },
  { id: 4, team: 15, element_type: 3 },
];

describe("projection filters", () => {
  it("reads no filter as no filter", () => {
    expect(classifyProjectionFilter({})).toEqual({ kind: "none" });
    expect(filterProjectionPlayers(players, { kind: "none" })).toHaveLength(4);
  });

  it("reads a small team_id as a Premier League club", () => {
    const filter = classifyProjectionFilter({ team_id: "15" });
    expect(filter).toEqual({ kind: "team_id", value: 15 });
    expect(filterProjectionPlayers(players, filter).map((p) => p.id)).toEqual([3, 4]);
  });

  it("reads an FPL entry id in team_id as an entry, not as a club", () => {
    // The defect: this used to filter on team === 4107702 and return nothing.
    const filter = classifyProjectionFilter({ team_id: "4107702" });
    expect(filter).toEqual({ kind: "entry_id", value: 4107702 });
    expect(filterProjectionPlayers(players, filter, new Set([1, 4])).map((p) => p.id)).toEqual([1, 4]);
  });

  it("prefers an explicit entry_id over team_id", () => {
    expect(classifyProjectionFilter({ entry_id: "4107702", team_id: "15" })).toEqual({
      kind: "entry_id",
      value: 4107702,
    });
  });

  it("rejects a club id outside 1-20 that is not a plausible entry id", () => {
    expect(classifyProjectionFilter({ team_id: "0" })).toMatchObject({ kind: "error", status: 400 });
    expect(classifyProjectionFilter({ team_id: "-3" })).toMatchObject({ kind: "error", status: 400 });
    expect(classifyProjectionFilter({ team_id: "abc" })).toMatchObject({ kind: "error", status: 400 });
  });

  it("filters one player and one position", () => {
    expect(filterProjectionPlayers(players, classifyProjectionFilter({ player_id: "3" })).map((p) => p.id)).toEqual([3]);
    expect(filterProjectionPlayers(players, classifyProjectionFilter({ element_type: "1" })).map((p) => p.id)).toEqual([1]);
    expect(classifyProjectionFilter({ element_type: "9" })).toMatchObject({ kind: "error" });
  });

  it("returns nothing for an entry with no known squad, instead of silently returning everyone", () => {
    const filter = classifyProjectionFilter({ entry_id: "4107702" });
    expect(filterProjectionPlayers(players, filter, new Set())).toEqual([]);
    expect(filterProjectionPlayers(players, filter, null)).toEqual([]);
  });

  it("returns nothing when the upstream feed is empty", () => {
    expect(filterProjectionPlayers([], { kind: "none" })).toEqual([]);
  });
});
