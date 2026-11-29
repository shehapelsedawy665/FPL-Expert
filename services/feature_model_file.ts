/**
 * Loads the fitted feature-model weights from disk once and keeps them.
 *
 * Kept out of services/feature_projection.ts so that module stays pure and can
 * be imported from tests and browser-side code without a filesystem.
 */

import fs from "node:fs";
import path from "node:path";
import type { FeatureModelFile } from "./feature_projection";

export const DEFAULT_FEATURE_MODEL_PATH = path.join(process.cwd(), "models", "feature_model.json");

let cached: { path: string; model: FeatureModelFile } | null = null;

export function loadFeatureModelFile(modelPath: string = DEFAULT_FEATURE_MODEL_PATH): FeatureModelFile | null {
  if (cached && cached.path === modelPath) return cached.model;
  try {
    const parsed = JSON.parse(fs.readFileSync(modelPath, "utf8")) as FeatureModelFile;
    if (!parsed || !parsed.models) return null;
    cached = { path: modelPath, model: parsed };
    return parsed;
  } catch {
    // A missing or unreadable model file must never take the app down: the
    // caller falls back to the projection it already had.
    return null;
  }
}
