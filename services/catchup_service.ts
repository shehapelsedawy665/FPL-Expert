/**
 * Catch-up planning.
 *
 * The question a manager behind in his mini-league asks: how many points a
 * week do I need, and which players could actually get them. Pure functions
 * only, so the numbers can be tested without the network.
 */

export const CATCHUP_SERVICE_VERSION = "catchup-service.v1";

/**
 * Weights picked by the walk-forward backtest in scripts/backtest_walkforward.ts
 * (gameweeks 4-9 trained, 10-11 tested): form 0.3, fixture 0.08, and weighting
 * by the chance the player appears at all. That cut the mean absolute error
 * from 2.25 to 2.09 points per player per gameweek and lifted the rank
 * correlation from 0.32 to 0.37, against 229 players per gameweek.
 */
export const FORM_WEIGHT = 0.3;
export const FIXTURE_WEIGHT = 0.08;

export interface TeamFixtureLoad {
  games: number;
  averageDifficulty: number;
}

export interface FormPlayer {
  element: number;
  name: string;
  position: string;
  team: number;
  owned: number;
  pointsPerGame: number;
  form: number;
  /** Optional health and minutes signals, used to drop players who will not play. */
  status?: string;
  chanceOfPlaying?: number | null;
  minutes?: number;
  /** Share of his team's available minutes he actually plays, 0 to 1. */
  minutesShare?: number;
}

export interface Differential extends FormPlayer {
  expectedPoints: number;
  fixtureFactor: number;
  /** The per-90 figure before the engine projection was blended in. */
  per90ExpectedPoints?: number;
}

/**
 * Replace the heuristic expectation with a blended one and re-rank.
 *
 * The heuristic (points per game, form, fixture factor) ranks ordinary players
 * well but knows nothing about clean-sheet probability, goals conceded or the
 * chance a player is on the pitch. The engine projection covers exactly those,
 * and the blend of the two measured better than either alone in the GW1-11
 * manager simulation, so the shortlist is ordered by the blend.
 */
export function applyProjectionBlend(
  players: Differential[],
  blended: Map<number, number>,
  limit = 8
): Differential[] {
  const reranked = players.map((player) => {
    const value = blended.get(player.element);
    if (value === undefined || !Number.isFinite(value)) return player;
    return {
      ...player,
      per90ExpectedPoints: player.expectedPoints,
      expectedPoints: Math.round(value * 10) / 10,
    };
  });
  const sorted = [...reranked].sort((a, b) => b.expectedPoints - a.expectedPoints);
  const picked: Differential[] = [];
  for (const player of sorted) {
    if (picked.length >= limit) break;
    if (picked.filter((row) => row.position === player.position).length >= 3) continue;
    picked.push(player);
  }
  return picked;
}

export type CatchUpVerdict = "comfortable" | "doable" | "hard" | "unrealistic";

export interface CatchUpPlan {
  gap: number;
  gameweeksRemaining: number;
  pointsNeeded: number;
  perGameweek: number;
  verdict: CatchUpVerdict;
}

/**
 * How much a team's remaining fixtures help or hurt. A run of easy games lifts
 * a player's expected points a little, a run of hard ones trims it. Deliberately
 * gentle: fixture difficulty is a weak signal next to minutes and form.
 */
export function fixtureFactor(load: TeamFixtureLoad | undefined): number {
  if (!load || load.games <= 0) return 1;
  const ease = 3 - load.averageDifficulty; // +2 for easy, -2 for brutal
  const factor = 1 + ease * FIXTURE_WEIGHT;
  return Math.round(Math.max(0.85, Math.min(1.15, factor)) * 100) / 100;
}

/** Games and average difficulty per team from a gameweek onwards. */
export function remainingFixturesByTeam(
  fixtures: Array<Record<string, any>>,
  fromGameweek: number
): Map<number, TeamFixtureLoad> {
  const totals = new Map<number, { games: number; difficulty: number }>();
  for (const fixture of fixtures || []) {
    const event = Number(fixture?.event);
    if (!Number.isFinite(event) || event < fromGameweek) continue;
    const home = Number(fixture?.team_h);
    const away = Number(fixture?.team_a);
    const homeDifficulty = Number(fixture?.team_h_difficulty) || 3;
    const awayDifficulty = Number(fixture?.team_a_difficulty) || 3;
    for (const [team, difficulty] of [
      [home, homeDifficulty],
      [away, awayDifficulty],
    ] as Array<[number, number]>) {
      if (!Number.isFinite(team)) continue;
      const current = totals.get(team) || { games: 0, difficulty: 0 };
      current.games += 1;
      current.difficulty += difficulty;
      totals.set(team, current);
    }
  }

  const loads = new Map<number, TeamFixtureLoad>();
  for (const [team, total] of totals) {
    loads.set(team, {
      games: total.games,
      averageDifficulty: total.games > 0 ? total.difficulty / total.games : 3,
    });
  }
  return loads;
}

/**
 * Players worth bringing in to close a gap: low-owned, in form, and with
 * fixtures that help. Anyone the rivals already own is excluded, because
 * matching them cannot gain ground.
 */
export function rankDifferentials(
  players: FormPlayer[],
  loads: Map<number, TeamFixtureLoad>,
  remainingGameweeks: number,
  options: { limit?: number; maxOwnership?: number; exclude?: Set<number> } = {}
): Differential[] {
  const limit = options.limit ?? 8;
  const maxOwnership = options.maxOwnership ?? 15;
  const exclude = options.exclude ?? new Set<number>();
  const horizon = Math.max(1, remainingGameweeks);

  return (players || [])
    .filter((player) => player && Number.isFinite(player.element))
    .filter((player) => !exclude.has(player.element))
    .filter((player) => player.owned <= maxOwnership)
    .filter((player) => player.pointsPerGame > 0)
    // Only players who are actually available and playing: a shortlist full of
    // injured or bench-warming differentials is worse than no shortlist.
    .filter((player) => !player.status || player.status === "a")
    .filter(
      (player) =>
        player.chanceOfPlaying === undefined ||
        player.chanceOfPlaying === null ||
        player.chanceOfPlaying >= 75
    )
    .filter((player) => player.minutes === undefined || player.minutes >= 400)
    .map((player) => {
      const factor = fixtureFactor(loads.get(player.team));
      const baseline =
        player.pointsPerGame * (1 - FORM_WEIGHT) + player.form * FORM_WEIGHT;
      const appearance = player.minutesShare === undefined ? 1 : Math.max(0, Math.min(1, player.minutesShare));
      const expectedPoints = Math.round(baseline * appearance * horizon * factor * 10) / 10;
      return { ...player, expectedPoints, fixtureFactor: factor };
    })
    .sort((a, b) => b.expectedPoints - a.expectedPoints)
    .reduce<Differential[]>((picked, player) => {
      // A shortlist of nothing but defenders is not a plan: keep at most three
      // per position so every line of the team gets a suggestion.
      if (picked.length >= limit) return picked;
      const samePosition = picked.filter((row) => row.position === player.position).length;
      if (samePosition >= 3) return picked;
      picked.push(player);
      return picked;
    }, []);
}

/** How realistic is the chase. */
export function catchUpPlan(gap: number, gameweeksRemaining: number): CatchUpPlan {
  const games = Math.max(0, Math.round(gameweeksRemaining));
  const needed = Math.max(0, Math.round(gap));
  if (games === 0) {
    return {
      gap: needed,
      gameweeksRemaining: 0,
      pointsNeeded: needed,
      perGameweek: needed,
      verdict: "unrealistic",
    };
  }
  const perGameweek = Math.round((needed / games) * 10) / 10;
  let verdict: CatchUpVerdict = "comfortable";
  if (perGameweek > 8) verdict = "unrealistic";
  else if (perGameweek > 4.5) verdict = "hard";
  else if (perGameweek > 2) verdict = "doable";
  return {
    gap: needed,
    gameweeksRemaining: games,
    pointsNeeded: needed,
    perGameweek,
    verdict,
  };
}
