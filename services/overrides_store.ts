/**
 * Small JSON store for press-room availability intel.
 *
 * The intel ledger is process memory, which means a restart used to wipe every
 * press-conference signal. This keeps a copy on disk so the news feed and the
 * availability overrides survive a restart.
 *
 * It is deliberately boring: one file, written after each change, read once at
 * boot. No database, no migration, no locking beyond write-then-rename.
 */

import fs from "fs";
import path from "path";

export const OVERRIDES_STORE_VERSION = "overrides-store.v1";

export interface StoredAvailabilityState {
  version: string;
  saved_at: string;
  overrides: Array<[number, Record<string, any>]>;
  news: Array<Record<string, any>>;
}

function dataDir(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), "data");
}

/**
 * Tests must never touch the live ledger.
 *
 * The suite registers fake press-conference signals (a ruled-out Saka on player
 * id 1), and before this guard those were written to data/availability.json and
 * reloaded by the next real server boot, where they marked a fit player as out.
 */
function isTestEnv(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function storePath(): string {
  return path.join(dataDir(), "availability.json");
}

export function saveAvailabilityState(
  overrides: Map<number, Record<string, any>>,
  news: Array<Record<string, any>>
): boolean {
  if (isTestEnv()) return true;
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });

    const payload: StoredAvailabilityState = {
      version: OVERRIDES_STORE_VERSION,
      saved_at: new Date().toISOString(),
      overrides: Array.from(overrides.entries()),
      news: news.slice(0, 200),
    };

    const target = storePath();
    const temp = `${target}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(payload), "utf8");
    fs.renameSync(temp, target);
    return true;
  } catch {
    // Persistence is best effort: a read-only filesystem must not break the app.
    return false;
  }
}

export function loadAvailabilityState(): StoredAvailabilityState | null {
  if (isTestEnv()) return null;
  try {
    const raw = fs.readFileSync(storePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (!Array.isArray(parsed.overrides) || !Array.isArray(parsed.news)) return null;
    return {
      version: String(parsed.version || OVERRIDES_STORE_VERSION),
      saved_at: String(parsed.saved_at || ""),
      overrides: parsed.overrides.filter(
        (entry: any) => Array.isArray(entry) && Number.isFinite(Number(entry[0]))
      ),
      news: parsed.news.filter((item: any) => item && typeof item === "object"),
    };
  } catch {
    return null;
  }
}

export function clearStoredAvailabilityState(): boolean {
  if (isTestEnv()) return true;
  try {
    fs.rmSync(storePath(), { force: true });
    return true;
  } catch {
    return false;
  }
}
