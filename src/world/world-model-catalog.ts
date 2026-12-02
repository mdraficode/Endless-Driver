/**
 * Phase 19c — the world-model catalog: what the Innerscene CC0 building & street set is, what
 * each model measures, and which role it plays on a plot.
 *
 * Pure and side-effect free: the placement decisions (world-model-plots.ts), the runtime rig
 * (world-model-rig.ts) and the tests all lean on this table. The footprints come from the
 * builder's measured world bounds (`verification.boundsMeters` in the manifest), in the model's
 * own space — the builder kept the sources' real-world metre scale and put the footprint centre
 * at the origin with the lowest point on y=0, so a plot's (x, z, yaw, scale) is the entire
 * placement.
 */

/** One model's measured footprint in its own space, metres. */
export interface WorldModelFootprint {
  /** Extent along the model's frontage axis (local X in the built GLB). */
  readonly frontageMeters: number;
  /** Extent from the front line into the lot (local Z). */
  readonly depthMeters: number;
  /** Full height above the base. */
  readonly heightMeters: number;
  /**
   * Extra Y-rotation (radians) so the model's front line faces the street (local −Z at yaw 0).
   * The built GLB keeps each source's authoring orientation; the values below are measured from
   * the sources' glazing/door distribution (the front is the face carrying the entrance and the
   * dominant window wall), not guessed.
   */
  readonly frontYaw: number;
}

/** The 11 built world models (manifest ids), with their measured footprints. */
export const WORLD_MODEL_FOOTPRINTS: Readonly<Record<string, WorldModelFootprint>> = {
  'building-glass-office-14': {
    frontageMeters: 30.0,
    depthMeters: 26.0,
    heightMeters: 57.7,
    frontYaw: Math.PI / 2,
  },
  'building-brick-6storeys': {
    frontageMeters: 22.8,
    depthMeters: 21.0,
    heightMeters: 29.2,
    frontYaw: Math.PI,
  },
  'building-art-deco-8storeys': {
    frontageMeters: 23.0,
    depthMeters: 21.0,
    heightMeters: 33.4,
    frontYaw: Math.PI,
  },
  'building-police-station': {
    frontageMeters: 60.2,
    depthMeters: 50.0,
    heightMeters: 8.2,
    frontYaw: Math.PI,
  },
  'house-japanese-row': {
    frontageMeters: 13.3,
    depthMeters: 14.1,
    heightMeters: 6.6,
    frontYaw: Math.PI,
  },
  'house-japanese-minimalist': {
    frontageMeters: 15.3,
    depthMeters: 13.1,
    heightMeters: 6.9,
    frontYaw: -Math.PI / 2,
  },
  'house-concrete-light-slot': {
    frontageMeters: 10.0,
    depthMeters: 21.0,
    heightMeters: 6.8,
    frontYaw: -Math.PI / 2,
  },
  'house-concrete-courtyard': {
    frontageMeters: 18.0,
    depthMeters: 14.0,
    heightMeters: 3.6,
    frontYaw: 0,
  },
  'street-furniture-kit': {
    frontageMeters: 42.1,
    depthMeters: 9.7,
    heightMeters: 9.6,
    frontYaw: 0,
  },
  'prop-fuel-station': {
    frontageMeters: 60.0,
    depthMeters: 65.0,
    heightMeters: 7.1,
    frontYaw: -Math.PI / 2,
  },
  'prop-street-kiosk': { frontageMeters: 2.5, depthMeters: 2.3, heightMeters: 3.1, frontYaw: 0 },
};

export const WORLD_MODEL_IDS: readonly string[] = Object.freeze(
  Object.keys(WORLD_MODEL_FOOTPRINTS),
);

/** Houses: the residential plots' GLB stand-ins (and the town's house upgrades). */
export const HOUSE_MODEL_IDS: readonly string[] = Object.freeze([
  'house-japanese-row',
  'house-japanese-minimalist',
  'house-concrete-courtyard',
  'house-concrete-light-slot',
]);

/** Commercial facades: the shop plots' GLB stand-ins. */
export const SHOP_MODEL_IDS: readonly string[] = Object.freeze([
  'building-brick-6storeys',
  'building-art-deco-8storeys',
  'building-glass-office-14',
]);

/** Landmarks: one each per region, on the widest eligible plot. */
export const LANDMARK_MODEL_IDS: readonly string[] = Object.freeze([
  'prop-fuel-station',
  'building-police-station',
]);

/** Street furniture: catalogued for the street pass (sidewalks), not placed on plots yet. */
export const STREET_MODEL_IDS: readonly string[] = Object.freeze([
  'prop-street-kiosk',
  'street-furniture-kit',
]);

/** The model's footprint for a catalog id, or null for an unknown id. */
export function footprintOf(modelId: string): WorldModelFootprint | null {
  return WORLD_MODEL_FOOTPRINTS[modelId] ?? null;
}

/**
 * The uniform scale that fits a model into a target frontage × depth box, clamped. The clamp is
 * part of the contract: a model never inflates past `maxScale` (a 14-storey glass tower at 1.2×
 * on a 14 m lot would read as a 70 m slab), and never shrinks past `minScale` (below that the
 * facade's windows stop reading as windows — the procedural box is the honest fallback).
 */
export function fitScale(
  modelId: string,
  targetFrontageMeters: number,
  targetDepthMeters: number,
  minScale: number,
  maxScale: number,
): number {
  const footprint = footprintOf(modelId);
  if (footprint === null) return minScale;
  const byFrontage = targetFrontageMeters / footprint.frontageMeters;
  const byDepth = targetDepthMeters / footprint.depthMeters;
  const scale = Math.min(byFrontage, byDepth);
  if (!Number.isFinite(scale) || scale <= 0) return minScale;
  return Math.min(maxScale, Math.max(minScale, scale));
}
