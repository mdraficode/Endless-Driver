import { describe, expect, it } from 'vitest';
import { CameraTrauma } from '../../src/cameras/Trauma';
import type { TraumaConfig } from '../../src/config/camera';

/** A deterministic config for precise assertions (1/decay = 0.5 s to fully settle). */
const CFG: TraumaConfig = {
  decayPerSecond: 2,
  maxOffsetMeters: 1,
  maxVerticalOffsetMeters: 1,
  maxRollRadians: 1,
  minImpactMps: 0,
  maxImpactMps: 10,
  baseAmount: 0.5,
};
const FRAME = 1 / 60;

describe('CameraTrauma', () => {
  it('stays exactly at rest with no impact', () => {
    const t = new CameraTrauma(CFG);
    t.update(FRAME);
    expect(t.value).toBe(0);
    expect(t.offset.x).toBe(0);
    expect(t.offset.y).toBe(0);
    expect(t.roll).toBe(0);
  });

  it('ignores impacts at or below the minimum closing speed', () => {
    const t = new CameraTrauma({ ...CFG, minImpactMps: 3 });
    expect(t.addImpact(3)).toBe(0);
    expect(t.addImpact(1)).toBe(0);
    expect(t.value).toBe(0);
  });

  it('adds more trauma for harder impacts, saturating at the max', () => {
    const soft = new CameraTrauma(CFG);
    const mid = new CameraTrauma(CFG);
    const hard = new CameraTrauma(CFG);
    soft.addImpact(2);
    mid.addImpact(5);
    hard.addImpact(10);
    expect(soft.value).toBeLessThan(mid.value);
    expect(mid.value).toBeLessThan(hard.value);
    // A max-speed impact saturates: the returned amount is 1 and the trauma caps at 1.
    expect(hard.addImpact(10)).toBeCloseTo(1, 6);
    expect(hard.value).toBe(1);
  });

  it('accumulates overlapping hits up to the cap instead of resetting', () => {
    const t = new CameraTrauma(CFG);
    t.addImpact(5); // 0.5 + 0.5*0.25 = 0.625
    expect(t.value).toBeCloseTo(0.625, 6);
    t.addImpact(5); // 0.625 + 0.625 -> clamped to 1
    expect(t.value).toBe(1);
  });

  it('offset stays within the configured peaks while shaking', () => {
    const t = new CameraTrauma(CFG);
    t.addImpact(10); // trauma 1
    for (let i = 0; i < 40 && t.value > 0; i++) {
      t.update(FRAME);
      expect(Math.abs(t.offset.x)).toBeLessThanOrEqual(CFG.maxOffsetMeters + 1e-9);
      expect(Math.abs(t.offset.y)).toBeLessThanOrEqual(CFG.maxVerticalOffsetMeters + 1e-9);
      expect(Math.abs(t.roll)).toBeLessThanOrEqual(CFG.maxRollRadians + 1e-9);
    }
  });

  it('decays in real time and returns exactly to rest within ~1/decay', () => {
    const t = new CameraTrauma(CFG);
    // Fire twice 30 ms apart, as the game-feel verification recipe prescribes.
    t.addImpact(10);
    t.update(0.03);
    t.addImpact(10);
    expect(t.value).toBeGreaterThan(0);

    let frames = 0;
    let previous = t.value;
    const settleTimeSeconds = 1 / CFG.decayPerSecond;
    const budgetFrames = Math.ceil(settleTimeSeconds / FRAME) + 6; // generous discrete-step budget
    while (t.value > 0 && frames < budgetFrames) {
      t.update(FRAME);
      frames++;
      // Trauma is monotonically non-increasing between impacts.
      expect(t.value).toBeLessThanOrEqual(previous + 1e-12);
      previous = t.value;
    }
    expect(frames).toBeLessThan(budgetFrames);
    expect(t.value).toBe(0);
    expect(t.offset.x).toBe(0);
    expect(t.offset.y).toBe(0);
    expect(t.roll).toBe(0);
  });

  it('produces no visible shake at zero strength, but still decays the trauma', () => {
    const t = new CameraTrauma(CFG);
    t.strength = 0;
    t.addImpact(10);
    t.update(FRAME);
    expect(t.offset.x).toBe(0);
    expect(t.offset.y).toBe(0);
    expect(t.roll).toBe(0);
    // The trauma still decays, so the model is deterministic regardless of the setting.
    expect(t.value).toBeLessThan(1);
  });

  it('clamps the strength setter to the 0..1 range', () => {
    const t = new CameraTrauma(CFG);
    t.strength = 4;
    expect(t.strength).toBe(1);
    t.strength = -2;
    expect(t.strength).toBe(0);
  });

  it('reset clears the trauma and snaps to rest immediately', () => {
    const t = new CameraTrauma(CFG);
    t.addImpact(10);
    t.update(FRAME);
    expect(t.value).toBeGreaterThan(0);
    t.reset();
    expect(t.value).toBe(0);
    expect(t.offset.x).toBe(0);
    expect(t.offset.y).toBe(0);
    expect(t.roll).toBe(0);
  });
});
