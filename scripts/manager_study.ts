/**
 * What do the managers at the top of the overall league actually do?
 *
 * Public FPL API only: the overall league standings, then each manager's
 * history, transfers and per-gameweek picks. Requests are spaced a second apart
 * and cached to /tmp/managers.json, so a re-run does not hit the API again.
 *
 * Run: npx tsx scripts/manager_study.ts [count]
 */

import * as fs from "node:fs";

const CACHE = "/tmp/managers.json";
const BASE = "https://fantasy.premierleague.com/api";
const HEADERS = { "User-Agent": "FPL-Expert study (personal, low volume)" };

async function get(path: string): Promise<any> {
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const response = await fetch(`${BASE}${path}`, { headers: HEADERS });
  if (!response.ok) throw new Error(`${path} -> ${response.status}`);
  return response.json();
}

async function main() {
  const count = Math.max(1, Number(process.argv[2]) || 10);
  const cache: Record<string, any> = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, "utf8")) : {};
  const save = () => fs.writeFileSync(CACHE, JSON.stringify(cache));

  if (!cache.standings) {
    cache.standings = await get("/leagues-classic/314/standings/?page_standings=1");
    save();
  }
  const leaders = cache.standings.standings.results.slice(0, count);

  const managers: any[] = [];
  for (const leader of leaders) {
    const id = leader.entry;
    const key = String(id);
    if (!cache[key]) cache[key] = {};
    if (!cache[key].history) {
      cache[key].history = await get(`/entry/${id}/history/`);
      save();
    }
    if (!cache[key].transfers) {
      cache[key].transfers = await get(`/entry/${id}/transfers/`);
      save();
    }
    if (!cache[key].picks) {
      const picks: Record<string, any> = {};
      const current = cache[key].history.current || [];
      for (const event of current) {
        picks[event.event] = await get(`/entry/${id}/event/${event.event}/picks/`);
        save();
      }
      cache[key].picks = picks;
      save();
    }
    managers.push({ id, name: leader.player_name, entry_name: leader.entry_name, total: leader.total, rank: leader.rank, history: cache[key].history, transfers: cache[key].transfers, picks: cache[key].picks });
  }

  const summary = managers.map((manager) => {
    const chips = (manager.history.chips || []).map((chip: any) => `${chip.name}@${chip.event}`);
    const captainCounts = new Map<string, number>();
    let tracked = 0;
    for (const picks of Object.values(manager.picks || {})) {
      const list = (picks as any).picks || [];
      const captain = list.find((pick: any) => pick.is_captain);
      if (captain) captainCounts.set(String(captain.element), (captainCounts.get(String(captain.element)) || 0) + 1);
      tracked += 1;
    }
    const hits = (manager.history.current || []).reduce((sum: number, event: any) => sum + (event.event_transfers_cost || 0), 0);
    const transfers = (manager.transfers || []).length;
    const topCaptain = [...captainCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    return {
      rank: manager.rank,
      name: manager.name,
      total: manager.total,
      chips,
      gameweeksTracked: tracked,
      distinctCaptains: captainCounts.size,
      mostCaptained: topCaptain ? { element: Number(topCaptain[0]), times: topCaptain[1] } : null,
      hits,
      transfers,
      pastSeasons: (manager.history.past || []).slice(0, 3).map((season: any) => ({ season: season.season_name, points: season.total_points, rank: season.rank })),
    };
  });

  console.log(JSON.stringify({ count: summary.length, summary }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
