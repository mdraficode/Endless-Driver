/**
 * Phase 19c — which plot gets which world model.
 *
 * The procedural massing (instanced facade boxes) stays the base layer for every plot: it is what
 * a streamed city draws on its first frame, and the fallback when a model has not loaded. These
 * functions decide the *upgrade* — a deterministic subset of plots whose box the runtime hides
 * and whose GLB model stands in instead. Determinism is the whole point: the same region seed
 * always upgrades the same plots, so the city is a function of its seed, not of load timing.
 *
 * Pure and side-effect free — the same contract as `urban-plots.ts` and the rest of the
 * Phase 10 placement family, and unit-tested against it.
 */
import { hash01 } from './vegetation-placement';
import {
  HOUSE_MODEL_IDS,
  LANDMARK_MODEL_IDS,
  SHOP_MODEL_IDS,
  fitScale,
  footprintOf,
} from './world-model-catalog';
import type { MassingPlot } from './city-content';

/** One plot's world-model upgrade. */
export interface PlotModelAssignment {
  /** Index into the spec's plots array (the facade/roof instance index the renderer hides). */
  readonly plotIndex: number;
  /** Manifest id of the model that stands in for the procedural box. */
  readonly modelId: string;
  /** Uniform scale for the model on this plot. */
  readonly scale: number;
  readonly role: 'house' | 'shop' | 'landmark';
}

/** A town placement's world-model upgrade (see world-model-rig for the runtime half). */
export interface TownModelAssignment {
  readonly modelId: string;
  readonly scale: number;
  /** The model's footprint half-extents at `scale`, for the placement's collision box. */
  readonly halfWidth: number;
  readonly halfDepth: number;
}

/** FNV-1a 32-bit: a stable seed from a region id, so the same id always assigns the same plots. */
export function regionSeedFromId(regionId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < regionId.length; i += 1) {
    h ^= regionId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Infallible hash in [0, 1) — the same imul family as `urban-plots.ts` pick(). */
function pick01(a: number, b: number, seed: number): number {
  let h = (seed ^ Math.imul(a, 0x9e3779b9) ^ Math.imul(b, 0x85ebca6b)) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000;
}

/**
 * The world-model upgrades for one massing city's plots.
 *
 * - **House plots**: ~4 in 10 take a house model, scaled to the lot (a 13 m house on a 14 m
 *   lot reads right; on an 8 m lot it steps in to 0.55× rather than squashing).
 * - **Shop plots**: ~4 in 10 take a commercial facade, scaled down to the lot (a 23 m art-deco
 *   block at 0.45× is a believable 6-storey corner shop).
 * - **Landmarks**: one fuel station and one police station each, on the widest eligible plots,
 *   at a scale where the canopy/courtyard fits the block interior. A region without a wide
 *   enough plot simply has no landmark — the deterministic absence is the fallback.
 *
 * Garage plots never upgrade (the garage pit is carved ground; a model would float over it).
 */
export function assignMassingPlotModels(
  seed: number,
  plots: readonly MassingPlot[],
): readonly PlotModelAssignment[] {
  const assignments: PlotModelAssignment[] = [];
  const taken = new Set<number>();

  plots.forEach((plot, plotIndex) => {
    if (plot.kind === 'garage') return;
    const isHouse = plot.kind === 'house';
    const roll = pick01(plotIndex, 0x7a11, seed);
    if (isHouse) {
      if (roll >= 0.42) return;
      const pick = pick01(plotIndex, 0x7a22, seed);
      const modelId =
        pick < 0.3
          ? (HOUSE_MODEL_IDS[0] as string)
          : pick < 0.6
            ? (HOUSE_MODEL_IDS[1] as string)
            : pick < 0.8
              ? (HOUSE_MODEL_IDS[2] as string)
              : (HOUSE_MODEL_IDS[3] as string);
      const scale = fitScale(modelId, plot.widthMeters * 0.94, plot.depthMeters * 0.92, 0.5, 1.05);
      assignments.push({ plotIndex, modelId, scale, role: 'house' });
      taken.add(plotIndex);
    } else {
      if (roll >= 0.38) return;
      const pick = pick01(plotIndex, 0x7b22, seed);
      const modelId =
        pick < 0.4
          ? (SHOP_MODEL_IDS[0] as string)
          : pick < 0.75
            ? (SHOP_MODEL_IDS[1] as string)
            : (SHOP_MODEL_IDS[2] as string);
      const scale = fitScale(modelId, plot.widthMeters * 0.94, plot.depthMeters * 0.92, 0.3, 1.0);
      assignments.push({ plotIndex, modelId, scale, role: 'shop' });
      taken.add(plotIndex);
    }
  });

  // Landmarks: the widest unassigned plots, in a deterministic order, one per landmark.
  const eligible = plots
    .map((plot, plotIndex) => ({ plot, plotIndex }))
    .filter(
      ({ plot, plotIndex }) =>
        !taken.has(plotIndex) && plot.widthMeters >= 9 && plot.depthMeters >= 12,
    )
    .sort((a, b) => pick01(b.plotIndex, 0x7c01, seed) - pick01(a.plotIndex, 0x7c01, seed));
  for (const modelId of LANDMARK_MODEL_IDS) {
    const candidate = eligible.find(
      ({ plotIndex }) => !taken.has(plotIndex) && pick01(plotIndex, 0x7c02, seed) < 0.4,
    );
    if (candidate === undefined) continue;
    const { plot, plotIndex } = candidate;
    const isStation = modelId === 'prop-fuel-station';
    const scale = fitScale(
      modelId,
      plot.widthMeters * (isStation ? 1.1 : 1.0),
      plot.depthMeters * (isStation ? 1.6 : 1.4),
      isStation ? 0.16 : 0.14,
      isStation ? 0.26 : 0.24,
    );
    assignments.push({ plotIndex, modelId, scale, role: 'landmark' });
    taken.add(plotIndex);
  }

  return assignments;
}

/**
 * The town's house upgrade: a deterministic share of the procedural houses are swapped for a
 * GLB house. Yūhi Town is Japanese, so the mix weights the two Japanese row houses; the concrete
 * houses are the rare modern infill. `proceduralFrontageMeters` is the box the model replaces
 * (archetype width × placement scale) — the model scales to stand on the same lot.
 */
export function townModelAssignment(
  cellX: number,
  cellZ: number,
  proceduralFrontageMeters: number,
): TownModelAssignment | null {
  if (hash01(cellX, cellZ, 0x7d01) >= 0.3) return null;
  const pick = hash01(cellX, cellZ, 0x7d22);
  const modelId =
    pick < 0.35
      ? (HOUSE_MODEL_IDS[0] as string)
      : pick < 0.7
        ? (HOUSE_MODEL_IDS[1] as string)
        : pick < 0.85
          ? (HOUSE_MODEL_IDS[2] as string)
          : (HOUSE_MODEL_IDS[3] as string);
  const scale = fitScale(
    modelId,
    proceduralFrontageMeters * 0.95,
    proceduralFrontageMeters * 0.9,
    0.55,
    1.1,
  );
  const measured = footprintOf(modelId);
  return {
    modelId,
    scale,
    // Footprint half-extents at the placed scale (the collision box the car sees).
    halfWidth: (measured?.frontageMeters ?? proceduralFrontageMeters) * 0.5 * scale,
    halfDepth: (measured?.depthMeters ?? proceduralFrontageMeters) * 0.5 * scale,
  };
}
