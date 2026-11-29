/**
 * Rival scouting.
 *
 * What a manager wants before a gameweek: what the team above him is doing,
 * who they own that he does not, and what they changed. Every number here comes
 * from the public FPL API, so no login is involved.
 *
 * Pure functions only, so the comparisons can be tested without the network.
 */

export const RIVAL_SERVICE_VERSION = "rival-service.v1";

export interface SquadPick {
  element: number;
  position: number;
  multiplier: number;
  is_captain: boolean;
  is_vice_captain: boolean;
  element_type: number;
}

export interface PlayerLookupEntry {
  name: string;
  position: string;
  team: string;
  points: number;
  cost: number;
}

export type PlayerLookup = Record<number, PlayerLookupEntry>;

export interface RivalPlayerRow {
  element: number;
  name: string;
  position: string;
  team: string;
  points: number;
  cost: number;
  multiplier: number;
  is_captain: boolean;
}

export interface RivalTransferRow {
  event: number;
  player_in: string;
  player_out: string;
}

export interface RivalComparison {
  rival_id: number;
  team_name: string;
  manager_name: string;
  gameweek: number;
  gameweek_points: number | null;
  total_points: number | null;
  captain: RivalPlayerRow | null;
  chip: string | null;
  squad: RivalPlayerRow[];
  only_rival: RivalPlayerRow[];
  only_me: RivalPlayerRow[];
  shared: RivalPlayerRow[];
  transfers: RivalTransferRow[];
  /** Rival total minus mine. Positive means the rival is ahead. */
  points_gap: number | null;
}

const UNKNOWN_PLAYER: PlayerLookupEntry = {
  name: "Unknown player",
  position: "?",
  team: "",
  points: 0,
  cost: 0,
};

const POSITION_ORDER: Record<string, number> = { GK: 0, DEF: 1, MID: 2, FWD: 3, "?": 4 };

function numberOrNull(value: any): number | null {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function toRow(pick: SquadPick, lookup: PlayerLookup): RivalPlayerRow {
  const info = lookup[pick.element] || UNKNOWN_PLAYER;
  return {
    element: pick.element,
    name: info.name,
    position: info.position,
    team: info.team,
    points: info.points,
    cost: info.cost,
    multiplier: Number(pick.multiplier) || 1,
    is_captain: Boolean(pick.is_captain),
  };
}

function byPositionThenPoints(a: RivalPlayerRow, b: RivalPlayerRow): number {
  const posA = POSITION_ORDER[a.position] ?? 4;
  const posB = POSITION_ORDER[b.position] ?? 4;
  if (posA !== posB) return posA - posB;
  if (b.points !== a.points) return b.points - a.points;
  return a.name.localeCompare(b.name);
}

/** Names for the rival's recent transfers, newest gameweek first. */
export function summariseTransfers(
  transfers: Array<Record<string, any>>,
  lookup: PlayerLookup,
  limit = 4
): RivalTransferRow[] {
  return (transfers || [])
    .filter((row) => row && typeof row === "object")
    .sort((a, b) => Number(b.event || 0) - Number(a.event || 0))
    .slice(0, Math.max(0, limit))
    .map((row) => ({
      event: Number(row.event) || 0,
      player_in: (lookup[Number(row.element_in)] || UNKNOWN_PLAYER).name,
      player_out: (lookup[Number(row.element_out)] || UNKNOWN_PLAYER).name,
    }));
}

export function buildRivalComparison(input: {
  rival: Record<string, any>;
  rivalPicks: Array<Record<string, any>>;
  rivalEntryHistory?: Record<string, any>;
  rivalTransfers?: Array<Record<string, any>>;
  myPicks?: Array<Record<string, any>> | null;
  myTotalPoints?: number | null;
  lookup: PlayerLookup;
  gameweek: number;
  transferLimit?: number;
}): RivalComparison {
  const rival = input.rival || {};
  const lookup = input.lookup || {};
  const rivalRows = (input.rivalPicks || [])
    .filter((pick) => pick && typeof pick === "object")
    .map((pick) => toRow(pick as SquadPick, lookup));

  const myRows = (input.myPicks || [])
    .filter((pick) => pick && typeof pick === "object")
    .map((pick) => toRow(pick as SquadPick, lookup));

  const rivalIds = new Set(rivalRows.map((row) => row.element));
  const myIds = new Set(myRows.map((row) => row.element));

  const onlyRival = rivalRows
    .filter((row) => !myIds.has(row.element))
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
  const onlyMe = myRows
    .filter((row) => !rivalIds.has(row.element))
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
  const shared = rivalRows
    .filter((row) => myIds.has(row.element))
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));

  const captainPick = rivalRows.find((row) => row.is_captain) || null;
  const history = input.rivalEntryHistory || {};
  const rivalTotal = numberOrNull(rival.summary_overall_points) ?? numberOrNull(history.total_points);
  const myTotal = numberOrNull(input.myTotalPoints);

  return {
    rival_id: Number(rival.id) || 0,
    team_name: String(rival.name || "Rival"),
    manager_name: [rival.player_first_name, rival.player_last_name]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" ")
      .trim(),
    gameweek: Number(input.gameweek) || 0,
    gameweek_points: numberOrNull(rival.summary_event_points) ?? numberOrNull(history.points),
    total_points: rivalTotal,
    captain: captainPick,
    chip: rival.active_chip ? String(rival.active_chip) : null,
    squad: [...rivalRows].sort(byPositionThenPoints),
    only_rival: onlyRival,
    only_me: onlyMe,
    shared,
    transfers: summariseTransfers(input.rivalTransfers || [], lookup, input.transferLimit ?? 4),
    points_gap: rivalTotal !== null && myTotal !== null ? rivalTotal - myTotal : null,
  };
}
