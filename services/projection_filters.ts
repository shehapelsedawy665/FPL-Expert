/**
 * Projection filters.
 *
 * `/api/projections` used to treat `team_id` as a Premier League club id only.
 * An FPL entry id (the number in the team URL) is a different number, so
 * passing one filtered the list to nothing and the card came back empty. This
 * module decides what a query means before any filtering happens, and it is
 * pure, so the rule can be tested without booting the server.
 */

export type ProjectionFilter =
  | { kind: "none" }
  | { kind: "player_id"; value: number }
  | { kind: "entry_id"; value: number }
  | { kind: "team_id"; value: number }
  | { kind: "element_type"; value: number }
  | { kind: "error"; status: number; error: string; detail: string };

const CLUB_ID_MIN = 1;
const CLUB_ID_MAX = 20;

function toInt(value: any): number {
  const parsed = parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function classifyProjectionFilter(query: Record<string, any>): ProjectionFilter {
  const playerRaw = query.player_id;
  const entryRaw = query.entry_id ?? query.entry;
  const teamRaw = query.team_id;
  const typeRaw = query.element_type;

  if (playerRaw !== undefined && String(playerRaw).trim() !== "") {
    const value = toInt(playerRaw);
    if (!Number.isFinite(value) || value <= 0) {
      return { kind: "error", status: 400, error: "invalid_player_id", detail: "player_id must be a positive number." };
    }
    return { kind: "player_id", value };
  }

  if (entryRaw !== undefined && String(entryRaw).trim() !== "") {
    const value = toInt(entryRaw);
    if (!Number.isFinite(value) || value <= 0) {
      return { kind: "error", status: 400, error: "invalid_entry_id", detail: "entry_id must be a positive number." };
    }
    return { kind: "entry_id", value };
  }

  if (teamRaw !== undefined && String(teamRaw).trim() !== "") {
    const value = toInt(teamRaw);
    // An entry id passed in the old parameter is still an entry id: it is far
    // outside the club range, so read it as one instead of returning nothing.
    if (Number.isFinite(value) && value > CLUB_ID_MAX) return { kind: "entry_id", value };
    if (!Number.isFinite(value) || value < CLUB_ID_MIN || value > CLUB_ID_MAX) {
      return {
        kind: "error",
        status: 400,
        error: "invalid_team_id",
        detail: "team_id is a Premier League club id (1-20). For an FPL team pass entry_id.",
      };
    }
    return { kind: "team_id", value };
  }

  if (typeRaw !== undefined && String(typeRaw).trim() !== "") {
    const value = toInt(typeRaw);
    if (!Number.isFinite(value) || value < 1 || value > 4) {
      return { kind: "error", status: 400, error: "invalid_element_type", detail: "element_type must be 1-4." };
    }
    return { kind: "element_type", value };
  }

  return { kind: "none" };
}

export function filterProjectionPlayers(
  players: Array<Record<string, any>>,
  filter: ProjectionFilter,
  squadIds?: Set<number> | null
): Array<Record<string, any>> {
  switch (filter.kind) {
    case "player_id":
      return players.filter((player) => Number(player.id) === filter.value);
    case "team_id":
      return players.filter((player) => Number(player.team) === filter.value);
    case "element_type":
      return players.filter((player) => Number(player.element_type) === filter.value);
    case "entry_id":
      if (!squadIds || squadIds.size === 0) return [];
      return players.filter((player) => squadIds.has(Number(player.id)));
    default:
      return players;
  }
}
