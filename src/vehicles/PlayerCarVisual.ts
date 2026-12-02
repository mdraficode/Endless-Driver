import { Box3, Group, Mesh, MeshStandardMaterial, Object3D, Vector3 } from 'three';
import { loadModelAsset, type LoadedModel } from '../assets/ModelAsset';
import { COCKPIT_CAMERA_CONFIG, FALLBACK_COCKPIT_EYE_ANCHOR } from '../config/camera';
import type { PlayerCarModel } from '../config/game-preferences';
import { VEHICLE_CONFIG } from '../config/vehicle';
import type { CarBody } from '../cars/types';
import { CarVisual } from './CarVisual';
import { applyCarDamage, createCarDamage, resetCarDamage, type CarDamageMap } from './CarDamage';
import { CarDamageLayer } from './CarDamageLayer';
import {
  advanceVehicleImpact,
  createVehicleImpactState,
  triggerVehicleImpact,
} from './VehicleImpact';
import { WHEEL_INDEX, type VehiclePose } from './types';
import {
  createPlayerHeadlightRig,
  setAdaptiveHeadlightSteering,
  setHeadlightGain as applyHeadlightGain,
} from './player-headlights';
import {
  BRAKE_LAMP_EMISSIVE_COLOR,
  BRAKE_LAMP_IDLE_INTENSITY,
  HEADLAMP_ACTIVE_EMISSIVE_INTENSITY,
  HEADLAMP_EMISSIVE_COLOR,
  resolveBrakeLampIntensity,
} from './vehicle-materials';

export const PLAYER_HERO_CAR_ASSET_ID = 'hero-car-mmc-generic-sport-coupe';

/**
 * Phase 19b — the player-car model ids that resolve to a compressed GLB in the manifest:
 * the hero coupé, plus the 13 Innerscene CC0 vehicles, whose player-car model ids are their
 * manifest asset ids verbatim. Everything else ('kaminari-gt-roadster') is the authored
 * procedural silhouette.
 */
export const GLB_PLAYER_CAR_MODELS: ReadonlySet<PlayerCarModel> = new Set<PlayerCarModel>([
  'generic-sport-coupe',
  'vehicle-mid-engine-hypercar-yellow',
  'vehicle-mid-engine-hypercar-blue',
  'vehicle-gt-coupe-red',
  'vehicle-gt-coupe-silver',
  'vehicle-muscle-fastback-orange',
  'vehicle-muscle-fastback-green',
  'vehicle-drift-coupe',
  'vehicle-rally-hatchback',
  'vehicle-e-performance-sedan-white',
  'vehicle-e-performance-sedan-grey',
  'vehicle-gt-endurance-racer',
  'vehicle-suv',
  'vehicle-pickup-truck',
  'vehicle-atelier-gt-coupe',
]);

/** True when the model loads a GLB (false for the authored procedural silhouettes). */
export function isGlbPlayerCarModel(model: PlayerCarModel): boolean {
  return GLB_PLAYER_CAR_MODELS.has(model);
}

/** The manifest asset id behind a GLB model (only the hero uses a separate id). */
function assetIdForModel(model: PlayerCarModel): string {
  return model === 'generic-sport-coupe' ? PLAYER_HERO_CAR_ASSET_ID : model;
}

const REAR_LAMP_MATERIAL_NAMES = new Set(['Glass - Red', 'Glass - Red - Rough']);

const WHEEL_BINDINGS = [
  { key: 'front-left', index: WHEEL_INDEX.frontLeft, side: -1, axle: 'front' },
  { key: 'front-right', index: WHEEL_INDEX.frontRight, side: 1, axle: 'front' },
  { key: 'rear-left', index: WHEEL_INDEX.rearLeft, side: -1, axle: 'rear' },
  { key: 'rear-right', index: WHEEL_INDEX.rearRight, side: 1, axle: 'rear' },
] as const;

interface WheelNodes {
  readonly pivot: Object3D;
  readonly spinner: Object3D;
}

interface ModelLodNodes {
  readonly level: number;
  readonly wheels: readonly WheelNodes[];
  readonly steeringWheel: Object3D;
}

/**
 * Player presentation with a deterministic authored fallback and a manifest-driven hero model.
 *
 * The detailed render mesh never enters physics. The car's chassis and suspension remain the
 * existing simple Rapier shapes; only this visual tree is replaced after the compressed GLB loads.
 */
export class PlayerCarVisual {
  readonly root = new Group();
  readonly #fallback: CarVisual;
  readonly #headlightRig = createPlayerHeadlightRig();
  readonly #impact = createVehicleImpactState();
  /** Phase 12.3 — persistent per-part damage (session-scoped; resets with the car). */
  readonly #damage: CarDamageMap = createCarDamage();
  readonly #damageLayer = new CarDamageLayer();
  /** Emissive blackout for a lamp pair destroyed together (shared model materials). */
  #lampBlackout = { front: false, rear: false };
  #loaded: LoadedModel | null = null;
  #lodNodes: readonly ModelLodNodes[] = [];
  #brakeLampMaterials: readonly MeshStandardMaterial[] = [];
  #headlampMaterials: readonly MeshStandardMaterial[] = [];
  #lastPose: VehiclePose | null = null;
  #loadAttempted = false;
  #fallbackDisposed = false;
  #disposed = false;
  #headlightGain = 0;
  readonly #selectedModel: PlayerCarModel;
  readonly #body: CarBody;

  /**
   * `revealFallback: true` (a mid-drive model switch) shows the authored roadster while the
   * selected car is being fetched, so the car never vanishes under a deliberate choice. The
   * startup path leaves it false: the roadster would read as the wrong car for the first
   * moments of the drive, so the vehicle stays hidden until the chosen model is ready (or the
   * budget expires and `revealFallback()` is called as the fail-soft last resort).
   */
  constructor(
    selectedModel: PlayerCarModel = 'generic-sport-coupe',
    options?: { revealFallback?: boolean; body?: CarBody; paint?: number },
  ) {
    this.#selectedModel = selectedModel;
    this.#body = options?.body ?? 'sport';
    this.#fallback = new CarVisual(this.#body, options?.paint ?? 0x2359a8);
    this.root.name = 'player-car-visual';
    this.root.add(this.#fallback.root);
    this.#fallback.root.add(this.#headlightRig.root);
    // The damage overlay rides the chassis that carries the physics pose (same
    // reparenting contract as the headlight rig when the hero model loads).
    this.#fallback.root.add(this.#damageLayer.root);
    if (isGlbPlayerCarModel(selectedModel) && options?.revealFallback !== true) {
      this.#fallback.root.visible = false;
    }
  }

  /** Shows the authored roadster (a download that is too slow or failed); idempotent. */
  revealFallback(): void {
    if (!this.#fallbackDisposed) {
      this.#fallback.root.visible = true;
    }
  }

  get model(): PlayerCarModel {
    return this.#selectedModel;
  }

  get isHeroModelLoaded(): boolean {
    return this.#loaded !== null;
  }

  /**
   * 12.4f: applies the resolved city night gain (0 = day … 1 = full night) to both the beam
   * pair and the lens emission, so the hero car fades in with the rest of Aohara's lights
   * instead of snapping on at the hard isNight threshold.
   */
  setHeadlightGain(gain: number): void {
    const clamped = Number.isFinite(gain) ? Math.max(0, Math.min(1, gain)) : 0;
    if (this.#headlightGain === clamped) {
      return;
    }
    this.#headlightGain = clamped;
    applyHeadlightGain(this.#headlightRig, clamped);
    if (!this.#fallbackDisposed) {
      this.#fallback.setHeadlightGain(clamped);
    }
    const lensIntensity = this.#lampBlackout.front
      ? 0
      : HEADLAMP_ACTIVE_EMISSIVE_INTENSITY * clamped;
    for (const material of this.#headlampMaterials) {
      material.emissiveIntensity = lensIntensity;
    }
  }

  /** Phase 19b — per-model cockpit seat, measured once the GLB is in (non-hero: behind the RHD steering pivot). */
  #cockpitEyeAnchor: readonly [number, number, number] | null = null;

  /**
   * Model-specific seat point: the hero keeps its measured anchor; the CC0 vehicles derive the
   * eye from their steering-wheel pivot (all share the builder's chassis convention); the
   * procedural silhouettes use the fallback anchor.
   */
  get cockpitEyeAnchor(): readonly [number, number, number] {
    if (this.#cockpitEyeAnchor !== null) return this.#cockpitEyeAnchor;
    return this.#selectedModel === 'generic-sport-coupe' && this.#loaded !== null
      ? COCKPIT_CAMERA_CONFIG.eyeAnchor
      : FALLBACK_COCKPIT_EYE_ANCHOR;
  }

  /**
   * Loads and validates the manifest model after the renderer is ready. Every failure is fail-soft:
   * the authored roadster stays visible, and no unverified or partially bound model replaces it.
   */
  async load(renderer: object): Promise<boolean> {
    if (!isGlbPlayerCarModel(this.#selectedModel)) return false;
    if (this.#loaded !== null) return true;
    if (this.#loadAttempted) return false;
    this.#loadAttempted = true;

    let model: LoadedModel | null = null;
    try {
      model = await loadModelAsset({ renderer, assetId: assetIdForModel(this.#selectedModel) });
      if (model === null) {
        // No verified asset: the roadster becomes the car of record.
        this.revealFallback();
        return false;
      }
      if (this.#disposed) {
        model.dispose();
        return false;
      }
      const lodNodes = resolveLodNodes(model);
      const brakeLampMaterials = resolveBrakeLampMaterials(model);
      const headlampMaterials = resolveHeadlampMaterials(model, this.#headlightGain);
      this.root.add(model.object);
      // The lamp rig and damage overlay move from the fallback chassis to the
      // loaded car's physics-pose root.
      this.root.add(this.#headlightRig.root);
      this.root.add(this.#damageLayer.root);
      this.#loaded = model;
      this.#lodNodes = lodNodes;
      this.#brakeLampMaterials = brakeLampMaterials;
      this.#headlampMaterials = headlampMaterials;
      if (this.#selectedModel !== 'generic-sport-coupe') {
        const wheel = lodNodes[0]?.steeringWheel;
        if (wheel) {
          // Every CC0 vehicle shares the builder's chassis convention (RHD steering pivot at
          // [0.2, 0.45, -0.8]), so the eye sits a little behind and above the wheel.
          this.#cockpitEyeAnchor = [
            wheel.position.x,
            wheel.position.y + 0.17,
            wheel.position.z + 0.28,
          ];
        }
      }
      if (this.#lastPose !== null) this.sync(this.#lastPose);
      this.root.remove(this.#fallback.root);
      this.#fallback.dispose();
      this.#fallbackDisposed = true;
      console.info(
        `Endless Driver: hero vehicle from "${model.asset.name}" (${model.asset.licence}, ${model.asset.creator})`,
      );
      return true;
    } catch (error) {
      if (model !== null) {
        this.root.remove(model.object);
        if (this.#headlightRig.root.parent === this.root) {
          this.#fallback.root.add(this.#headlightRig.root);
        }
        if (this.#damageLayer.root.parent === this.root) {
          this.#fallback.root.add(this.#damageLayer.root);
        }
        if (this.#loaded === model) {
          this.#loaded = null;
          this.#lodNodes = [];
          this.#brakeLampMaterials = [];
          this.#headlampMaterials = [];
          this.#cockpitEyeAnchor = null;
        }
        model.dispose();
      }
      // The car was hidden while the fetch ran; it must not stay hidden on failure.
      this.revealFallback();
      console.warn(
        'Endless Driver: hero model could not be loaded; keeping the authored fallback.',
        error,
      );
      return false;
    }
  }

  /** Applies the physics pose to every LOD, including adaptive headlight steering and brake lamps. */
  sync(pose: VehiclePose): void {
    this.#lastPose = pose;
    const frontStates = pose.wheels.filter((wheel) => wheel.isFront);
    const averageSteeringAngle =
      frontStates.length > 0
        ? frontStates.reduce((total, wheel) => total + wheel.steerAngle, 0) / frontStates.length
        : 0;
    setAdaptiveHeadlightSteering(this.#headlightRig, averageSteeringAngle);

    const model = this.#loaded;
    if (model === null) {
      this.#fallback.sync(pose);
      return;
    }

    this.root.position.set(pose.position.x, pose.position.y, pose.position.z);
    this.root.quaternion.set(pose.rotation.x, pose.rotation.y, pose.rotation.z, pose.rotation.w);

    // 12.4f: while reversing the brake input is the reverse throttle, so the lamp
    // stays in its tail state (resolveBrakeLampIntensity carries that rule).
    const brakeLampIntensity = this.#lampBlackout.rear
      ? 0
      : resolveBrakeLampIntensity(pose.brake, pose.reversing);
    for (const material of this.#brakeLampMaterials) {
      if (material.emissiveIntensity !== brakeLampIntensity) {
        material.emissiveIntensity = brakeLampIntensity;
      }
    }

    const steeringRotation =
      frontStates.length > 0
        ? -(
            frontStates.reduce((total, wheel) => total + wheel.steerAngle, 0) / frontStates.length
          ) * 2.1
        : 0;
    for (const lod of this.#lodNodes) {
      for (const [index, binding] of WHEEL_BINDINGS.entries()) {
        const nodes = lod.wheels[index];
        const state = pose.wheels[binding.index];
        if (!nodes || !state) continue;
        nodes.pivot.position.set(
          binding.side * VEHICLE_CONFIG.wheels.halfTrack,
          VEHICLE_CONFIG.wheels.anchorY - state.suspensionLength,
          binding.axle === 'front' ? VEHICLE_CONFIG.wheels.frontZ : VEHICLE_CONFIG.wheels.rearZ,
        );
        nodes.pivot.rotation.set(0, state.steerAngle, 0);
        nodes.spinner.rotation.set(state.spinAngle, 0, 0);
      }
      lod.steeringWheel.rotation.z = steeringRotation;
    }
  }

  /**
   * Adds a brief physical-impact shudder and accumulates persistent damage.
   * `forwardMeters` (positive = ahead) classifies front/rear/side contacts; pass 0
   * when the contact position is unknown.
   */
  triggerImpact(relativeSpeedMetersPerSecond: number, side = 0, forwardMeters = 0): void {
    triggerVehicleImpact(this.#impact, relativeSpeedMetersPerSecond, side);
    const changed = applyCarDamage(this.#damage, {
      relativeSpeedMetersPerSecond,
      sideMeters: side,
      forwardMeters,
    });
    if (changed.length > 0) {
      this.#applyDamagePresentation();
    }
  }

  /**
   * Pushes the damage map into the overlay layer and the lamp emissives. Called
   * only when a part's discrete state changed, so steady driving costs nothing.
   */
  #applyDamagePresentation(): void {
    this.#damageLayer.applyAll(this.#damage);
    this.#lampBlackout.front =
      this.#damage.lampFrontLeft.state === 'destroyed' &&
      this.#damage.lampFrontRight.state === 'destroyed';
    this.#lampBlackout.rear =
      this.#damage.lampRearLeft.state === 'destroyed' &&
      this.#damage.lampRearRight.state === 'destroyed';
    // Shared per-end materials: blackout applies when the pair is destroyed.
    for (const material of this.#headlampMaterials) {
      material.emissiveIntensity = this.#lampBlackout.front
        ? 0
        : HEADLAMP_ACTIVE_EMISSIVE_INTENSITY * this.#headlightGain;
    }
    for (const material of this.#brakeLampMaterials) {
      if (this.#lampBlackout.rear) {
        material.emissiveIntensity = 0;
      }
    }
  }

  /** Applies the transient impact pose after the authoritative physics pose is synchronized. */
  updateImpact(deltaSeconds: number): void {
    const impact = advanceVehicleImpact(this.#impact, deltaSeconds);
    const chassis = this.#loaded === null ? this.#fallback.root : this.root;
    chassis.position.y += impact.bounceMeters;
    chassis.rotation.x += impact.pitchRadians;
    chassis.rotation.z += impact.rollRadians;
  }

  resetImpact(): void {
    this.#impact.intensity = 0;
    this.#impact.ageSeconds = 1;
    this.#impact.side = 0;
    // Damage resets with the car (respawn/restart), per the Phase 12.3 spec.
    resetCarDamage(this.#damage);
    this.#applyDamagePresentation();
  }

  /** Selects the model LOD from its distance to the currently active camera. */
  updateForCamera(cameraPosition: Vector3): number | null {
    const model = this.#loaded;
    if (model === null) return null;
    this.root.updateMatrixWorld(true);
    const worldCentre = model.object.localToWorld(model.centre.clone());
    return model.updateForDistance(cameraPosition.distanceTo(worldCentre));
  }

  dispose(): void {
    this.#disposed = true;
    this.#damageLayer.dispose();
    if (this.#loaded !== null) {
      this.#loaded.dispose();
      this.#loaded = null;
    }
    if (!this.#fallbackDisposed) {
      this.#fallback.dispose();
      this.#fallbackDisposed = true;
    }
    this.#lodNodes = [];
    this.#brakeLampMaterials = [];
    this.#headlampMaterials = [];
    this.root.clear();
  }
}

/**
 * Adds warm emission only to the source model's clear front-lamp lenses. The imported model also
 * uses clear glass at the rear for reverse lamps, so local forward bounds keep those unlit.
 */
function resolveHeadlampMaterials(
  model: LoadedModel,
  gain: number,
): readonly MeshStandardMaterial[] {
  const headlampMaterials: MeshStandardMaterial[] = [];
  const modelRoot = model.object;
  modelRoot.updateWorldMatrix(true, true);
  const modelWorldInverse = modelRoot.matrixWorld.clone().invert();
  const frontLampZ = -VEHICLE_CONFIG.chassis.halfExtents[2] * 0.72;
  const lensIntensity = HEADLAMP_ACTIVE_EMISSIVE_INTENSITY * Math.max(0, Math.min(1, gain));

  modelRoot.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const bounds = new Box3().setFromObject(object).applyMatrix4(modelWorldInverse);
    if (bounds.isEmpty() || bounds.getCenter(new Vector3()).z >= frontLampZ) return;

    const sourceMaterials = Array.isArray(object.material) ? object.material : [object.material];
    const replacementMaterials = sourceMaterials.map((material) => {
      if (!(material instanceof MeshStandardMaterial) || material.name !== 'Glass - Clear') {
        return material;
      }
      const headlamp = material.clone();
      headlamp.name = 'player-headlamp-lens';
      headlamp.emissive.set(HEADLAMP_EMISSIVE_COLOR);
      headlamp.emissiveIntensity = lensIntensity;
      headlampMaterials.push(headlamp);
      return headlamp;
    });

    if (replacementMaterials.some((material, index) => material !== sourceMaterials[index])) {
      object.material = Array.isArray(object.material)
        ? replacementMaterials
        : (replacementMaterials[0] ?? object.material);
    }
  });
  return headlampMaterials;
}

/** Bind the source model's named red-glass lenses; a mismatch keeps the authored fallback visible. */
function resolveBrakeLampMaterials(model: LoadedModel): readonly MeshStandardMaterial[] {
  const materials = new Set<MeshStandardMaterial>();
  model.object.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const candidates = Array.isArray(object.material) ? object.material : [object.material];
    for (const candidate of candidates) {
      if (!REAR_LAMP_MATERIAL_NAMES.has(candidate.name)) continue;
      if (!(candidate instanceof MeshStandardMaterial)) {
        throw new Error(`hero rear-lamp material "${candidate.name}" must be a standard material`);
      }
      candidate.emissive.set(BRAKE_LAMP_EMISSIVE_COLOR);
      candidate.emissiveIntensity = BRAKE_LAMP_IDLE_INTENSITY;
      materials.add(candidate);
    }
  });
  if (materials.size === 0) {
    throw new Error('hero model is missing the named red rear-lamp materials');
  }
  return [...materials];
}

function resolveLodNodes(model: LoadedModel): readonly ModelLodNodes[] {
  const lodNodes: ModelLodNodes[] = [];
  for (const level of model.asset.levels) {
    const lodRoot = model.object.getObjectByName(level.node);
    if (lodRoot === undefined) throw new Error(`hero model is missing LOD root "${level.node}"`);

    const wheels = WHEEL_BINDINGS.map((binding) => {
      const pivotName = `wheel-${binding.key}-lod${level.level}`;
      const spinnerName = `wheel-spinner-${binding.key}-lod${level.level}`;
      const pivot = lodRoot.getObjectByName(pivotName);
      const spinner = lodRoot.getObjectByName(spinnerName);
      if (pivot === undefined || spinner === undefined || spinner.parent !== pivot) {
        throw new Error(`hero model is missing the ${binding.key} pivot/spinner in ${level.node}`);
      }
      if (pivot.children.some((child) => child.type === 'Mesh')) {
        throw new Error(`${pivotName} must remain an empty steering pivot`);
      }

      const expected = [
        binding.side * VEHICLE_CONFIG.wheels.halfTrack,
        VEHICLE_CONFIG.wheels.anchorY - VEHICLE_CONFIG.wheels.restLength,
        binding.axle === 'front' ? VEHICLE_CONFIG.wheels.frontZ : VEHICLE_CONFIG.wheels.rearZ,
      ];
      const actual = pivot.position.toArray();
      if (actual.some((value, index) => Math.abs(value - expected[index]!) > 0.012)) {
        throw new Error(`${pivotName} does not match the configured wheel centre`);
      }
      return { pivot, spinner };
    });

    const steeringName = `steering-wheel-pivot-lod${level.level}`;
    const steeringWheel = lodRoot.getObjectByName(steeringName);
    if (steeringWheel === undefined) throw new Error(`hero model is missing ${steeringName}`);
    lodNodes.push({ level: level.level, wheels, steeringWheel });
  }
  if (lodNodes.length === 0) throw new Error('hero model contains no usable LOD hierarchy');
  return lodNodes;
}
