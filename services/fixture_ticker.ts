/**
 * Fixture ticker.
 *
 * Which teams have the softest run coming, and which players face a wall. Pure
 * functions so the ordering can be tested without the network.
 */

export const FIXTURE_TICKER_VERSION = "fixture-ticker.v1";

export interface TickerFixture {
  gameweek: number;
  opponent: string;
  home: boolean;
  difficulty: number;
}

export interface TickerRow {
  team_id: number;
  team: string;
  fixtures: TickerFixture[];
  averageDifficulty: number;
  softGames: number;
}

/**
 * One row per team, with the next `horizon` fixtures in gameweek order.
 * Difficulty is FPL's own per-fixture rating (2 easy to 5 brutal).
 */
export function buildTicker(
  fixtures: Array<Record<string, any>>,
  teams: Array<Record<string, any>>,
  fromGameweek: number,
  horizon = 6
): TickerRow[] {
  const names = new Map<number, string>();
  for (const team of teams || []) {
    names.set(Number(team.id), String(team.short_name || team.name || ""));
  }

  const byTeam = new Map<number, TickerFixture[]>();
  for (const fixture of fixtures || []) {
    const gameweek = Number(fixture?.event);
    if (!Number.isFinite(gameweek) || gameweek < fromGameweek) continue;
    const home = Number(fixture?.team_h);
    const away = Number(fixture?.team_a);
    const homeDifficulty = Number(fixture?.team_h_difficulty) || 3;
    const awayDifficulty = Number(fixture?.team_a_difficulty) || 3;

    if (Number.isFinite(home)) {
      const list = byTeam.get(home) || [];
      list.push({
        gameweek,
        opponent: names.get(away) || "",
        home: true,
        difficulty: homeDifficulty,
      });
      byTeam.set(home, list);
    }
    if (Number.isFinite(away)) {
      const list = byTeam.get(away) || [];
      list.push({
        gameweek,
        opponent: names.get(home) || "",
        home: false,
        difficulty: awayDifficulty,
      });
      byTeam.set(away, list);
    }
  }

  const rows: TickerRow[] = [];
  for (const [teamId, list] of byTeam) {
    const ordered = list.sort((a, b) => a.gameweek - b.gameweek).slice(0, horizon);
    const total = ordered.reduce((sum, fixture) => sum + fixture.difficulty, 0);
    rows.push({
      team_id: teamId,
      team: names.get(teamId) || `Team ${teamId}`,
      fixtures: ordered,
      averageDifficulty: ordered.length > 0 ? Math.round((total / ordered.length) * 100) / 100 : 0,
      softGames: ordered.filter((fixture) => fixture.difficulty <= 2).length,
    });
  }

  return rows.sort(
    (a, b) => a.averageDifficulty - b.averageDifficulty || a.team.localeCompare(b.team)
  );
}
