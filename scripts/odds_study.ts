/**
 * Do bookmaker odds beat our own estimate of a clean sheet?
 *
 * The structural estimate reads each side's goals scored and conceded so far.
 * The odds estimate reads the match prices, converted to goal expectations and
 * then to the chance the opponent fails to score. Both are known before kickoff,
 * so both are legal. Measured on the seasons the model never sees, for the
 * players a clean sheet actually pays: keepers and defenders.
 *
 * Odds file: /tmp/odds_cs.json, built from football-data.co.uk season CSVs
 * (free) and their B365 match and over/under 2.5 prices.
 *
 * Run: npx tsx scripts/odds_study.ts
 */

import * as fs from "node:fs";
import { loadSeason } from "./simulate_seasons";
import { featuresBefore, teamFormOf } from "./feature_study";

const PREVIOUS: Record<string, string> = { "2022-23": "2021-22", "2023-24": "2022-23", "2024-25": "2023-24", "2025-26": "2024-25" };
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

function rank(values: number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const out = new Array(values.length).fill(0);
  let index = 0;
  while (index < order.length) {
    let end = index;
    while (end + 1 < order.length && order[end + 1].value === order[index].value) end += 1;
    const average = (index + end) / 2 + 1;
    for (let position = index; position <= end; position += 1) out[order[position].index] = average;
    index = end + 1;
  }
  return out;
}

function spearman(a: number[], b: number[]): number {
  if (a.length < 3) return 0;
  const ra = rank(a);
  const rb = rank(b);
  const ma = mean(ra);
  const mb = mean(rb);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < ra.length; i += 1) {
    num += (ra[i] - ma) * (rb[i] - mb);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - mb) ** 2;
  }
  return da === 0 || db === 0 ? 0 : num / Math.sqrt(da * db);
}

interface Row {
  gw: number;
  position: number;
  target: number;
  structural: number;
  odds: number | null;
  cleanSheet: number;
}

function main() {
  const odds = JSON.parse(fs.readFileSync("/tmp/odds_cs.json", "utf8"));
  for (const season of ["2024-25", "2025-26"]) {
    const dataset = loadSeason(season, PREVIOUS[season] || null);
    const form = teamFormOf(season);
    const lastGw = Math.max(...[...dataset.live.keys()]);
    const rows: Row[] = [];
    for (const [id, player] of dataset.players) {
      if (player.position !== 1 && player.position !== 2) continue;
      for (let gw = 6; gw <= lastGw; gw += 1) {
        const features = featuresBefore(dataset, id, player, gw, form);
        const actual = dataset.live.get(gw)?.get(id);
        if (!features || !actual) continue;
        const slots = dataset.fixturesByTeamGw.get(`${player.team}-${gw}`) || [];
        if (slots.length !== 1) continue;
        const slot = slots[0];
        const key = slot.is_home ? `${player.team}-${slot.opponent}` : `${slot.opponent}-${player.team}`;
        const entry = (odds[season] || {})[key];
        if (!entry) continue;
        rows.push({
          gw,
          position: player.position,
          target: actual.points,
          structural: features.cleanSheetProbability,
          odds: slot.is_home ? entry.homeCS : entry.awayCS,
          cleanSheet: actual.points >= 4 && features.minutes5 > 0 ? (actual as any).cleanSheet ?? 0 : 0,
        });
      }
    }
    const byGw = (pick: (row: Row) => number | null) => {
      const groups = new Map<number, Row[]>();
      for (const row of rows) groups.set(row.gw, [...(groups.get(row.gw) || []), row]);
      const values = [...groups.values()].filter((group) => group.length >= 10).map((group) => {
        const filtered = group.filter((row) => pick(row) !== null);
        return spearman(filtered.map((row) => pick(row) as number), filtered.map((row) => row.target));
      });
      return Math.round(mean(values) * 1000) / 1000;
    };
    console.log(`${season}: ${rows.length} keeper/defender gameweek rows`);
    console.log(`  structural clean-sheet chance vs points: ${byGw((row) => row.structural)}`);
    console.log(`  odds clean-sheet chance vs points:       ${byGw((row) => row.odds)}`);
    const accuracy = rows.filter((row) => row.odds !== null).map((row) => Math.abs((row.odds as number) - (row.structural as number)));
    console.log(`  mean absolute gap between the two estimates: ${Math.round(mean(accuracy) * 1000) / 1000}`);
  }
}

main();
