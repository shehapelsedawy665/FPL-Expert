/**
 * The old message logic as a verification tool (Phase 1, decision 2).
 *
 * The message engine has no stored model: it was a judgement call made from the
 * FPL API and match reasoning. That means it cannot be re-run, but it can be
 * compared. This module takes a message plan (the numbers and picks that went
 * out) and the authoritative app plan, and returns every disagreement with the
 * mechanism that explains it. It never changes the app plan.
 */

import { GameweekPlan } from "./gameweek_plan";

export interface MessagePlan {
  gameweek?: number;
  formation?: string;
  starting_xi?: string[];
  bench?: string[];
  captain?: string;
  vice_captain?: string;
  transfer?: { out: string; in: string } | "HOLD" | null;
  chip?: string | null;
  expected_points?: Record<string, number>;
  bench_points?: number;
  starting_xi_points?: number;
  notes?: string;
}

export interface Disagreement {
  topic: "starting_xi" | "transfer" | "captain" | "vice_captain" | "bench_order" | "chip" | "player_projection" | "totals";
  authoritative: string;
  message: string;
  cause: string;
  evidence: string;
}

const round = (value: number): number => Number(value.toFixed(2));
const norm = (value?: string | null): string => String(value || "").trim().toLowerCase();

function findPlayer(plan: GameweekPlan, name?: string | null) {
  const target = norm(name);
  if (!target) return null;
  return (
    plan.starting_xi.find((player) => norm(player.web_name) === target) ||
    plan.bench_order.find((player) => norm(player.web_name) === target) ||
    null
  );
}

/** Explain one projection gap from the player's own minutes numbers. */
function projectionCause(plan: GameweekPlan, name: string, authoritative: number, messageValue: number): Disagreement {
  const player = findPlayer(plan, name);
  const gap = round(messageValue - authoritative);
  const minutes = player?.expected_minutes ?? null;
  const pStart = player?.probability_start ?? null;
  const shrink =
    minutes !== null && minutes < 85
      ? `the app prices him at ${minutes} expected minutes (start probability ${Math.round((pStart ?? 0) * 100)}%), the message priced a full start`
      : "the message used a different fixture or form judgement with no minutes weighting";
  return {
    topic: "player_projection",
    authoritative: `${name} ${round(authoritative)} xPts`,
    message: `${name} ${round(messageValue)} xPts`,
    cause: "minutes_probability_shrink",
    evidence: `The app multiplies per-90 rates by expected minutes: ${shrink}. Gap ${gap > 0 ? "+" : ""}${gap} xPts.`,
  };
}

export function comparePlans(message: MessagePlan, plan: GameweekPlan): { gameweek: number; disagreements: Disagreement[]; summary: string } {
  const out: Disagreement[] = [];
  const appNames = plan.starting_xi.map((player) => player.web_name);

  if (message.gameweek && plan.gameweek && message.gameweek !== plan.gameweek) {
    out.push({
      topic: "totals",
      authoritative: `GW${plan.gameweek}`,
      message: `GW${message.gameweek}`,
      cause: "different_gameweek",
      evidence: "The two plans are for different gameweeks, so every number below is a mismatch by construction.",
    });
  }

  // Starting XI membership
  if (Array.isArray(message.starting_xi) && message.starting_xi.length) {
    const messageSet = new Set(message.starting_xi.map(norm));
    const appSet = new Set(appNames.map(norm));
    for (const name of message.starting_xi) {
      if (!appSet.has(norm(name))) {
        out.push({
          topic: "starting_xi",
          authoritative: `${name} is not in the app XI`,
          message: `${name} starts`,
          cause: "selection_by_decision_expected_points",
          evidence:
            "The app fills the XI by maximizing total expected points across every legal formation, then checks the autosub path; a player outside it scores lower after minutes weighting or leaves the shape illegal.",
        });
      }
    }
    for (const name of appNames) {
      if (!messageSet.has(norm(name))) {
        out.push({
          topic: "starting_xi",
          authoritative: `${name} starts`,
          message: `${name} is not in the message XI`,
          cause: "selection_by_decision_expected_points",
          evidence: "The app's XI is the highest projected legal eleven for the squad, not a hand-picked one.",
        });
      }
    }
  }

  // Captain
  if (message.captain && norm(message.captain) !== norm(plan.captain?.web_name)) {
    out.push({
      topic: "captain",
      authoritative: plan.captain?.web_name || "none",
      message: message.captain,
      cause: "highest_decision_expected_points",
      evidence: `The app takes the highest projected starter as captain (${plan.captain?.web_name} ${plan.captain?.expected_points} xPts).`,
    });
  }

  // Vice-captain
  if (message.vice_captain && norm(message.vice_captain) !== norm(plan.vice_captain?.web_name)) {
    const vicePlayer = findPlayer(plan, message.vice_captain);
    out.push({
      topic: "vice_captain",
      authoritative: plan.vice_captain?.web_name || "none",
      message: message.vice_captain,
      cause: "joint_captain_vice_expectation",
      evidence: `The app picks the vice by maximizing the pair's joint expectation with autosub cover, which favours the most likely to play (${plan.vice_captain?.web_name}, start probability ${Math.round((plan.vice_captain?.probability_start ?? 0) * 100)}%). The message's pick projects ${vicePlayer?.expected_points ?? "n/a"} xPts with start probability ${Math.round((vicePlayer?.probability_start ?? 0) * 100)}%.`,
    });
  }

  // Bench order
  if (Array.isArray(message.bench) && message.bench.length) {
    const appOrder = plan.bench_order.filter((player) => player.role !== "bench_gk").map((player) => player.web_name);
    const messageOrder = message.bench.filter((name) => norm(name) !== norm(plan.bench_order.find((p) => p.role === "bench_gk")?.web_name));
    if (messageOrder.length && appOrder.length && norm(messageOrder[0]) !== norm(appOrder[0])) {
      const appFirst = plan.bench_order.find((player) => player.role !== "bench_gk");
      const messageFirst = findPlayer(plan, messageOrder[0]);
      out.push({
        topic: "bench_order",
        authoritative: appOrder.join(" > "),
        message: messageOrder.join(" > "),
        cause: "autosub_utility_ordering",
        evidence: `The bench is ordered by autosub utility, not raw points: ${appFirst?.web_name} comes on with ${Math.round((appFirst?.probability_appearance ?? 0) * 100)}% appearance probability against ${Math.round((messageFirst?.probability_appearance ?? 0) * 100)}% for ${messageFirst?.web_name}.`,
      });
    }
  }

  // Transfers
  if (message.transfer !== undefined) {
    const appDecision = plan.transfers?.decision || "HOLD";
    const messageDecision = message.transfer === "HOLD" || message.transfer === null ? "HOLD" : "TRANSFER";
    if (appDecision !== messageDecision) {
      out.push({
        topic: "transfer",
        authoritative: appDecision,
        message:
          messageDecision === "HOLD"
            ? "HOLD"
            : `${(message.transfer as any)?.out} -> ${(message.transfer as any)?.in}`,
        cause: "transfer_search_and_noise_threshold",
        evidence: `The app searched every legal move exhaustively and kept the transfer: its best move was worth ${plan.transfers?.expected_gain ?? 0} xPts against a ${plan.transfers?.noise_threshold ?? 1} point noise bar (the model's own error is 2.195 xPts per player-gameweek). The message compared one move without a noise bar.`,
      });
    }
  }

  // Chip
  if (message.chip !== undefined && message.chip !== null) {
    const appChip = plan.chip?.chip || "none";
    if (norm(message.chip) !== norm(appChip)) {
      out.push({
        topic: "chip",
        authoritative: `${appChip} (${plan.chip?.status || "SAVE"})`,
        message: String(message.chip),
        cause: "chip_threshold_and_bench_value",
        evidence: `The chip engine plays a chip only when its measured bar is cleared (Bench Boost 12 xPts to play, 8 to consider); the app's bench sums to ${plan.expected_points.bench} xPts.`,
      });
    }
  }

  // Player projections
  if (message.expected_points && typeof message.expected_points === "object") {
    for (const [name, value] of Object.entries(message.expected_points)) {
      const player = findPlayer(plan, name);
      if (!player || !Number.isFinite(Number(value))) continue;
      const gap = Number(value) - player.expected_points;
      if (Math.abs(gap) >= 1) out.push(projectionCause(plan, name, player.expected_points, Number(value)));
    }
  }

  // Bench total (Bench Boost size)
  if (Number.isFinite(Number(message.bench_points))) {
    const gap = round(Number(message.bench_points) - plan.expected_points.bench);
    if (Math.abs(gap) >= 0.5) {
      out.push({
        topic: "totals",
        authoritative: `bench ${plan.expected_points.bench} xPts`,
        message: `bench ${round(Number(message.bench_points))} xPts`,
        cause: "bench_composition_and_minutes_shrink",
        evidence: `The app sums the same bench it would actually field (${plan.bench_order.map((player) => `${player.web_name} ${player.expected_points}`).join(", ")}) after minutes weighting. A different transfer changes who sits on the bench, and a hand sum skips the minutes shrink.`,
      });
    }
  }

  const summary = out.length === 0 ? "The message plan matches the authoritative plan." : `${out.length} disagreements, each with its mechanism recorded.`;
  return { gameweek: plan.gameweek, disagreements: out, summary };
}
