import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearResponseCache,
  fetchClassicLeagueStandings,
  LEAGUE_STANDINGS_PAGE_SIZE,
} from "../services/fpl_service";
import { buildLeagueComparison } from "../services/league_service";

const ME = 4107702;

function makeRows(page: number, total: number) {
  const start = (page - 1) * LEAGUE_STANDINGS_PAGE_SIZE;
  const rows = [];
  for (let i = 0; i < LEAGUE_STANDINGS_PAGE_SIZE && start + i < total; i += 1) {
    const rank = start + i + 1;
    rows.push({
      entry: rank === 85 ? ME : 900000 + rank,
      entry_name: rank === 85 ? "Sedawy" : `Team ${rank}`,
      player_name: rank === 85 ? "Shehap" : `Manager ${rank}`,
      rank,
      last_rank: rank,
      total: 800 - rank,
      event_total: 20,
    });
  }
  return rows;
}

function stubStandings(total: number) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (url: string) => {
    calls.push(url);
    const match = /page_standings=(\d+)/.exec(url);
    const page = match ? Number(match[1]) : 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        league: { id: 570, name: "Big League", league_type: "x" },
        standings: {
          has_next: page * LEAGUE_STANDINGS_PAGE_SIZE < total,
          page,
          results: makeRows(page, total),
        },
      }),
    } as any;
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

beforeEach(() => {
  clearResponseCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearResponseCache();
});

describe("fetchClassicLeagueStandings paging", () => {
  it("stops after page one when no entry is requested", async () => {
    const calls = stubStandings(150);
    const rows = await fetchClassicLeagueStandings(570);
    expect(rows).toHaveLength(LEAGUE_STANDINGS_PAGE_SIZE);
    expect(calls).toHaveLength(1);
  });

  it("follows has_next until the manager's row turns up", async () => {
    const calls = stubStandings(150);
    const rows = await fetchClassicLeagueStandings(570, { entryId: ME });
    expect(rows.some((row) => row.entry === ME)).toBe(true);
    expect(calls.length).toBe(2);
    expect(calls[1]).toContain("page_standings=2");
  });

  it("jumps straight to the page hinted by the manager's rank", async () => {
    const calls = stubStandings(150);
    const rows = await fetchClassicLeagueStandings(570, { entryId: ME, entryRank: 85 });
    expect(rows.some((row) => row.entry === ME)).toBe(true);
    // page 1 for the leader, then the hinted page only
    expect(calls.length).toBe(2);
    expect(calls[1]).toContain("page_standings=2");
  });

  it("ranks the manager in a 150-member league and keeps the real leader", async () => {
    stubStandings(150);
    const rows = await fetchClassicLeagueStandings(570, { entryId: ME, entryRank: 85 });
    const comparison = buildLeagueComparison(
      { id: 570, name: "Big League", league_type: "x", rank_count: 150 },
      rows,
      ME
    );
    expect(comparison.rank).toBe(85);
    expect(comparison.total).toBe(715);
    expect(comparison.leader_total).toBe(799);
    expect(comparison.gap_to_leader).toBe(84);
    expect(comparison.ahead.map((rival) => rival.rank)).toEqual([84, 83]);
    expect(comparison.behind.map((rival) => rival.rank)).toEqual([86, 87]);
  });

  it("does not loop forever when the manager is missing from every page", async () => {
    const calls = stubStandings(150);
    const rows = await fetchClassicLeagueStandings(570, { entryId: 1, maxPages: 3 });
    expect(calls.length).toBe(3);
    expect(rows.length).toBe(150);
  });
});
