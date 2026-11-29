/**
 * Mini-league comparison.
 *
 * The question a manager actually asks: am I beating my friends, and who is
 * close enough to catch or be caught by. Pure functions only, so the numbers
 * can be tested without the network.
 */

export const LEAGUE_SERVICE_VERSION = "league-service.v1";

export interface LeagueStandingRow {
  entry: number;
  entry_name: string;
  player_name: string;
  rank: number;
  last_rank: number | null;
  total: number;
  event_total: number | null;
}

export interface LeagueRival {
  entry: number;
  team_name: string;
  manager_name: string;
  rank: number;
  total: number;
  gap: number;
  event_total: number | null;
}

export interface LeagueComparison {
  league_id: number;
  name: string;
  is_mini_league: boolean;
  rank: number | null;
  rank_count: number | null;
  total: number | null;
  leader_total: number | null;
  gap_to_leader: number | null;
  rank_movement: number | null;
  ahead: LeagueRival[];
  behind: LeagueRival[];
}

function toRow(raw: any): LeagueStandingRow {
  return {
    entry: Number(raw?.entry) || 0,
    entry_name: String(raw?.entry_name || ""),
    player_name: String(raw?.player_name || ""),
    rank: Number(raw?.rank) || 0,
    last_rank: Number.isFinite(Number(raw?.last_rank)) ? Number(raw.last_rank) : null,
    total: Number(raw?.total) || 0,
    event_total: Number.isFinite(Number(raw?.event_total)) ? Number(raw.event_total) : null,
  };
}

export function isMiniLeague(league: Record<string, any> | null | undefined): boolean {
  return String(league?.league_type || "") === "x";
}

export function buildLeagueComparison(
  league: Record<string, any>,
  rawRows: Array<Record<string, any>>,
  entryId: number,
  neighbours = 2
): LeagueComparison {
  const rows = (rawRows || []).map(toRow).sort((a, b) => a.rank - b.rank);
  const me = rows.find((row) => row.entry === entryId) || null;
  const leader = rows[0] || null;

  const ahead = me
    ? rows
        .filter((row) => row.rank < me.rank)
        .slice(-neighbours)
        .reverse()
        .map((row) => ({
          entry: row.entry,
          team_name: row.entry_name,
          manager_name: row.player_name,
          rank: row.rank,
          total: row.total,
          gap: row.total - me.total,
          event_total: row.event_total,
        }))
    : [];

  const behind = me
    ? rows
        .filter((row) => row.rank > me.rank)
        .slice(0, neighbours)
        .map((row) => ({
          entry: row.entry,
          team_name: row.entry_name,
          manager_name: row.player_name,
          rank: row.rank,
          total: row.total,
          gap: row.total - me.total,
          event_total: row.event_total,
        }))
    : [];

  return {
    league_id: Number(league?.id) || 0,
    name: String(league?.name || "League"),
    is_mini_league: isMiniLeague(league),
    rank: me ? me.rank : null,
    rank_count: Number(league?.rank_count) || rows.length || null,
    total: me ? me.total : null,
    leader_total: leader ? leader.total : null,
    gap_to_leader: me && leader ? leader.total - me.total : null,
    rank_movement: me && me.last_rank !== null ? me.last_rank - me.rank : null,
    ahead,
    behind,
  };
}

/** Tightest race first. */
export function sortLeaguesForDisplay(comparisons: LeagueComparison[]): LeagueComparison[] {
  return [...comparisons].sort((a, b) => {
    const aGap = a.gap_to_leader === null ? Number.MAX_SAFE_INTEGER : a.gap_to_leader;
    const bGap = b.gap_to_leader === null ? Number.MAX_SAFE_INTEGER : b.gap_to_leader;
    if (aGap !== bGap) return aGap - bGap;
    return a.name.localeCompare(b.name);
  });
}
