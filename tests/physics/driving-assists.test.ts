import { beforeAll, describe, expect, it } from 'vitest';
import {
  applyCarTuning,
  DEFAULT_CAR_TUNING,
  VEHICLE_CONFIG,
  type VehicleConfig,
} from '../../src/config/vehicle';
import { WORLD_CONFIG, type WorldConfig } from '../../src/config/world';
import { PhysicsWorld } from '../../src/physics/PhysicsWorld';
import { loadRapier, type RapierModule } from '../../src/physics/RapierModule';
import { NEUTRAL_ACTIONS, type VehicleActions } from '../../src/vehicles/types';
import { Car } from '../../src/vehicles/Car';

/**
 * Driver assists (Phase 18c), measured on a flat arena with the real vehicle stack. The stock
 * brakes (5600 N) sit below the tire limit, so ABS is inert at stock brake force — the ABS test
 * therefore uses an over-powered brake that would lock the wheels, so the cap is what binds.
 */
const FIXED_STEP = 1 / 60;
const OPEN_WORLD: WorldConfig = {
  ...WORLD_CONFIG,
  obstacles: [],
  ground: { ...WORLD_CONFIG.ground, size: 20000 },
};

let rapier: RapierModule;
beforeAll(async () => {
  rapier = await loadRapier();
});

interface Rig {
  readonly physics: PhysicsWorld;
  readonly car: Car;
  dispose(): void;
}

function makeRig(config: VehicleConfig): Rig {
  const physics = new PhysicsWorld({ rapier, worldConfig: OPEN_WORLD });
  const car = new Car({ rapier, physics, config, spawnPosition: [0, 1, 0], spawnYaw: 0 });
  return {
    physics,
    car,
    dispose: () => {
      car.dispose();
      physics.dispose();
    },
  };
}

function actions(overrides: Partial<VehicleActions> = {}): VehicleActions {
  return { ...NEUTRAL_ACTIONS, ...overrides };
}

function drive(rig: Rig, seconds: number, intent: VehicleActions): void {
  rig.car.setActions(intent);
  const steps = Math.max(1, Math.round(seconds / FIXED_STEP));
  for (let step = 0; step < steps; step += 1) {
    rig.physics.update(FIXED_STEP);
  }
}

/** Advances one fixed step at a time until the car reaches `mps` (or the guard runs out). */
function driveToSpeed(rig: Rig, mps: number, intent: VehicleActions, guardSeconds = 40): void {
  rig.car.setActions(intent);
  const guard = Math.round(guardSeconds / FIXED_STEP);
  for (let step = 0; step < guard && rig.car.telemetry.speedMps < mps; step += 1) {
    rig.physics.update(FIXED_STEP);
  }
}

function withAssists(abs: number, traction: number): VehicleConfig {
  return {
    ...VEHICLE_CONFIG,
    drivingAssists: { absGripFraction: abs, tractionGripFraction: traction },
  };
}

describe('driving assists (ABS + TCS)', () => {
  it('ABS softens an over-powered brake so it decelerates less than an unlocked-then-capped stop', () => {
    const strongBrakes = { ...VEHICLE_CONFIG.brakes, frontForce: 12000, rearForce: 8000 };
    const absOff = makeRig({ ...withAssists(1.0, 1.0), brakes: strongBrakes });
    const absOn = makeRig({ ...withAssists(0.6, 1.0), brakes: strongBrakes });
    for (const rig of [absOff, absOn]) {
      drive(rig, 1, NEUTRAL_ACTIONS);
      driveToSpeed(rig, 25, actions({ throttle: 1 }));
    }
    drive(absOff, 1.5, actions({ brake: 1 }));
    drive(absOn, 1.5, actions({ brake: 1 }));
    // The ABS-capped car holds more of its friction circle (the cap is lower) and thus brakes
    // less hard: after the same 1.5 s it is still moving faster than the uncapped car.
    expect(absOff.car.telemetry.speedMps).toBeGreaterThan(0);
    expect(absOn.car.telemetry.speedMps).toBeGreaterThan(absOff.car.telemetry.speedMps);
    absOff.dispose();
    absOn.dispose();
  });

  it('TCS reduces launch: a lower traction cap accelerates more slowly off the line', () => {
    const tcsOff = makeRig(withAssists(1.0, 1.0));
    const tcsOn = makeRig(withAssists(1.0, 0.85));
    for (const rig of [tcsOff, tcsOn]) {
      drive(rig, 1, NEUTRAL_ACTIONS);
      drive(rig, 2, actions({ throttle: 1 }));
    }
    // Capping the drive to 85% of the friction budget (vs the 98% circle) trims launch force, so
    // the TCS car is slower after the same 2 s of full throttle.
    expect(tcsOff.car.telemetry.speedMps).toBeGreaterThan(0);
    expect(tcsOn.car.telemetry.speedMps).toBeLessThan(tcsOff.car.telemetry.speedMps);
    tcsOff.dispose();
    tcsOn.dispose();
  });

  it('the arcade baseline engages both assists; sport disarms them', () => {
    const arcade = applyCarTuning(VEHICLE_CONFIG, { ...DEFAULT_CAR_TUNING });
    expect(arcade.drivingAssists.absGripFraction).toBeLessThan(1);
    expect(arcade.drivingAssists.tractionGripFraction).toBeLessThan(1);

    const sport = applyCarTuning(VEHICLE_CONFIG, { ...DEFAULT_CAR_TUNING, handlingMode: 'sport' });
    expect(sport.drivingAssists.absGripFraction).toBe(1);
    expect(sport.drivingAssists.tractionGripFraction).toBe(1);
  });
});
