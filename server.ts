import express, { Request, Response } from "express";
import fs from "node:fs";
import path from "path";
import nunjucks from "nunjucks";
import cors from "cors";
import {
  fetchBootstrapData,
  fetchFixtures,
  fetchTeamHistory,
  fetchEntryLeagues,
  fetchClassicLeagueStandings,
  fetchEntryTransfers,
  fetchEventLive,
  fetchTeamPicks,
  fetchTeamEntry,
  getNextEvent,
  formatDeadlineCountdown,
  fetchPlayerSummary,
  fetchTeamData,
  fetchPlayerHistories,
  getSharedPlayerHistories,
  getSharedPlayerPriors,
  fixtureDataForTeam,
  addFixtureData,
  addHistoryTeamNames,
  filterAndSortPlayers,
  FPLTeamError,
  FPLDataError,
} from "./services/fpl_service";
import { addRatings, numberValue } from "./services/rating_engine";
import { analyzeTeamSquad } from "./services/team_analyzer";
import { featureProjectionEnabled } from "./services/feature_projection";
import { loadFeatureModelFile } from "./services/feature_model_file";
import {
  buildPlayerPredictionFeatures,
  buildBulkPredictionFeatures,
} from "./services/prediction_features";
import { buildPlayerExpectedMinutes } from "./services/expected_minutes_model";
import {
  projectPlayerMultiGameweek,
  projectSquadMultiGameweek,
  MULTI_GW_PROJECTION_VERSION,
} from "./services/multi_gw_projection";
import {
  runTransferEngine,
  createCurrentLiveTransferSnapshot,
  TRANSFER_ENGINE_VERSION,
  FPL_TRANSFER_RULES_VERSION,
  TeamFinancialState,
} from "./services/transfer_engine";
import {
  optimizeSequentialTransfers,
  SEQUENTIAL_ENGINE_VERSION,
  SEQUENTIAL_PRICE_MODEL,
  SEQUENTIAL_SEARCH_SCOPE,
} from "./services/sequential_transfer_engine";
import {
  predictSquadPriceChanges,
  filterMarketMovers,
  PRICE_PREDICTOR_VERSION,
} from "./services/price_predictor";
import { roundTo } from "./services/decision_engine";
import {
  parsePressConferenceNotes,
  extractSignalsFromCoachStatements,
  registerAvailabilitySignals,
  getGlobalAvailabilityOverrides,
  getGlobalNewsFeed,
  clearGlobalAvailabilityOverrides,
  clearGlobalAvailabilityOverrideForPlayer,
  AVAILABILITY_INTEL_VERSION,
  CoachStatement,
  ExtractedInjurySignal,
} from "./services/availability_intelligence";
import {
  getExpertRecommendations,
  EXPERT_ADVISOR_VERSION,
} from "./services/expert_advisor";
import {
  deriveChipAvailability,
  evaluateChips,
  selectBestLegalXi,
  selectBestSquad,
  CHIP_ENGINE_VERSION,
  type ChipRecommendation,
} from "./services/chip_engine";
import { buildDecisionSquadFromPlayers } from "./services/decision_engine";
import {
  buildGameweekPlan,
  renderPlanText,
  validateGameweekPlan,
  GAMEWEEK_PLAN_VERSION,
  planIdentity,
  type GameweekPlan,
} from "./services/gameweek_plan";
import { comparePlans, type MessagePlan } from "./services/plan_comparison";
import { getHistoryStore, planHash } from "./services/history_store";
import { INTERNAL_KEY_HEADER, internalSecret, verifyInternalKey, limiterFor, redactErrorDetail } from "./services/internal_auth";
import { deliveryLeaseSeconds } from "./services/history_store";
import { classifyProjectionFilter, filterProjectionPlayers } from "./services/projection_filters";
import {
  buildLeagueComparison,
  isMiniLeague,
  sortLeaguesForDisplay,
  LEAGUE_SERVICE_VERSION,
  type LeagueComparison,
} from "./services/league_service";
import {
  RIVAL_SERVICE_VERSION,
  buildRivalComparison,
  type PlayerLookup,
} from "./services/rival_service";
import {
  FIXTURE_TICKER_VERSION,
  buildTicker,
} from "./services/fixture_ticker";
import { isRtl, normalizeLang, translate } from "./services/i18n";
import {
  CATCHUP_SERVICE_VERSION,
  applyProjectionBlend,
  catchUpPlan,
  rankDifferentials,
  remainingFixturesByTeam,
  type FormPlayer,
} from "./services/catchup_service";
import { blendIntoProjections, buildEngineProjections } from "./services/engine_projection";
import { fetchMarketOddsCsv, premierLeagueMarketLambdas } from "./services/market_odds";
import {
  LIVE_SERVICE_VERSION,
  elementsStillToPlay,
  scoreLiveSquad,
  sortLiveTable,
  teamsStillToPlay,
  type LiveLookup,
} from "./services/live_service";

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Configure static file serving
const staticDir = path.join(process.cwd(), "static");
app.use("/static", express.static(staticDir));

// Language: ?lang=ar switches the UI to Arabic and is remembered in a cookie.
const LANG_COOKIE = "fpl_lang";
const LANG_COOKIE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 365;

function readCookieValue(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return "";
  for (const part of cookieHeader.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function urlWithLang(originalUrl: string, lang: string): string {
  const [pathname, search = ""] = originalUrl.split("?");
  const params = new URLSearchParams(search);
  params.set("lang", lang);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

app.use((req: Request, res: Response, next) => {
  const requested = typeof req.query.lang === "string" ? req.query.lang : "";
  const lang = normalizeLang(requested || readCookieValue(req.headers.cookie, LANG_COOKIE));
  if (requested) {
    res.cookie(LANG_COOKIE, lang, {
      maxAge: LANG_COOKIE_MAX_AGE_MS,
      sameSite: "lax",
      httpOnly: false,
    });
  }
  res.locals.lang = lang;
  res.locals.dir = isRtl(lang) ? "rtl" : "ltr";
  res.locals.t = (key: string, fallback?: string) => translate(lang, key, fallback);
  res.locals.lang_switch_url = urlWithLang(req.originalUrl || "/", lang === "ar" ? "en" : "ar");
  res.locals.lang_switch_label = lang === "ar" ? "English" : "العربية";
  next();
});

// Saved team id, deadline banner and chip helpers
const TEAM_COOKIE = "fpl_team_id";
const TEAM_COOKIE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 180;

function readTeamCookie(cookieHeader: string | undefined): string {
  if (!cookieHeader) return "";
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rest] = part.split("=");
    if (!rawName || rawName.trim() !== TEAM_COOKIE) continue;
    const value = rest.join("=").trim();
    return /^[0-9]+$/.test(value) ? value : "";
  }
  return "";
}

function parseTeamId(raw: any): number | null {
  const value = parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Adds the saved team id and the next deadline to every rendered page. The
 * banner is optional, so a failure here never blocks a page.
 */
app.use(async (req: Request, res: Response, next: any) => {
  res.locals.team_id = readTeamCookie(req.headers.cookie);
  res.locals.next_event = null;
  res.locals.deadline_label = "";

  if (process.env.VITEST || process.env.NODE_ENV === "test") return next();
  if (req.method !== "GET") return next();
  if (req.path.startsWith("/api") || req.path.startsWith("/static")) return next();

  try {
    const bootstrap = await fetchBootstrapData();
    const nextEvent = getNextEvent(bootstrap.events);
    if (nextEvent) {
      res.locals.next_event = nextEvent;
      res.locals.deadline_label = formatDeadlineCountdown(nextEvent.ms_until_deadline);
    }
  } catch {
    // No deadline banner when FPL data is unreachable.
  }

  return next();
});

/**
 * Every player projected with the same pipeline the squad analysis uses, so
 * chip estimates are comparable with the numbers shown on My Team.
 * Cached for ten minutes: the pool projection is the expensive part.
 */
let poolProjectionCache: { built_at: number; players: Array<Record<string, any>> } | null = null;
const POOL_PROJECTION_TTL_MS = 10 * 60 * 1000;

/**
 * The fitted feature model, when it is switched on. One place decides, so every
 * route that projects points either uses the measured model or none of them do.
 */
function activeFeatureModel() {
  return featureProjectionEnabled() ? loadFeatureModelFile() : null;
}

async function getPoolProjections(): Promise<Array<Record<string, any>>> {
  if (poolProjectionCache && Date.now() - poolProjectionCache.built_at < POOL_PROJECTION_TTL_MS) {
    return poolProjectionCache.players;
  }

  const [bootstrap, fixtures] = await Promise.all([fetchBootstrapData(), fetchFixtures()]);
  const rated = addRatings(
    addFixtureData(bootstrap.players, fixtures, bootstrap.teams, bootstrap.gameweek_boundary),
    {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: getSharedPlayerHistories(),
    }
  );

  const projected = buildDecisionSquadFromPlayers({
    players: rated,
    snapshot: bootstrap.snapshot,
    allFixtures: fixtures,
    allTeams: bootstrap.teams,
    playerHistories: getSharedPlayerHistories(),
    featureModel: activeFeatureModel(),
    playerPriors: getSharedPlayerPriors(),
  });

  const costById: Record<number, number> = {};
  for (const player of rated) costById[player.id] = Number(player.now_cost) || 0;

  const players = projected.map((player: any) => ({
    player_id: player.id,
    web_name: player.web_name,
    element_type: player.element_type,
    team_id: player.team_id,
    now_cost: costById[player.id] || 0,
    xpts: Number(player.decision_expected_points) || 0,
  }));

  poolProjectionCache = { built_at: Date.now(), players };
  return players;
}

function sumBenchPoints(decisionEngine: any): number {
  if (!decisionEngine) return 0;
  const bench = [
    decisionEngine.bench_goalkeeper,
    ...(Array.isArray(decisionEngine.ordered_outfield_bench)
      ? decisionEngine.ordered_outfield_bench
      : []),
  ].filter(Boolean);
  return bench.reduce(
    (total: number, player: any) => total + (Number(player.decision_expected_points) || 0),
    0
  );
}

export interface ChipReport {
  version: string;
  generated_at: string;
  gameweek: number;
  method: string;
  pool_size: number;
  scale_factor: number;
  current_xi_points: number;
  bench_points: number;
  captain_points: number;
  best_xi_points: number | null;
  best_squad_points: number | null;
  recommendations: ChipRecommendation[];
}

/**
 * Chip report for one squad. Bench and captain gains come straight from the
 * squad decision engine; wildcard and free hit compare the squad against the
 * best legal XI / best affordable 15 from the whole player pool.
 */
async function buildChipReport(
  teamId: number,
  summary: Record<string, any>,
  analysis: Record<string, any>,
  currentGameweek: number
): Promise<ChipReport | null> {
  const decisionEngine = analysis?.decision_engine;
  if (!decisionEngine) return null;

  const [history, pool] = await Promise.all([
    fetchTeamHistory(teamId).catch(() => ({})),
    getPoolProjections().catch(() => [] as Array<Record<string, any>>),
  ]);

  const availability = deriveChipAvailability(history, currentGameweek);
  const currentXiPoints = Number(decisionEngine.starting_xi_total_xpts) || 0;
  const benchPoints = sumBenchPoints(decisionEngine);
  const captainPoints = Number(decisionEngine.captain?.decision_expected_points) || 0;

  let bestXiPoints: number | null = null;
  let bestSquadPoints: number | null = null;
  let scaleFactor = 1;

  if (pool.length > 0) {
    const poolById: Record<number, Record<string, any>> = {};
    for (const player of pool) poolById[player.player_id] = player;

    // The pool is projected without every player's full match history, which
    // pulls its numbers down. Rescale it to this squad's own projection so the
    // comparison is like for like.
    const starters = Array.isArray(decisionEngine.starting_xi) ? decisionEngine.starting_xi : [];
    const poolXiPoints = starters.reduce((total: number, player: any) => {
      const poolPlayer = poolById[player.id];
      return total + (poolPlayer ? poolPlayer.xpts : Number(player.decision_expected_points) || 0);
    }, 0);

    if (poolXiPoints > 0 && currentXiPoints > 0) {
      scaleFactor = Math.min(3, Math.max(0.5, currentXiPoints / poolXiPoints));
    }

    const bestXi = selectBestLegalXi(pool as any);
    bestXiPoints = Number((bestXi.points * scaleFactor).toFixed(2));

    const budget = Number(summary?.squad_value) || 1000;
    const bestSquad = selectBestSquad(pool as any, budget);
    bestSquadPoints = Number((bestSquad.points * scaleFactor).toFixed(2));
  }

  // Fixture facts for the chip gates: a player with no fixture scores nothing
  // whatever his projection says, so the chips are judged on this gameweek's
  // fixtures and not on a season average.
  const startingXi = Array.isArray(decisionEngine.starting_xi) ? decisionEngine.starting_xi : [];
  const benchList = [
    decisionEngine.bench_goalkeeper,
    ...(Array.isArray(decisionEngine.ordered_outfield_bench) ? decisionEngine.ordered_outfield_bench : []),
  ].filter(Boolean);
  const withoutFixture = (list: any[]): number =>
    list.filter((player: any) => player && Number(player.fixtures_count) === 0).length;

  const rawRecommendations = evaluateChips({
    gameweek: currentGameweek,
    availability,
    current_xi_points: currentXiPoints,
    bench_points: benchPoints,
    captain_points: captainPoints,
    best_xi_points: bestXiPoints,
    best_squad_points: bestSquadPoints,
    captain_has_fixture:
      decisionEngine.captain && decisionEngine.captain.fixtures_count !== undefined
        ? Number(decisionEngine.captain.fixtures_count) > 0
        : undefined,
    starting_xi_without_fixture: withoutFixture(startingXi),
    bench_without_fixture: withoutFixture(benchList),
    wildcard_earliest_gw: 4,
  });

  // Template-ready labels so the views stay logic-free.
  const recommendations = rawRecommendations.map((chip) => ({
    ...chip,
    gain_display:
      chip.estimated_gain === null || chip.estimated_gain === undefined
        ? "—"
        : `+${Number(chip.estimated_gain).toFixed(1)} xPts`,
    status_label: chip.status.replace(/_/g, " "),
    used_display:
      Array.isArray(chip.used_events) && chip.used_events.length
        ? `Used in GW${chip.used_events.join(", GW")}`
        : "",
  }));

  return {
    version: CHIP_ENGINE_VERSION,
    generated_at: new Date().toISOString(),
    gameweek: currentGameweek,
    method:
      "Bench Boost and Triple Captain use the squad decision engine. Free Hit and Wildcard compare your XI against the best legal XI and best affordable 15 from the whole player pool, rescaled to your squad's projection.",
    pool_size: pool.length,
    scale_factor: Number(scaleFactor.toFixed(3)),
    current_xi_points: Number(currentXiPoints.toFixed(2)),
    bench_points: Number(benchPoints.toFixed(2)),
    captain_points: Number(captainPoints.toFixed(2)),
    best_xi_points: bestXiPoints,
    best_squad_points: bestSquadPoints,
    recommendations,
  };
}

// Configure Nunjucks view engine
const templatesDir = path.join(process.cwd(), "templates");
const env = nunjucks.configure(templatesDir, {
  autoescape: true,
  express: app,
  noCache: process.env.NODE_ENV !== "production",
});

// Custom filters matching Jinja2 filters in Python app
env.addFilter("display", (value: any) => {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  return value;
});

env.addFilter("decimal", (value: any, places: number = 1) => {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const num = Number(value);
  if (isNaN(num)) return "—";
  return num.toFixed(places);
});

env.addFilter("price", (value: any) => {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const num = Number(value);
  if (isNaN(num)) return "—";
  return `£${(num / 10.0).toFixed(1)}m`;
});

env.addFilter("percent", (value: any) => {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const num = Number(value);
  if (isNaN(num)) return "—";
  return `${num.toFixed(1)}%`;
});

// URL generator helper
env.addGlobal("url_for", (endpoint: string, kwargs?: Record<string, any>) => {
  if (endpoint === "static") {
    return `/static/${kwargs?.filename || ""}`;
  }
  if (endpoint === "home" || endpoint === "index") {
    return "/";
  }
  if (endpoint === "players") {
    return "/players";
  }
  if (endpoint === "my_team") {
    return "/my-team";
  }
  if (endpoint === "press_room") {
    return "/press-room";
  }
  if (endpoint === "model_performance") {
    return "/model-performance";
  }
  if (endpoint === "expert_hub") {
    return "/expert-hub";
  }
  if (endpoint === "player_detail") {
    return `/player/${kwargs?.player_id || ""}`;
  }
  return `/${endpoint}`;
});

// Health check API
app.get("/api/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Home page
app.get("/", (_req: Request, res: Response) => {
  res.render("index.html");
});

// Helper for building request context
function buildRequestContext(req: Request) {
  const queryStr = req.url.includes("?") ? req.url.split("?")[1] : "";
  return {
    path: req.path,
    full_path: req.originalUrl,
    query_string: queryStr,
  };
}

// Players Directory
app.get("/players", async (req: Request, res: Response) => {
  const name = typeof req.query.name === "string" ? req.query.name : "";
  const team = typeof req.query.team === "string" ? req.query.team : "";
  const position = typeof req.query.position === "string" ? req.query.position : "";
  const sortBy = typeof req.query.sort_by === "string" ? req.query.sort_by : "total_points";
  const order = typeof req.query.order === "string" ? req.query.order : "desc";

  const filters = {
    name,
    team,
    position,
    sort_by: sortBy,
    order,
  };

  try {
    const [bootstrap, fixtures] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
    ]);

    const playersWithFixtures = addFixtureData(
      bootstrap.players,
      fixtures,
      bootstrap.teams,
      bootstrap.gameweek_boundary
    );

    const ratedPlayers = addRatings(playersWithFixtures, {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: getSharedPlayerHistories(),
    });

    const filteredPlayers = filterAndSortPlayers(ratedPlayers, filters);

    res.render("players.html", {
      players: filteredPlayers,
      teams: bootstrap.teams,
      positions: bootstrap.positions,
      filters,
      error: null,
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    res.render("players.html", {
      players: [],
      teams: [],
      positions: [],
      filters,
      error: error?.message || "Failed to load player data.",
      request: buildRequestContext(req),
    });
  }
});

// JSON API: Players
app.get("/api/players", async (req: Request, res: Response) => {
  try {
    const [bootstrap, fixtures] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
    ]);

    const playersWithFixtures = addFixtureData(
      bootstrap.players,
      fixtures,
      bootstrap.teams,
      bootstrap.gameweek_boundary
    );

    const ratedPlayers = addRatings(playersWithFixtures, {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: getSharedPlayerHistories(),
    });

    const filtered = filterAndSortPlayers(ratedPlayers, {
      name: typeof req.query.name === "string" ? req.query.name : undefined,
      team: typeof req.query.team === "string" ? req.query.team : undefined,
      position: typeof req.query.position === "string" ? req.query.position : undefined,
      sort_by: typeof req.query.sort_by === "string" ? req.query.sort_by : undefined,
      order: typeof req.query.order === "string" ? req.query.order : undefined,
    });

    res.json({
      players: filtered,
      teams: bootstrap.teams,
      positions: bootstrap.positions,
      reference_gameweek: bootstrap.reference_gameweek,
      gameweek_boundary: bootstrap.gameweek_boundary.toDict(),
      snapshot: bootstrap.snapshot.toDict(),
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load players" });
  }
});

// My Team squad analysis
app.get("/my-team", async (req: Request, res: Response) => {
  const teamIdRaw = req.query.team_id;
  const teamIdStr =
    typeof teamIdRaw === "string" && teamIdRaw.trim()
      ? teamIdRaw.trim()
      : String(res.locals.team_id || "");

  if (!teamIdStr) {
    return res.render("my_team.html", {
      team_id: "",
      summary: null,
      analysis: null,
      squad_count: 0,
      chip_report: null,
      news_feed: getGlobalNewsFeed().slice(0, 8),
      overrides_count: getGlobalAvailabilityOverrides().size,
      error: null,
      error_category: null,
      request: buildRequestContext(req),
    });
  }

  const teamId = parseInt(teamIdStr, 10);
  if (isNaN(teamId) || teamId <= 0) {
    return res.render("my_team.html", {
      team_id: teamIdStr,
      summary: null,
      analysis: null,
      squad_count: 0,
      chip_report: null,
      news_feed: getGlobalNewsFeed().slice(0, 8),
      overrides_count: getGlobalAvailabilityOverrides().size,
      error: "Please enter a valid numeric FPL Team ID.",
      error_category: "invalid",
      request: buildRequestContext(req),
    });
  }

  try {
    const [bootstrap, fixtures] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
    ]);

    const teamData = await fetchTeamData(teamId, bootstrap.reference_gameweek);

    const playersWithFixtures = addFixtureData(
      bootstrap.players,
      fixtures,
      bootstrap.teams,
      bootstrap.gameweek_boundary
    );

    const ratedPlayers = addRatings(playersWithFixtures, {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: {
        ...(teamData.player_histories || {}),
        ...getSharedPlayerHistories(),
      },
    });

    const result = analyzeTeamSquad(
      ratedPlayers,
      teamData.picks,
      teamData.entry,
      teamData.gameweek,
      teamData.entry_history,
      {
        snapshot: bootstrap.snapshot,
        allFixtures: fixtures,
        allTeams: bootstrap.teams,
        playerHistories: {
          ...(teamData.player_histories || {}),
          ...getSharedPlayerHistories(),
        },
        featureModel: activeFeatureModel(),
        playerPriors: getSharedPlayerPriors(),
      }
    );

    const upcomingEvent = getNextEvent(bootstrap.events);
    const chipGameweek = upcomingEvent?.id || bootstrap.reference_gameweek;

    const chipReport = await buildChipReport(
      teamId,
      result.summary,
      result.analysis,
      chipGameweek
    ).catch(() => null);

    res.cookie(TEAM_COOKIE, String(teamId), {
      maxAge: TEAM_COOKIE_MAX_AGE_MS,
      sameSite: "lax",
      httpOnly: false,
    });

    res.render("my_team.html", {
      team_id: teamIdStr,
      summary: result.summary,
      analysis: result.analysis,
      squad_count: result.squad_count,
      chip_report: chipReport,
      news_feed: getGlobalNewsFeed().slice(0, 8),
      overrides_count: getGlobalAvailabilityOverrides().size,
      error: null,
      error_category: null,
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    const errorCategory = error instanceof FPLTeamError ? error.category : "unavailable";
    res.render("my_team.html", {
      team_id: teamIdStr,
      summary: null,
      analysis: null,
      squad_count: 0,
      chip_report: null,
      news_feed: getGlobalNewsFeed().slice(0, 8),
      overrides_count: getGlobalAvailabilityOverrides().size,
      error: error?.message || "FPL team data is temporarily unavailable.",
      error_category: errorCategory,
      request: buildRequestContext(req),
    });
  }
});

// JSON API: My Team
app.get("/api/my-team", async (req: Request, res: Response) => {
  const teamIdStr = typeof req.query.team_id === "string" ? req.query.team_id.trim() : "";
  const teamId = parseInt(teamIdStr, 10);

  if (isNaN(teamId) || teamId <= 0) {
    return res.status(400).json({ error: "Invalid team_id" });
  }

  try {
    const [bootstrap, fixtures] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
    ]);

    const teamData = await fetchTeamData(teamId, bootstrap.reference_gameweek);

    const playersWithFixtures = addFixtureData(
      bootstrap.players,
      fixtures,
      bootstrap.teams,
      bootstrap.gameweek_boundary
    );

    const ratedPlayers = addRatings(playersWithFixtures, {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: {
        ...(teamData.player_histories || {}),
        ...getSharedPlayerHistories(),
      },
    });

    const result = analyzeTeamSquad(
      ratedPlayers,
      teamData.picks,
      teamData.entry,
      teamData.gameweek,
      teamData.entry_history,
      {
        snapshot: bootstrap.snapshot,
        allFixtures: fixtures,
        allTeams: bootstrap.teams,
        playerHistories: {
          ...(teamData.player_histories || {}),
          ...getSharedPlayerHistories(),
        },
        featureModel: activeFeatureModel(),
        playerPriors: getSharedPlayerPriors(),
      }
    );

    res.json({
      ...result,
      snapshot: bootstrap.snapshot.toDict(),
      active_overrides_count: getGlobalAvailabilityOverrides().size,
      news_feed: getGlobalNewsFeed().slice(0, 10),
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to analyze team" });
  }
});

// Player detail page
app.get("/player/:player_id", async (req: Request, res: Response) => {
  const playerId = parseInt(req.params.player_id, 10);
  if (isNaN(playerId) || playerId <= 0) {
    return res.render("player_detail.html", {
      player: null,
      history: [],
      error: "Invalid player ID specified.",
      request: buildRequestContext(req),
    });
  }

  try {
    const [bootstrap, fixtures, summary] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
      fetchPlayerSummary(playerId),
    ]);

    const rawPlayer = bootstrap.players.find((p) => p.id === playerId);
    if (!rawPlayer) {
      return res.render("player_detail.html", {
        player: null,
        history: [],
        error: "Player was not found in the live FPL database.",
        request: buildRequestContext(req),
      });
    }

    const recentHistory = summary.history || [];

    const playersWithFixtures = addFixtureData(
      bootstrap.players,
      fixtures,
      bootstrap.teams,
      bootstrap.gameweek_boundary
    );

    // Shared scoring pipeline: unified ratedPlayers
    const ratedPlayers = addRatings(playersWithFixtures, {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: {
        ...getSharedPlayerHistories(),
        [playerId]: recentHistory,
      },
    });

    const ratedPlayer = ratedPlayers.find((p) => p.id === playerId) || rawPlayer;
    const enrichedHistory = addHistoryTeamNames(recentHistory, bootstrap.teams);

    res.render("player_detail.html", {
      player: ratedPlayer,
      history: enrichedHistory,
      error: null,
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    res.render("player_detail.html", {
      player: null,
      history: [],
      error: error?.message || "Failed to load player details.",
      request: buildRequestContext(req),
    });
  }
});

// JSON API: Player Detail
app.get("/api/player/:player_id", async (req: Request, res: Response) => {
  const playerId = parseInt(req.params.player_id, 10);
  if (isNaN(playerId) || playerId <= 0) {
    return res.status(400).json({ error: "Invalid player ID" });
  }

  try {
    const [bootstrap, fixtures, summary] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
      fetchPlayerSummary(playerId),
    ]);

    const rawPlayer = bootstrap.players.find((p) => p.id === playerId);
    if (!rawPlayer) {
      return res.status(404).json({ error: "Player not found" });
    }

    const recentHistory = summary.history || [];

    const playersWithFixtures = addFixtureData(
      bootstrap.players,
      fixtures,
      bootstrap.teams,
      bootstrap.gameweek_boundary
    );

    // Shared scoring pipeline: unified ratedPlayers
    const ratedPlayers = addRatings(playersWithFixtures, {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: {
        ...getSharedPlayerHistories(),
        [playerId]: recentHistory,
      },
    });

    const ratedPlayer = ratedPlayers.find((p) => p.id === playerId) || rawPlayer;
    const enrichedHistory = addHistoryTeamNames(recentHistory, bootstrap.teams);

    const predictionFeatures = buildPlayerPredictionFeatures({
      player: rawPlayer,
      snapshot: bootstrap.snapshot,
      history: recentHistory,
      allFixtures: fixtures,
      allTeams: bootstrap.teams,
    });

    const expectedMinutesResult = buildPlayerExpectedMinutes({
      player: ratedPlayer,
      features: predictionFeatures,
      snapshot: bootstrap.snapshot,
      history: recentHistory,
    });

    const multiGwResult = projectPlayerMultiGameweek({
      player: rawPlayer,
      snapshot: bootstrap.snapshot,
      allFixtures: fixtures,
      allTeams: bootstrap.teams,
      history: recentHistory,
      horizon: 5,
    });

    res.json({
      player: ratedPlayer,
      history: enrichedHistory,
      prediction_features: predictionFeatures,
      expected_minutes_model: expectedMinutesResult,
      multi_gw_projection: multiGwResult,
      snapshot: bootstrap.snapshot.toDict(),
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load player" });
  }
});

// JSON API: Multi-Gameweek Projections (Players or Squad)
app.get("/api/projections", async (req: Request, res: Response) => {
  try {
    const horizonParam = parseInt(String(req.query.horizon || "5"), 10);
    const horizon = isNaN(horizonParam) || horizonParam <= 0 ? 5 : Math.min(horizonParam, 10);

    const [bootstrap, fixtures] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
    ]);

    const playerHistories = getSharedPlayerHistories();

    // An empty bootstrap feed is an upstream failure, not "no players".
    if (!Array.isArray(bootstrap.players) || bootstrap.players.length === 0) {
      return res.status(503).json({
        error: "upstream_data_unavailable",
        detail: "The FPL feed returned no players, so no projections can be built. Retry shortly.",
      });
    }

    // Filters. `team_id` is a Premier League club id (1-20); an FPL entry id is
    // a different number and is read as an entry, not as a club.
    const filter = classifyProjectionFilter(req.query as Record<string, any>);
    if (filter.kind === "error") {
      return res.status(filter.status).json({ error: filter.error, detail: filter.detail });
    }
    let targetPlayers = bootstrap.players;
    const filterApplied = filter.kind;
    if (filter.kind === "entry_id") {
      const entryData = await fetchTeamData(filter.value, bootstrap.reference_gameweek);
      const squadIds = new Set((entryData.picks || []).map((pick: any) => Number(pick.element)));
      if (squadIds.size === 0) {
        return res.status(404).json({ error: "entry_not_found", detail: `FPL entry ${filter.value} returned no picks.` });
      }
      targetPlayers = filterProjectionPlayers(bootstrap.players, filter, squadIds);
    } else {
      targetPlayers = filterProjectionPlayers(bootstrap.players, filter);
    }

    const projections = projectSquadMultiGameweek({
      players: targetPlayers,
      snapshot: bootstrap.snapshot,
      allFixtures: fixtures,
      allTeams: bootstrap.teams,
      playerHistories,
      horizon,
    });

    res.json({
      version: MULTI_GW_PROJECTION_VERSION,
      horizon,
      start_gameweek: bootstrap.snapshot.boundary.prediction_gameweek ?? 1,
      cutoff_gameweek: bootstrap.snapshot.boundary.historical_cutoff_gameweek,
      filter_applied: filterApplied,
      count: projections.length,
      projections,
      snapshot: bootstrap.snapshot.toDict(),
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to generate multi-gw projections" });
  }
});

// JSON API: Transfer Decision Engine v1
/**
 * The live transfer engine, built from the same FPL data every caller needs.
 * /api/transfers and /api/gameweek-plan both call this, so the plan can never
 * be computed by a second, differently-fed copy of the engine.
 */
async function buildLiveTransferResult(
  teamId: number,
  horizon: number,
  discountFactor: number,
  maxTransfers: number
): Promise<Record<string, any>> {
  const [bootstrap, fixtures] = await Promise.all([
    fetchBootstrapData(),
    fetchFixtures(),
  ]);

  const teamData = await fetchTeamData(teamId, bootstrap.reference_gameweek);
  const playerHistories = teamData.player_histories || getSharedPlayerHistories();

  // Map owned players with exact financial values
  const ownedPlayers = teamData.picks.map((pick: any) => {
    const p = bootstrap.players.find((pl: any) => pl.id === pick.element);
    const nowCost = p?.now_cost ?? 50;
    return {
      id: pick.element,
      web_name: p?.web_name || `Player ${pick.element}`,
      element_type: p?.element_type || pick.element_type || 1,
      team: p?.team || 1,
      now_cost: nowCost,
      selling_price: typeof pick.selling_price === "number" ? pick.selling_price : nowCost,
      purchase_price: typeof pick.purchase_price === "number" ? pick.purchase_price : nowCost,
      status: p?.status,
      news: p?.news,
      chance_of_playing_next_round: p?.chance_of_playing_next_round,
    };
  });

  const bank = typeof teamData.entry_history?.bank === "number" ? teamData.entry_history.bank : 0;
  
  // Available FTs: calculate from event_transfers or default to 1
  const eventTransfers = typeof teamData.entry_history?.event_transfers === "number" ? teamData.entry_history.event_transfers : 1;
  const availableFt = eventTransfers > 0 ? 1 : Math.min(5, 2);

  const liveSnapshot = createCurrentLiveTransferSnapshot(bootstrap.events);

  const financialState: TeamFinancialState = {
    team_id: teamId,
    snapshot_id: liveSnapshot.snapshot_id,
    bank,
    available_free_transfers: availableFt,
    owned_players: ownedPlayers,
    as_of_gameweek: bootstrap.reference_gameweek,
    is_historical: false,
  };

  const transferResult = runTransferEngine({
    financialState,
    snapshot: liveSnapshot,
    allPlayers: bootstrap.players,
    allFixtures: fixtures,
    allTeams: bootstrap.teams,
    playerHistories,
    horizon,
    discountFactor,
    maxTransfers,
  });

  return transferResult;
}

app.get("/api/transfers", async (req: Request, res: Response) => {
  try {
    const teamIdRaw = String(req.query.team_id || readTeamCookie(req.headers.cookie) || "");
    const teamIdParam = parseInt(teamIdRaw, 10);
    if (isNaN(teamIdParam) || teamIdParam <= 0) {
      return res.status(400).json({
        error: "Provide a valid team_id (FPL Team ID) or open My Team once to save it.",
      });
    }
    const teamId = teamIdParam;

    const horizonParam = parseInt(String(req.query.horizon || "5"), 10);
    const horizon = isNaN(horizonParam) || horizonParam <= 0 ? 5 : Math.min(horizonParam, 10);

    const discountParam = parseFloat(String(req.query.discount || "0.95"));
    const discountFactor = isNaN(discountParam) || discountParam <= 0 || discountParam > 1 ? 0.95 : discountParam;

    const maxTransfersParam = parseInt(String(req.query.max_transfers || "2"), 10);
    const maxTransfers = isNaN(maxTransfersParam) || maxTransfersParam < 1 ? 2 : Math.min(maxTransfersParam, 3);

    const transferResult = await buildLiveTransferResult(teamId, horizon, discountFactor, maxTransfers);

    res.json(transferResult);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to run transfer engine" });
  }
});

// JSON API: Sequential Transfer Trajectory Optimizer (Phase 6D)
app.get("/api/transfers/sequential", async (req: Request, res: Response) => {
  try {
    const teamIdRaw = String(req.query.team_id || readTeamCookie(req.headers.cookie) || "");
    const teamIdParam = parseInt(teamIdRaw, 10);
    if (isNaN(teamIdParam) || teamIdParam <= 0) {
      return res.status(400).json({
        error: "Provide a valid team_id (FPL Team ID) or open My Team once to save it.",
      });
    }
    const teamId = teamIdParam;

    const horizonParam = parseInt(String(req.query.horizon || "5"), 10);
    const horizon = isNaN(horizonParam) ? 5 : Math.max(1, Math.min(8, horizonParam));

    const discountParam = parseFloat(String(req.query.discount || "0.95"));
    const discountFactor =
      isNaN(discountParam) || discountParam <= 0 || discountParam > 1
        ? 0.95
        : Math.max(0.5, Math.min(1.0, discountParam));

    const beamWidthParam = parseInt(String(req.query.beam_width || "25"), 10);
    const beamWidth = isNaN(beamWidthParam) ? 25 : Math.max(1, Math.min(50, beamWidthParam));

    const [bootstrap, fixtures] = await Promise.all([
      fetchBootstrapData(),
      fetchFixtures(),
    ]);

    const teamData = await fetchTeamData(teamId, bootstrap.reference_gameweek);
    const playerHistories = teamData.player_histories || getSharedPlayerHistories();

    // Map owned players with exact financial values
    const ownedPlayers = teamData.picks.map((pick: any) => {
      const p = bootstrap.players.find((pl: any) => pl.id === pick.element);
      const nowCost = p?.now_cost ?? 50;
      return {
        id: pick.element,
        web_name: p?.web_name || `Player ${pick.element}`,
        element_type: p?.element_type || pick.element_type || 1,
        team: p?.team || 1,
        now_cost: nowCost,
        selling_price: typeof pick.selling_price === "number" ? pick.selling_price : nowCost,
        purchase_price: typeof pick.purchase_price === "number" ? pick.purchase_price : nowCost,
        status: p?.status,
        news: p?.news,
        chance_of_playing_next_round: p?.chance_of_playing_next_round,
      };
    });

    const bank = typeof teamData.entry_history?.bank === "number" ? teamData.entry_history.bank : 0;
    const eventTransfers =
      typeof teamData.entry_history?.event_transfers === "number"
        ? teamData.entry_history.event_transfers
        : 1;
    const availableFt = eventTransfers > 0 ? 1 : Math.min(5, 2);

    const liveSnapshot = createCurrentLiveTransferSnapshot(bootstrap.events);

    const isHistorical = req.query.is_historical === "true";
    const isHistoricalVerified = req.query.is_historical_verified === "true";

    const financialState: TeamFinancialState = {
      team_id: teamId,
      snapshot_id: liveSnapshot.snapshot_id,
      bank,
      available_free_transfers: availableFt,
      owned_players: ownedPlayers,
      as_of_gameweek: bootstrap.reference_gameweek,
      is_historical: isHistorical,
      is_historical_verified: isHistoricalVerified,
    };

    // Precompute projections for owned and candidates
    const precomputedProjections = new Map<number, any>();
    for (const owned of financialState.owned_players) {
      const raw = bootstrap.players.find((p: any) => p.id === owned.id);
      const proj = projectPlayerMultiGameweek({
        player: raw,
        snapshot: liveSnapshot,
        allFixtures: fixtures,
        allTeams: bootstrap.teams,
        history: playerHistories[owned.id] || [],
        horizon: Math.max(horizon, 5),
      });
      precomputedProjections.set(owned.id, proj);
    }

    const ownedSet = new Set(financialState.owned_players.map((p) => p.id));
    const nonOwnedCandidates = bootstrap.players.filter((p: any) => {
      if (ownedSet.has(p.id)) return false;
      if (!p.element_type || p.element_type < 1 || p.element_type > 4) return false;
      const status = String(p.status || "").toLowerCase();
      if (status === "u") return false;
      return true;
    });

    const candProjs = projectSquadMultiGameweek({
      players: nonOwnedCandidates,
      snapshot: liveSnapshot,
      allFixtures: fixtures,
      allTeams: bootstrap.teams,
      playerHistories,
      horizon: Math.max(horizon, 5),
    });
    for (const proj of candProjs) {
      precomputedProjections.set(proj.player_id, proj);
    }

    // 1. Baseline HOLD Plan
    const baselineHoldPlan = optimizeSequentialTransfers({
      financialState,
      snapshot: liveSnapshot,
      allPlayers: bootstrap.players,
      allFixtures: fixtures,
      allTeams: bootstrap.teams,
      playerHistories,
      horizon,
      discountFactor,
      maxTransfersPerGw: 0,
      precomputedProjections,
    });

    // 2. Sequential Trajectory Plan
    const sequentialPlan = optimizeSequentialTransfers({
      financialState,
      snapshot: liveSnapshot,
      allPlayers: bootstrap.players,
      allFixtures: fixtures,
      allTeams: bootstrap.teams,
      playerHistories,
      horizon,
      discountFactor,
      beamWidth,
      candidateLimitPerPosition: 10,
      maxTransfersPerGw: 2,
      precomputedProjections,
    });

    const baselineHoldScore = baselineHoldPlan.total_discounted_points;
    const trajectoryScore = sequentialPlan.total_discounted_points;
    const netStrategicAdvantage = roundTo(trajectoryScore - baselineHoldScore, 2);

    res.json({
      engine_version: SEQUENTIAL_ENGINE_VERSION,
      search_scope: SEQUENTIAL_SEARCH_SCOPE,
      global_optimality: "NOT_PROVEN",
      price_model: SEQUENTIAL_PRICE_MODEL,
      team_id: teamId,
      horizon,
      discount_factor: discountFactor,
      beam_width: beamWidth,
      financial_state_validity: sequentialPlan.financial_state_validity || "VALID",
      validation_message: sequentialPlan.validation_message,
      baseline_hold_score: baselineHoldScore,
      trajectory_score: trajectoryScore,
      net_strategic_advantage: netStrategicAdvantage,
      total_hit_cost: sequentialPlan.total_hit_cost,
      total_transfers: sequentialPlan.total_transfers,
      action_plan: sequentialPlan.trajectory_steps,
      gameweek_breakdowns: sequentialPlan.gw_breakdown,
      final_state: sequentialPlan.final_state,
      plan_id: sequentialPlan.plan_id,
      urgency_assessment: sequentialPlan.urgency_assessment,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to run sequential transfer engine" });
  }
});

/**
 * GET /api/prices/movers
 *
 * Phase 7 — Price Change Predictor & Market Momentum Engine
 * Returns market movers partitioned into likely risers/fallers and at-risk players.
 */
app.get("/api/prices/movers", async (req: Request, res: Response) => {
  try {
    const bootstrap = await fetchBootstrapData();
    const rawPlayers = (bootstrap.players && bootstrap.players.length > 0)
      ? bootstrap.players
      : ((bootstrap as any).elements || []);

    const predictions = predictSquadPriceChanges(rawPlayers);
    const movers = filterMarketMovers(predictions);

    // Sort movers by momentum priority
    movers.likely_risers.sort((a, b) => b.price_target_percentage - a.price_target_percentage);
    movers.risers_at_risk.sort((a, b) => b.price_target_percentage - a.price_target_percentage);
    movers.likely_fallers.sort((a, b) => a.price_target_percentage - b.price_target_percentage);
    movers.fallers_at_risk.sort((a, b) => a.price_target_percentage - b.price_target_percentage);

    const limitParam = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
    const limit = limitParam && !isNaN(limitParam) && limitParam > 0 ? limitParam : undefined;

    res.json({
      version: PRICE_PREDICTOR_VERSION,
      timestamp: new Date().toISOString(),
      likely_risers: limit ? movers.likely_risers.slice(0, limit) : movers.likely_risers,
      risers_at_risk: limit ? movers.risers_at_risk.slice(0, limit) : movers.risers_at_risk,
      likely_fallers: limit ? movers.likely_fallers.slice(0, limit) : movers.likely_fallers,
      fallers_at_risk: limit ? movers.fallers_at_risk.slice(0, limit) : movers.fallers_at_risk,
      total_tracked_players: predictions.length,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to predict price market movers" });
  }
});

// ============================================================================
// PHASE 8 — PRESS CONFERENCE & LIVE AVAILABILITY INTELLIGENCE ENDPOINTS
// ============================================================================

/**
 * POST /api/intel/press-conference
 *
 * Ingests coach press conference notes or quotes, extracts injury/availability signals,
 * updates in-memory availability overrides, and pushes breaking news items to the feed.
 */
app.post("/api/intel/press-conference", async (req: Request, res: Response) => {
  try {
    const {
      notesText,
      statements,
      coach_name,
      team_id,
      raw_quote,
      useMockFallback,
      geminiApiKey,
    } = req.body;

    const bootstrap = await fetchBootstrapData();
    const rawPlayers = (bootstrap.players && bootstrap.players.length > 0)
      ? bootstrap.players
      : ((bootstrap as any).elements || []);

    const activeSquadPlayers = rawPlayers.map((p: any) => ({
      id: p.id,
      web_name: p.web_name,
      team: p.team,
    }));

    let extractedSignals: ExtractedInjurySignal[] = [];

    if (Array.isArray(statements) && statements.length > 0) {
      extractedSignals = extractSignalsFromCoachStatements(statements, activeSquadPlayers);
    } else if (typeof notesText === "string" && notesText.trim()) {
      extractedSignals = await parsePressConferenceNotes(notesText, activeSquadPlayers, {
        geminiApiKey,
        useMockFallback,
        coachName: coach_name,
        teamId: team_id,
      });
    } else if (typeof raw_quote === "string" && raw_quote.trim()) {
      const stmt: CoachStatement = {
        coach_name: coach_name || "Manager",
        team_id: Number(team_id) || 1,
        raw_quote: raw_quote.trim(),
        source: "Press Conference",
        timestamp: new Date().toISOString(),
      };
      extractedSignals = extractSignalsFromCoachStatements([stmt], activeSquadPlayers);
    } else {
      return res.status(400).json({
        error: "Missing press conference input. Provide 'notesText', 'statements', or 'raw_quote'.",
      });
    }

    // Register signals into global overrides ledger and news feed
    const newsItems = registerAvailabilitySignals(
      extractedSignals,
      coach_name,
      team_id ? Number(team_id) : undefined
    );

    const activeOverrides = getGlobalAvailabilityOverrides();

    res.json({
      version: AVAILABILITY_INTEL_VERSION,
      status: "ok",
      signals_extracted_count: extractedSignals.length,
      signals: extractedSignals,
      headlines: extractedSignals.map((s) => s.catchy_headline),
      registered_news_items: newsItems,
      active_overrides_count: activeOverrides.size,
    });
  } catch (error: any) {
    console.error("[AvailabilityIntel] Error ingesting press conference:", error);
    res.status(500).json({ error: error?.message || "Failed to process press conference intel" });
  }
});

/**
 * GET /api/intel/news-feed
 *
 * Public live breaking news feed with optional filters:
 * - sentiment: "BREAKING_BAD" | "UNCERTAINTY" | "POSITIVE_BOOST"
 * - team: team ID number
 * - player_id: player ID number
 * - limit: max number of news items to return
 */
app.get("/api/intel/news-feed", (req: Request, res: Response) => {
  try {
    let items = getGlobalNewsFeed();

    const sentiment = typeof req.query.sentiment === "string" ? req.query.sentiment.toUpperCase() : undefined;
    if (sentiment) {
      items = items.filter((item) => item.sentiment_tag === sentiment);
    }

    const teamParam = req.query.team ? parseInt(req.query.team as string, 10) : undefined;
    if (teamParam && !isNaN(teamParam)) {
      items = items.filter((item) => item.team_id === teamParam);
    }

    const playerParam = req.query.player_id ? parseInt(req.query.player_id as string, 10) : undefined;
    if (playerParam && !isNaN(playerParam)) {
      items = items.filter((item) => item.player_id === playerParam);
    }

    const limitParam = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
    const limit = limitParam && !isNaN(limitParam) && limitParam > 0 ? limitParam : 50;

    res.json({
      version: AVAILABILITY_INTEL_VERSION,
      timestamp: new Date().toISOString(),
      total_count: items.length,
      items: items.slice(0, limit),
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to retrieve news feed" });
  }
});

/**
 * GET /api/intel/overrides
 *
 * Returns list of all active player availability overrides.
 */
app.get("/api/intel/overrides", (_req: Request, res: Response) => {
  try {
    const overridesMap = getGlobalAvailabilityOverrides();
    const overridesList: Array<any> = [];
    for (const [playerId, override] of overridesMap.entries()) {
      overridesList.push({
        player_id: playerId,
        ...override,
      });
    }

    res.json({
      version: AVAILABILITY_INTEL_VERSION,
      timestamp: new Date().toISOString(),
      count: overridesList.length,
      overrides: overridesList,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to retrieve active overrides" });
  }
});

/**
 * DELETE /api/intel/overrides
 *
 * Clears all active player availability overrides (e.g. for testing or GW reset).
 */
app.delete("/api/intel/overrides", (_req: Request, res: Response) => {
  try {
    const overridesMap = getGlobalAvailabilityOverrides();
    const clearedCount = overridesMap.size;
    clearGlobalAvailabilityOverrides();

    res.json({
      version: AVAILABILITY_INTEL_VERSION,
      status: "cleared",
      message: "All active availability overrides and news items have been reset",
      cleared_count: clearedCount,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to clear availability overrides" });
  }
});

/**
 * DELETE /api/intel/overrides/:playerId
 *
 * Clears active availability override for a specific player.
 */
app.delete("/api/intel/overrides/:playerId", (req: Request, res: Response) => {
  try {
    const playerId = parseInt(req.params.playerId, 10);
    if (isNaN(playerId)) {
      return res.status(400).json({ error: "Invalid player ID" });
    }

    const existed = clearGlobalAvailabilityOverrideForPlayer(playerId);
    const overridesMap = getGlobalAvailabilityOverrides();

    res.json({
      version: AVAILABILITY_INTEL_VERSION,
      status: existed ? "cleared" : "not_found",
      player_id: playerId,
      active_overrides_remaining: overridesMap.size,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to clear player availability override" });
  }
});

/**
 * GET /press-room
 *
 * User-facing Live Press Room & Breaking News Feed hub.
 */
app.get("/press-room", async (req: Request, res: Response) => {
  try {
    const bootstrap = await fetchBootstrapData();
    const newsFeed = getGlobalNewsFeed();
    const overridesMap = getGlobalAvailabilityOverrides();

    const overridesList: Array<any> = [];
    for (const [playerId, override] of overridesMap.entries()) {
      const playerMatch = bootstrap.players.find((p) => p.id === playerId);
      overridesList.push({
        player_id: playerId,
        player_name: playerMatch?.web_name || `Player ${playerId}`,
        team_name: playerMatch?.team_short_name || "",
        ...override,
      });
    }

    res.render("press_room.html", {
      news_feed: newsFeed,
      overrides: overridesList,
      teams: bootstrap.teams,
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    res.render("press_room.html", {
      news_feed: [],
      overrides: [],
      teams: [],
      error: error?.message || "Failed to load press room",
      request: buildRequestContext(req),
    });
  }
});

/**
 * GET /api/expert/recommendations
 *
 * Contract Version: expert-advisor.v1
 * Returns curated Top Targets, Differentials, Value Picks, and Captaincy Matrix.
 * Supports filtering by position (element_type / position) and maximum budget (max_cost / budget).
 */
app.get("/api/expert/recommendations", async (req: Request, res: Response) => {
  try {
    const horizonParam = parseInt(String(req.query.horizon || "5"), 10);
    const horizon = isNaN(horizonParam) || horizonParam <= 0 ? 5 : Math.min(horizonParam, 10);

    let elementType: number | null = null;
    if (req.query.element_type) {
      const parsed = parseInt(String(req.query.element_type), 10);
      if (!isNaN(parsed) && parsed >= 1 && parsed <= 4) {
        elementType = parsed;
      }
    } else if (req.query.position) {
      const pos = String(req.query.position).toUpperCase();
      if (pos === "GKP" || pos === "GK") elementType = 1;
      else if (pos === "DEF") elementType = 2;
      else if (pos === "MID") elementType = 3;
      else if (pos === "FWD") elementType = 4;
    }

    let maxCost: number | null = null;
    if (req.query.max_cost) {
      const parsed = parseFloat(String(req.query.max_cost));
      if (!isNaN(parsed) && parsed > 0) maxCost = parsed;
    } else if (req.query.budget) {
      const parsed = parseFloat(String(req.query.budget));
      if (!isNaN(parsed) && parsed > 0) maxCost = parsed;
    }

    const recommendations = await getExpertRecommendations({
      elementType,
      maxCost,
      horizon,
      playerHistories: getSharedPlayerHistories(),
    });

    res.json(recommendations);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to generate expert recommendations" });
  }
});

/**
 * GET /expert-hub
 *
 * User-facing Expert Advisory & Differential Radar dashboard.
 */
app.get("/expert-hub", async (req: Request, res: Response) => {
  try {
    let elementType: number | null = null;
    if (req.query.element_type) {
      const parsed = parseInt(String(req.query.element_type), 10);
      if (!isNaN(parsed) && parsed >= 1 && parsed <= 4) {
        elementType = parsed;
      }
    }

    let maxCost: number | null = null;
    if (req.query.max_cost) {
      const parsed = parseFloat(String(req.query.max_cost));
      if (!isNaN(parsed) && parsed > 0) maxCost = parsed;
    }

    const recommendations = await getExpertRecommendations({
      elementType,
      maxCost,
      horizon: 5,
      playerHistories: getSharedPlayerHistories(),
    });

    res.render("expert_hub.html", {
      recommendations,
      filters: {
        element_type: elementType,
        max_cost: maxCost,
      },
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    res.status(500).render("press_room.html", {
      news_feed: [],
      overrides: [],
      teams: [],
      error: error?.message || "Failed to load Expert Hub",
      request: buildRequestContext(req),
    });
  }
});

// JSON API: next deadline
app.get("/api/deadline", async (_req: Request, res: Response) => {
  try {
    const bootstrap = await fetchBootstrapData();
    const nextEvent = getNextEvent(bootstrap.events);
    if (!nextEvent) {
      return res.json({ next_event: null, deadline_label: "", reference_gameweek: bootstrap.reference_gameweek });
    }
    res.json({
      next_event: nextEvent,
      deadline_label: formatDeadlineCountdown(nextEvent.ms_until_deadline),
      reference_gameweek: bootstrap.reference_gameweek,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load the next deadline" });
  }
});

// JSON API: chip recommendations for one squad
app.get("/api/chips", async (req: Request, res: Response) => {
  const teamId =
    parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  if (!teamId) {
    return res.status(400).json({ error: "Provide a valid team_id (FPL Team ID)." });
  }

  try {
    const [bootstrap, fixtures] = await Promise.all([fetchBootstrapData(), fetchFixtures()]);
    const teamData = await fetchTeamData(teamId, bootstrap.reference_gameweek);
    const ratedPlayers = addRatings(
      addFixtureData(bootstrap.players, fixtures, bootstrap.teams, bootstrap.gameweek_boundary),
      {
        referenceGameweek: bootstrap.reference_gameweek,
        boundary: bootstrap.gameweek_boundary,
        snapshot: bootstrap.snapshot,
        recentHistoryByPlayer: {
          ...(teamData.player_histories || {}),
          ...getSharedPlayerHistories(),
        },
      }
    );

    const result = analyzeTeamSquad(
      ratedPlayers,
      teamData.picks,
      teamData.entry,
      teamData.gameweek,
      teamData.entry_history,
      {
        snapshot: bootstrap.snapshot,
        allFixtures: fixtures,
        allTeams: bootstrap.teams,
        playerHistories: {
          ...(teamData.player_histories || {}),
          ...getSharedPlayerHistories(),
        },
        featureModel: activeFeatureModel(),
        playerPriors: getSharedPlayerPriors(),
      }
    );

    const upcomingEvent = getNextEvent(bootstrap.events);
    const chipReport = await buildChipReport(
      teamId,
      result.summary,
      result.analysis,
      upcomingEvent?.id || bootstrap.reference_gameweek
    );

    if (!chipReport) {
      return res.status(409).json({
        error: "Chip recommendations need a complete 15-player squad with projections.",
      });
    }

    res.json(chipReport);
  } catch (error: any) {
    const status = error instanceof FPLTeamError ? 404 : 500;
    res.status(status).json({ error: error?.message || "Failed to build chip recommendations" });
  }
});

// Mini-league comparison
async function buildLeagueComparisons(teamId: number): Promise<LeagueComparison[]> {
  const leagues = await fetchEntryLeagues(teamId);
  const classic = Array.isArray(leagues.classic) ? leagues.classic : [];
  const mine = classic.filter((league: any) => isMiniLeague(league));

  const comparisons: LeagueComparison[] = [];
  for (const league of mine) {
    // Paged: a big league (150+ members) puts the manager's row on page 2 or 3.
    const rows = await fetchClassicLeagueStandings(Number(league.id), {
      entryId: teamId,
      entryRank: league.entry_rank ?? null,
    });
    if (rows.length === 0) continue;
    comparisons.push(buildLeagueComparison(league, rows, teamId));
  }
  return sortLeaguesForDisplay(comparisons);
}

app.get("/leagues", async (req: Request, res: Response) => {
  const teamIdStr =
    typeof req.query.team_id === "string" && req.query.team_id.trim()
      ? req.query.team_id.trim()
      : String(res.locals.team_id || "");

  if (!teamIdStr) {
    return res.render("leagues.html", {
      team_id: "",
      leagues: [],
      error: null,
      request: buildRequestContext(req),
    });
  }

  try {
    const teamId = parseInt(teamIdStr, 10);
    const leagues = await buildLeagueComparisons(teamId);
    res.cookie(TEAM_COOKIE, String(teamId), {
      maxAge: TEAM_COOKIE_MAX_AGE_MS,
      sameSite: "lax",
      httpOnly: false,
    });
    res.render("leagues.html", {
      team_id: teamIdStr,
      leagues,
      error: null,
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    res.render("leagues.html", {
      team_id: teamIdStr,
      leagues: [],
      error: error?.message || "Could not load your leagues right now.",
      request: buildRequestContext(req),
    });
  }
});

app.get("/api/leagues", async (req: Request, res: Response) => {
  const teamId =
    parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  if (!teamId) {
    return res.status(400).json({ error: "Provide a valid team_id (FPL Team ID)." });
  }
  try {
    const leagues = await buildLeagueComparisons(teamId);
    res.json({ version: LEAGUE_SERVICE_VERSION, team_id: teamId, leagues });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Could not load leagues" });
  }
});

// ============================================================================
// RIVALS - scouting the teams around you (public data, no login)
// ============================================================================

const POSITION_BY_ELEMENT_TYPE: Record<number, string> = { 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" };

function buildPlayerLookup(bootstrap: Record<string, any>): PlayerLookup {
  const teamNames = new Map<number, string>();
  for (const team of (bootstrap as any).teams || []) {
    teamNames.set(Number(team.id), String(team.short_name || team.name || ""));
  }
  const lookup: PlayerLookup = {};
  for (const player of (bootstrap as any).players || []) {
    lookup[Number(player.id)] = {
      name: String(player.web_name || `Player ${player.id}`),
      position: POSITION_BY_ELEMENT_TYPE[Number(player.element_type)] || "?",
      team: teamNames.get(Number(player.team)) || "",
      points: Number(player.total_points) || 0,
      cost: (Number(player.now_cost) || 0) / 10,
    };
  }
  return lookup;
}

/**
 * Picks for the newest gameweek the API will serve. The bootstrap's reference
 * gameweek is the last *confirmed* one, which can be a week behind a gameweek
 * whose matches are already played, so try the next one first and fall back.
 */
async function latestPicks(
  teamId: number,
  referenceGameweek: number
): Promise<{ picks: Array<Record<string, any>>; gameweek: number }> {
  for (const gameweek of [referenceGameweek + 1, referenceGameweek]) {
    try {
      const payload = await fetchTeamPicks(teamId, gameweek);
      const picks = Array.isArray(payload?.picks) ? payload.picks : [];
      if (picks.length > 0) return { picks, gameweek };
    } catch {
      // No squad published for that gameweek yet, try the previous one.
    }
  }
  return { picks: [], gameweek: referenceGameweek };
}

async function buildRivalView(teamId: number | null, rivalId: number) {
  const bootstrap = await fetchBootstrapData();
  const referenceGameweek = bootstrap.reference_gameweek;
  const lookup = buildPlayerLookup(bootstrap);

  const [rivalEntry, rivalPicksResult, rivalHistory, rivalTransfers] = await Promise.all([
    fetchTeamEntry(rivalId),
    latestPicks(rivalId, referenceGameweek),
    fetchTeamHistory(rivalId),
    fetchEntryTransfers(rivalId),
  ]);

  let myPicks: Array<Record<string, any>> | null = null;
  let myTotal: number | null = null;
  if (teamId) {
    try {
      const [picksResult, entry] = await Promise.all([
        latestPicks(teamId, referenceGameweek),
        fetchTeamEntry(teamId),
      ]);
      myPicks = picksResult.picks.length > 0 ? picksResult.picks : null;
      const total = Number(entry?.summary_overall_points);
      myTotal = Number.isFinite(total) ? total : null;
    } catch {
      myPicks = null;
    }
  }

  return buildRivalComparison({
    rival: rivalEntry,
    rivalPicks: rivalPicksResult.picks,
    rivalEntryHistory: rivalHistory,
    rivalTransfers,
    myPicks,
    myTotalPoints: myTotal,
    lookup,
    gameweek: rivalPicksResult.gameweek,
  });
}

app.get("/rival/:entry_id", async (req: Request, res: Response) => {
  const rivalId = parseInt(String(req.params.entry_id || ""), 10);
  const teamIdStr =
    typeof req.query.team_id === "string" && req.query.team_id.trim()
      ? req.query.team_id.trim()
      : String(res.locals.team_id || "");
  const teamId = parseTeamId(teamIdStr);

  if (!Number.isFinite(rivalId) || rivalId <= 0) {
    return res.status(400).render("rival.html", {
      team_id: teamIdStr,
      comparison: null,
      error: "That team link is not valid.",
      request: buildRequestContext(req),
    });
  }

  try {
    const comparison = await buildRivalView(teamId || null, rivalId);
    res.render("rival.html", {
      team_id: teamIdStr,
      comparison,
      error: null,
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    res.render("rival.html", {
      team_id: teamIdStr,
      comparison: null,
      error: error?.message || "Could not load that team right now.",
      request: buildRequestContext(req),
    });
  }
});

app.get("/api/rival/:entry_id", async (req: Request, res: Response) => {
  const rivalId = parseInt(String(req.params.entry_id || ""), 10);
  const teamId =
    parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  if (!Number.isFinite(rivalId) || rivalId <= 0) {
    return res.status(400).json({ error: "Provide a valid rival team id." });
  }
  try {
    const comparison = await buildRivalView(teamId || null, rivalId);
    res.json({ version: RIVAL_SERVICE_VERSION, comparison });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Could not load that team" });
  }
});

// ============================================================================
// LIVE GAMEWEEK - points as they happen (public data, no login)
// ============================================================================

/** The gameweek being played, or the last one played when nothing is live. */
function liveGameweek(events: Array<Record<string, any>>): number {
  const current = (events || [])
    .filter((event) => event?.is_current === true && event?.finished !== true)
    .map((event) => Number(event.id))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (current.length > 0) return Math.min(...current);

  const finished = (events || [])
    .filter((event) => event?.finished === true)
    .map((event) => Number(event.id))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (finished.length > 0) return Math.max(...finished);

  return 1;
}

function buildLiveLookup(bootstrap: Record<string, any>): LiveLookup {
  const teamNames = new Map<number, string>();
  for (const team of (bootstrap as any).teams || []) {
    teamNames.set(Number(team.id), String(team.short_name || team.name || ""));
  }
  const lookup: LiveLookup = {};
  for (const player of (bootstrap as any).players || []) {
    lookup[Number(player.id)] = {
      name: String(player.web_name || `Player ${player.id}`),
      position: POSITION_BY_ELEMENT_TYPE[Number(player.element_type)] || "?",
      team: teamNames.get(Number(player.team)) || "",
      averagePoints: Number(player.points_per_game) || 0,
    };
  }
  return lookup;
}

async function picksForGameweek(
  teamId: number,
  gameweek: number
): Promise<Array<Record<string, any>>> {
  try {
    const payload = await fetchTeamPicks(teamId, gameweek);
    return Array.isArray(payload?.picks) ? payload.picks : [];
  } catch {
    return [];
  }
}

async function buildLiveView(teamId: number | null, requestedLeagueId: number | null) {
  const [bootstrap, fixtures] = await Promise.all([fetchBootstrapData(), fetchFixtures()]);
  const gameweek = liveGameweek(bootstrap.events);
  const stats = await fetchEventLive(gameweek);
  const lookup = buildLiveLookup(bootstrap);
  const toPlay = elementsStillToPlay(bootstrap.players, teamsStillToPlay(fixtures, gameweek));

  const myEntry = teamId ? await fetchTeamEntry(teamId).catch(() => null) : null;
  const myPicks = teamId ? await picksForGameweek(teamId, gameweek) : [];
  const me = myPicks.length
    ? scoreLiveSquad({
        entryId: teamId || 0,
        teamName: myEntry?.name || "Your team",
        managerName: [myEntry?.player_first_name, myEntry?.player_last_name]
          .filter((part: any) => typeof part === "string" && part.trim())
          .join(" "),
        picks: myPicks,
        stats,
        lookup,
        toPlay,
      })
    : null;

  let leagueName = "";
  let leagueId: number | null = requestedLeagueId;
  let table: ReturnType<typeof scoreLiveSquad>[] = [];

  if (teamId) {
    try {
      const leagues = await fetchEntryLeagues(teamId);
      const classic = (Array.isArray(leagues.classic) ? leagues.classic : []).filter((league: any) =>
        isMiniLeague(league)
      );
      const chosen =
        classic.find((league: any) => Number(league.id) === Number(leagueId)) || classic[0] || null;
      if (chosen) {
        leagueId = Number(chosen.id);
        leagueName = String(chosen.name || "");
        const rows = await fetchClassicLeagueStandings(leagueId, {
          entryId: teamId,
          entryRank: chosen.entry_rank ?? null,
        });
        const myIndex = rows.findIndex((row) => Number(row.entry) === teamId);
        const window =
          myIndex >= 0
            ? rows.slice(Math.max(0, myIndex - 2), myIndex + 3)
            : rows.slice(0, 5);
        const scored = await Promise.all(
          window.map(async (row) => {
            const entryId = Number(row.entry);
            if (entryId === teamId && me) return me;
            const picks = await picksForGameweek(entryId, gameweek);
            if (picks.length === 0) return null;
            return scoreLiveSquad({
              entryId,
              teamName: String(row.entry_name || `Team ${entryId}`),
              managerName: String(row.player_name || ""),
              picks,
              stats,
              lookup,
              toPlay,
            });
          })
        );
        table = sortLiveTable(scored.filter(Boolean) as ReturnType<typeof scoreLiveSquad>[]);
      }
    } catch {
      table = me ? [me] : [];
    }
  }

  return {
    gameweek,
    is_live: (bootstrap.events || []).some(
      (event: any) => Number(event.id) === gameweek && event.is_current === true && event.finished !== true
    ),
    league_id: leagueId,
    league_name: leagueName,
    me,
    table,
  };
}

app.get("/live", async (req: Request, res: Response) => {
  const teamIdStr =
    typeof req.query.team_id === "string" && req.query.team_id.trim()
      ? req.query.team_id.trim()
      : String(res.locals.team_id || "");
  const teamId = parseTeamId(teamIdStr);
  const leagueId = req.query.league_id ? parseInt(String(req.query.league_id), 10) : null;

  try {
    const view = await buildLiveView(teamId || null, Number.isFinite(leagueId as number) ? leagueId : null);
    res.render("live.html", {
      team_id: teamIdStr,
      error: null,
      ...view,
      request: buildRequestContext(req),
    });
  } catch (error: any) {
    res.render("live.html", {
      team_id: teamIdStr,
      error: error?.message || "Could not load live scores right now.",
      gameweek: null,
      is_live: false,
      league_id: null,
      league_name: "",
      me: null,
      table: [],
      request: buildRequestContext(req),
    });
  }
});

app.get("/api/live", async (req: Request, res: Response) => {
  const teamId =
    parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  const leagueId = req.query.league_id ? parseInt(String(req.query.league_id), 10) : null;
  try {
    const view = await buildLiveView(teamId || null, Number.isFinite(leagueId as number) ? leagueId : null);
    res.json({ version: LIVE_SERVICE_VERSION, ...view });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Could not load live scores" });
  }
});

// ============================================================================
// CATCH-UP PLANNER - how to close the gap on the leader (public data)
// ============================================================================

function nextUnfinishedGameweek(events: Array<Record<string, any>>): number {
  const unfinished = (events || [])
    .filter((event) => event?.finished !== true)
    .map((event) => Number(event.id))
    .filter((id) => Number.isFinite(id) && id > 0);
  return unfinished.length > 0 ? Math.min(...unfinished) : liveGameweek(events) + 1;
}

function formPlayersFromBootstrap(bootstrap: Record<string, any>): FormPlayer[] {
  const teamNames = new Map<number, string>();
  for (const team of (bootstrap as any).teams || []) {
    teamNames.set(Number(team.id), String(team.short_name || team.name || ""));
  }
  const positionNames: Record<number, string> = { 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" };
  const teamGames = new Map<number, number>();
  for (const team of (bootstrap as any).teams || []) {
    teamGames.set(Number(team.id), Number(team.played) || 0);
  }
  return ((bootstrap as any).players || []).map((player: any) => ({
    element: Number(player.id),
    name: String(player.web_name || `Player ${player.id}`),
    position: positionNames[Number(player.element_type)] || "?",
    team: Number(player.team),
    owned: Number(player.selected_by_percent) || 0,
    pointsPerGame: Number(player.points_per_game) || 0,
    form: Number(player.form) || 0,
    status: String(player.status || "a"),
    chanceOfPlaying:
      player.chance_of_playing_next_round === null || player.chance_of_playing_next_round === undefined
        ? null
        : Number(player.chance_of_playing_next_round),
    minutes: Number(player.minutes) || 0,
    minutesShare:
      (teamGames.get(Number(player.team)) || 0) > 0
        ? Math.min(1, (Number(player.minutes) || 0) / ((teamGames.get(Number(player.team)) || 1) * 90))
        : 1,
  }));
}

/**
 * Blend the per-90 expectation with the engine projection for a shortlist.
 * The engine projects one gameweek, so it is scaled by the horizon the
 * shortlist is planned over.
 */
async function blendedShortlistProjections(
  shortlist: Array<{ element: number; position: string; team: number; expectedPoints: number }>,
  bootstrap: Record<string, any>,
  fixtures: Array<Record<string, any>>,
  gameweek: number,
  horizon: number,
  market: Map<string, { home: number; away: number }> | null
): Promise<Map<number, number>> {
  if (shortlist.length === 0) return new Map();
  const elements = new Map<number, any>();
  for (const player of (bootstrap.players || (bootstrap as any).elements || [])) {
    elements.set(Number(player.id), player);
  }
  const ids = shortlist.map((player) => Number(player.element));
  let histories: Record<number, Array<Record<string, any>>> = {};
  try {
    histories = await fetchPlayerHistories(ids);
  } catch {
    histories = {};
  }
  const engine = buildEngineProjections({
    players: shortlist
      .filter((player) => elements.has(Number(player.element)))
      .map((player) => {
        const element = elements.get(Number(player.element));
        return {
          id: Number(player.element),
          position: Number(element.element_type) || 3,
          team: Number(element.team) || Number(player.team) || 0,
          price: Number(element.now_cost) || 45,
        };
      }),
    fixtures: fixtures.map((fixture) => ({
      event: fixture.event === undefined ? null : Number(fixture.event),
      team_h: Number(fixture.team_h),
      team_a: Number(fixture.team_a),
      team_h_score: fixture.team_h_score === undefined ? null : Number(fixture.team_h_score),
      team_a_score: fixture.team_a_score === undefined ? null : Number(fixture.team_a_score),
      finished: Boolean(fixture.finished),
    })),
    histories,
    gameweek,
    market,
  });
  if (engine.size === 0) return new Map();
  const scaled = new Map<number, number>();
  for (const [id, points] of engine) scaled.set(id, points * Math.max(1, horizon));
  const per90 = new Map<number, number>();
  for (const player of shortlist) per90.set(Number(player.element), Number(player.expectedPoints) || 0);
  return blendIntoProjections(per90, scaled);
}

async function buildCatchUpView(teamId: number) {
  const [bootstrap, fixtures] = await Promise.all([fetchBootstrapData(), fetchFixtures()]);
  const startGameweek = nextUnfinishedGameweek(bootstrap.events);
  const gameweeksRemaining = (bootstrap.events || []).filter((event: any) => Number(event.id) >= startGameweek)
    .length;
  const loads = remainingFixturesByTeam(fixtures, startGameweek);
  const players = formPlayersFromBootstrap(bootstrap);
  // Bookmaker prices for the upcoming Premier League fixtures: free, no key.
  // An empty result simply means the engine falls back to its own ratings.
  const marketCsv = await fetchMarketOddsCsv();
  const market = marketCsv
    ? premierLeagueMarketLambdas(marketCsv, (bootstrap as any).teams || [])
    : null;
  const teamNames = new Map<number, string>();
  for (const team of (bootstrap as any).teams || []) {
    teamNames.set(Number(team.id), String(team.short_name || team.name || ""));
  }

  const leagues = await fetchEntryLeagues(teamId);
  const classic = (Array.isArray(leagues.classic) ? leagues.classic : []).filter((league: any) =>
    isMiniLeague(league)
  );

  const plans: Array<Record<string, any>> = [];
  for (const league of classic.slice(0, 4)) {
    const leagueId = Number(league.id);
    const rows = await fetchClassicLeagueStandings(leagueId, {
      entryId: teamId,
      entryRank: league.entry_rank ?? null,
    });
    const myIndex = rows.findIndex((row) => Number(row.entry) === teamId);
    if (myIndex < 0) continue;

    const me = rows[myIndex];
    const leader = rows[0];
    const gap = Number(leader?.total || 0) - Number(me?.total || 0);
    const plan = catchUpPlan(gap, gameweeksRemaining);

    const rivalsToCheck = rows.slice(0, Math.min(3, rows.length));
    const owned = new Set<number>();
    for (const rival of rivalsToCheck) {
      const picks = await picksForGameweek(Number(rival.entry), startGameweek - 1);
      for (const pick of picks) owned.add(Number(pick.element));
    }

    // Rank wide, blend the engine projection in, then keep the best eight.
    const shortlist = rankDifferentials(players, loads, gameweeksRemaining, {
      limit: 24,
      exclude: owned,
    });
    const blended = await blendedShortlistProjections(
      shortlist,
      bootstrap as unknown as Record<string, any>,
      fixtures,
      startGameweek,
      gameweeksRemaining,
      market
    );
    const differentials = applyProjectionBlend(shortlist, blended, 8).map((player) => ({
      ...player,
      team_name: teamNames.get(player.team) || "",
    }));

    plans.push({
      league_id: leagueId,
      name: String(league.name || ""),
      rank: Number(me.rank) || null,
      rank_count: Number(league.rank_count) || rows.length,
      my_total: Number(me.total) || 0,
      leader_name: String(leader?.entry_name || ""),
      leader_total: Number(leader?.total) || 0,
      gap,
      plan,
      differentials,
    });
  }

  return {
    start_gameweek: startGameweek,
    gameweeks_remaining: gameweeksRemaining,
    plans: plans.sort((a, b) => a.gap - b.gap),
  };
}

app.get("/catchup", async (req: Request, res: Response) => {
  const teamIdStr =
    typeof req.query.team_id === "string" && req.query.team_id.trim()
      ? req.query.team_id.trim()
      : String(res.locals.team_id || "");
  const teamId = parseTeamId(teamIdStr);

  if (!teamId) {
    return res.render("catchup.html", {
      team_id: teamIdStr,
      error: null,
      start_gameweek: null,
      gameweeks_remaining: 0,
      plans: [],
      request: buildRequestContext(req),
    });
  }

  try {
    const view = await buildCatchUpView(teamId);
    res.render("catchup.html", { team_id: teamIdStr, error: null, ...view, request: buildRequestContext(req) });
  } catch (error: any) {
    res.render("catchup.html", {
      team_id: teamIdStr,
      error: error?.message || "Could not build a catch-up plan right now.",
      start_gameweek: null,
      gameweeks_remaining: 0,
      plans: [],
      request: buildRequestContext(req),
    });
  }
});

app.get("/api/catchup", async (req: Request, res: Response) => {
  const teamId = parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  if (!teamId) return res.status(400).json({ error: "Provide a valid team_id (FPL Team ID)." });
  try {
    const view = await buildCatchUpView(teamId);
    res.json({ version: CATCHUP_SERVICE_VERSION, ...view });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Could not build a catch-up plan" });
  }
});

// ============================================================================
// INSIGHTS - fixture ticker, price watchlist, chip timeline
// ============================================================================

async function buildInsightsView(teamId: number | null) {
  const [bootstrap, fixtures] = await Promise.all([fetchBootstrapData(), fetchFixtures()]);
  const startGameweek = nextUnfinishedGameweek(bootstrap.events);

  const ticker = buildTicker(fixtures, (bootstrap as any).teams || [], startGameweek, 6).slice(0, 20);

  const rawPlayers = (bootstrap.players && bootstrap.players.length > 0)
    ? bootstrap.players
    : ((bootstrap as any).elements || []);
  const predictions = predictSquadPriceChanges(rawPlayers);
  const movers = filterMarketMovers(predictions);
  const priceName = new Map<number, string>();
  for (const player of rawPlayers) priceName.set(Number(player.id), String(player.web_name || ""));
  const name = (row: any) => priceName.get(Number(row.player_id)) || row.web_name || `Player ${row.player_id}`;
  const prices = {
    risers: movers.likely_risers
      .sort((a, b) => b.price_target_percentage - a.price_target_percentage)
      .slice(0, 6)
      .map((row) => ({ name: name(row), cost: row.now_cost / 10, target: Math.round(row.price_target_percentage) })),
    fallers: movers.likely_fallers
      .sort((a, b) => a.price_target_percentage - b.price_target_percentage)
      .slice(0, 6)
      .map((row) => ({ name: name(row), cost: row.now_cost / 10, target: Math.round(row.price_target_percentage) })),
  };

  let chips: Array<Record<string, any>> = [];
  if (teamId) {
    const history = await fetchTeamHistory(teamId);
    const currentGameweek = liveGameweek(bootstrap.events);
    chips = deriveChipAvailability(history, currentGameweek).map((chip) => ({
      ...chip,
      gameweeks_left_in_half: chip.chip === "WILDCARD" || chip.chip === "FREE_HIT" ? null : null,
    }));
  }

  const gameweeksRemaining = (bootstrap.events || []).filter(
    (event: any) => Number(event.id) >= startGameweek
  ).length;

  return { start_gameweek: startGameweek, gameweeks_remaining: gameweeksRemaining, ticker, prices, chips };
}

app.get("/insights", async (req: Request, res: Response) => {
  const teamIdStr =
    typeof req.query.team_id === "string" && req.query.team_id.trim()
      ? req.query.team_id.trim()
      : String(res.locals.team_id || "");
  const teamId = parseTeamId(teamIdStr);
  try {
    const view = await buildInsightsView(teamId || null);
    res.render("insights.html", { team_id: teamIdStr, error: null, ...view, request: buildRequestContext(req) });
  } catch (error: any) {
    res.render("insights.html", {
      team_id: teamIdStr,
      error: error?.message || "Could not load the insights right now.",
      start_gameweek: null,
      gameweeks_remaining: 0,
      ticker: [],
      prices: { risers: [], fallers: [] },
      chips: [],
      request: buildRequestContext(req),
    });
  }
});

app.get("/api/insights", async (req: Request, res: Response) => {
  const teamId = parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  try {
    const view = await buildInsightsView(teamId || null);
    res.json({ version: FIXTURE_TICKER_VERSION, ...view });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Could not load the insights" });
  }
});

app.get("/model-performance", (req: Request, res: Response) => {
  // The measurement file is written by scripts/inseason_backtest.ts. The page
  // shows whatever is on disk, including nothing, rather than inventing numbers.
  const reportPath = path.join(process.cwd(), "docs", "model-performance.json");
  let report: any = null;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch {
    report = null;
  }

  const labelFor: Record<string, string> = {
    prior_season_ridge: "Prior-season ridge",
    in_season_shrinkage: "In-season blend",
    baseline_previous_gw: "Baseline: previous GW",
    baseline_season_average: "Baseline: season average",
    baseline_last3: "Baseline: last 3",
    baseline_last5: "Baseline: last 5",
    baseline_xgi_only: "Baseline: xGI only",
  };

  const overallRows = report
    ? Object.entries(report.overall).map(([key, metrics]: [string, any]) => ({
        label: labelFor[key] || key,
        mae: metrics.mae,
        rmse: metrics.rmse,
        bias: metrics.bias,
        rankCorrelation: metrics.rankCorrelation,
        topFifteenMean: report.top_and_captain?.[key]?.topFifteenMean ?? "—",
        captainMean: report.top_and_captain?.[key]?.captainMean ?? "—",
      }))
    : [];

  const breakdown = (title: string, eyebrow: string, keyLabel: string, group: any) =>
    report && group
      ? {
          title,
          eyebrow,
          key_label: keyLabel,
          rows: Object.entries(group).map(([label, metrics]: [string, any]) => ({
            label,
            ridgeMae: metrics.prior_season_ridge?.mae ?? "—",
            blendMae: metrics.in_season_shrinkage?.mae ?? "—",
            ridgeCorr: metrics.prior_season_ridge?.rankCorrelation ?? "—",
            blendCorr: metrics.in_season_shrinkage?.rankCorrelation ?? "—",
          })),
        }
      : null;

  const breakdowns = [
    breakdown("By position", "POSITION", "Position", report?.by_position),
    breakdown("By price bracket", "PRICE", "Price", report?.by_price),
    breakdown("By minutes reliability", "RELIABILITY", "Class", report?.by_reliability),
  ].filter(Boolean);

  let overUnder: any = null;
  try {
    overUnder = JSON.parse(fs.readFileSync(path.join(process.cwd(), "docs", "over-under.json"), "utf8"));
  } catch {
    overUnder = null;
  }

  res.render("model_performance.html", {
    team_id: String(res.locals.team_id || ""),
    report,
    overall_rows: overallRows,
    breakdowns,
    over_under: overUnder,
    request: buildRequestContext(req),
  });
});

app.get("/api/over-under", (_req: Request, res: Response) => {
  try {
    res.json(JSON.parse(fs.readFileSync(path.join(process.cwd(), "docs", "over-under.json"), "utf8")));
  } catch {
    res.status(404).json({ error: "No over/under study yet" });
  }
});

app.get("/api/model-performance", (_req: Request, res: Response) => {
  const reportPath = path.join(process.cwd(), "docs", "model-performance.json");
  try {
    res.json(JSON.parse(fs.readFileSync(reportPath, "utf8")));
  } catch (error: any) {
    res.status(404).json({ error: "No measurement file yet" });
  }
});

app.get("/rankings", (req: Request, res: Response) => {
  const snapshotPath = path.join(process.cwd(), "docs", "rankings.json");
  let data: any = null;
  try {
    data = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  } catch {
    data = null;
  }
  const tables = data
    ? [
        {
          eyebrow: "VALUE",
          title: "Points per million",
          note: "Projected points divided by price. Cheap starters who actually play come top.",
          rows: data.value,
        },
        {
          eyebrow: "DIFFERENTIALS",
          title: "Low-owned players with a real projection",
          note: "Owned by under 10% of managers and projected 4 points or more.",
          rows: data.differentials,
        },
        {
          eyebrow: "PROJECTED",
          title: "Highest projections this gameweek",
          note: "The plain model output, before any squad rules.",
          rows: data.projected,
        },
      ]
    : [];
  res.render("rankings.html", {
    team_id: String(res.locals.team_id || ""),
    data,
    tables,
    request: buildRequestContext(req),
  });
});

app.get("/api/rankings", (_req: Request, res: Response) => {
  try {
    res.json(JSON.parse(fs.readFileSync(path.join(process.cwd(), "docs", "rankings.json"), "utf8")));
  } catch {
    res.status(404).json({ error: "No snapshot yet" });
  }
});

// Catch-all route to home
// ---------------------------------------------------------------------------
// Phase 1: the authoritative Gameweek Plan
//
// One plan, built by the app's own engine, read by the website and by the
// Instinct message. There is no second decision path: this composes the same
// analysis, transfer engine and chip engine the pages already use.
// ---------------------------------------------------------------------------

/**
 * Guard for the internal write routes.
 *
 * Order matters: rate limit first (a stranger must not get to hammer the key
 * check), then the shared secret. Fails closed when no secret is configured.
 */
function guardInternal(req: Request, res: Response, route: string): boolean {
  const limit = limiterFor(route);
  const key = `${route}:${req.ip || req.socket.remoteAddress || "unknown"}`;
  const decision = limit(key);
  if (!decision.allowed) {
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    res.status(429).json({ error: "rate_limited", retry_after_seconds: decision.retryAfterSeconds });
    return false;
  }

  const secret = internalSecret();
  if (!secret) {
    // Never fall back to "open": an unconfigured deployment refuses writes.
    return (res.status(503).json({ error: "internal_api_not_configured" }), false);
  }
  if (!verifyInternalKey(req.header(INTERNAL_KEY_HEADER), secret)) {
    return (res.status(401).json({ error: "unauthorized" }), false);
  }
  return true;
}

/** Store failures are logged with detail server-side and answered generically. */
function storeUnavailable(res: Response, route: string, error: any, code = "store_unavailable"): void {
  const detail = redactErrorDetail(String(error?.message || error || "unknown error"));
  console.error(`[${route}] store error: ${detail}`);
  res.status(503).json({ error: code });
}

async function buildLiveGameweekPlan(teamId: number): Promise<{ plan: GameweekPlan; bootstrap: Record<string, any> }> {
  const [bootstrap, fixtures] = await Promise.all([fetchBootstrapData(), fetchFixtures()]);
  const teamData = await fetchTeamData(teamId, bootstrap.reference_gameweek);

  const ratedPlayers = addRatings(
    addFixtureData(bootstrap.players, fixtures, bootstrap.teams, bootstrap.gameweek_boundary),
    {
      referenceGameweek: bootstrap.reference_gameweek,
      boundary: bootstrap.gameweek_boundary,
      snapshot: bootstrap.snapshot,
      recentHistoryByPlayer: {
        ...(teamData.player_histories || {}),
        ...getSharedPlayerHistories(),
      },
    }
  );

  const analysis = analyzeTeamSquad(
    ratedPlayers,
    teamData.picks,
    teamData.entry,
    teamData.gameweek,
    teamData.entry_history,
    {
      snapshot: bootstrap.snapshot,
      allFixtures: fixtures,
      allTeams: bootstrap.teams,
      playerHistories: {
        ...(teamData.player_histories || {}),
        ...getSharedPlayerHistories(),
      },
      featureModel: activeFeatureModel(),
      playerPriors: getSharedPlayerPriors(),
    }
  );

  const upcoming = getNextEvent(bootstrap.events);
  const gameweek = upcoming?.id || bootstrap.reference_gameweek;

  const [transferResult, chipReport] = await Promise.all([
    buildLiveTransferResult(teamId, 5, 0.95, 1).catch(() => null),
    buildChipReport(teamId, analysis.summary, analysis.analysis, gameweek).catch(() => null),
  ]);

  const plan = buildGameweekPlan({
    team_id: teamId,
    gameweek,
    deadline: (upcoming as any)?.deadline_time || null,
    generated_at: new Date().toISOString(),
    snapshot: bootstrap.snapshot.toDict(),
    fetched_at: (bootstrap.snapshot as any).snapshot_created_at || null,
    analysis: analysis.analysis,
    transfer_result: transferResult,
    chip_report: chipReport,
    engine_version: TRANSFER_ENGINE_VERSION,
    model_version: String(bootstrap.snapshot.snapshot_id || "unknown"),
  });

  return { plan, bootstrap };
}

app.get("/api/gameweek-plan", async (req: Request, res: Response) => {
  const teamId = parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  if (!teamId) {
    return res.status(400).json({ error: "Provide a valid team_id (FPL Team ID) or open My Team once to save it." });
  }

  const store = getHistoryStore();
  const wantText = String(req.query.format || "json").toLowerCase() === "text";
  const send = (plan: GameweekPlan, meta: Record<string, any>) => {
    if (wantText) return res.type("text/plain; charset=utf-8").send(renderPlanText(plan));
    return res.json({ ...plan, ...meta });
  };

  try {
    const { plan, bootstrap } = await buildLiveGameweekPlan(teamId);
    const problems = validateGameweekPlan(plan);
    if (problems.length) {
      return res.status(500).json({ error: "invalid_plan", problems });
    }

    // Reading is a read: no snapshot is written and no data-source row is
    // recorded here. Persisting the plan is POST /api/gameweek-plan/snapshot.
    const hash = planHash(planIdentity(plan));
    return send(plan, {
      plan_version: GAMEWEEK_PLAN_VERSION,
      plan_hash: hash,
      persisted: false,
      persist_with: "POST /api/gameweek-plan/snapshot",
      saved_before_deadline: plan.deadline ? Date.now() < Date.parse(plan.deadline) : null,
      store: store.kind,
      upstream_snapshot: bootstrap?.snapshot?.snapshot_id || null,
    });
  } catch (error: any) {
    const fallback = await store.latestPlan(teamId).catch(() => null);
    if (fallback) {
      const stalePlan = {
        ...(fallback.plan as unknown as GameweekPlan),
        source: "last_known_good" as const,
        disclosure: `The live plan could not be built (${error?.message || "unknown error"}). This is the plan saved at ${fallback.generated_at}; the data behind it may be stale.`,
      };
      return send(stalePlan, {
        plan_hash: fallback.plan_hash,
        saved_at: fallback.generated_at,
        store: store.kind,
        fallback: true,
      });
    }
    return res.status(503).json({
      error: "plan_unavailable",
      detail: error?.message || "Failed to build the gameweek plan",
      fallback: "none",
    });
  }
});

/**
 * Store the authoritative plan (internal only).
 *
 * This is the only route that writes a snapshot, so a page refresh or a second
 * reader cannot create one. The sender calls it before the deadline, then sends
 * the message; the plan it sends is identified by the returned plan_hash.
 */
app.post("/api/gameweek-plan/snapshot", async (req: Request, res: Response) => {
  if (!guardInternal(req, res, "snapshot")) return;

  const body = (req.body || {}) as Record<string, any>;
  const teamId = parseTeamId(body.team_id) || parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  if (!teamId) return res.status(400).json({ error: "team_id is required." });

  try {
    const { plan } = await buildLiveGameweekPlan(teamId);
    const problems = validateGameweekPlan(plan);
    if (problems.length) return res.status(500).json({ error: "invalid_plan", problems });

    const hash = planHash(planIdentity(plan));
    const store = getHistoryStore();
    const saved = await store.savePlan({
      team_id: teamId,
      gameweek: plan.gameweek,
      deadline: plan.deadline,
      generated_at: plan.generated_at,
      engine_version: plan.engine.version,
      model_version: plan.engine.model_version,
      plan_hash: hash,
      plan,
    });

    await store
      .recordDataSource({
        source: "fpl_bootstrap",
        fetched_at: plan.data_freshness.fetched_at || plan.generated_at,
        gameweek: plan.gameweek,
        payload_hash: hash,
        status: "ok",
      })
      .catch((error: any) => {
        // The snapshot is already stored; a missing timestamp row must not
        // turn a successful save into a failure.
        console.error(`[snapshot] data source log failed: ${redactErrorDetail(String(error?.message || error))}`);
      });

    return res.json({
      plan_hash: hash,
      snapshot_id: saved.id,
      inserted: saved.inserted,
      gameweek: plan.gameweek,
      deadline: plan.deadline,
      generated_at: plan.generated_at,
      model_version: plan.engine.model_version,
      store: store.kind,
      saved_before_deadline: plan.deadline ? Date.now() < Date.parse(plan.deadline) : null,
    });
  } catch (error: any) {
    return storeUnavailable(res, "snapshot", error, "snapshot_unavailable");
  }
});

/**
 * Verification endpoint: the old message logic as an independent check.
 * Post the picks and numbers a message carried; get back every disagreement
 * with the mechanism that explains it. It never changes the authoritative plan.
 */
app.post("/api/gameweek-plan/verify", async (req: Request, res: Response) => {
  if (!guardInternal(req, res, "verify")) return;
  const body = (req.body || {}) as Record<string, any>;
  const teamId = parseTeamId(body.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  if (!teamId) return res.status(400).json({ error: "Provide a valid team_id." });
  const messagePlan = (body.message_plan || body) as MessagePlan;

  try {
    let plan: GameweekPlan | null = null;
    const saved = await getHistoryStore().latestPlan(teamId).catch(() => null);
    if (body.use_saved !== false && saved) {
      plan = saved.plan as unknown as GameweekPlan;
    } else {
      plan = (await buildLiveGameweekPlan(teamId)).plan;
    }
    const comparison = comparePlans(messagePlan, plan);
    return res.json({ ...comparison, plan_source: saved && body.use_saved !== false ? "saved" : "live" });
  } catch (error: any) {
    return storeUnavailable(res, "verify", error, "verification_unavailable");
  }
});

/**
 * Delivery claim (internal only).
 *
 * The sender claims a delivery BEFORE it sends anything. Only one claim is
 * active per key; a second sender is told who owns it or to wait. A claim
 * carries a lease, so a sender that dies mid-send does not block the gameweek
 * for ever: the claim expires and the next attempt can take it.
 */
app.post("/api/gameweek-plan/delivery/claim", async (req: Request, res: Response) => {
  if (!guardInternal(req, res, "delivery-claim")) return;

  const body = (req.body || {}) as Record<string, any>;
  const teamId = parseTeamId(body.team_id) || parseTeamId(req.query.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  const gameweek = parseInt(String(body.gameweek || ""), 10);
  const channel = String(body.channel || "app_chat");
  if (!teamId || !Number.isFinite(gameweek)) {
    return res.status(400).json({ error: "team_id and gameweek are required." });
  }

  const store = getHistoryStore();
  const saved = await store.latestPlan(teamId, gameweek).catch((error: any) => {
    console.error(`[delivery-claim] latest plan lookup failed: ${redactErrorDetail(String(error?.message || error))}`);
    return null;
  });
  const key = String(body.idempotency_key || `${teamId}:GW${gameweek}:${saved?.plan_hash || "no-plan"}:${channel}`);
  const leaseSeconds = body.lease_seconds ? Number(body.lease_seconds) : deliveryLeaseSeconds();

  try {
    const result = await store.claimDelivery({
      idempotency_key: key,
      team_id: teamId,
      gameweek,
      channel,
      plan_id: saved?.id || null,
      lease_seconds: leaseSeconds,
    });

    const status = result.claimed ? 200 : result.state === "sent" ? 409 : 423;
    return res.status(status).json({
      idempotency_key: key,
      claimed: result.claimed,
      state: result.state,
      claim_token: result.claim_token,
      retry_after_seconds: result.retry_after_seconds,
      plan_hash: saved?.plan_hash || null,
      lease_seconds: leaseSeconds,
    });
  } catch (error: any) {
    return storeUnavailable(res, "delivery-claim", error, "delivery_claim_unavailable");
  }
});

/** Record the outcome of a claim. Only the claim's owner can complete it. */
app.post("/api/gameweek-plan/delivery/complete", async (req: Request, res: Response) => {
  if (!guardInternal(req, res, "delivery-complete")) return;

  const body = (req.body || {}) as Record<string, any>;
  const key = String(body.idempotency_key || "");
  const state = String(body.state || body.status || "");
  if (!key || (state !== "sent" && state !== "failed")) {
    return res.status(400).json({ error: "idempotency_key and state ('sent' or 'failed') are required." });
  }

  try {
    const result = await getHistoryStore().completeDelivery({
      idempotency_key: key,
      claim_token: body.claim_token ? String(body.claim_token) : null,
      state,
      detail: body.detail ? String(body.detail) : null,
    });
    return res.json({ idempotency_key: key, updated: result.updated, state: result.state });
  } catch (error: any) {
    return storeUnavailable(res, "delivery-complete", error, "delivery_complete_unavailable");
  }
});

/**
 * Duplicate message guard. The message workflow asks here before it sends; the
 * same plan, gameweek and channel can only be recorded once.
 */
app.post("/api/gameweek-plan/message-log", async (req: Request, res: Response) => {
  if (!guardInternal(req, res, "message-log")) return;
  const body = (req.body || {}) as Record<string, any>;
  const teamId = parseTeamId(body.team_id) || parseTeamId(readTeamCookie(req.headers.cookie));
  const gameweek = parseInt(String(body.gameweek || ""), 10);
  const channel = String(body.channel || "app_chat");
  if (!teamId || !Number.isFinite(gameweek)) {
    return res.status(400).json({ error: "team_id and gameweek are required." });
  }

  const store = getHistoryStore();
  const saved = await store.latestPlan(teamId, gameweek).catch((error: any) => {
    console.error(`[message-log] latest plan lookup failed: ${redactErrorDetail(String(error?.message || error))}`);
    return null;
  });
  const key = String(body.idempotency_key || `${teamId}:GW${gameweek}:${saved?.plan_hash || "no-plan"}:${channel}`);
  try {
    const result = await store.recordMessage({
      idempotency_key: key,
      team_id: teamId,
      gameweek,
      channel,
      plan_id: saved?.id || null,
      status: body.status ? String(body.status) : "sent",
      detail: body.detail ? String(body.detail) : null,
    });
    return res.json({ idempotency_key: key, duplicate: result.duplicate, plan_hash: saved?.plan_hash || null });
  } catch (error: any) {
    return storeUnavailable(res, "message-log", error, "message_log_unavailable");
  }
});

app.get("*", (_req: Request, res: Response) => {
  res.redirect("/");
});

if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`FPL Expert server running on http://0.0.0.0:${PORT}`);
  });
}

export { app };
