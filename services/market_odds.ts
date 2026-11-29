/**
 * Market odds to expected goals.
 *
 * Football-Data.co.uk publishes free historical results with bookmaker odds for
 * every Premier League match (https://www.football-data.co.uk/mmz4281/2627/E0.csv).
 * Their notes describe the columns; the odds used here are Bet365's pre-closing
 * home/draw/away prices and the over/under 2.5 goals line.
 *
 * This turns those prices into the two numbers the projection engine needs: how
 * many goals each side is expected to score. The conversion is the standard one
 * the public methodology pages describe ("expected goals for and against derived
 * from the match-result and total-goals markets"): remove the bookmaker margin
 * to get implied probabilities, then search for the pair of Poisson means whose
 * match probabilities and over-2.5 probability best match the market.
 *
 * Terms: Football-Data.co.uk states the data is free to use; the site asks for
 * no key. Odds are pre-closing, which is still information available before the
 * gameweek, so a walk-forward backtest on them does not leak results.
 */

export const MARKET_ODDS_VERSION = "market-odds.v1";

export interface MatchOdds {
  division?: string;
  date: string;
  homeTeam: string;
  awayTeam: string;
  homeWin: number;
  draw: number;
  awayWin: number;
  over25?: number;
  under25?: number;
  homeGoals?: number;
  awayGoals?: number;
}

export interface LambdaPair {
  home: number;
  away: number;
}

function toNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) && parsed > 1 ? parsed : undefined;
}

function goalCount(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Parse the Football-Data.co.uk CSV. Tolerates a BOM and missing columns. */
export function parseFootballDataCsv(text: string): MatchOdds[] {
  const cleaned = text.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) return [];
  const header = lines[0].split(",").map((cell) => cell.trim());
  const index = new Map<string, number>();
  header.forEach((name, position) => index.set(name, position));

  const out: MatchOdds[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(",");
    const get = (name: string): string | undefined => {
      const position = index.get(name);
      return position === undefined ? undefined : cells[position];
    };
    const homeWin = toNumber(get("B365H") ?? get("AvgH"));
    const draw = toNumber(get("B365D") ?? get("AvgD"));
    const awayWin = toNumber(get("B365A") ?? get("AvgA"));
    const homeTeam = get("HomeTeam");
    const awayTeam = get("AwayTeam");
    if (!homeWin || !draw || !awayWin || !homeTeam || !awayTeam) continue;
    out.push({
      division: (get("Div") || "").trim(),
      date: get("Date") || "",
      homeTeam,
      awayTeam,
      homeWin,
      draw,
      awayWin,
      over25: toNumber(get("B365>2.5") ?? get("Avg>2.5")),
      under25: toNumber(get("B365<2.5") ?? get("Avg<2.5")),
      homeGoals: goalCount(get("FTHG")),
      awayGoals: goalCount(get("FTAG")),
    });
  }
  return out;
}

/** Implied probabilities with the bookmaker margin removed. */
export function impliedProbabilities(homeWin: number, draw: number, awayWin: number): {
  home: number;
  draw: number;
  away: number;
} {
  const rawHome = 1 / homeWin;
  const rawDraw = 1 / draw;
  const rawAway = 1 / awayWin;
  const total = rawHome + rawDraw + rawAway;
  if (!Number.isFinite(total) || total <= 0) return { home: 1 / 3, draw: 1 / 3, away: 1 / 3 };
  return { home: rawHome / total, draw: rawDraw / total, away: rawAway / total };
}

function poisson(k: number, lambda: number): number {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i += 1) logP -= Math.log(i);
  return Math.exp(logP);
}

/** Match probabilities implied by a pair of Poisson means. */
export function poissonMatchProbabilities(lambdaHome: number, lambdaAway: number): {
  home: number;
  draw: number;
  away: number;
  over25: number;
} {
  let home = 0;
  let draw = 0;
  let away = 0;
  let over = 0;
  for (let h = 0; h <= 10; h += 1) {
    for (let a = 0; a <= 10; a += 1) {
      const p = poisson(h, lambdaHome) * poisson(a, lambdaAway);
      if (h > a) home += p;
      else if (h === a) draw += p;
      else away += p;
      if (h + a > 2.5) over += p;
    }
  }
  return { home, draw, away, over25: over };
}

/**
 * Search the Poisson means that best reproduce the market's match and total-goals
 * probabilities. A coarse grid, then a local refine, keeps it fast enough to run
 * over a whole season.
 */
export function fitLambdas(match: MatchOdds): LambdaPair {
  const market = impliedProbabilities(match.homeWin, match.draw, match.awayWin);
  const marketOver = match.over25 && match.under25 ? 1 / match.over25 / (1 / match.over25 + 1 / match.under25) : undefined;

  const score = (lambdaHome: number, lambdaAway: number): number => {
    const model = poissonMatchProbabilities(lambdaHome, lambdaAway);
    let error =
      Math.pow(model.home - market.home, 2) +
      Math.pow(model.draw - market.draw, 2) +
      Math.pow(model.away - market.away, 2);
    if (marketOver !== undefined) error += 0.5 * Math.pow(model.over25 - marketOver, 2);
    return error;
  };

  let best: LambdaPair = { home: 1.4, away: 1.2 };
  let bestError = Infinity;
  for (let home = 0.3; home <= 3.6; home += 0.1) {
    for (let away = 0.3; away <= 3.6; away += 0.1) {
      const error = score(home, away);
      if (error < bestError) {
        bestError = error;
        best = { home, away };
      }
    }
  }
  for (let step = 0.05; step >= 0.005; step /= 2) {
    let improved = true;
    while (improved) {
      improved = false;
      for (const [dh, da] of [
        [step, 0],
        [-step, 0],
        [0, step],
        [0, -step],
      ]) {
        const candidate = { home: best.home + dh, away: best.away + da };
        if (candidate.home < 0.2 || candidate.away < 0.2) continue;
        const error = score(candidate.home, candidate.away);
        if (error < bestError - 1e-9) {
          bestError = error;
          best = candidate;
          improved = true;
        }
      }
    }
  }
  return {
    home: Math.round(best.home * 1000) / 1000,
    away: Math.round(best.away * 1000) / 1000,
  };
}

/** Normalised team name for matching FPL names against Football-Data names. */
export function normalizeTeamName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[.'\u2019]/g, "")
    .replace(/\b(fc|afc|city|town|united|utd)\b/g, (match) => (match === "united" || match === "utd" ? "utd" : ""))
    .replace(/\s+/g, " ")
    .trim();
}

// FPL and Football-Data spell some clubs differently. Each group lists the
// spellings that mean the same club; any id found for one is given to all.
const ALIAS_GROUPS: string[][] = [
  ["spurs", "tottenham"],
  ["man utd", "manchester utd", "manchester united", "man united"],
  ["man city", "manchester city"],
  ["nottm forest", "nottingham forest"],
  ["newcastle", "newcastle utd", "newcastle united"],
  ["west ham", "west ham utd", "west ham united"],
  ["brighton", "brighton and hove albion"],
  ["leeds", "leeds utd", "leeds united"],
  ["sunderland", "sunderland afc"],
];

/** Map Football-Data team names onto FPL team ids. */
export function buildTeamLookup(fplTeams: Array<{ id: number; name: string; short_name?: string }>): Map<string, number> {
  const lookup = new Map<string, number>();
  for (const team of fplTeams) {
    lookup.set(normalizeTeamName(team.name), Number(team.id));
    if (team.short_name) lookup.set(normalizeTeamName(team.short_name), Number(team.id));
  }
  for (const group of ALIAS_GROUPS) {
    const keys = group.map(normalizeTeamName);
    let id: number | undefined;
    for (const key of keys) {
      if (lookup.has(key)) {
        id = lookup.get(key);
        break;
      }
    }
    if (id === undefined) continue;
    for (const key of keys) if (!lookup.has(key)) lookup.set(key, id);
  }
  return lookup;
}

/** Market-implied expected goals keyed by "homeId-awayId". */
export function marketLambdas(
  matches: MatchOdds[],
  lookup: Map<string, number>
): { byFixture: Map<string, LambdaPair>; unmatched: string[] } {
  const byFixture = new Map<string, LambdaPair>();
  const unmatched: string[] = [];
  for (const match of matches) {
    const home = lookup.get(normalizeTeamName(match.homeTeam));
    const away = lookup.get(normalizeTeamName(match.awayTeam));
    if (home === undefined || away === undefined) {
      unmatched.push(`${match.homeTeam} v ${match.awayTeam}`);
      continue;
    }
    byFixture.set(`${home}-${away}`, fitLambdas(match));
  }
  return { byFixture, unmatched };
}

/** The free upcoming-fixtures file, refreshed twice a week. */
export const FOOTBALL_DATA_FIXTURES_URL = "https://www.football-data.co.uk/fixtures.csv";

/**
 * Fetch the free upcoming-fixtures file. An empty string means the file could
 * not be read, and callers fall back to the ratings.
 */
export async function fetchMarketOddsCsv(
  url = FOOTBALL_DATA_FIXTURES_URL,
  timeoutMs = 8000
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: "text/csv", "User-Agent": "FPL-Expert/1.0 (market odds, contact via app)" },
      signal: controller.signal,
    });
    if (!response.ok) return "";
    return await response.text();
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

/** Market lambdas for Premier League fixtures only (the file covers many leagues). */
export function premierLeagueMarketLambdas(
  csv: string,
  fplTeams: Array<{ id: number; name: string; short_name?: string }>
): Map<string, LambdaPair> {
  const matches = parseFootballDataCsv(csv).filter((match) => match.division === "E0");
  const lookup = buildTeamLookup(fplTeams);
  return marketLambdas(matches, lookup).byFixture;
}
