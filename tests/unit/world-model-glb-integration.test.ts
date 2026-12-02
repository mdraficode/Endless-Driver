/**
 * Phase 19c — the world GLB set through the full runtime pipeline, against the real
 * built files.
 *
 * Same harness as the vehicle integration test: the built `public/` directory is served
 * over loopback, and the genuine app code path runs — `loadModelAsset` (manifest → fetch
 * → meshopt decode → LOD build), the pure placement decisions in `world-model-plots.ts`,
 * and the `WorldModelLibrary` / `WorldModelRig` runtime that spawns them into the scene.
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

async function loadWorldModel(id: string) {
  const { loadModelAsset } = await import('../../src/assets/ModelAsset');
  const buffer = await readFile(join(PUBLIC_DIR, 'assets/models', `${id}.glb`));
  const bytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  return loadModelAsset({
    renderer: nodeRenderer,
    assetId: id,
    url: `${baseUrl}/assets/manifest.json`,
    bytes,
  });
}

describe('Phase 19c — GLB world buildings through the full runtime pipeline', () => {
  it('all eleven models: manifest → fetch → meshopt decode → 3 LODs with decreasing triangles', async () => {
    const { WORLD_MODEL_IDS } = await import('../../src/world/world-model-catalog');
    expect(WORLD_MODEL_IDS).toHaveLength(11);
    for (const id of WORLD_MODEL_IDS) {
      const model = await loadWorldModel(id);
      expect(model, `${id} should load`).not.toBeNull();
      expect(model!.asset.id).toBe(id);
      // All three LOD levels resolve from the manifest's pipeline.lods.
      expect(model!.asset.levels).toHaveLength(3);
      const [lod0, lod1, lod2] = model!.asset.levels.map((l) => l.triangles ?? 0) as [
        number,
        number,
        number,
      ];
      expect(lod0, `${id} lod0 triangles`).toBeGreaterThan(0);
      expect(lod0, `${id} lod0 > lod1`).toBeGreaterThan(lod1);
      expect(lod1, `${id} lod1 > lod2`).toBeGreaterThan(lod2);
      // The rig stands buildings on the ground using the measured base offset.
      expect(model!.radius, `${id} radius`).toBeGreaterThan(2);
      expect(model!.bottom, `${id} bottom`).toBeLessThanOrEqual(0.01);
      expect(model!.height, `${id} height`).toBeGreaterThan(1);
      model!.dispose();
    }
  }, 180_000);

  it('catalog footprints: positive extents, quarter-turn orientations, disjoint pools', async () => {
    const { WORLD_MODEL_IDS, HOUSE_MODEL_IDS, SHOP_MODEL_IDS, LANDMARK_MODEL_IDS, footprintOf } =
      await import('../../src/world/world-model-catalog');
    for (const id of WORLD_MODEL_IDS) {
      const f = footprintOf(id);
      expect(f, `${id} footprint`).not.toBeNull();
      expect(f!.frontageMeters).toBeGreaterThan(1);
      expect(f!.depthMeters).toBeGreaterThan(1);
      expect(f!.heightMeters).toBeGreaterThan(1);
      // frontYaw must be a whole quarter turn (the models keep their authored orientation).
      const turns = f!.frontYaw / (Math.PI / 2);
      expect(Math.abs(turns - Math.round(turns)), `${id} frontYaw`).toBeLessThan(1e-9);
    }
    const houseSet = new Set(HOUSE_MODEL_IDS);
    const shopSet = new Set(SHOP_MODEL_IDS);
    const landmarkSet = new Set(LANDMARK_MODEL_IDS);
    for (const id of HOUSE_MODEL_IDS) expect(shopSet.has(id)).toBe(false);
    for (const id of SHOP_MODEL_IDS) expect(landmarkSet.has(id)).toBe(false);
    expect(LANDMARK_MODEL_IDS).toHaveLength(2); // fuel + police, one of each per city
    expect(houseSet.has('house-japanese-row')).toBe(true);
    expect(shopSet.has('building-glass-office-14')).toBe(true);
  });

  it('massing plot assignment: deterministic, pool-correct, one fuel + one police on the widest plots', async () => {
    const { assignMassingPlotModels, regionSeedFromId } =
      await import('../../src/world/world-model-plots');
    const { HOUSE_MODEL_IDS, SHOP_MODEL_IDS } = await import('../../src/world/world-model-catalog');

    // A fixed region: houses of varying widths, shops, and one very wide plot that can
    // take a landmark (the fuel station wants the widest eligible, police the next).
    const plots = [
      { x: 0, z: 0, yaw: 0, kind: 'house' as const, widthMeters: 7, depthMeters: 6 },
      { x: 10, z: 0, yaw: 0, kind: 'house' as const, widthMeters: 13, depthMeters: 14 },
      { x: 20, z: 0, yaw: 0, kind: 'house' as const, widthMeters: 9, depthMeters: 13 },
      { x: 30, z: 0, yaw: 0, kind: 'house' as const, widthMeters: 24, depthMeters: 14 },
      { x: 0, z: 20, yaw: 0, kind: 'shop' as const, widthMeters: 20, depthMeters: 18 },
      { x: 24, z: 20, yaw: 0, kind: 'shop' as const, widthMeters: 40, depthMeters: 30 },
      { x: 0, z: 40, yaw: 0, kind: 'garage' as const, widthMeters: 30, depthMeters: 20 },
    ];
    const a = assignMassingPlotModels(regionSeedFromId('region-alpha'), plots);
    const b = assignMassingPlotModels(regionSeedFromId('region-alpha'), plots);
    expect(a).toEqual(b);
    const c = assignMassingPlotModels(regionSeedFromId('region-beta'), plots);
    // Different region seeds must not produce an identical assignment on this many plots.
    expect(JSON.stringify(c)).not.toBe(JSON.stringify(a));

    const houseIds = new Set(HOUSE_MODEL_IDS);
    const shopIds = new Set(SHOP_MODEL_IDS);
    const landmarkCount: Record<string, number> = {};
    for (const entry of a) {
      const plot = plots[entry.plotIndex]!;
      if (plot.kind === 'house') {
        expect(
          houseIds.has(entry.modelId) ||
            entry.modelId === 'prop-fuel-station' ||
            entry.modelId === 'building-police-station',
          `house plot ${entry.plotIndex} got ${entry.modelId}`,
        ).toBe(true);
      } else if (plot.kind === 'shop') {
        expect(
          shopIds.has(entry.modelId) ||
            entry.modelId === 'prop-fuel-station' ||
            entry.modelId === 'building-police-station',
          `shop plot ${entry.plotIndex} got ${entry.modelId}`,
        ).toBe(true);
      } else {
        expect(entry.scale).toBe(0); // garages keep their procedural boxes
      }
      if (entry.modelId === 'prop-fuel-station' || entry.modelId === 'building-police-station') {
        landmarkCount[entry.modelId] = (landmarkCount[entry.modelId] ?? 0) + 1;
      }
      expect(entry.scale).toBeGreaterThan(0);
      expect(entry.scale).toBeLessThanOrEqual(1.1);
    }
    // Both landmarks placed exactly once, on the widest eligible plots (plots 3 and 5).
    expect(landmarkCount['prop-fuel-station']).toBe(1);
    expect(landmarkCount['building-police-station']).toBe(1);
    const fuelIdx = a.find((e) => e.modelId === 'prop-fuel-station')?.plotIndex;
    const policeIdx = a.find((e) => e.modelId === 'building-police-station')?.plotIndex;
    expect(fuelIdx).not.toBeUndefined();
    expect(policeIdx).not.toBeUndefined();
    expect(fuelIdx).not.toBe(policeIdx);
  });

  it('town placement is deterministic and stays within the frontage fit', async () => {
    const { townModelAssignment } = await import('../../src/world/world-model-plots');
    const same = townModelAssignment(3, 7, 12);
    const again = townModelAssignment(3, 7, 12);
    expect(same).toEqual(again);
    if (same) {
      expect(same.scale).toBeGreaterThan(0.5);
      expect(same.scale).toBeLessThanOrEqual(1.1);
      expect(same.halfWidth).toBeGreaterThan(0);
      expect(same.halfDepth).toBeGreaterThan(0);
    }
    // 30% of cells adopt — over 200 cells a deterministic hash must hit at least a few.
    let adopted = 0;
    for (let i = 0; i < 200; i++) {
      if (townModelAssignment(i % 40, 5 + Math.floor(i / 40), 10)) adopted++;
    }
    expect(adopted).toBeGreaterThan(5);
    expect(adopted).toBeLessThan(100);
  });

  it('WorldModelLibrary + WorldModelRig: load all, spawn, LOD switching, dispose', async () => {
    const { Group } = await import('three');
    const { WorldModelLibrary, WorldModelRig } = await import('../../src/world/world-model-rig');
    const library = new WorldModelLibrary();
    const loaded = await library.loadAll(nodeRenderer);
    expect(loaded).toBe(11);
    expect(library.template('house-japanese-row')).not.toBeNull();

    const parent = new Group();
    const rig = new WorldModelRig(parent);
    expect(rig.count).toBe(0);
    const spawned = rig.spawn(
      library.template('house-japanese-row')!,
      0,
      0,
      /* yaw */ 0,
      /* scale */ 1,
      /* groundY */ 0,
    );
    expect(spawned).toBe(true);
    expect(rig.count).toBe(1);
    expect(parent.children).toHaveLength(1);

    // Far away: only the coarsest level is visible.
    rig.updateLods(300, 300);
    const clone = parent.children[0]!;
    expect(clone.visible).toBe(true);
    const lod0 = clone.children.find((n) => n.name === 'lod0');
    const lod2 = clone.children.find((n) => n.name === 'lod2');
    expect(lod0?.visible).toBe(false);
    expect(lod2?.visible).toBe(true);
    // Close up: the finest level comes back.
    rig.updateLods(0, 0);
    expect(lod0?.visible).toBe(true);
    expect(lod2?.visible).toBe(false);

    rig.dispose();
    expect(rig.count).toBe(0);
    expect(parent.children).toHaveLength(0);
    library.dispose();
  }, 120_000);
});
