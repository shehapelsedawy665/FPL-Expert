/**
 * Live gameweek scoring.
 *
 * The question during a matchday: how many points am I on right now, how many
 * are my rivals on, and where will this end. Pure functions only, so the
 * numbers can be tested without the network.
 */

export const LIVE_SERVICE_VERSION = "live-service.v1";

export interface LiveStat {
  points: number;
  minutes: number;
  bonus: number;
}

export type LiveStats = Record<number, LiveStat>;

export interface LiveLookupEntry {
  name: string;
  position: string;
  team: string;
  averagePoints: number;
}

export type LiveLookup = Record<number, LiveLookupEntry>;

export interface LiveSquadPlayer {
  element: number;
  name: string;
  position: string;
  team: string;
  multiplier: number;
  points: number;
  minutes: number;
  played: boolean;
  is_captain: boolean;
}

export interface LiveSquadResult {
  entry_id: number;
  team_name: string;
  manager_name: string;
  total: number;
  starters_points: number;
  bench_points: number;
  played_count: number;
  to_play_count: number;
  projected_total: number;
  captain_points: number;
  players: LiveSquadPlayer[];
}

function num(value: any): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Score a squad from the live element stats.
 *
 * A player counts once per multiplier (so the captain counts twice). Players
 * whose team has not kicked off yet contribute their season average as a
 * projection, which is deliberately crude: it is a running estimate, not a
 * promise, and the page labels it as such.
 */
export function scoreLiveSquad(input: {
  entryId: number;
  teamName: string;
  managerName?: string;
  picks: Array<Record<string, any>>;
  stats: LiveStats;
  lookup: LiveLookup;
  toPlay?: Set<number>;
}): LiveSquadResult {
  const picks = (input.picks || []).filter((pick) => pick && typeof pick === "object");
  const stats = input.stats || {};
  const lookup = input.lookup || {};
  const toPlay = input.toPlay || new Set<number>();

  const players: LiveSquadPlayer[] = picks.map((pick) => {
    const element = num(pick.element);
    const stat = stats[element] || { points: 0, minutes: 0, bonus: 0 };
    const info = lookup[element] || { name: "Unknown player", position: "?", team: "", averagePoints: 0 };
    // A bench player really is multiplier 0, so do not coerce it to 1.
    const multiplier = Number.isFinite(Number(pick.multiplier)) ? Number(pick.multiplier) : 1;
    return {
      element,
      name: info.name,
      position: info.position,
      team: info.team,
      multiplier,
      points: stat.points,
      minutes: stat.minutes,
      played: stat.minutes > 0,
      is_captain: Boolean(pick.is_captain),
    };
  });

  let startersPoints = 0;
  let benchPoints = 0;
  let projected = 0;
  let playedCount = 0;
  let toPlayCount = 0;
  let captainPoints = 0;

  for (const player of players) {
    const contribution = player.points * player.multiplier;
    if (player.multiplier > 0) {
      startersPoints += contribution;
    } else {
      benchPoints += player.points;
    }
    projected += contribution;

    if (player.played) {
      playedCount += 1;
    } else if (toPlay.has(player.element)) {
      toPlayCount += 1;
      const average = lookup[player.element]?.averagePoints || 0;
      projected += average * Math.max(1, player.multiplier);
    }

    if (player.is_captain) captainPoints = player.points;
  }

  return {
    entry_id: input.entryId,
    team_name: input.teamName,
    manager_name: input.managerName || "",
    total: startersPoints,
    starters_points: startersPoints,
    bench_points: benchPoints,
    played_count: playedCount,
    to_play_count: toPlayCount,
    projected_total: round(projected),
    captain_points: captainPoints,
    players,
  };
}

/** Sort a live table the way a manager reads it: most points first. */
export function sortLiveTable(rows: LiveSquadResult[]): LiveSquadResult[] {
  return [...rows].sort((a, b) => b.total - a.total || a.team_name.localeCompare(b.team_name));
}

/**
 * Teams that have not finished their fixture in this gameweek. Any player in
 * one of these teams still has minutes coming.
 */
export function teamsStillToPlay(
  fixtures: Array<Record<string, any>>,
  gameweek: number
): Set<number> {
  const teams = new Set<number>();
  for (const fixture of fixtures || []) {
    if (num(fixture?.event) !== gameweek) continue;
    if (fixture?.finished === true) continue;
    // Started or not, an unfinished fixture still has minutes left.
    teams.add(num(fixture.team_h));
    teams.add(num(fixture.team_a));
  }
  return teams;
}

/** Elements belonging to teams that still have minutes to play. */
export function elementsStillToPlay(
  players: Array<Record<string, any>>,
  teams: Set<number>
): Set<number> {
  const elements = new Set<number>();
  for (const player of players || []) {
    if (teams.has(num(player?.team))) elements.add(num(player?.id));
  }
  return elements;
}
