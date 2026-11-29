/**
 * Replay the CURRENT season from gameweek 1 with the app's engine.
 *
 * Strictly point in time: the squad for gameweek g is chosen from data before g,
 * and the projection for g reads only rows with a round below g. The feature
 * model was fitted on 2022-23 and 2023-24, two seasons that finished long before
 * this one started, so it carries no knowledge of any 2026-27 result.
 *
 * Run: npx tsx scripts/replay_live_season.ts [lastGameweek]
 */

import fs from "node:fs";
import {
  setSeasonWindow,
  setSeed,
  simulateSeason,
  shippedExpected,
  setExpectedOverride,
  type Dataset,
  type Strategy,
} from "./simulate_v4";
import { expectedFromModel, teamFormOf } from "./feature_study";
import { loadFeatureModelFile } from "../services/feature_model_file";
import { bandPrior, seasonPrior } from "../services/xp_engine";


const BOOTSTRAP_URL = "https://fantasy.premierleague.com/api/bootstrap-static/";
const FIXTURES_URL = "https://fantasy.premierleague.com/api/fixtures/";
const ELEMENT_URL = "https://fantasy.premierleague.com/api/element-summary/{id}/";
const LIVE_URL = "https://fantasy.premierleague.com/api/event/{gw}/live/";
const CACHE_PATH = "/tmp/live_season_cache.json";

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "FPL-Expert/1.0" } });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

async function pooled<T>(items: T[], worker: (item: T) => Promise<void>, concurrency = 8): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      await worker(current);
    }
  });
  await Promise.all(runners);
}

interface Cache {
  bootstrap: any;
  fixtures: any[];
  histories: Record<string, Array<Record<string, any>>>;
  past: Record<string, Array<Record<string, any>>>;
  live: Record<string, Record<string, { points: number; minutes: number }>>;
}

async function buildCache(lastGw: number): Promise<Cache> {
  if (fs.existsSync(CACHE_PATH)) {
    const cached = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8")) as Cache;
    const covered = Object.keys(cached.live || {}).length;
    if (covered >= lastGw && Object.keys(cached.histories || {}).length > 400) return cached;
  }
  const [bootstrap, fixtures] = await Promise.all([getJson(BOOTSTRAP_URL), getJson(FIXTURES_URL)]);
  const histories: Cache["histories"] = {};
  const past: Cache["past"] = {};
  const ids = (bootstrap.elements || []).map((element: any) => Number(element.id)).filter((id: number) => id > 0);
  let done = 0;
  await pooled(
    ids,
    async (id) => {
      try {
        const summary = await getJson(ELEMENT_URL.replace("{id}", String(id)));
        histories[String(id)] = Array.isArray(summary.history) ? summary.history : [];
        past[String(id)] = Array.isArray(summary.history_past) ? summary.history_past : [];
      } catch {
        histories[String(id)] = [];
        past[String(id)] = [];
      }
      done += 1;
      if (done % 100 === 0) console.error(`histories ${done}/${ids.length}`);
    },
    6
  );
  const live: Cache["live"] = {};
  for (let gw = 1; gw <= lastGw; gw += 1) {
    const payload = await getJson(LIVE_URL.replace("{gw}", String(gw)));
    const map: Record<string, { points: number; minutes: number }> = {};
    for (const element of payload.elements || []) {
      map[String(element.id)] = {
        points: Number(element.stats?.total_points) || 0,
        minutes: Number(element.stats?.minutes) || 0,
      };
    }
    live[String(gw)] = map;
  }
  const cache: Cache = { bootstrap, fixtures, histories, past, live };
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
  return cache;
}

function buildDataset(cache: Cache, lastGw: number): Dataset {
  const players = new Map<number, { name: string; position: number; team: number; price: number }>();
  const history = new Map<number, Array<Record<string, any>>>();
  const priors = new Map<number, ReturnType<typeof bandPrior>>();
  for (const element of cache.bootstrap.elements || []) {
    const id = Number(element.id);
    const price = Number(element.now_cost) || 45;
    players.set(id, {
      name: String(element.web_name),
      position: Number(element.element_type),
      team: Number(element.team),
      price,
    });
    // Only finished gameweeks are kept in the history the projection reads.
    history.set(
      id,
      (cache.histories[String(id)] || []).filter((row) => Number(row.round) > 0 && Number(row.round) <= lastGw)
    );
    // Last season's totals become the prior, exactly as the season harness builds
    // it: a rate from a handful of minutes is shrunk toward the price band.
    const pastRows = cache.past[String(id)] || [];
    const last = pastRows[pastRows.length - 1] || null;
    if (!last) {
      priors.set(id, bandPrior(Number(element.element_type), price));
    } else {
      priors.set(
        id,
        seasonPrior(Number(element.element_type), price, {
          minutes: Number(last.minutes) || 0,
          xg: Number(last.expected_goals) || 0,
          xa: Number(last.expected_assists) || 0,
          bonus: Number(last.bonus) || 0,
          saves: Number(last.saves) || 0,
          starts: Number(last.starts) || 0,
          dc: 0,
          matches: Math.min(38, Math.round((Number(last.minutes) || 0) / 90)),
        })
      );
    }
  }

  const fixturesByTeamGw = new Map<string, Array<{ opponent: number; is_home: boolean; difficulty: number }>>();
  for (const fixture of cache.fixtures) {
    const gw = Number(fixture.event);
    if (!gw || gw > lastGw) continue;
    const home = Number(fixture.team_h);
    const away = Number(fixture.team_a);
    const push = (key: string, slot: { opponent: number; is_home: boolean; difficulty: number }) =>
      fixturesByTeamGw.set(key, [...(fixturesByTeamGw.get(key) || []), slot]);
    push(`${home}-${gw}`, { opponent: away, is_home: true, difficulty: Number(fixture.team_h_difficulty) || 3 });
    push(`${away}-${gw}`, { opponent: home, is_home: false, difficulty: Number(fixture.team_a_difficulty) || 3 });
  }

  const live = new Map<number, Map<number, { points: number; minutes: number }>>();
  for (let gw = 1; gw <= lastGw; gw += 1) {
    const map = new Map<number, { points: number; minutes: number }>();
    for (const [id, value] of Object.entries(cache.live[String(gw)] || {})) {
      map.set(Number(id), value);
    }
    live.set(gw, map);
  }

  return { players, history, priors, fixturesByTeamGw, live };
}

async function main() {
  const lastGw = Math.max(2, Number(process.argv[2]) || 12);
  const cache = await buildCache(lastGw);
  const dataset = buildDataset(cache, lastGw);

  setSeasonWindow(lastGw, [1, 2, 3, 4, 5, 6], Array.from({ length: Math.max(0, lastGw - 6) }, (_u, index) => index + 7));

  const modelFile = loadFeatureModelFile();
  if (!modelFile) throw new Error("no feature model file");
  const models = new Map<number, any>();
  for (const [position, model] of Object.entries(modelFile.models)) models.set(Number(position), model);

  // Team form for this season, from finished fixtures only, rebuilt per gameweek
  // by the feature projection itself (it reads the fixtures map, not results).
  const formForSeason = new Map<string, { gf: number; ga: number }>();
  for (const fixture of cache.fixtures) {
    const gw = Number(fixture.event);
    if (!gw || gw > lastGw) continue;
    if (!(fixture.finished === true || fixture.finished === "true" || fixture.finished === "True")) continue;
    const homeGoals = Number(fixture.team_h_score);
    const awayGoals = Number(fixture.team_a_score);
    if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals)) continue;
    formForSeason.set(`${Number(fixture.team_h)}-${gw}`, { gf: homeGoals, ga: awayGoals });
    formForSeason.set(`${Number(fixture.team_a)}-${gw}`, { gf: awayGoals, ga: homeGoals });
  }

  setExpectedOverride((current, gw) => {
    // Point in time: team form is rebuilt from finished fixtures before gw only.
    const cutoffForm = new Map<string, { gf: number; ga: number }>();
    for (const [key, value] of formForSeason) {
      const [, round] = key.split("-");
      if (Number(round) < gw) cutoffForm.set(key, value);
    }
    return expectedFromModel(current, gw, models, cutoffForm, (datasetForGw, targetGw) =>
      shippedExpected(datasetForGw, targetGw, 0.7)
    );
  });

  const rules: Strategy = {
    weightPer90: 0.7,
    minPriorStartShare: 0.2,
    tripleCaptainThreshold: 9,
    benchBoostThreshold: 12,
    wildcardGainThreshold: 12,
    repairThreshold: Number(process.env.FPL_REPAIR || 0) || null,
    wildcardEarliestGw: 4,
    freeHitThreshold: 4,
  } as Strategy;

  const runs = [];
  for (let seed = 1; seed <= 5; seed += 1) {
    setSeed(seed);
    const run = simulateSeason(dataset, rules, `live-${seed}`);
    runs.push({
      seed,
      total: run.total,
      rows: run.rows.map((row: any) => ({
        gw: row.gw,
        points: row.points,
        xi: row.xiPoints,
        bench: row.benchPoints,
        captain: row.captain,
        captainPoints: row.captainPoints,
        oracleXi: row.oracleXiPoints,
        oracleCaptain: row.oracleCaptainPoints,
        xiIds: row.xiIds,
        xiPlayers: row.xiPlayers,
        benchIds: row.benchIds,
      })),
      chips: run.chipsUsed,
      transfers: run.transfers.length,
      openingSquad: run.initialSquad,
    });
  }
  const totals = runs.map((run) => run.total);
  const mean = totals.reduce((sum, value) => sum + value, 0) / totals.length;
  console.log(
    JSON.stringify(
      {
        season: "2026-27",
        gameweeks: lastGw,
        meanTotal: Math.round(mean * 10) / 10,
        min: Math.min(...totals),
        max: Math.max(...totals),
        firstSeed: runs[0],
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
