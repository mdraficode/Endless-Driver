/**
 * Phase 19c — the world-model runtime: one shared library of loaded GLB building models, and a
 * rig that stands instances of them on plots with per-distance LOD switching.
 *
 * The library loads each model once (`loadModelAsset` — the same loader the vehicles and the
 * scanned trees use) and keeps its object tree as a template. Instances are `clone()`s of that
 * tree: three's clone shares geometries and materials, so a 31k-triangle facade template costs
 * one parse no matter how many plots wear it. Each instance keeps the template's level chain and
 * bounding radius; `updateLods` switches the visible `lod0/lod1/lod2` node per instance with the
 * shared `selectLodLevel` rule, so a brick facade is full-detail at the road and a 3.6k-triangle
 * mass across the block.
 *
 * The rig owns only scene-graph membership, never the shared resources: `dispose` unparents the
 * clones, and the library (not the rigs) releases the templates.
 */
import type { Object3D } from 'three';
import { loadModelAsset } from '../assets/ModelAsset';
import type { AssetResolution } from '../assets/AssetManifest';
import { selectLodLevel, type LodLevel } from '../assets/LodSelection';
import { WORLD_MODEL_IDS, footprintOf } from './world-model-catalog';

/** A loaded model ready to be instanced. */
export interface WorldModelTemplate {
  readonly id: string;
  /** Root of the loaded tree; the `lod0/lod1/lod2` nodes are its children. */
  readonly object: Object3D;
  /** The level chain, closest first (the loader sorts it). */
  readonly levels: readonly LodLevel[];
  /** Bounding sphere radius, metres — the LOD threshold scale. */
  readonly radius: number;
  /** Bounding-box bottom, metres — how far to lift the model to rest on a floor. */
  readonly bottom: number;
  readonly dispose: () => void;
}

/**
 * The shared library: loads the world-model set once and serves templates to every rig.
 * Adoption is opportunistic per model — a missing or failed file leaves the plots on their
 * procedural boxes rather than taking the city down with it.
 */
export class WorldModelLibrary {
  readonly #templates = new Map<string, WorldModelTemplate>();

  get size(): number {
    return this.#templates.size;
  }

  template(modelId: string): WorldModelTemplate | null {
    return this.#templates.get(modelId) ?? null;
  }

  /**
   * Loads every world model in the catalog. Returns how many succeeded; each failure is logged
   * and skipped (the caller's plots simply keep their procedural fallback).
   */
  async loadAll(renderer: object, resolution?: AssetResolution): Promise<number> {
    let loaded = 0;
    for (const modelId of WORLD_MODEL_IDS) {
      try {
        const loadedModel = await loadModelAsset({
          renderer,
          assetId: modelId,
          ...(resolution === undefined ? {} : { resolution }),
        });
        if (loadedModel === null) {
          console.warn(`world model unavailable: ${modelId}`);
          continue;
        }
        this.#templates.set(modelId, {
          id: modelId,
          object: loadedModel.object,
          levels: loadedModel.asset.levels,
          radius: loadedModel.radius,
          bottom: loadedModel.bottom,
          dispose: loadedModel.dispose,
        });
        loaded += 1;
      } catch (error) {
        console.warn(`world model failed to load: ${modelId}`, error);
      }
    }
    return loaded;
  }

  /** Releases every template (the rigs only unparent their clones). */
  dispose(): void {
    for (const template of this.#templates.values()) {
      template.dispose();
    }
    this.#templates.clear();
  }
}

interface WorldModelInstance {
  readonly object: Object3D;
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly levels: readonly LodLevel[];
}

const LOD_NODE = /^lod(\d+)$/;

/**
 * Instances of world models standing in one parent (a town root or a streamed city's root).
 * Coordinates are parent-local — the caller converts before spawning, exactly as the instanced
 * massing draws in district-local space.
 */
export class WorldModelRig {
  readonly #parent: Object3D;
  readonly #instances: WorldModelInstance[] = [];

  constructor(parent: Object3D) {
    this.#parent = parent;
  }

  get count(): number {
    return this.#instances.length;
  }

  /**
   * Stands one model instance. The template's footprint centre is at the model's origin with
   * its base on y=0, so (x, z) is the lot centre, `yaw` fronts the street, and `groundY` is the
   * floor the base rests on. Returns false (nothing spawned) when the template is missing.
   */
  spawn(
    template: WorldModelTemplate | null,
    x: number,
    z: number,
    yaw: number,
    scale: number,
    groundY: number,
  ): boolean {
    if (template === null || !Number.isFinite(scale) || scale <= 0) return false;
    const clone = template.object.clone();
    clone.position.set(x, groundY - template.bottom * scale, z);
    // The catalog's frontYaw turns the model's authored front onto the plot's front (−Z at yaw 0).
    clone.rotation.y = yaw + (footprintOf(template.id)?.frontYaw ?? 0);
    clone.scale.setScalar(scale);
    // Closest level first; updateLods refines per distance on the next frame.
    for (const child of clone.children) {
      const match = LOD_NODE.exec(child.name);
      if (match !== null) child.visible = match[1] === '0';
    }
    this.#parent.add(clone);
    this.#instances.push({
      object: clone,
      x,
      z,
      radius: template.radius * scale,
      levels: template.levels,
    });
    return true;
  }

  /** Switches each instance's visible level for the current focus (parent-local coordinates). */
  updateLods(focusX: number, focusZ: number): void {
    for (const instance of this.#instances) {
      const distance = Math.hypot(instance.x - focusX, instance.z - focusZ);
      const level = selectLodLevel(instance.levels, distance, instance.radius);
      if (level === null) continue;
      for (const child of instance.object.children) {
        if (LOD_NODE.test(child.name)) {
          child.visible = child.name === level.node;
        }
      }
    }
  }

  /** Unparents every instance. Shared geometries/materials belong to the library, not the rig. */
  dispose(): void {
    for (const instance of this.#instances) {
      instance.object.removeFromParent();
    }
    this.#instances.length = 0;
  }
}
