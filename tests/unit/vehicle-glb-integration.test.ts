/**
 * Phase 19b — the model pipeline end-to-end against the real built GLBs.
 *
 * Runs the genuine app code path (`loadModelAsset` → GLTFLoader + meshopt decode →
 * `createLoadedModel` → `PlayerCarVisual.load` → the strict LOD / wheel-pivot / spinner /
 * steering / lamp-material validation) on the files `scripts/build-vehicle-models.mjs`
 * actually wrote. The texture-less vehicles (SUV, pickup) decode fully in Node: no KTX2
 * transcoder workers are needed, and the meshopt decoder is self-contained WASM. The
 * eleven textured vehicles take the identical path in the browser (their files are covered
 * by the `assets:verify` decode gate + the GLB contract checks); a fake renderer keeps
 * KTX2Loader from probing a GPU it does not have. The Atelier GT now carries a baked PBR
 * set (baseColor + metallicRoughness + normal as KTX2), so in Node its KTX2 textures
 * resolve to 1x1 placeholders — the geometry, LOD hierarchy, and the strict wheel/steering
 * contract still run through the genuine pipeline unchanged.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataTexture, SRGBColorSpace } from 'three';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC_DIR = join(ROOT, 'public');

const MIME: Record<string, string> = {
  '.glb': 'model/gltf-binary',
  '.json': 'application/json',
};

let server: Server;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);
let originalKtx2Load: ((...args: unknown[]) => unknown) | undefined;

/** Serves the built `public/` directory over loopback, exactly like the preview does. */
beforeAll(async () => {
  // Node has no `self`, but `GLTFLoader` reads `self.URL` for every image source (the
  // texture-less vehicles never reach that line, which is why they load in Node as-is).
  (globalThis as Record<string, unknown>).self = globalThis;
  // The KTX2 transcoder is browser-only (Web Worker + a transcoder-file fetch), so resolve each
  // KTX2 texture as a 1x1 placeholder. The geometry, LOD hierarchy, and the meshopt contract
  // still run through the genuine `loadModelAsset` pipeline; the KTX2 containers themselves are
  // structurally verified by `assets:verify` — the same split the textured vehicles use.
  const ktx2Proto = KTX2Loader.prototype as unknown as { load?: (...args: unknown[]) => unknown };
  originalKtx2Load = ktx2Proto.load as (...args: unknown[]) => unknown;
  ktx2Proto.load = function (this: unknown, ...args: unknown[]) {
    const onLoad = args[1] as ((t: unknown) => void) | undefined;
    const texture = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    texture.colorSpace = SRGBColorSpace;
    onLoad?.(texture);
    return this;
  };
  server = createServer((req, res) => {
    void (async () => {
      try {
        const file = join(PUBLIC_DIR, decodeURIComponent((req.url ?? '/').slice(1)));
        const data = await readFile(file);
        const dot = file.lastIndexOf('.');
        res.setHeader('content-type', MIME[file.slice(dot)] ?? 'application/octet-stream');
        res.end(data);
      } catch {
        res.statusCode = 404;
        res.end('not found');
      }
    })();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  // The app resolves its runtime asset URLs relatively (like a browser does). Node's fetch
  // has no document base to resolve against, so route relative `assets/...` requests at the
  // local server. Every other URL goes to the real network untouched.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('assets/') || url.startsWith('/assets/')) {
      return realFetch(new URL(url.replace(/^\//, ''), baseUrl).href, init);
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (originalKtx2Load !== undefined) {
    (KTX2Loader.prototype as unknown as { load: unknown }).load = originalKtx2Load;
  }
  await new Promise<void>((done) => server.close(() => done()));
});

/**
 * The minimal renderer surface `KTX2Loader.detectSupport` reads (WebGL2 branch): no
 * compression extensions, so the transcoder is never configured for a format.
 */
const nodeRenderer = {
  isWebGPURenderer: false,
  extensions: {
    has: () => false,
    get: () => null,
  },
  capabilities: { maxTextureSize: 16384 },
} as unknown as object;

describe('Phase 19b — GLB vehicles through the full runtime pipeline', () => {
  for (const id of ['vehicle-suv', 'vehicle-pickup-truck', 'vehicle-atelier-gt-coupe'] as const) {
    it(`${id}: manifest → fetch → meshopt decode → LOD → wheel/steering/lamp binding`, async () => {
      const { loadModelAsset } = await import('../../src/assets/ModelAsset');
      const { PlayerCarVisual } = await import('../../src/vehicles/PlayerCarVisual');

      // GLTFLoader.parse needs a raw ArrayBuffer (the GLB magic check), not a Uint8Array.
      const buffer = await readFile(join(PUBLIC_DIR, 'assets/models', `${id}.glb`));
      const bytes = buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength,
      ) as ArrayBuffer;
      const model = await loadModelAsset({
        renderer: nodeRenderer,
        assetId: id,
        url: `${baseUrl}/assets/manifest.json`,
        bytes,
      });
      expect(model, `model asset ${id} should load`).not.toBeNull();
      expect(model!.asset.id).toBe(id);
      // All three LOD levels resolve from the manifest's pipeline.lods.
      expect(model!.asset.levels).toHaveLength(3);

      // The player-visual load re-validates the strict runtime contract: empty steering
      // pivots at the exact physics wheel centres, spinner children, per-LOD steering pivots,
      // and the lamp materials by name. A contract break throws and fails the test.
      const visual = new PlayerCarVisual(id as never);
      await expect(visual.load(nodeRenderer)).resolves.toBe(true);
      expect(visual.isHeroModelLoaded).toBe(true);

      // The cockpit seat is derived from the measured RHD steering pivot [0.2, 0.45, -0.8].
      const eye = visual.cockpitEyeAnchor;
      expect(eye[0]).toBeCloseTo(0.2, 5);
      expect(eye[1]).toBeCloseTo(0.45 + 0.17, 5);
      expect(eye[2]).toBeCloseTo(-0.8 + 0.28, 5);
      visual.dispose();
    }, 60_000);
  }

  it('a procedural model never downloads or binds a GLB', async () => {
    const { PlayerCarVisual, isGlbPlayerCarModel } =
      await import('../../src/vehicles/PlayerCarVisual');
    expect(isGlbPlayerCarModel('kaminari-gt-roadster')).toBe(false);
    const visual = new PlayerCarVisual('kaminari-gt-roadster');
    await expect(visual.load(nodeRenderer)).resolves.toBe(false);
    expect(visual.isHeroModelLoaded).toBe(false);
    visual.dispose();
  });

  it('every GLB player-car model id is a manifest asset (the model id IS the asset id)', async () => {
    const { GLB_PLAYER_CAR_MODELS } = await import('../../src/vehicles/PlayerCarVisual');
    const manifestText = await readFile(join(PUBLIC_DIR, 'assets/manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestText) as { assets: { id: string; kind: string }[] };
    const modelAssetIds = new Set(
      manifest.assets.filter((a) => a.kind === 'model').map((a) => a.id),
    );
    for (const model of GLB_PLAYER_CAR_MODELS) {
      if (model === 'generic-sport-coupe') {
        expect(modelAssetIds.has('hero-car-mmc-generic-sport-coupe')).toBe(true);
        continue;
      }
      expect(modelAssetIds.has(model), `${model} must be a manifest model asset`).toBe(true);
    }
  });
});
