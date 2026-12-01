/**
 * Renderer capability gate — surfaced by user-level (Playwright) testing: the 3D scene needs
 * either WebGPU or three.js's WebGL2 fallback. When *neither* is available (old browsers,
 * 3D disabled, or a headless/no-GPU environment), `WebGPURenderer.init()` stalls and the
 * player is stranded on the loading screen with no error. We probe up front and fail fast with
 * an actionable message instead.
 *
 * `resolveRendererBackend` is pure (unit-tested); `probeRendererCapability` reads the live
 * browser; `unsupportedGraphicsMessage` is the player-facing copy for the no-backend case.
 */

/** The backend the renderer would use, in preference order. `'none'` = cannot render. */
export type RendererBackend = 'webgpu' | 'webgl2' | 'none';

export interface RendererCapability {
  readonly webgpu: boolean;
  readonly webgl2: boolean;
  readonly backend: RendererBackend;
}

/** Pure: pick the usable backend (WebGPU preferred, then the WebGL2 fallback, else none). */
export function resolveRendererBackend(webgpu: boolean, webgl2: boolean): RendererBackend {
  if (webgpu) return 'webgpu';
  if (webgl2) return 'webgl2';
  return 'none';
}

/** Pure: player-facing message for the "no usable backend" case. */
export function unsupportedGraphicsMessage(): string {
  return (
    'Your browser cannot create a 3D graphics context (WebGPU or WebGL2). ' +
    'Try a recent version of Chrome, Edge, or Safari, and turn on hardware acceleration.'
  );
}

/**
 * Upper bound for the renderer device/backend build. A real device builds this in a few seconds;
 * if it runs past this the init has stalled (no usable hardware acceleration, or a hung
 * software backend) and we surface an error instead of leaving the player on an infinite
 * loading screen. Generous on purpose so a merely *slow* device is never false-positived.
 */
export const RENDERER_STARTUP_TIMEOUT_MS = 60_000;

/**
 * Resolves with the promise's value, or rejects with an `Error(message)` if it takes longer than
 * `ms`. Rejects with the underlying error if the promise itself rejects (the timer is cleared
 * either way). Pure — no dependency on the renderer.
 */
export function withStartupTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Reads the live renderer capability from the browser, so we can fail fast (with an actionable
 * message) before handing off to `WebGPURenderer.init()`, which stalls when no backend works.
 *
 * Both probes are defensive: a throwing/blocked call is treated as "not available" rather than
 * crashing startup. The WebGPU probe is async because the *object* `navigator.gpu` can exist on
 * secure origins while no adapter is actually available (headless / software builds expose the
 * API but `requestAdapter()` resolves to null) — so we must await a real adapter, not just check
 * for the object.
 */
export async function probeRendererCapability(): Promise<RendererCapability> {
  const webgl2 = detectWebGL2();
  const webgpu = await detectWebGPU();
  return { webgpu, webgl2, backend: resolveRendererBackend(webgpu, webgl2) };
}

/** True when the browser can create a WebGL2 context (three.js's fallback backend). */
function detectWebGL2(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return !!document.createElement('canvas').getContext('webgl2');
  } catch {
    return false;
  }
}

/** True when a WebGPU adapter is actually available (the API object alone is not enough). */
async function detectWebGPU(): Promise<boolean> {
  try {
    const gpu =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { gpu?: { requestAdapter?(): Promise<unknown> } }).gpu
        : undefined;
    if (typeof gpu?.requestAdapter !== 'function') return false;
    const adapter = await gpu.requestAdapter();
    return adapter !== null;
  } catch {
    return false;
  }
}
