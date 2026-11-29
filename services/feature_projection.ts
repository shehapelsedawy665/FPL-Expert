/**
 * Feature projection: the fitted points model, shared by the study script and
 * the live app.
 *
 * One implementation only. The study script (scripts/feature_study.ts) imports
 * these functions, so the numbers the study reports and the numbers the app
 * shows come from the same code and cannot drift apart.
 *
 * Everything is point in time. Every feature is built from rows whose round is
 * strictly before the gameweek being predicted; the target gameweek contributes
 * only its fixtures, which are known at the deadline. The weights in
 * models/feature_model.json were fitted on 2022-23 and 2023-24 and are scored on
 * 2024-25 elsewhere; nothing here looks at the future.
 */

export const FEATURE_PROJECTION_VERSION = "feature-projection.v1";

export const FEATURE_NAMES = [
  "minutes5",
  "startShare5",
  "pointsPerGame5",
  "pointsPer90_5",
  "xgi90_5",
  "xg90_5",
  "xa90_5",
  "bonus90_5",
  "saves90_5",
  "cleanSheets90_5",
  "teamGoalsFor90",
  "teamGoalsAgainst90",
  "fixtureDifficulty",
  "home",
  "price",
  "priceChange3",
  "ownership",
  "ownershipChange3",
  "priorXg90",
  "priorStartShare",
  "fplExpectedPoints5",
  "ict90_5",
  "threat90_5",
  "creativity90_5",
  "influence90_5",
  "bps90_5",
  "expectedConceded90_5",
  "netTransfers3",
  // Availability, measured the only way the public history allows: what actually
  // happened in his most recent match. A player who did not get on the pitch last
  // gameweek is a different bet from one who played ninety, and without this the
  // projection keeps trusting a man who has stopped being picked.
  "minutesLast",
  "blankLast",
  // Structural defending. The fitted history carries clean sheets as a rate, but
  // nothing in it says who the opponent is next. These four read the opponent's
  // own scoring rate and the venue, turn that into goals conceded, and pay the
  // clean sheet the way the scoring rules do.
  "expectedConcededStructural",
  "cleanSheetProbability",
  "cleanSheetPoints",
  "savePointsExpected",
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];

export type FeatureVector = Record<FeatureName, number>;

export interface ProjectionPlayer {
  name: string;
  position: number;
  team: number;
  price: number;
}

export interface PriorRates {
  xg90?: number;
  startShare?: number;
}

export interface FixtureSlot {
  opponent: number;
  is_home: boolean;
  difficulty: number;
}

export interface FeatureInputs {
  /** Per-fixture rows for this player this season, each with a `round`. */
  history: Array<Record<string, any>>;
  player: ProjectionPlayer;
  gw: number;
  /** Key is `${team}-${gameweek}`. */
  fixturesByTeamGw: Map<string, FixtureSlot[]>;
  /** Per-team goals for and against, from finished fixtures only. */
  teamForm: Map<string, { gf: number; ga: number }>;
  prior?: PriorRates | null;
}

export interface Model {
  weights: number[];
  mean: number[];
  sd: number[];
  intercept: number;
  /**
   * Per-position level correction, fitted on the training seasons. The model is
   * built to rank players, not to state a level, and it under-predicts keepers
   * and defenders by about a quarter of a point a game, which quietly pushes a
   * squad towards midfielders. Absent means 1.
   */
  calibration?: number;
}

export interface FeatureModelFile {
  models: Record<string, Model>;
  trainSeasons?: string[];
  testSeason?: string | null;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function numberOf(row: Record<string, any>, key: string): number {
  const value = Number(row[key]);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The feature vector for one player before gameweek `gw`, or null when he has
 * too little history to describe (the opening gameweeks, or a player with no
 * minutes). A null means "not modelled", never "expected to score nothing": the
 * caller falls back to its other projection.
 */
export function computeFeatureVector(inputs: FeatureInputs): FeatureVector | null {
  const { player, gw, fixturesByTeamGw, teamForm } = inputs;
  const rows = (inputs.history || []).slice().sort((a, b) => numberOf(a, "round") - numberOf(b, "round"));
  const before = rows.filter((row) => numberOf(row, "round") < gw);
  const last5 = before.slice(-5);
  const last3 = before.slice(-3);
  if (last5.length < 3) return null;
  const minutes5 = mean(last5.map((row) => numberOf(row, "minutes")));
  if (minutes5 < 45) return null;
  const nineties5 = Math.max(1, last5.reduce((sum, row) => sum + numberOf(row, "minutes"), 0) / 90);

  let goalsFor = 0;
  let goalsAgainst = 0;
  let teamGames = 0;
  for (let previous = 1; previous < gw; previous += 1) {
    const entry = teamForm.get(`${player.team}-${previous}`);
    if (!entry) continue;
    goalsFor += entry.gf;
    goalsAgainst += entry.ga;
    teamGames += 1;
  }
  const fixtures = fixturesByTeamGw.get(`${player.team}-${gw}`) || [];
  const fixtureDifficulty = fixtures.length === 0 ? 3 : mean(fixtures.map((fixture) => fixture.difficulty));
  const home = fixtures.length === 0 ? 0 : fixtures[0].is_home ? 1 : 0;
  const priceChange3 =
    last3.length >= 2 ? numberOf(last3[last3.length - 1], "value") - numberOf(last3[0], "value") : 0;
  const ownershipChange3 =
    last3.length >= 2 ? numberOf(last3[last3.length - 1], "selected") - numberOf(last3[0], "selected") : 0;
  const prior = inputs.prior || null;

  // What the opponent scores, from their own games before this one.
  const opponent = fixtures.length > 0 ? fixtures[0].opponent : null;
  let opponentGoalsFor = 0;
  let opponentGames = 0;
  if (opponent !== null) {
    for (let previous = 1; previous < gw; previous += 1) {
      const entry = teamForm.get(`${opponent}-${previous}`);
      if (!entry) continue;
      opponentGoalsFor += entry.gf;
      opponentGames += 1;
    }
  }
  const opponentAttack = opponentGames === 0 ? 1.4 : opponentGoalsFor / opponentGames;
  const ownDefence = teamGames === 0 ? 1.4 : goalsAgainst / teamGames;
  const venueFactor = home === 1 ? 0.85 : home === 0 && fixtures.length > 0 ? 1.15 : 1;
  const expectedConcededStructural = Math.max(0.2, ((ownDefence + opponentAttack) / 2) * venueFactor);
  const cleanSheetProbability = Math.exp(-expectedConcededStructural);
  const cleanSheetValue = player.position === 1 || player.position === 2 ? 4 : player.position === 3 ? 1 : 0;
  const savePointsExpected = player.position === 1 ? last5.reduce((sum, row) => sum + numberOf(row, "saves"), 0) / nineties5 / 3 : 0;

  const lastMatch = before.length > 0 ? before[before.length - 1] : null;
  const minutesLast = lastMatch ? numberOf(lastMatch, "minutes") : 0;

  return {
    minutes5,
    startShare5: mean(last5.map((row) => (numberOf(row, "minutes") >= 60 ? 1 : 0))),
    pointsPerGame5: mean(last5.map((row) => numberOf(row, "total_points"))),
    pointsPer90_5: last5.reduce((sum, row) => sum + numberOf(row, "total_points"), 0) / nineties5,
    xgi90_5:
      last5.reduce((sum, row) => sum + numberOf(row, "expected_goals") + numberOf(row, "expected_assists"), 0) /
      nineties5,
    xg90_5: last5.reduce((sum, row) => sum + numberOf(row, "expected_goals"), 0) / nineties5,
    xa90_5: last5.reduce((sum, row) => sum + numberOf(row, "expected_assists"), 0) / nineties5,
    bonus90_5: last5.reduce((sum, row) => sum + numberOf(row, "bonus"), 0) / nineties5,
    saves90_5: last5.reduce((sum, row) => sum + numberOf(row, "saves"), 0) / nineties5,
    cleanSheets90_5: last5.reduce((sum, row) => sum + numberOf(row, "clean_sheets"), 0) / nineties5,
    teamGoalsFor90: teamGames === 0 ? 1.4 : goalsFor / teamGames,
    teamGoalsAgainst90: teamGames === 0 ? 1.4 : goalsAgainst / teamGames,
    fixtureDifficulty,
    home,
    price: player.price,
    priceChange3,
    ownership: numberOf(last5[last5.length - 1], "selected"),
    ownershipChange3,
    priorXg90: prior?.xg90 ?? 0,
    priorStartShare: prior?.startShare ?? 0,
    fplExpectedPoints5: mean(last5.map((row) => numberOf(row, "xP"))),
    ict90_5: last5.reduce((sum, row) => sum + numberOf(row, "ict_index"), 0) / nineties5,
    threat90_5: last5.reduce((sum, row) => sum + numberOf(row, "threat"), 0) / nineties5,
    creativity90_5: last5.reduce((sum, row) => sum + numberOf(row, "creativity"), 0) / nineties5,
    influence90_5: last5.reduce((sum, row) => sum + numberOf(row, "influence"), 0) / nineties5,
    bps90_5: last5.reduce((sum, row) => sum + numberOf(row, "bps"), 0) / nineties5,
    expectedConceded90_5:
      last5.reduce((sum, row) => sum + numberOf(row, "expected_goals_conceded"), 0) / nineties5,
    minutesLast,
    blankLast: lastMatch && minutesLast === 0 ? 1 : 0,
    expectedConcededStructural,
    cleanSheetProbability,
    cleanSheetPoints: cleanSheetProbability * cleanSheetValue,
    savePointsExpected,
    netTransfers3:
      last3.length >= 2
        ? (numberOf(last3[last3.length - 1], "transfers_balance") - numberOf(last3[0], "transfers_balance")) / 1000
        : 0,
  };
}

/**
 * Defensive contribution points, paid as the scoring rule pays them.
 *
 * From 2025/26 a defender earns two points for ten or more clearances, blocks,
 * interceptions and tackles in a match, and a midfielder or forward earns two
 * for twelve or more including recoveries. The seasons the model is fitted on
 * predate that rule, so no fitted weight can carry it: the term is the rule
 * itself, times the share of his recent matches where he cleared the bar.
 */
export function defensiveContributionPoints(
  history: Array<Record<string, any>>,
  position: number,
  gw: number
): number {
  if (position === 1) return 0;
  const threshold = position === 2 ? 10 : 12;
  const before = history.filter((row) => Number(row.round) < gw && Number(row.minutes) > 0).slice(-5);
  if (before.length === 0) return 0;
  const cleared = before.filter((row) => Number(row.defensive_contribution || 0) >= threshold).length;
  return (2 * cleared) / before.length;
}

export function predictPoints(model: Model, vector: FeatureVector): number {
  let value = model.intercept;
  FEATURE_NAMES.forEach((feature, index) => {
    const sd = model.sd[index] || 1;
    value += model.weights[index] * ((vector[feature] - model.mean[index]) / sd);
  });
  return value * (model.calibration ?? 1);
}

/** Plain-English labels, so a suggestion can say what moved it. */
export const FEATURE_LABELS: Record<FeatureName, string> = {
  minutes5: "minutes over the last five games",
  startShare5: "how often he starts",
  pointsPerGame5: "points per game over the last five",
  pointsPer90_5: "points per 90",
  xgi90_5: "expected goal involvement per 90",
  xg90_5: "expected goals per 90",
  xa90_5: "expected assists per 90",
  bonus90_5: "bonus points per 90",
  saves90_5: "saves per 90",
  cleanSheets90_5: "clean sheets per 90",
  teamGoalsFor90: "his team's goals scored",
  teamGoalsAgainst90: "his team's goals conceded",
  fixtureDifficulty: "fixture difficulty",
  home: "home or away",
  price: "price",
  priceChange3: "recent price movement",
  ownership: "how many managers own him",
  ownershipChange3: "recent ownership movement",
  priorXg90: "last season's expected goals per 90",
  priorStartShare: "last season's start rate",
  fplExpectedPoints5: "FPL's own expected points",
  ict90_5: "ICT index per 90",
  threat90_5: "threat per 90",
  creativity90_5: "creativity per 90",
  influence90_5: "influence per 90",
  bps90_5: "bonus point system score per 90",
  expectedConceded90_5: "expected goals conceded per 90",
  netTransfers3: "recent transfer activity",
  minutesLast: "minutes in his last match",
  blankLast: "whether he played last gameweek",
  expectedConcededStructural: "goals expected against this opponent",
  cleanSheetProbability: "clean sheet chance against this opponent",
  cleanSheetPoints: "points from the clean sheet chance",
  savePointsExpected: "points from saves",
};

/**
 * The features that pushed this player's projection up the most, in standard
 * deviations of the training data, so the reason is about this player and not a
 * template sentence.
 */
export function explainProjection(
  model: Model,
  vector: FeatureVector,
  limit = 2
): Array<{ feature: FeatureName; contribution: number; label: string; direction: "up" | "down" }> {
  const contributions = FEATURE_NAMES.map((feature, index) => {
    const sd = model.sd[index] || 1;
    const contribution = model.weights[index] * ((vector[feature] - model.mean[index]) / sd);
    return {
      feature,
      contribution,
      label: FEATURE_LABELS[feature],
      direction: (contribution >= 0 ? "up" : "down") as "up" | "down",
    };
  });
  return contributions
    .filter((item) => Math.abs(item.contribution) > 0.02)
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, limit);
}

/** One sentence a manager can read: what the projection rests on. */
export function describeProjection(
  model: Model,
  vector: FeatureVector,
  points: number,
  limit = 2
): string {
  const drivers = explainProjection(model, vector, limit);
  if (drivers.length === 0) return `Projects ${points.toFixed(1)} points.`;
  const up = drivers.filter((driver) => driver.direction === "up").map((driver) => driver.label);
  const down = drivers.filter((driver) => driver.direction === "down").map((driver) => driver.label);
  const parts: string[] = [];
  if (up.length > 0) parts.push(`driven by ${up.join(" and ")}`);
  if (down.length > 0) parts.push(`held back by ${down.join(" and ")}`);
  return `Projects ${points.toFixed(1)} points, ${parts.join(", ")}.`;
}

/** The projection for every player the model can describe, per position. */
export function projectAll(options: {
  players: Map<number, ProjectionPlayer>;
  historyFor: (id: number) => Array<Record<string, any>> | null | undefined;
  priorFor?: (id: number) => PriorRates | null | undefined;
  gw: number;
  fixturesByTeamGw: Map<string, FixtureSlot[]>;
  teamForm: Map<string, { gf: number; ga: number }>;
  modelFile: FeatureModelFile;
}): { points: Map<number, number>; vectors: Map<number, FeatureVector>; models: Map<number, Model> } {
  const points = new Map<number, number>();
  const vectors = new Map<number, FeatureVector>();
  const models = new Map<number, Model>();
  for (const [position, model] of Object.entries(options.modelFile.models || {})) {
    models.set(Number(position), model);
  }
  for (const [id, player] of options.players) {
    const model = models.get(player.position);
    if (!model) continue;
    const vector = computeFeatureVector({
      history: options.historyFor(id) || [],
      player,
      gw: options.gw,
      fixturesByTeamGw: options.fixturesByTeamGw,
      teamForm: options.teamForm,
      prior: options.priorFor ? options.priorFor(id) : null,
    });
    if (!vector) continue;
    vectors.set(id, vector);
    points.set(id, Math.max(0, predictPoints(model, vector)));
  }
  return { points, vectors, models };
}

/** Team goals for and against per gameweek, from finished fixtures only. */
export function buildTeamForm(
  fixtures: Array<Record<string, any>>
): Map<string, { gf: number; ga: number }> {
  const out = new Map<string, { gf: number; ga: number }>();
  for (const fixture of fixtures) {
    const gw = Number(fixture.event);
    if (!gw) continue;
    const finished = fixture.finished === true || fixture.finished === "True" || fixture.finished === "true";
    if (!finished) continue;
    const homeGoals = Number(fixture.team_h_score);
    const awayGoals = Number(fixture.team_a_score);
    if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals)) continue;
    out.set(`${Number(fixture.team_h)}-${gw}`, { gf: homeGoals, ga: awayGoals });
    out.set(`${Number(fixture.team_a)}-${gw}`, { gf: awayGoals, ga: homeGoals });
  }
  return out;
}

/** Fixtures by team and gameweek, with the difficulty that team faces. */
export function buildFixturesByTeamGw(
  fixtures: Array<Record<string, any>>
): Map<string, FixtureSlot[]> {
  const out = new Map<string, FixtureSlot[]>();
  const push = (key: string, slot: FixtureSlot) => out.set(key, [...(out.get(key) || []), slot]);
  for (const fixture of fixtures) {
    const gw = Number(fixture.event);
    if (!gw) continue;
    const home = Number(fixture.team_h);
    const away = Number(fixture.team_a);
    if (!Number.isFinite(home) || !Number.isFinite(away)) continue;
    push(`${home}-${gw}`, {
      opponent: away,
      is_home: true,
      difficulty: Number(fixture.team_h_difficulty) || 3,
    });
    push(`${away}-${gw}`, {
      opponent: home,
      is_home: false,
      difficulty: Number(fixture.team_a_difficulty) || 3,
    });
  }
  return out;
}

/**
 * Prior rates from last season's totals, as the FPL API reports them per player
 * in history_past. Missing values stay missing rather than becoming zero rates
 * that would read as "he never plays".
 */
export function priorFromHistoryPast(historyPast: Array<Record<string, any>> | null | undefined): PriorRates | null {
  if (!Array.isArray(historyPast) || historyPast.length === 0) return null;
  const last = historyPast[historyPast.length - 1] || {};
  const minutes = Number(last.minutes) || 0;
  const nineties = Math.max(1, minutes / 90);
  const starts = Number(last.starts);
  const games = Number(last.games) || 0;
  const xg = Number(last.expected_goals);
  return {
    xg90: Number.isFinite(xg) ? xg / nineties : 0,
    startShare: Number.isFinite(starts) && games > 0 ? starts / games : Number.isFinite(minutes) ? Math.min(1, minutes / (games * 90 || 1)) : 0,
  };
}

/** Is the feature projection switched on for live decisions? */
export function featureProjectionEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.FPL_FEATURE_PROJECTION || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}
