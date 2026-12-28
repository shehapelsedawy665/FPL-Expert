/**
 * The authoritative Gameweek Plan.
 *
 * This module does not predict anything. It takes the output of the app's own
 * engine (analyzeTeamSquad -> decision engine, the transfer engine, the chip
 * engine) and shapes it into one contract that the website and the Instinct
 * message both read. Keeping the maths where it already lives is what stops a
 * second decision engine appearing.
 */

export const GAMEWEEK_PLAN_VERSION = "gameweek-plan.v1";
export const ENGINE_NAME = "app_engine";

/**
 * A transfer gain below this many points is inside the model's own error (the
 * documented backtest is 2.195 points mean absolute error per player-gameweek,
 * see docs/projection-evidence.md), so the plan reports it as a tie rather than
 * a recommendation. The engine's own decision is never overridden here.
 */
export const TRANSFER_NOISE_THRESHOLD = 1.0;

/** First-half chips die at this deadline; second-half chips unlock after it. */
export const CHIP_HALF_BOUNDARY_GAMEWEEK = 19;

export type PlanRole = "starter" | "bench_gk" | "bench";

export interface PlanPlayer {
  player_id: number;
  web_name: string;
  position: string;
  club: string;
  club_id: number | null;
  expected_points: number;
  expected_minutes: number | null;
  probability_start: number | null;
  probability_appearance: number | null;
  confidence: number;
  role: PlanRole;
  bench_order: number | null;
  is_captain: boolean;
  is_vice: boolean;
  fixture: string | null;
  warnings: string[];
}

export interface GameweekPlan {
  plan_version: string;
  engine: { name: string; version: string; model_version: string };
  team_id: number;
  gameweek: number;
  deadline: string | null;
  generated_at: string;
  data_freshness: {
    snapshot_id: string | null;
    prediction_gameweek: number | null;
    historical_cutoff_gameweek: number | null;
    fetched_at: string | null;
    age_minutes: number | null;
    is_stale: boolean;
  };
  formation: string | null;
  starting_xi: PlanPlayer[];
  bench_order: PlanPlayer[];
  captain: PlanPlayer | null;
  vice_captain: PlanPlayer | null;
  expected_points: {
    starting_xi: number;
    captain_bonus: number;
    bench: number;
    total: number;
  };
  transfers: {
    decision: "HOLD" | "TRANSFER";
    out: { player_id: number; web_name: string } | null;
    in: { player_id: number; web_name: string } | null;
    expected_gain: number;
    hit_cost: number;
    horizon: number | null;
    noise_threshold: number;
    within_noise: boolean;
    reason: string;
  } | null;
  chip: {
    recommendation: string;
    status: string;
    chip: string | null;
    estimated_gain: number | null;
    expires_after_gameweek: number | null;
    reason: string;
  } | null;
  chips: Array<Record<string, any>>;
  warnings: string[];
  confidence: {
    score: number;
    label: "high" | "medium" | "low";
    drivers: string[];
  };
  source: "live" | "last_known_good";
  disclosure: string | null;
}

export interface PlanInput {
  team_id: number;
  gameweek: number;
  deadline: string | null;
  generated_at: string;
  snapshot?: Record<string, any> | null;
  fetched_at?: string | null;
  analysis: Record<string, any>;
  transfer_result?: Record<string, any> | null;
  chip_report?: Record<string, any> | null;
  model_version?: string;
  engine_version?: string;
  source?: "live" | "last_known_good";
  disclosure?: string | null;
}

const num = (value: any, fallback = 0): number => {
  const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const round = (value: number, places = 2): number => Number(value.toFixed(places));

function fixtureLabel(player: Record<string, any>): string | null {
  const list = Array.isArray(player.fixtures_summary) ? player.fixtures_summary : [];
  if (!list.length) return null;
  return list
    .map((fixture: any) => `${fixture.opponent_short_name || "?"} ${fixture.is_home ? "(H)" : "(A)"}`)
    .join(", ");
}

function playerWarnings(player: Record<string, any>): string[] {
  const out: string[] = [];
  const status = String(player.status || "a");
  const chance = player.chance_of_playing_next_round;
  if (status !== "a") {
    out.push(`availability:${status}${player.news ? ` - ${String(player.news).slice(0, 120)}` : ""}`);
  } else if (chance !== null && chance !== undefined && Number(chance) < 100) {
    out.push(`doubtful:${Number(chance)}% chance of playing`);
  }
  const pStart = num(player.probability_start, 1);
  if (pStart > 0 && pStart < 0.75) out.push(`rotation-risk:start ${Math.round(pStart * 100)}%`);
  if (num(player.fixtures_count ?? player.fixture_count ?? 1, 1) === 0) out.push("no-fixture");
  return out;
}

function toPlanPlayer(player: Record<string, any>, role: PlanRole, benchOrder: number | null): PlanPlayer {
  const pStart = player.probability_start === undefined ? null : num(player.probability_start);
  const pApp = player.probability_appearance === undefined ? null : num(player.probability_appearance);
  const confidence = round(Math.max(0, Math.min(1, pStart ?? pApp ?? 0.5)), 3);
  return {
    player_id: num(player.id ?? player.player_id),
    web_name: String(player.web_name || player.name || ""),
    position: String(player.position_short_name || ""),
    club: String(player.team_short_name || ""),
    club_id: player.team_id === undefined ? null : num(player.team_id),
    expected_points: round(num(player.decision_expected_points ?? player.expected_points)),
    expected_minutes: player.expected_minutes === undefined ? null : round(num(player.expected_minutes), 1),
    probability_start: pStart,
    probability_appearance: pApp,
    confidence,
    role,
    bench_order: benchOrder,
    is_captain: false,
    is_vice: false,
    fixture: fixtureLabel(player),
    warnings: playerWarnings(player),
  };
}

function transferFrom(result: Record<string, any> | null | undefined) {
  if (!result) return null;
  const plan = result.recommended_plan || result.hold_plan || {};
  const out = Array.isArray(plan.transfers_out) ? plan.transfers_out[0] : null;
  const incoming = Array.isArray(plan.transfers_in) ? plan.transfers_in[0] : null;
  const gain = num(plan.net_gain ?? plan.gross_gain ?? result.margin_vs_best_alternative?.best_alternative_net_gain, 0);
  const decision = String(result.recommendation || result.recommendation_action || "HOLD").toUpperCase() === "HOLD" ? "HOLD" : "TRANSFER";
  const withinNoise = Math.abs(gain) < TRANSFER_NOISE_THRESHOLD;
  return {
    decision: decision as "HOLD" | "TRANSFER",
    out: out ? { player_id: num(out.id), web_name: String(out.web_name || "") } : null,
    in: incoming ? { player_id: num(incoming.id), web_name: String(incoming.web_name || "") } : null,
    expected_gain: round(gain),
    hit_cost: num(plan.hit_cost, 0),
    horizon: result.horizon === undefined ? null : num(result.horizon),
    noise_threshold: TRANSFER_NOISE_THRESHOLD,
    within_noise: withinNoise,
    reason: withinNoise
      ? `The best legal move is worth ${round(Math.abs(gain))} points over the horizon, less than the model's own error (${TRANSFER_NOISE_THRESHOLD}), so the engine keeps the transfer.`
      : String(result.recommendation_basis || result.urgency_assessment?.urgency_reason || ""),
  };
}

function chipFrom(report: Record<string, any> | null | undefined) {
  const list = Array.isArray(report?.recommendations) ? report!.recommendations : [];
  const play = list.find((chip: any) => chip.status === "PLAY_NOW");
  // Several chips can be worth watching; the plan surfaces the one with the
  // largest measured gain, not whichever happens to come first in the table.
  const considers = list
    .filter((chip: any) => chip.status === "CONSIDER")
    .sort((a: any, b: any) => Number(b.estimated_gain || 0) - Number(a.estimated_gain || 0));
  const consider = considers[0] || null;
  const chosen = play || consider || null;
  const expiry = chosen && chosen.expires_after_gameweek != null ? Number(chosen.expires_after_gameweek) : null;
  return {
    recommendation: play ? "PLAY_NOW" : consider ? "CONSIDER" : "SAVE",
    status: chosen ? String(chosen.status) : "SAVE",
    chip: chosen ? String(chosen.chip) : null,
    estimated_gain: chosen && chosen.estimated_gain != null ? round(num(chosen.estimated_gain)) : null,
    expires_after_gameweek: expiry,
    reason: chosen ? String(chosen.reason || "") : "No chip is worth playing this gameweek.",
  };
}

function confidenceOf(decisionEngine: Record<string, any>, players: PlanPlayer[]) {
  const formationMargin = num(decisionEngine.formation_margin);
  const captaincyMargin = num(decisionEngine.captaincy_margin);
  const benchMargin = num(decisionEngine.runner_up_bench_utility_margin);
  const meanStart =
    players.length === 0
      ? 0
      : players.reduce((total, player) => total + (player.probability_start ?? 0.5), 0) / players.length;

  const formationScore = formationMargin >= 1 ? 1 : formationMargin / 1;
  const captainScore = captaincyMargin >= 0.5 ? 1 : captaincyMargin / 0.5;
  const benchScore = benchMargin >= 0.5 ? 1 : benchMargin / 0.5;
  const raw = 0.25 * formationScore + 0.3 * captainScore + 0.2 * benchScore + 0.25 * meanStart;
  const score = round(Math.max(0, Math.min(1, raw)), 2);
  const label: "high" | "medium" | "low" = score >= 0.7 ? "high" : score >= 0.45 ? "medium" : "low";
  return {
    score,
    label,
    drivers: [
      `formation margin ${round(formationMargin)} xPts (${decisionEngine.runner_up_formation_label || "n/a"} is the runner-up)`,
      `captaincy margin ${round(captaincyMargin)} xPts over the next best pair`,
      `bench utility margin ${round(benchMargin)} xPts`,
      `mean start probability ${Math.round(meanStart * 100)}%`,
    ],
  };
}

/** Build the one plan both interfaces read. Throws when the engine produced nothing. */
export function buildGameweekPlan(input: PlanInput): GameweekPlan {
  const analysis = input.analysis || {};
  const decisionEngine = analysis.decision_engine;
  if (!decisionEngine) throw new Error("gameweek_plan_unavailable: the decision engine returned no plan");

  const starters: Record<string, any>[] = Array.isArray(decisionEngine.starting_xi) ? decisionEngine.starting_xi : [];
  const benchGk = decisionEngine.bench_goalkeeper || null;
  const bench: Record<string, any>[] = Array.isArray(decisionEngine.ordered_outfield_bench)
    ? decisionEngine.ordered_outfield_bench
    : [];

  const xiPlayers = starters.map((player) => toPlanPlayer(player, "starter", null));
  const benchPlayers: PlanPlayer[] = [];
  if (benchGk) benchPlayers.push(toPlanPlayer(benchGk, "bench_gk", 1));
  bench.forEach((player, index) => benchPlayers.push(toPlanPlayer(player, "bench", index + 2)));

  const captainId = num(decisionEngine.captain?.id ?? decisionEngine.captain?.player_id);
  const viceId = num(decisionEngine.vice_captain?.id ?? decisionEngine.vice_captain?.player_id);
  for (const player of xiPlayers) {
    player.is_captain = player.player_id === captainId;
    player.is_vice = player.player_id === viceId;
  }

  const captain = xiPlayers.find((player) => player.is_captain) || null;
  const vice = xiPlayers.find((player) => player.is_vice) || null;
  const xiTotal = round(num(decisionEngine.starting_xi_total_xpts, xiPlayers.reduce((t, p) => t + p.expected_points, 0)));
  const benchTotal = round(benchPlayers.reduce((total, player) => total + player.expected_points, 0));
  const captainBonus = captain ? captain.expected_points : 0;
  const chip = chipFrom(input.chip_report);

  const warnings: string[] = [];
  for (const player of [...xiPlayers, ...benchPlayers]) {
    for (const warning of player.warnings) warnings.push(`${player.web_name}: ${warning}`);
  }
  const snapshot = input.snapshot || {};
  const predictionGw = snapshot.prediction_gameweek == null ? null : num(snapshot.prediction_gameweek);
  const fetchedAt = input.fetched_at || snapshot.snapshot_created_at || null;
  const ageMinutes = fetchedAt ? Math.round((Date.parse(input.generated_at) - Date.parse(fetchedAt)) / 60000) : null;
  const isStale = ageMinutes !== null && ageMinutes > 360;
  if (isStale) warnings.push(`data-freshness: last FPL fetch was ${ageMinutes} minutes ago`);
  if (predictionGw !== null && input.gameweek !== predictionGw) {
    warnings.push(`gameweek-mismatch: the engine projected GW${predictionGw}, the plan is for GW${input.gameweek}`);
  }
  if (chip.expires_after_gameweek !== null && chip.expires_after_gameweek - input.gameweek <= 1) {
    warnings.push(`chip-expiry: ${chip.chip || "a chip"} expires after GW${chip.expires_after_gameweek}`);
  }

  return {
    plan_version: GAMEWEEK_PLAN_VERSION,
    engine: {
      name: ENGINE_NAME,
      version: input.engine_version || String(decisionEngine.snapshot_id || "decision-engine"),
      model_version: input.model_version || String(snapshot.snapshot_id || "unknown"),
    },
    team_id: input.team_id,
    gameweek: input.gameweek,
    deadline: input.deadline,
    generated_at: input.generated_at,
    data_freshness: {
      snapshot_id: snapshot.snapshot_id ?? null,
      prediction_gameweek: predictionGw,
      historical_cutoff_gameweek: snapshot.historical_cutoff_gameweek == null ? null : num(snapshot.historical_cutoff_gameweek),
      fetched_at: fetchedAt,
      age_minutes: ageMinutes,
      is_stale: isStale,
    },
    formation: decisionEngine.recommended_formation_label || decisionEngine.recommended_formation || null,
    starting_xi: xiPlayers,
    bench_order: benchPlayers,
    captain,
    vice_captain: vice,
    expected_points: {
      starting_xi: xiTotal,
      captain_bonus: round(captainBonus),
      bench: benchTotal,
      total: round(xiTotal + captainBonus),
    },
    transfers: transferFrom(input.transfer_result),
    chip,
    chips: Array.isArray(input.chip_report?.recommendations) ? input.chip_report!.recommendations : [],
    warnings,
    confidence: confidenceOf(decisionEngine, xiPlayers),
    source: input.source || "live",
    disclosure: input.disclosure || null,
  };
}

/** Contract check: what the plan must contain before anyone may read it. */
export function validateGameweekPlan(plan: any): string[] {
  const problems: string[] = [];
  if (!plan || typeof plan !== "object") return ["plan is missing"];
  if (!plan.gameweek) problems.push("gameweek missing");
  if (!plan.deadline) problems.push("deadline missing");
  if (!Array.isArray(plan.starting_xi) || plan.starting_xi.length !== 11) problems.push("starting_xi must hold 11 players");
  if (!Array.isArray(plan.bench_order) || plan.bench_order.length !== 4) problems.push("bench_order must hold 4 players");
  if (!plan.captain) problems.push("captain missing");
  if (!plan.vice_captain) problems.push("vice_captain missing");
  if (plan.captain && plan.vice_captain && plan.captain.player_id === plan.vice_captain.player_id) {
    problems.push("captain and vice_captain are the same player");
  }
  if (!plan.formation) problems.push("formation missing");
  if (!plan.expected_points || !Number.isFinite(plan.expected_points.total)) problems.push("expected_points.total missing");
  if (!plan.data_freshness || !plan.data_freshness.snapshot_id) problems.push("data freshness missing");
  if (!plan.engine || !plan.engine.model_version) problems.push("model version missing");
  const ids = [...(plan.starting_xi || []), ...(plan.bench_order || [])].map((player: any) => player.player_id);
  if (new Set(ids).size !== ids.length) problems.push("a player appears twice in the plan");
  const formation = String(plan.formation || "");
  if (formation) {
    const [def, mid, fwd] = formation.split("-").map((part) => Number(part));
    const counts = (plan.starting_xi || []).reduce((acc: Record<string, number>, player: any) => {
      acc[player.position] = (acc[player.position] || 0) + 1;
      return acc;
    }, {});
    const ok = counts.GKP === 1 && counts.DEF === def && counts.MID === mid && counts.FWD === fwd;
    if (!ok) problems.push(`formation ${formation} does not match the starting XI`);
  }
  return problems;
}

/**
 * The part of a plan that identifies it.
 *
 * Everything here is decision-relevant. Fetch timestamps, generation time and
 * the live/saved label are excluded: a cache refresh that returns the same
 * picks must not look like a new snapshot.
 */
export function planIdentity(plan: GameweekPlan): Record<string, any> {
  return {
    ...plan,
    generated_at: null,
    source: null,
    disclosure: null,
    data_freshness: {
      ...plan.data_freshness,
      fetched_at: null,
      age_minutes: null,
      is_stale: null,
    },
  };
}

/** Plain text block for the message workflow. Facts only; the wording is the message's. */
export function renderPlanText(plan: GameweekPlan): string {
  const lines: string[] = [];
  lines.push(`GW${plan.gameweek} | deadline ${plan.deadline || "unknown"} | engine ${plan.engine.name} ${plan.engine.model_version}`);
  lines.push(`Formation ${plan.formation || "?"} | XI xP ${plan.expected_points.starting_xi} | captain bonus ${plan.expected_points.captain_bonus} | total ${plan.expected_points.total}`);
  lines.push(`XI: ${plan.starting_xi.map((p) => `${p.web_name} ${p.expected_points}`).join(", ")}`);
  lines.push(`Bench: ${plan.bench_order.map((p) => `${p.bench_order}. ${p.web_name} ${p.expected_points}`).join(", ")}`);
  lines.push(`Captain ${plan.captain?.web_name || "?"} | Vice ${plan.vice_captain?.web_name || "?"}`);
  if (plan.transfers) {
    lines.push(
      plan.transfers.decision === "HOLD"
        ? `Transfers: HOLD (best move worth ${plan.transfers.expected_gain} xPts, below the ${plan.transfers.noise_threshold} noise bar)`
        : `Transfers: ${plan.transfers.out?.web_name} -> ${plan.transfers.in?.web_name} (+${plan.transfers.expected_gain} xPts)`
    );
  }
  if (plan.chip) {
    lines.push(
      `Chip: ${plan.chip.chip || "none"} ${plan.chip.status}${plan.chip.expires_after_gameweek ? ` (expires after GW${plan.chip.expires_after_gameweek})` : ""}`
    );
  }
  if (plan.warnings.length) lines.push(`Warnings: ${plan.warnings.join("; ")}`);
  lines.push(`Confidence ${plan.confidence.label} (${plan.confidence.score}) | data ${plan.data_freshness.snapshot_id || "?"}`);
  if (plan.source !== "live" && plan.disclosure) lines.push(`NOTE: ${plan.disclosure}`);
  return lines.join("\n");
}
