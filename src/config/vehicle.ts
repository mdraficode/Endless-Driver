/**
 * Phase 2 vehicle tuning.
 *
 * All handling numbers live here, never inline in the controller, so handling can be tuned
 * (and regression-tested) without touching simulation code. The selected target is forgiving arcade:
 * a 1200 kg rear-drive car that accelerates, brakes and corners plausibly while remaining predictable
 * under ordinary steering and easy to recover when the rear steps out.
 *
 * Loads and forces are in SI units. Forward is -Z, up is +Y, right is +X (see docs/ARCHITECTURE.md).
 */
import wheelMeasurements from './vehicle-wheels.json';

export interface ChassisConfig {
  /** Collision box half extents (x, y, z) in meters; the body origin is the box center. */
  readonly halfExtents: readonly [number, number, number];
  readonly mass: number;
  /** Center of mass offset from the body origin, in body space. Lower = more stable. */
  readonly centerOfMass: readonly [number, number, number];
  /** Multipliers on the box-derived principal inertia (pitch, yaw, roll). */
  readonly inertiaScale: readonly [number, number, number];
  readonly linearDamping: number;
  readonly angularDamping: number;
  /** Continuous collision detection; prevents tunneling at high speed. */
  readonly ccd: boolean;
  /** Automatic reset if the car falls out of the arena. */
  readonly outOfBoundsY: number;
}

export interface WheelConfig {
  readonly radius: number;
  readonly width: number;
  readonly halfTrack: number;
  /** Front axle z in body space (negative is forward). */
  readonly frontZ: number;
  /** Rear axle z in body space. */
  readonly rearZ: number;
  /** Suspension anchor height in body space. */
  readonly anchorY: number;
  /** Uncompressed suspension length from anchor to wheel center. */
  readonly restLength: number;
  /** Hard travel limits; the wheel is clamped into this range. */
  readonly minLength: number;
  readonly maxLength: number;
  readonly stiffness: number;
  readonly compressionDamping: number;
  readonly reboundDamping: number;
  /** Per-wheel suspension force ceiling. */
  readonly maxForce: number;
  /** Anti-roll bar stiffness per axle in N/m of compression difference. */
  readonly antiRollStiffness: number;
  /**
   * Damper blow-off speed (m/s of compression velocity): damping force saturates
   * beyond it instead of growing linearly, so landing from a crest cannot produce a
   * 20 kN one-step spike. Real dampers blow off for the same reason.
   */
  readonly dampingBlowoffSpeed: number;
  /**
   * Time constant (s) for smoothing the measured compression before the spring sees
   * it: triangulated ground makes the raw measurement step at facet edges, and a
   * 30 ms lag removes the steps without making real bumps feel soft.
   */
  readonly compressionSmoothingSeconds: number;
  /**
   * Maximum rate of change of suspension force (N/s). A force that cannot change
   * faster than this cannot kick the chassis in a single step, however hard the
   * landing; real damper/spring stacks have the same effective limit.
   */
  readonly maxForceRatePerSecond: number;
}

export interface TireConfig {
  /** Peak friction coefficient on dry asphalt. */
  readonly frictionCoefficient: number;
  /** Load sensitivity: fraction of grip lost when load doubles (0.12 = -12%). */
  readonly loadSensitivity: number;
  /**
   * Pacejka-style magic formula coefficients for lateral force.
   *
   * `lateralCurvature` (E) must stay well below 1: as E approaches 1 the formula degenerates into
   * a curve with no peak at all, so the tire would keep gaining grip with slip angle and could
   * never break away — the opposite of the drift behaviour this game is built around. At E = 0.15
   * the lateral force peaks near 10 degrees of slip and retains roughly 80% of peak at 45 degrees,
   * which is the "bite, slide, and recover" shape a sim-cade car needs.
   */
  readonly lateralStiffness: number;
  readonly lateralShape: number;
  readonly lateralCurvature: number;
  /** Speed used as the slip-angle denominator floor, preventing noise at low speed. */
  readonly slipAngleReferenceSpeed: number;
  /**
   * Tire relaxation length in metres: lateral force builds over this much rolling
   * distance instead of appearing instantly. Real tires do this; in the model it is
   * also the filter that stops per-step load spikes on faceted ground from kicking
   * the chassis sideways dozens of times a second.
   */
  readonly relaxationLengthMeters: number;
  /** Rear grip multiplier while the handbrake is held. */
  readonly handbrakeGripScale: number;
  /** Rolling resistance as a fraction of wheel load. */
  readonly rollingResistance: number;
  /** Fraction of the friction circle reserved before longitudinal force saturates. */
  readonly longitudinalSaturation: number;
  /** Below this speed with no throttle, velocity is actively damped to stop creep. */
  readonly holdSpeed: number;
  readonly holdDamping: number;
}

export interface DrivetrainConfig {
  readonly idleRpm: number;
  readonly maxRpm: number;
  readonly shiftUpRpm: number;
  readonly shiftDownRpm: number;
  readonly gearRatios: readonly number[];
  readonly reverseRatio: number;
  readonly finalDrive: number;
  readonly efficiency: number;
  /** Engine torque curve as (rpm, Nm) points; interpolated linearly. */
  readonly torqueCurve: readonly (readonly [number, number])[];
  /** Seconds for delivered drive force to reach the requested force. */
  readonly responseSeconds: number;
  readonly shiftDurationSeconds: number;
  /** Drive force multiplier while shifting. */
  readonly shiftTorqueFactor: number;
  /** Car speed below which holding brake engages reverse. */
  readonly reverseEngageSpeed: number;
  /** Time the brake must be held before reverse engages. */
  readonly reverseEngageSeconds: number;
  /** Drivetrain layout; rear-drive keeps the car loose and drift-friendly. */
  readonly drivenWheels: 'rear' | 'all';
}

/**
 * Electronic stability assist (sim-cade, always on except during handbrake drifts).
 *
 * The assist damps the car's yaw rate toward the rate the steering is actually asking
 * for (bicycle model, capped by the tires' cornering budget). It does not steer the
 * car and it cannot create grip; it removes the excess rotation that turns a slide
 * into a spin, which is exactly the assistance every accessible arcade-sim ships.
 */
export interface StabilityConfig {
  /** How aggressively yaw error is corrected, per second (error fraction removed). */
  readonly yawResponsePerSecond: number;
  /** Below this forward speed (m/s) the assist stays out of parking-speed manoeuvres. */
  readonly minSpeedMps: number;
  /**
   * Extra gravity (as a fraction of g) applied while fully airborne at speed. Crests
   * at 140 km/h launch any honest suspension; extra fall gravity shortens the flight
   * and lands the car sooner and flatter instead of floating into a spin.
   */
  readonly airborneGravityScale: number;
}

export interface BrakeConfig {
  readonly frontForce: number;
  readonly rearForce: number;
  readonly handbrakeForce: number;
}

/**
 * Steering geometry and authority. Rate limiting and input smoothing are NOT here: they are
 * digital-input concerns and live in `config/input.ts`.
 */
export interface SteeringConfig {
  /** Absolute steering-angle ceiling at the road wheels, in radians. */
  readonly maxAngle: number;
  /** Floor for the speed-scaled limit, so the car can always make small corrections. */
  readonly minAngle: number;
  /**
   * Cornering budget used to derive the speed-scaled steering limit, as a multiple of the tire's
   * friction limit (1.2 = ask for 20% more lateral acceleration than the tires can deliver).
   *
   * Steady-state cornering needs a wheel angle of `atan(wheelbase * a / v^2)`, which falls off with
   * the square of speed. Deriving the limit from that budget — instead of a hand-tuned linear
   * falloff — keeps full steering lock at the tire's limit at every speed, so a keyboard player
   * holding full lock corners on the edge rather than plowing straight on with saturated tires.
   */
  readonly gripBudgetFactor: number;
  /**
   * Extra steering authority per radian of chassis slip angle, on top of the cornering budget.
   *
   * Without it, a slide could not be caught: the wheel angle needed to point the front tires along
   * the direction of travel grows with the slip angle, so a fixed speed-based limit would make
   * counter-steering impossible and every drift a spin.
   */
  readonly slipReliefFactor: number;
  /** Ackermann-style inner-wheel bias; 0 disables. */
  readonly ackermann: number;
}

export interface AeroConfig {
  /** Downforce in newtons per (m/s)^2 of speed, split evenly across the wheels. */
  readonly downforceCoefficient: number;
  /** Aerodynamic drag in newtons per (m/s)^2. */
  readonly dragCoefficient: number;
}

export interface SpawnConfig {
  readonly position: readonly [number, number, number];
  /** Yaw in radians. */
  readonly yaw: number;
}

/**
 * Driver assists (physics-tuning). Both cap a wheel's longitudinal force demand to a fraction
 * of its friction limit so the tire stays just below the friction-circle peak, reserving lateral
 * grip:
 * - **ABS** modulates the brakes so a hard stop keeps the wheels rotating (steerable), not locked.
 * - **TCS** modulates the drive so a hard launch limits wheelspin and keeps the circle for steering.
 * A value of `1.0` disables the assist (the wheel may reach the full friction limit). The
 * friction-circle clamp still applies on top, so these are *tighter* ceilings, not the only cap.
 */
export interface DrivingAssistsConfig {
  /** ABS: brakes are held below this fraction of the friction limit. 1.0 disables ABS. */
  readonly absGripFraction: number;
  /** TCS: drive is held below this fraction of the friction limit. 1.0 disables TCS. */
  readonly tractionGripFraction: number;
}

export interface VehicleConfig {
  readonly chassis: ChassisConfig;
  readonly wheels: WheelConfig;
  readonly tires: TireConfig;
  readonly drivetrain: DrivetrainConfig;
  readonly brakes: BrakeConfig;
  readonly steering: SteeringConfig;
  readonly stability: StabilityConfig;
  readonly drivingAssists: DrivingAssistsConfig;
  readonly aero: AeroConfig;
  readonly spawn: SpawnConfig;
}

/**
 * Phase 12.1 — player-facing handling.
 *
 * Three named handling modes set the character of the car (how much the
 * electronics help, how the tires respond); the tuning sliders fine-tune the
 * powerplant, suspension, tires and brakes around the mode. `VEHICLE_CONFIG`
 * is the arcade baseline — the arcade mode overrides nothing, so the shipped
 * feel is exactly the tuned arcade defaults.
 *
 * Tuning NEVER touches mass, center of mass, inertia or the collision shape
 * (those are baked into the Rapier body at spawn); everything else is live.
 */
export type HandlingMode = 'arcade' | 'balanced' | 'sport';

export interface CarTuning {
  readonly handlingMode: HandlingMode;
  /** Engine torque scale (0.90–1.25). */
  readonly powerScale: number;
  /** Ride height offset in metres (−0.02 … +0.02). */
  readonly rideHeightOffsetMeters: number;
  /** Suspension spring stiffness scale (0.75–1.25). */
  readonly stiffnessScale: number;
  /** Compression damper scale (0.75–1.25). */
  readonly compressionDampingScale: number;
  /** Rebound damper scale (0.75–1.25). */
  readonly reboundDampingScale: number;
  /** Tire grip (friction coefficient) scale (0.85–1.15). */
  readonly gripScale: number;
  /** Front share of total brake force (0.40–0.60); the total stays constant. */
  readonly frontBrakeBias: number;
}

/** Bounds are mirrored by the pause-menu sliders and the preference validator. */
export const CAR_TUNING_LIMITS = {
  powerScale: { min: 0.9, max: 1.25, step: 0.05 },
  rideHeightOffsetMeters: { min: -0.02, max: 0.02, step: 0.005 },
  stiffnessScale: { min: 0.75, max: 1.25, step: 0.05 },
  compressionDampingScale: { min: 0.75, max: 1.25, step: 0.05 },
  reboundDampingScale: { min: 0.75, max: 1.25, step: 0.05 },
  gripScale: { min: 0.85, max: 1.15, step: 0.05 },
  frontBrakeBias: { min: 0.4, max: 0.6, step: 0.05 },
} as const;

export const DEFAULT_CAR_TUNING: Readonly<CarTuning> = {
  handlingMode: 'arcade',
  powerScale: 1,
  rideHeightOffsetMeters: 0,
  stiffnessScale: 1,
  compressionDampingScale: 1,
  reboundDampingScale: 1,
  gripScale: 1,
  frontBrakeBias: 0.6, // matches the shipped 3400/2200 split (≈60.7 % front, rounded to a step)
};

/**
 * Per-mode overrides on top of the arcade baseline. Absolute values, not scales:
 * the tuning sliders multiply the mode's numbers, so a sport setup with +25 %
 * stiffness is the sport chassis, not 125 % of arcade.
 *
 * Character targets (measured by the handling-mode telemetry suite):
 * - arcade: most electronic help (fastest spin recovery), roundest tire response.
 * - balanced: the middle — less yaw damping, a bit more peak grip.
 * - sport: least help (the driver catches slides), sharpest tire response,
 *   most downforce and the stiffest chassis — highest skidpad, slowest recovery.
 */
const HANDLING_MODE_PROFILES: Readonly<
  Record<
    HandlingMode,
    {
      readonly steering: Readonly<Partial<SteeringConfig>>;
      readonly stability: Readonly<Partial<StabilityConfig>>;
      readonly drivingAssists: Readonly<Partial<DrivingAssistsConfig>>;
      readonly tires: Readonly<Partial<TireConfig>>;
      readonly wheels: Readonly<Partial<WheelConfig>>;
      readonly aero: Readonly<Partial<AeroConfig>>;
    }
  >
> = {
  // arcade: full electronic help — ABS and TCS both actively modulate the wheels.
  arcade: { steering: {}, stability: {}, drivingAssists: {}, tires: {}, wheels: {}, aero: {} },
  balanced: {
    steering: { gripBudgetFactor: 1.18, slipReliefFactor: 0.55 },
    stability: { yawResponsePerSecond: 3.4 },
    // Less intervention: the wheels may run closer to the limit before the electronics bite.
    drivingAssists: { absGripFraction: 0.96, tractionGripFraction: 0.99 },
    tires: { lateralStiffness: 10.2, relaxationLengthMeters: 0.38 },
    wheels: {
      stiffness: 36000,
      compressionDamping: 3300,
      reboundDamping: 3900,
      antiRollStiffness: 15500,
    },
    aero: { downforceCoefficient: 2.8 },
  },
  sport: {
    steering: { gripBudgetFactor: 1.12, slipReliefFactor: 0.38 },
    stability: { yawResponsePerSecond: 2.4 },
    // No electronic help: the driver gets the full friction circle (no ABS/TCS capping).
    drivingAssists: { absGripFraction: 1, tractionGripFraction: 1 },
    tires: { lateralStiffness: 11, lateralShape: 1.7, relaxationLengthMeters: 0.3 },
    wheels: {
      stiffness: 39000,
      compressionDamping: 3600,
      reboundDamping: 4300,
      antiRollStiffness: 17000,
    },
    aero: { downforceCoefficient: 3.3, dragCoefficient: 1.05 },
  },
};

export const HANDLING_MODE_LABELS: Readonly<Record<HandlingMode, string>> = {
  arcade: 'Arcade — the electronics catch you; the easiest setup',
  balanced: 'Balanced — less help, more grip; a fairer fight',
  sport: 'Sport — minimal help, sharpest response; you catch the slides',
};

/**
 * Builds the fully resolved vehicle config for a handling mode + tuning. Pure:
 * the same inputs always produce the same config (determinism contract), and
 * the base config is never mutated.
 */
export function applyCarTuning(
  base: Readonly<VehicleConfig>,
  tuning: Readonly<CarTuning>,
): VehicleConfig {
  const profile = HANDLING_MODE_PROFILES[tuning.handlingMode];
  const wheels = profile?.wheels ?? {};
  const tires = profile?.tires ?? {};
  const totalBrake = base.brakes.frontForce + base.brakes.rearForce;
  return {
    ...base,
    wheels: {
      ...base.wheels,
      ...wheels,
      restLength: base.wheels.restLength + tuning.rideHeightOffsetMeters,
      stiffness: (wheels.stiffness ?? base.wheels.stiffness) * tuning.stiffnessScale,
      compressionDamping:
        (wheels.compressionDamping ?? base.wheels.compressionDamping) *
        tuning.compressionDampingScale,
      reboundDamping:
        (wheels.reboundDamping ?? base.wheels.reboundDamping) * tuning.reboundDampingScale,
    },
    tires: {
      ...base.tires,
      ...tires,
      frictionCoefficient: base.tires.frictionCoefficient * tuning.gripScale,
    },
    drivetrain: {
      ...base.drivetrain,
      torqueCurve: base.drivetrain.torqueCurve.map(
        ([rpm, torque]) => [rpm, torque * tuning.powerScale] as const,
      ),
    },
    brakes: {
      ...base.brakes,
      frontForce: totalBrake * tuning.frontBrakeBias,
      rearForce: totalBrake * (1 - tuning.frontBrakeBias),
    },
    steering: { ...base.steering, ...(profile?.steering ?? {}) },
    stability: { ...base.stability, ...(profile?.stability ?? {}) },
    drivingAssists: { ...base.drivingAssists, ...(profile?.drivingAssists ?? {}) },
    aero: { ...base.aero, ...(profile?.aero ?? {}) },
  };
}

export const VEHICLE_CONFIG: VehicleConfig = {
  chassis: {
    halfExtents: [0.9, 0.35, 2.05],
    mass: 1200,
    centerOfMass: [0, -0.05, 0],
    inertiaScale: [1, 1, 1],
    linearDamping: 0,
    angularDamping: 0.35,
    ccd: true,
    outOfBoundsY: -20,
  },
  wheels: {
    // Shared with the offline hero-car alignment pipeline; one source of truth for wheel geometry.
    ...wheelMeasurements,
    minLength: 0.12,
    maxLength: 0.5,
    stiffness: 33000,
    compressionDamping: 3000,
    reboundDamping: 3600,
    maxForce: 22000,
    antiRollStiffness: 14000,
    dampingBlowoffSpeed: 2.2,
    compressionSmoothingSeconds: 0.03,
    maxForceRatePerSecond: 420_000,
  },
  tires: {
    frictionCoefficient: 1.25,
    loadSensitivity: 0.12,
    lateralStiffness: 9.5,
    lateralShape: 1.55,
    lateralCurvature: 0.15,
    slipAngleReferenceSpeed: 1.5,
    relaxationLengthMeters: 0.45,
    handbrakeGripScale: 0.58,
    rollingResistance: 0.015,
    longitudinalSaturation: 0.98,
    holdSpeed: 0.6,
    holdDamping: 4200,
  },
  drivetrain: {
    idleRpm: 900,
    maxRpm: 7200,
    shiftUpRpm: 6300,
    shiftDownRpm: 2800,
    gearRatios: [3.15, 2.05, 1.5, 1.15, 0.94, 0.78],
    reverseRatio: 3.4,
    finalDrive: 3.7,
    efficiency: 0.9,
    torqueCurve: [
      [1000, 230],
      [2000, 340],
      [3000, 405],
      [4200, 420],
      [5000, 395],
      [6000, 330],
      [6800, 250],
      [7200, 120],
    ],
    responseSeconds: 0.12,
    shiftDurationSeconds: 0.22,
    shiftTorqueFactor: 0.15,
    reverseEngageSpeed: 0.8,
    reverseEngageSeconds: 0.25,
    drivenWheels: 'rear',
  },
  brakes: {
    frontForce: 3400,
    rearForce: 2200,
    handbrakeForce: 2600,
  },
  stability: {
    yawResponsePerSecond: 4.2,
    minSpeedMps: 4,
    airborneGravityScale: 0.6,
  },
  steering: {
    maxAngle: 0.55,
    minAngle: 0.015,
    gripBudgetFactor: 1.25,
    slipReliefFactor: 0.7,
    ackermann: 0.25,
  },
  // Arcade baseline: ABS actively modulates the brakes; TCS trims the drive just below the
  // friction-circle peak (reserving lateral grip off the line without masking the power slider).
  drivingAssists: { absGripFraction: 0.92, tractionGripFraction: 0.97 },
  aero: {
    downforceCoefficient: 2.4,
    dragCoefficient: 1,
  },
  spawn: {
    position: [0, 0.7, 0],
    yaw: 0,
  },
};
