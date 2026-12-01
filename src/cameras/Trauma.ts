import { clamp } from '../shared/math';
import { CHASE_TRAUMA_CONFIG, type TraumaConfig } from '../config/camera';

/** Camera-local shake offset in metres: x is along the view's right, y along its up. */
export interface TraumaOffset {
  x: number;
  y: number;
}

/**
 * Decaying trauma model for impact-driven camera shake (game-feel skill).
 *
 * `addImpact` turns a collision's relative closing speed into a trauma amount and ADDS it, so
 * overlapping hits compound up to a cap of 1 (a hard hit never resets a lighter one). `update`
 * decays the trauma in REAL time and derives the shake offset from summed sines at unrelated
 * rates scaled by `trauma^2` — light taps barely move, hard hits punch. When the trauma reaches
 * zero the offset and roll snap to exactly zero so the camera always returns to rest.
 *
 * This is visual-only: it writes the camera offset and roll, never the car pose, so collision
 * and aim stay in sync with the simulation. `strength` is the player's accessibility knob
 * (0 fully still, 1 full effect); the trauma still decays at 0 strength, so the model is
 * deterministic regardless of the setting.
 */
export class CameraTrauma {
  #config: TraumaConfig;
  #strength: number;
  #trauma = 0;
  #time = 0;
  readonly offset: TraumaOffset = { x: 0, y: 0 };
  /** Current shake roll in radians (0 at rest). */
  roll = 0;

  constructor(config: TraumaConfig = CHASE_TRAUMA_CONFIG, strength = 1) {
    this.#config = config;
    this.#strength = clamp(strength, 0, 1);
  }

  /** Current trauma level, 0..1 (0 when fully settled). */
  get value(): number {
    return this.#trauma;
  }

  /** Player accessibility strength, 0 (no shake) .. 1 (full). */
  set strength(value: number) {
    this.#strength = clamp(value, 0, 1);
  }

  get strength(): number {
    return this.#strength;
  }

  /**
   * Registers an impact closing speed in m/s. Below `minImpactMps` nothing is added; between the
   * min and max the amount ramps from `baseAmount` up to 1 (eased). Returns the amount added,
   * or 0 when the impact was too small to register.
   */
  addImpact(impactMps: number): number {
    const { minImpactMps, maxImpactMps, baseAmount } = this.#config;
    if (!Number.isFinite(impactMps) || impactMps <= minImpactMps) return 0;
    const span = Math.max(maxImpactMps - minImpactMps, 0.01);
    const ratio = clamp((impactMps - minImpactMps) / span, 0, 1);
    const amount = baseAmount + (1 - baseAmount) * ratio * ratio;
    this.#trauma = clamp(this.#trauma + amount, 0, 1);
    return amount;
  }

  /**
   * Decays the trauma over `deltaSeconds` of REAL (unscaled) time and recomputes the offset.
   * At rest (trauma 0, or strength 0) the offset and roll are exactly zero.
   */
  update(deltaSeconds: number): void {
    const dt = Number.isFinite(deltaSeconds) && deltaSeconds > 0 ? deltaSeconds : 0;
    if (this.#trauma <= 0) {
      this.offset.x = 0;
      this.offset.y = 0;
      this.roll = 0;
      return;
    }
    this.#trauma = Math.max(this.#trauma - this.#config.decayPerSecond * dt, 0);
    this.#time += dt;
    const shake = this.#trauma * this.#trauma * this.#strength;
    if (shake <= 0) {
      this.offset.x = 0;
      this.offset.y = 0;
      this.roll = 0;
      return;
    }
    const t = this.#time * 30;
    // Summed sines at unrelated rates: smooth, never a per-frame random buzz.
    this.offset.x = this.#config.maxOffsetMeters * shake * Math.sin(t * 1.7);
    this.offset.y = this.#config.maxVerticalOffsetMeters * shake * Math.sin(t * 2.3);
    this.roll = this.#config.maxRollRadians * shake * Math.sin(t * 1.1);
  }

  /** Clears the trauma and snaps to rest (spawn, reset, teleport). */
  reset(): void {
    this.#trauma = 0;
    this.#time = 0;
    this.offset.x = 0;
    this.offset.y = 0;
    this.roll = 0;
  }
}
