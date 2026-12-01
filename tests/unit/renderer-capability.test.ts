import { describe, expect, it } from 'vitest';
import {
  resolveRendererBackend,
  unsupportedGraphicsMessage,
  withStartupTimeout,
  type RendererBackend,
} from '../../src/core/renderer-capability';

describe('renderer capability gate', () => {
  it('prefers WebGPU when both backends are available', () => {
    expect(resolveRendererBackend(true, true)).toBe('webgpu');
  });

  it('uses the WebGL2 fallback when only WebGL2 is available', () => {
    expect(resolveRendererBackend(false, true)).toBe('webgl2');
  });

  it('uses WebGPU when only WebGPU is available', () => {
    expect(resolveRendererBackend(true, false)).toBe('webgpu');
  });

  it('reports no usable backend when both are missing', () => {
    expect(resolveRendererBackend(false, false)).toBe('none');
  });

  it('maps every combination to a known backend', () => {
    const all: RendererBackend[] = ['webgpu', 'webgl2', 'none'];
    for (const webgpu of [true, false]) {
      for (const webgl2 of [true, false]) {
        expect(all).toContain(resolveRendererBackend(webgpu, webgl2));
      }
    }
  });

  it('offers an actionable message for the no-backend case', () => {
    const message = unsupportedGraphicsMessage();
    expect(message.length).toBeGreaterThan(20);
    expect(message).toMatch(/WebGPU/i);
    expect(message).toMatch(/WebGL2/i);
    // It tells the player what to do, not just that it failed.
    expect(message).toMatch(/Try/i);
  });
});

describe('withStartupTimeout (renderer-init watchdog)', () => {
  it('resolves with the value when the promise settles in time', async () => {
    await expect(withStartupTimeout(Promise.resolve(42), 1000, 'timeout')).resolves.toBe(42);
  });

  it('rejects with the message when the promise is slow', async () => {
    const never = new Promise(() => {}); // never settles
    await expect(withStartupTimeout(never, 20, 'renderer stalled')).rejects.toThrow(
      'renderer stalled',
    );
  });

  it('propagates the underlying rejection', async () => {
    await expect(
      withStartupTimeout(Promise.reject(new Error('boom')), 1000, 'timeout'),
    ).rejects.toThrow('boom');
  });
});
