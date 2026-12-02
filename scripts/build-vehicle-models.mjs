#!/usr/bin/env node
/**
 * Reproducible GLB → runtime vehicle pipeline for the Innerscene CC0 vehicle library.
 *
 * Usage:
 *   node scripts/build-vehicle-models.mjs                  # build every configured vehicle
 *   node scripts/build-vehicle-models.mjs --only <id>      # build one
 *
 * The sources are original Innerscene models, released CC0 (public domain dedication) and hosted
 * by Innerscene with a stable download endpoint. No account, no purchase, no attribution
 * required — the provenance is recorded in the manifest anyway. The exact downloaded bytes are
 * hash-pinned below, and the optimized GLB is committed, not the source (mirrors the
 * hero-car pipeline's rule).
 *
 * What this does, per vehicle:
 *   1. verifies the source bytes (size + SHA-256) against the pinned record;
 *   2. finds the four wheel centres by clustering wheel-assembly vertices, and the front end
 *      from the head/tail lamp centroids;
 *   3. bakes a scale-rotate-translate that puts the car in game space (+Y up, -Z forward,
 *      origin at the chassis centre) with its wheels exactly on the physics wheel layout
 *      (src/config/vehicle-wheels.json), so the visual rides the Rapier body without drift;
 *   4. splits the wheel assemblies off the body (nearest-wheel-centre) into the runtime's
 *      `wheel-<axle-side>` pivot + spinner nodes, and adds the RHD steering-wheel pivot;
 *   5. builds three LODs: full detail / detail parts dropped + 0.7× decimated / silhouette +
 *      0.3× decimated + stub wheels — the same contract the runtime and the CI gate verify for
 *      the hero car;
 *   6. KTX2 (Basis ETC1S) + meshopt compression, dedup, prune;
 *   7. renames the lamp lens materials to the runtime's binding names (`Glass - Clear` /
 *      `Glass - Red`) and rewrites the manifest + CREDITS.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRMaterialsClearcoat } from '@gltf-transform/extensions';
import { dedup, prune, simplify, meshopt } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

import * as prettier from 'prettier';
import { requireBudget } from './asset-budgets.mjs';
import { encodeKtx2, basisuAvailable } from './lib/ktx2.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(ROOT, 'public');
const MANIFEST_PATH = join(PUBLIC_DIR, 'assets', 'manifest.json');
const SOURCE_DIR = join(ROOT, '.asset-cache', 'vehicle-sources');
const WHEEL_CONFIG_PATH = join(ROOT, 'src', 'config', 'vehicle-wheels.json');
const WHEELS = JSON.parse(await readFile(WHEEL_CONFIG_PATH, 'utf8'));

/** Target wheel layout in game space (metres, chassis-centre origin, -Z forward). */
const FRONT_WHEEL = [-WHEELS.halfTrack, WHEELS.anchorY - WHEELS.restLength, WHEELS.frontZ];
const REAR_WHEEL = [-WHEELS.halfTrack, WHEELS.anchorY - WHEELS.restLength, WHEELS.rearZ];

const MAX_TEXTURE_SIZE = 1024;
const KTX2_QUALITY = 170;

/** Steering wheel (RHD — matches FALLBACK_COCKPIT_EYE_ANCHOR's x=+0.2). */
const STEERING_POSITION = [0.2, 0.45, -0.8];

/** The 13 vehicles in the Phase 19a roster, hash-pinned to the exact downloaded bytes. */
const VEHICLES = [
  {
    // Phase 20 — first Blender-authored vehicle (parametric bpy source, committed).
    id: 'vehicle-atelier-gt-coupe',
    name: 'Atelier GT Coupé (red) — Blender',
    file: 'atelier-gt-coupe-baked.glb',
    slug: 'atelier-gt-coupe',
    sourceUrl:
      'https://github.com/mdraficode/Endless-Driver/blob/main/scripts/blender/bake-atelier-pbr.py',
    creator: 'Endless Driver atelier',
    licence: 'CC0-1.0',
    provenance:
      'Authored in Blender 4.3.2 from the committed parametric source scripts/blender/author-gt-coupe.py, then baked to a 1024px PBR set (baseColor + metallicRoughness + normal, sRGB/linear split per glTF) by scripts/blender/bake-atelier-pbr.py (public domain dedication)',
    bytes: 3535232,
    sha256: '61c6e6f9746570adb614a553cca24e22072ff003ba7f013efa357fbe84eafa4b',
    role: 'Roster sport: the first Blender-authored silhouette — long-hood GT coupé in deep red.',
  },
  {
    id: 'vehicle-mid-engine-hypercar-yellow',
    name: 'Mid-Engine Hypercar (yellow) — Innerscene',
    file: 'hypercar-yellow.glb',
    slug: 'mid-engine-hypercar-with-active-rear-wing-generic-yellow-c93a2f35',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/mid-engine-hypercar-with-active-rear-wing-generic-yellow-c93a2f35',
    bytes: 1099092,
    sha256: '1867b4f67d4cfdbfb220eadaf3b50d0d3f24d4b300856cb1726f3f6b3a3ad493',
    role: 'Roster supercar: mid-engine hypercar silhouette with active rear wing.',
  },
  {
    id: 'vehicle-mid-engine-hypercar-blue',
    name: 'Mid-Engine Hypercar (blue) — Innerscene',
    file: 'hypercar-blue.glb',
    slug: 'mid-engine-hypercar-with-active-rear-wing-generic-blue-53327d5d',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/mid-engine-hypercar-with-active-rear-wing-generic-blue-53327d5d',
    bytes: 1099072,
    sha256: '22d686b2112626e236d7e13579a4ea2d4c50dae420a71a9dedc0d4f1d8aaddd7',
    role: 'Roster supercar: the hypercar in its blue finish.',
  },
  {
    id: 'vehicle-gt-coupe-red',
    name: 'GT Coupé 2+2 (red) — Innerscene',
    file: 'gt-coupe-red.glb',
    slug: 'gt-coupe-2-2-front-engine-generic-red-81fc060d',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/gt-coupe-2-2-front-engine-generic-red-81fc060d',
    bytes: 1076876,
    sha256: 'f87dcb16c6048de8f99337079deb970446bd64de358c933c78ac22833b2257d9',
    role: 'Roster supercar: front-engine grand tourer coupé.',
  },
  {
    id: 'vehicle-gt-coupe-silver',
    name: 'GT Coupé 2+2 (silver) — Innerscene',
    file: 'gt-coupe-silver.glb',
    slug: 'gt-coupe-2-2-front-engine-generic-silver-5c97a21d',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/gt-coupe-2-2-front-engine-generic-silver-5c97a21d',
    bytes: 1076900,
    sha256: '370cea83f1ac59c853ac1837711a9c6c32c861c8bffa5ea43f8e7ac3a60f249d',
    role: 'Roster sport: the grand tourer coupé in silver.',
  },
  {
    id: 'vehicle-muscle-fastback-orange',
    name: '1960s-style Muscle Fastback (orange) — Innerscene',
    file: 'muscle-orange.glb',
    slug: '1960s-style-muscle-car-fastback-generic-orange-249a56e6',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/1960s-style-muscle-car-fastback-generic-orange-249a56e6',
    bytes: 1122548,
    sha256: '4259799d309b803c416444f6514a769189b3288a37775620054d55a44c5958bb',
    role: 'Roster muscle: long-hood fastback.',
  },
  {
    id: 'vehicle-muscle-fastback-green',
    name: '1960s-style Muscle Fastback (green) — Innerscene',
    file: 'muscle-green.glb',
    slug: '1960s-style-muscle-car-fastback-generic-green-bc5773c0',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/1960s-style-muscle-car-fastback-generic-green-bc5773c0',
    bytes: 1122544,
    sha256: '32b017ccfc28b8f18471288ca0c5261b27ac547190daf3bcd00f4cfc37eae14a',
    role: 'Roster muscle: the fastback in its green finish.',
  },
  {
    id: 'vehicle-drift-coupe',
    name: 'Drift Coupé (wide arches, rear wing) — Innerscene',
    file: 'drift-coupe.glb',
    slug: 'drift-coupe-with-wide-arches-and-rear-wing-generic-v2-c6227929',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/drift-coupe-with-wide-arches-and-rear-wing-generic-v2-c6227929',
    bytes: 1143388,
    sha256: '7e62d0596254ce6ec1c40119e2fff96505d2236a18aa05d96f91fc9aa7820fcb',
    role: 'Roster sport: wide-arch drift coupé.',
  },
  {
    id: 'vehicle-rally-hatchback',
    name: 'Rally Hatchback (roof vent, mud flaps) — Innerscene',
    file: 'rally-hatchback.glb',
    slug: 'rally-hatchback-with-roof-vent-and-mud-flaps-generic-7ae07fc8',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/rally-hatchback-with-roof-vent-and-mud-flaps-generic-7ae07fc8',
    bytes: 1233768,
    sha256: '69e46d73dfe3b4e4c32b545280cb2aa5288552b1ef71f8468b48b65ecae3f7ac',
    role: 'Roster sport: rally hatchback.',
  },
  {
    id: 'vehicle-e-performance-sedan-white',
    name: 'Electric Performance Sedan (white) — Innerscene',
    file: 'e-sedan-white.glb',
    slug: 'electric-performance-sedan-four-doors-generic-white-v2-812a4012',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/electric-performance-sedan-four-doors-generic-white-v2-812a4012',
    bytes: 1145140,
    sha256: '3859db49ad48d9fbf0289ffe65e9f8e3f3c925a83c8f9c36a938284c4ea4b1fe',
    role: 'Roster sedan: four-door electric performance sedan.',
  },
  {
    id: 'vehicle-e-performance-sedan-grey',
    name: 'Electric Performance Sedan (grey) — Innerscene',
    file: 'e-sedan-grey.glb',
    slug: 'electric-performance-sedan-four-doors-generic-grey-v2-bb3adb5c',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/electric-performance-sedan-four-doors-generic-grey-v2-bb3adb5c',
    bytes: 1145128,
    sha256: '55afa0c76dccb46ab1ef31290a02ef79b4c8e89c781993abb11f2ecc81bfcb67',
    role: 'Roster sedan: the performance sedan in grey.',
  },
  {
    id: 'vehicle-gt-endurance-racer',
    name: 'GT Endurance Race Car (unmarked) — Innerscene',
    file: 'gt-endurance.glb',
    slug: 'gt-endurance-race-car-generic-numbers-blank-8da589c4',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/gt-endurance-race-car-generic-numbers-blank-8da589c4',
    bytes: 1178756,
    sha256: 'f5541000fde3cf1741073681ff3188df4832b308f7f202f27ad08c1c2bcc7ece',
    role: 'Roster supercar (rank 1): unmarked endurance racer — the boss rival.',
  },
  {
    id: 'vehicle-suv',
    name: 'SUV — Innerscene',
    file: 'suv.glb',
    slug: 'suv-dc972cab',
    sourceUrl: 'https://www.innerscene.com/tools/library/3d-parts/suv-dc972cab',
    bytes: 638564,
    sha256: 'e6a2b224460aeffec6fe87d549251ccb68f8febc19fa80465a39735ed342fd9c',
    role: 'Roster SUV: family SUV.',
  },
  {
    id: 'vehicle-pickup-truck',
    name: 'Pickup Truck — Innerscene',
    file: 'pickup.glb',
    slug: 'pickup-truck-da45aa3f',
    sourceUrl: 'https://www.innerscene.com/tools/library/3d-parts/pickup-truck-da45aa3f',
    bytes: 806552,
    sha256: '7b308573a285f95935cff99577c74d2640caa9c481a36cf0a7092d391375f226',
    role: 'Roster work truck: crew-cab pickup.',
  },
];

const RETRIEVAL_DATE = '2026-12-01';
const LICENCE = 'CC0-1.0';
const LICENCE_URL = 'https://creativecommons.org/publicdomain/zero/1.0/';

/* ------------------------------ verification ------------------------------ */

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function sha256File(path) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function verifySource(entry) {
  const path = join(SOURCE_DIR, entry.file);
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(
      `${entry.id}: source ${entry.file} is missing from ${SOURCE_DIR} — re-download it (CC0, ` +
        `${entry.sourceUrl}) and keep the exact bytes`,
    );
  }
  assert(
    info.size === entry.bytes,
    `${entry.id}: source bytes ${info.size} != pinned ${entry.bytes}`,
  );
  const digest = await sha256File(path);
  assert(
    digest === entry.sha256,
    `${entry.id}: source SHA-256 mismatch — re-download the pinned file`,
  );
  return path;
}

/* ------------------------------ matrix helpers ------------------------------ */

function trsMatrix(t, r, s) {
  const m = new Float64Array(16);
  const [x, y, z] = r;
  const w = r[3] ?? 1;
  const xx = x * x,
    yy = y * y,
    zz = z * z;
  m[0] = (1 - 2 * (yy + zz)) * s[0];
  m[1] = 2 * (x * y + z * w) * s[1];
  m[2] = 2 * (x * z - y * w) * s[2];
  m[3] = 0;
  m[4] = 2 * (x * y - z * w) * s[0];
  m[5] = (1 - 2 * (xx + zz)) * s[1];
  m[6] = 2 * (y * z + x * w) * s[2];
  m[7] = 0;
  m[8] = 2 * (x * z + y * w) * s[0];
  m[9] = 2 * (y * z - x * w) * s[1];
  m[10] = (1 - 2 * (xx + yy)) * s[2];
  m[11] = 0;
  m[12] = t[0];
  m[13] = t[1];
  m[14] = t[2];
  m[15] = 1;
  return m;
}

function multiplyMatrices(a, b) {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

function applyMatrix(m, p) {
  const [x, y, z] = p;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/**
 * Game-space transform: source +X is the nose, source +Z is the car's right side. rotY(+90°)
 * sends +X → -Z (forward) and +Z → +X (right); the scale anisotropy fits the physics layout.
 */
// Axis mapping for transformPoint/transformNormal (set per vehicle in computeAlignment):
// game.x = latSign * src[latAxis], game.y = src.y, game.z = -frontSign * src[longAxis].
let AXIS = { longAxis: 0, latAxis: 2, frontSign: 1, latSign: 1 };

function transformPoint(p, scale, translation) {
  const sx = scale.x * p[AXIS.longAxis];
  const sy = scale.y * p[1];
  const sz = scale.z * p[AXIS.latAxis];
  return [
    AXIS.latSign * sz + translation[0],
    sy + translation[1],
    -AXIS.frontSign * sx + translation[2],
  ];
}

/** Normals under the same transform (the rotation is a signed permutation, its own inverse-transpose). */
function transformNormal(n, scale) {
  const sx = n[AXIS.longAxis] / scale.x;
  const sy = n[1] / scale.y;
  const sz = n[AXIS.latAxis] / scale.z;
  const out = [AXIS.latSign * sz, sy, -AXIS.frontSign * sx];
  const length = Math.hypot(out[0], out[1], out[2]) || 1;
  return [out[0] / length, out[1] / length, out[2] / length];
}

/* ------------------------------ source analysis ------------------------------ */

/** Walks the scene collecting per-primitive vertex data in source (local) space. */
function collectPrimitives(doc) {
  const scene = doc.getRoot().listScenes()[0];
  const primitives = [];
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const lampSums = { head: null, tail: null };
  const lampCounts = { head: 0, tail: 0 };

  function fold(node, parentM) {
    const t = node.getTranslation();
    const r = node.getRotation();
    const s = node.getScale();
    const m = parentM ? multiplyMatrices(parentM, trsMatrix(t, r, s)) : trsMatrix(t, r, s);
    const mesh = node.getMesh ? node.getMesh() : null;
    if (mesh) {
      for (const prim of mesh.listPrimitives()) {
        const pos = prim.getAttribute('POSITION');
        if (!pos) continue;
        const positions = Float32Array.from(pos.getArray());
        const normalsAttr = prim.getAttribute('NORMAL');
        const normals = normalsAttr ? Float32Array.from(normalsAttr.getArray()) : null;
        const uvAttr = prim.getAttribute('TEXCOORD_0');
        const uvs = uvAttr ? Float32Array.from(uvAttr.getArray()) : null;
        const indicesAttr = prim.getIndices();
        const indices = indicesAttr ? Uint32Array.from(indicesAttr.getArray()) : null;
        const material = prim.getMaterial();
        const materialName = material?.getName() ?? '';
        const triangleCount = Math.round((indices ? indices.length : positions.length / 3) / 3);

        let headSum = null;
        let tailSum = null;
        for (let i = 0; i < positions.length; i += 3) {
          const wp = applyMatrix(m, [positions[i], positions[i + 1], positions[i + 2]]);
          for (let k = 0; k < 3; k += 1) {
            bounds.min[k] = Math.min(bounds.min[k], wp[k]);
            bounds.max[k] = Math.max(bounds.max[k], wp[k]);
          }
          if (/head lamp|headlamp|^lamp$/i.test(materialName)) {
            headSum = headSum ? headSum.map((v, k) => v + wp[k]) : [...wp];
            lampCounts.head += 1;
          } else if (/tail lamp|taillamp|rear lamp|^tail$/i.test(materialName)) {
            tailSum = tailSum ? tailSum.map((v, k) => v + wp[k]) : [...wp];
            lampCounts.tail += 1;
          }
        }
        if (headSum) lampSums.head = headSum.map((v) => v / lampCounts.head);
        if (tailSum) lampSums.tail = tailSum.map((v) => v / lampCounts.tail);

        primitives.push({
          material,
          materialName,
          positions,
          normals,
          uvs,
          indices,
          triangleCount,
          // The Innerscene wheel assemblies: tyres, rims, discs, calipers (SUV/pickup call the
          // tyre "rubber"). "Underbody, wells and tyres sidewall area" is BODY — never match it.
          isWheelMaterial: /^tyres?$|^wheels?|brake disc|brake caliper|^rubber$/i.test(
            materialName,
          ),
          isDetailMaterial: /interior|seat|chrome|caliper|brake disc|underbody|trim|mud flap/i.test(
            materialName,
          ),
        });
      }
    }
    for (const child of node.listChildren()) fold(child, m);
  }
  for (const child of scene.listChildren()) fold(child, null);
  return { primitives, bounds, lampSums };
}

/** Finds the four wheel centres by clustering the wheel-assembly vertices. */
function findWheelCenters(primitives) {
  const seedPoints = [];
  for (const prim of primitives) {
    if (!prim.isWheelMaterial) continue;
    for (let i = 0; i < prim.positions.length; i += 3) {
      seedPoints.push([prim.positions[i], prim.positions[i + 1], prim.positions[i + 2]]);
    }
  }
  if (seedPoints.length < 100) return null;

  const midY =
    (Math.min(...seedPoints.map((p) => p[1])) + Math.max(...seedPoints.map((p) => p[1]))) / 2;
  const minX = Math.min(...seedPoints.map((p) => p[0]));
  const maxX = Math.max(...seedPoints.map((p) => p[0]));
  const minZ = Math.min(...seedPoints.map((p) => p[2]));
  const maxZ = Math.max(...seedPoints.map((p) => p[2]));

  let seeds = [
    [minX, midY, minZ],
    [maxX, midY, minZ],
    [minX, midY, maxZ],
    [maxX, midY, maxZ],
  ];
  let groups = [[], [], [], []];
  for (let iter = 0; iter < 10; iter += 1) {
    groups = [[], [], [], []];
    for (const p of seedPoints) {
      let best = 0;
      let bestDist = Infinity;
      for (let g = 0; g < 4; g += 1) {
        const dx = p[0] - seeds[g][0];
        const dy = p[1] - seeds[g][1];
        const dz = p[2] - seeds[g][2];
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bestDist) {
          bestDist = d;
          best = g;
        }
      }
      groups[best].push(p);
    }
    for (let g = 0; g < 4; g += 1) {
      if (groups[g].length > 0) {
        seeds[g] = [
          groups[g].reduce((a, p) => a + p[0], 0) / groups[g].length,
          groups[g].reduce((a, p) => a + p[1], 0) / groups[g].length,
          groups[g].reduce((a, p) => a + p[2], 0) / groups[g].length,
        ];
      }
    }
  }
  if (groups.some((g) => g.length < 50)) return null;

  const radius = Math.max(
    ...groups.map((g) => (Math.max(...g.map((p) => p[1])) - Math.min(...g.map((p) => p[1]))) / 2),
  );
  if (radius < 0.2 || radius > 0.6) return null;
  return { centers: seeds, groups, radius };
}

/**
 * The full alignment: game-space scale/translation + which source cluster is which wheel.
 * Derived from the two left-side wheel centres (the right side is symmetric).
 */
function computeAlignment(primitives, bounds, lampSums, wheels) {
  // The long axis is the car's length (some sources author it along Z instead of X); the nose
  // direction comes from the lamp centroids when the model names its lamps, else the positive end.
  const longAxis = bounds.max[0] - bounds.min[0] > bounds.max[2] - bounds.min[2] ? 0 : 2;
  const latAxis = longAxis === 0 ? 2 : 0;
  let frontSign = 1;
  if (lampSums.head && lampSums.tail) {
    frontSign = lampSums.head[longAxis] > lampSums.tail[longAxis] ? 1 : -1;
  }
  // Keep the transform a pure rotation (det +1): the lateral sign follows the front sign.
  const latSign = frontSign;

  const order = wheels.centers
    .map((c, i) => i)
    .sort((a, b) => wheels.centers[a][longAxis] - wheels.centers[b][longAxis]);
  const frontIdx = [order[3], order[2]];
  const rearIdx = [order[0], order[1]];
  // The lower-z cluster of each axle is the car's left side.
  const left = (idx) =>
    wheels.centers[idx[0]][latAxis] * latSign < wheels.centers[idx[1]][latAxis] * latSign
      ? idx[0]
      : idx[1];
  const clusterOf = {
    'front-left': left(frontIdx),
    'front-right': frontIdx.find((i) => i !== left(frontIdx)),
    'rear-left': left(rearIdx),
    'rear-right': rearIdx.find((i) => i !== left(rearIdx)),
  };

  const wheelbase = Math.abs(
    wheels.centers[clusterOf['front-left']][longAxis] -
      wheels.centers[clusterOf['rear-left']][longAxis],
  );
  const track = Math.abs(
    wheels.centers[clusterOf['front-left']][latAxis] -
      wheels.centers[clusterOf['front-right']][latAxis],
  );
  assert(wheelbase > 1.5 && wheelbase < 4, `wheelbase ${wheelbase.toFixed(3)} out of range`);
  assert(track > 0.8 && track < 2.4, `track ${track.toFixed(3)} out of range`);

  // z' = -s.x·x + t.z, with the front wheel (max x) at z = frontZ and the rear at rearZ.
  const scale = {
    x: (REAR_WHEEL[2] - FRONT_WHEEL[2]) / wheelbase,
    y: WHEELS.radius / wheels.radius,
    z: (2 * WHEELS.halfTrack) / track,
  };
  const cFL = wheels.centers[clusterOf['front-left']];
  const scaledFL = transformPoint(cFL, scale, [0, 0, 0]);
  const translation = [
    FRONT_WHEEL[0] - scaledFL[0],
    FRONT_WHEEL[1] - scaledFL[1],
    FRONT_WHEEL[2] - scaledFL[2],
  ];

  AXIS = { longAxis, latAxis, frontSign, latSign };
  return { scale, translation, clusterOf, wheelbase, track, radius: wheels.radius };
}

/**
 * Splits every vertex into body vs wheel buckets. Wheel-material vertices always join their
 * nearest wheel; body vertices join a wheel only when they sit inside the wheel's own circle
 * (rims, discs, calipers) so the fenders and wells stay with the body.
 */
function partitionVertices(primitives, centers, radius) {
  const wheels = { 'front-left': [], 'front-right': [], 'rear-left': [], 'rear-right': [] };
  const bodyPrims = [];
  for (const prim of primitives) {
    const bucketKeep = { 'front-left': [], 'front-right': [], 'rear-left': [], 'rear-right': [] };
    const bodyKeep = [];
    for (let vi = 0; vi < prim.positions.length / 3; vi += 1) {
      const p = [prim.positions[vi * 3], prim.positions[vi * 3 + 1], prim.positions[vi * 3 + 2]];
      let wheel = null;
      let bestDist = Infinity;
      for (const [key, center] of Object.entries(centers)) {
        const dx = p[0] - center[0];
        const dz = p[2] - center[2];
        const horizontal = Math.hypot(dx, dz);
        if (prim.isWheelMaterial) {
          if (horizontal < bestDist) {
            bestDist = horizontal;
            wheel = key;
          }
        } else if (horizontal < 0.88 * radius && Math.abs(p[1] - center[1]) < 0.8 * radius) {
          const d = horizontal * horizontal + (p[1] - center[1]) ** 2;
          if (d < bestDist) {
            bestDist = d;
            wheel = key;
          }
        }
      }
      if (wheel) bucketKeep[wheel].push(vi);
      else bodyKeep.push(vi);
    }
    if (bodyKeep.length > 0) bodyPrims.push({ prim, keep: bodyKeep });
    for (const [key, keep] of Object.entries(bucketKeep)) {
      if (keep.length > 0) wheels[key].push({ prim, keep });
    }
  }
  return { wheels, bodyPrims };
}

/* ------------------------------ procedural parts ------------------------------ */

/** A stub wheel for LOD2: an open-ended cylinder, axis along X. */
function stubWheelGeometry(radius, width) {
  const segments = 16;
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let i = 0; i < segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const y = Math.cos(a) * radius;
    const z = Math.sin(a) * radius;
    positions.push(-width / 2, y, z, width / 2, y, z);
    normals.push(0, y / radius, z / radius, 0, y / radius, z / radius);
    uvs.push(0, i / segments, 1, i / segments);
  }
  for (let i = 0; i < segments; i += 1) {
    const a = i * 2;
    const b = ((i + 1) % segments) * 2;
    indices.push(a, a + 1, b, b, a + 1, b + 1);
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices),
  };
}

/** A simple steering wheel: rim torus (ring in the XY plane, face +Z) + two spokes + hub. */
function steeringWheelGeometry() {
  const rimMajor = 0.16;
  const rimTube = 0.016;
  const ringSegs = 20;
  const tubeSegs = 8;
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  // Rim: torus in the XY plane (face normal +Z, toward the driver).
  for (let i = 0; i < ringSegs; i += 1) {
    const u = (i / ringSegs) * Math.PI * 2;
    const cx = Math.cos(u) * rimMajor;
    const cy = Math.sin(u) * rimMajor;
    const radialX = Math.cos(u);
    const radialY = Math.sin(u);
    for (let j = 0; j < tubeSegs; j += 1) {
      const v = (j / tubeSegs) * Math.PI * 2;
      positions.push(
        cx + radialX * Math.cos(v) * rimTube,
        cy + radialY * Math.cos(v) * rimTube,
        Math.sin(v) * rimTube,
      );
      normals.push(radialX * Math.cos(v), radialY * Math.cos(v), Math.sin(v));
      uvs.push(i / ringSegs, j / tubeSegs);
    }
  }
  for (let i = 0; i < ringSegs; i += 1) {
    for (let j = 0; j < tubeSegs; j += 1) {
      const a = i * tubeSegs + j;
      const b = ((i + 1) % ringSegs) * tubeSegs + j;
      const c = ((i + 1) % ringSegs) * tubeSegs + ((j + 1) % tubeSegs);
      const d = i * tubeSegs + ((j + 1) % tubeSegs);
      indices.push(a, b, c, a, c, d);
    }
  }
  // Spokes: two flat quads (upper + lower), normals from the cross of their edge directions.
  const addQuad = (cx, cy, edge1, edge2) => {
    const base = positions.length / 3;
    for (const [sx, sy] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      positions.push(
        cx + edge1[0] * sx + edge2[0] * sy,
        cy + edge1[1] * sx + edge2[1] * sy,
        edge1[2] * sx + edge2[2] * sy,
      );
      let nx = edge1[1] * edge2[2] - edge1[2] * edge2[1];
      let ny = edge1[2] * edge2[0] - edge1[0] * edge2[2];
      let nz = edge1[0] * edge2[1] - edge1[1] * edge2[0];
      const len = Math.hypot(nx, ny, nz) || 1;
      normals.push(nx / len, ny / len, nz / len);
      uvs.push(0, 0);
    }
    indices.push(
      base,
      base + 1,
      base + 2,
      base,
      base + 2,
      base + 3,
      base + 4,
      base + 6,
      base + 5,
      base + 4,
      base + 7,
      base + 6,
    );
  };
  // Upper spoke: hub to the 12 o'clock rim point; lower: hub to 6 o'clock.
  addQuad(0, 0.085, [0.014, 0, 0], [0, 0.075, 0.01]);
  addQuad(0, -0.085, [0.014, 0, 0], [0, 0.075, 0.01]);
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices),
  };
}

/* ------------------------------ document building ------------------------------ */

function makeIO() {
  return new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });
}

/** Copies a material (and its textures) into the destination document. */
function copyMaterial(src, destDoc, materialMap, textureMap, renames) {
  if (!src) return null;
  const existing = materialMap.get(src);
  if (existing) return existing;
  const name = renames.get(src.getName() ?? '') ?? src.getName() ?? `material-${src.getId()}`;
  const material = destDoc.createMaterial(name);
  if (src.getBaseColorFactor()) material.setBaseColorFactor(src.getBaseColorFactor());
  if (src.getMetallicFactor() !== undefined) material.setMetallicFactor(src.getMetallicFactor());
  if (src.getRoughnessFactor() !== undefined) material.setRoughnessFactor(src.getRoughnessFactor());
  if (src.getAlphaMode() && src.getAlphaMode() !== 'OPAQUE')
    material.setAlphaMode(src.getAlphaMode());
  if (src.getEmissiveFactor()) material.setEmissiveFactor(src.getEmissiveFactor());
  if (src.getDoubleSided()) material.setDoubleSided(src.getDoubleSided());
  for (const [, getter, setter] of [
    ['baseColor', 'getBaseColorTexture', 'setBaseColorTexture'],
    ['normal', 'getNormalTexture', 'setNormalTexture'],
    ['metallicRoughness', 'getMetallicRoughnessTexture', 'setMetallicRoughnessTexture'],
    ['occlusion', 'getOcclusionTexture', 'setOcclusionTexture'],
    ['emissive', 'getEmissiveTexture', 'setEmissiveTexture'],
  ]) {
    const texture = src[getter]?.();
    if (!texture) continue;
    if (!textureMap.has(texture)) textureMap.set(texture, { copied: null });
    material[setter](copyTexture(texture, destDoc, textureMap));
  }
  // Clearcoat (KHR_materials_clearcoat) is the one glTF extension the authored cars use
  // (Blender's coat inputs); the Innerscene sources never carry it, so this stays a no-op
  // for them. three.js GLTFLoader maps it to MeshPhysicalMaterial's clearcoat.
  const srcCc = src.getExtension('KHR_materials_clearcoat');
  if (srcCc) {
    const cc = destDoc.createExtension(KHRMaterialsClearcoat).createClearcoat();
    if (typeof srcCc.getClearcoatFactor === 'function')
      cc.setClearcoatFactor(srcCc.getClearcoatFactor());
    if (typeof srcCc.getClearcoatRoughnessFactor === 'function')
      cc.setClearcoatRoughnessFactor(srcCc.getClearcoatRoughnessFactor());
    material.setExtension('KHR_materials_clearcoat', cc);
  }
  materialMap.set(src, material);
  return material;
}

function copyTexture(src, destDoc, textureMap) {
  const record = textureMap.get(src);
  if (record?.copied) return record.copied;
  const dest = destDoc.createTexture(src.getName() ?? `texture-${src.getId()}`);
  const image = src.getImage();
  if (image) {
    dest.setImage(new Uint8Array(image));
    dest.setMimeType(src.getMimeType() ?? 'image/png');
  }
  record.copied = dest;
  return dest;
}

/** Writes a vertex set as one glTF primitive (a GLB has exactly one buffer, shared by all). */
function writePrimitive(destDoc, buffer, geometry, material) {
  const primitive = destDoc.createPrimitive();
  primitive.setAttribute(
    'POSITION',
    destDoc
      .createAccessor('position')
      .setType('VEC3')
      .setArray(new Float32Array(geometry.positions))
      .setBuffer(buffer),
  );
  if (geometry.normals && geometry.normals.length === geometry.positions.length) {
    primitive.setAttribute(
      'NORMAL',
      destDoc
        .createAccessor('normal')
        .setType('VEC3')
        .setArray(new Float32Array(geometry.normals))
        .setBuffer(buffer),
    );
  }
  if (geometry.uvs && geometry.uvs.length > 0) {
    primitive.setAttribute(
      'TEXCOORD_0',
      destDoc
        .createAccessor('uv')
        .setType('VEC2')
        .setArray(new Float32Array(geometry.uvs))
        .setBuffer(buffer),
    );
  }
  if (geometry.indices && geometry.indices.length > 0) {
    const maxIndex = Math.max(...geometry.indices);
    const indexArray =
      maxIndex > 65535 ? new Uint32Array(geometry.indices) : new Uint16Array(geometry.indices);
    primitive.setIndices(destDoc.createAccessor('indices').setArray(indexArray).setBuffer(buffer));
  }
  if (material) primitive.setMaterial(material);
  return primitive;
}

/**
 * Applies the alignment to a kept subset of a source primitive's vertices. Triangles that lose
 * any vertex are dropped (wheel arches lose their rim slices, the body keeps its panels).
 */
function transformSubset(prim, keep, alignment, wheelCenter) {
  const keepSet = new Set(keep);
  const remap = new Map();
  keep.forEach((vi, k) => remap.set(vi, k));
  const { scale } = alignment;
  const useTranslation = wheelCenter === null;
  const translation = useTranslation ? alignment.translation : [0, 0, 0];

  const positions = new Float32Array(keep.length * 3);
  const normals = prim.normals ? new Float32Array(keep.length * 3) : null;
  const uvs = prim.uvs ? new Float32Array(keep.length * 2) : null;
  for (let i = 0; i < keep.length; i += 1) {
    const vi = keep[i];
    const p = [prim.positions[vi * 3], prim.positions[vi * 3 + 1], prim.positions[vi * 3 + 2]];
    const local = wheelCenter
      ? [p[0] - wheelCenter[0], p[1] - wheelCenter[1], p[2] - wheelCenter[2]]
      : p;
    const out = transformPoint(local, scale, translation);
    positions[i * 3] = out[0];
    positions[i * 3 + 1] = out[1];
    positions[i * 3 + 2] = out[2];
    if (normals) {
      const n = transformNormal(
        [prim.normals[vi * 3], prim.normals[vi * 3 + 1], prim.normals[vi * 3 + 2]],
        scale,
      );
      normals[i * 3] = n[0];
      normals[i * 3 + 1] = n[1];
      normals[i * 3 + 2] = n[2];
    }
    if (uvs) {
      uvs[i * 2] = prim.uvs[vi * 2];
      uvs[i * 2 + 1] = prim.uvs[vi * 2 + 1];
    }
  }

  const indexOut = [];
  if (prim.indices) {
    for (let i = 0; i < prim.indices.length; i += 3) {
      const tri = [prim.indices[i], prim.indices[i + 1], prim.indices[i + 2]];
      if (tri.every((vi) => keepSet.has(vi))) {
        indexOut.push(remap.get(tri[0]), remap.get(tri[1]), remap.get(tri[2]));
      }
    }
  } else {
    for (let i = 0; i < keep.length; i += 1) indexOut.push(i);
  }
  const indices = new Uint32Array(indexOut);
  // A subset with no intact triangles is a floating vertex fragment — drop it entirely.
  if (indices.length === 0) return null;
  return { positions, normals, uvs, indices };
}

/** Merges several transformed pieces (same vertex layout) into one. */
function mergePieces(pieces) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  let offset = 0;
  for (const piece of pieces) {
    const count = piece.positions.length / 3;
    if (count === 0) continue;
    positions.push(...piece.positions);
    if (piece.normals) normals.push(...piece.normals);
    if (piece.uvs) uvs.push(...piece.uvs);
    for (let i = 0; i < piece.indices.length; i += 1) indices.push(piece.indices[i] + offset);
    offset += count;
  }
  return {
    positions: new Float32Array(positions),
    normals: normals.length ? new Float32Array(normals) : null,
    uvs: uvs.length ? new Float32Array(uvs) : null,
    indices: new Uint32Array(indices),
  };
}

/**
 * Runs the meshoptimizer simplifier on a set of transformed primitives by moving them through a
 * throwaway document (the simplify transform is document-scoped). Falls back to the originals
 * when the simplifier refuses a mesh (degenerate geometry).
 */
async function simplifyPrimitives(pieces, ratio) {
  if (pieces.length === 0) return pieces;
  const tmp = new Document();
  const tmpBuffer = tmp.createBuffer();
  const tmpMesh = tmp.createMesh('simplify-me');
  for (const piece of pieces) {
    tmpMesh.addPrimitive(writePrimitive(tmp, tmpBuffer, piece, null));
  }
  tmp.createScene('s').addChild(tmp.createNode('n').setMesh(tmpMesh));
  try {
    await tmp.transform(simplify({ simplifier: MeshoptSimplifier, ratio, error: 0.01 }));
  } catch {
    return pieces;
  }
  const out = [];
  for (const prim of tmpMesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION');
    out.push({
      positions: Float32Array.from(pos.getArray()),
      normals: prim.getAttribute('NORMAL')
        ? Float32Array.from(prim.getAttribute('NORMAL').getArray())
        : null,
      uvs: prim.getAttribute('TEXCOORD_0')
        ? Float32Array.from(prim.getAttribute('TEXCOORD_0').getArray())
        : null,
      indices: prim.getIndices() ? Uint32Array.from(prim.getIndices().getArray()) : null,
    });
  }
  return out.length > 0 ? out : pieces;
}

/* ------------------------------ per-vehicle build ------------------------------ */

async function buildVehicle(entry) {
  const io = makeIO();
  const sourcePath = await verifySource(entry);
  const doc = await io.readBinary(await readFile(sourcePath));
  const root = doc.getRoot();

  const { primitives, bounds, lampSums } = collectPrimitives(doc);
  const wheels = findWheelCenters(primitives);
  if (!wheels) throw new Error(`${entry.id}: could not find four wheel centres`);
  const alignment = computeAlignment(primitives, bounds, lampSums, wheels);
  const centers = Object.fromEntries(
    Object.entries(alignment.clusterOf).map(([key, i]) => [key, wheels.centers[i]]),
  );

  // Lamp material renames (the runtime binds by material name).
  const renames = new Map();
  for (const material of root.listMaterials()) {
    const name = material.getName() ?? '';
    if (/head lamp|headlamp/i.test(name) || name === 'lamp') renames.set(name, 'Glass - Clear');
    if (/tail lamp|taillamp|rear lamp/i.test(name) || name === 'tail')
      renames.set(name, 'Glass - Red');
  }
  const renamedTo = new Set(renames.values());
  assert(renamedTo.has('Glass - Red'), `${entry.id}: no tail lamp material found to rename`);
  assert(renamedTo.has('Glass - Clear'), `${entry.id}: no head lamp material found to rename`);

  // Silhouette = the paint (the largest primitive's material) + glass + lamps + aero/stripes.
  const largest = primitives.reduce((a, b) => (b.triangleCount > a.triangleCount ? b : a));
  const silhouetteNames = new Set([
    largest.materialName,
    ...primitives
      .map((p) => p.materialName)
      .filter((name) => /glazing|glass|lamp|lens|aero|carbon|stripes|number panel/i.test(name)),
  ]);

  const partitioned = partitionVertices(primitives, centers, wheels.radius);

  const out = new Document();
  const outBuffer = out.createBuffer();
  const scene = out.createScene('scene');
  const materialMap = new Map();
  const textureMap = new Map();
  const copySrcMaterial = (src) => copyMaterial(src, out, materialMap, textureMap, renames);

  const WHEEL_KEYS = ['front-left', 'front-right', 'rear-left', 'rear-right'];
  const wheelPivotPositions = {
    'front-left': FRONT_WHEEL,
    'front-right': [-FRONT_WHEEL[0], FRONT_WHEEL[1], FRONT_WHEEL[2]],
    'rear-left': REAR_WHEEL,
    'rear-right': [-REAR_WHEEL[0], REAR_WHEEL[1], REAR_WHEEL[2]],
  };

  // Wheel geometry per wheel: one merged piece per material (each source primitive is one
  // material; rims, discs and calipers keep their own finishes).
  const wheelGeometry = {};
  for (const key of WHEEL_KEYS) {
    const byMaterial = new Map();
    for (const part of partitioned.wheels[key]) {
      const piece = transformSubset(part.prim, part.keep, alignment, centers[key]);
      if (piece === null) continue;
      const material = copySrcMaterial(part.prim.material);
      const list = byMaterial.get(material) ?? [];
      list.push(piece);
      byMaterial.set(material, list);
    }
    wheelGeometry[key] = [...byMaterial.entries()].map(([material, pieces]) => ({
      material,
      geometry: mergePieces(pieces),
    }));
  }

  const steeringGeometry = steeringWheelGeometry();
  const stubGeometry = stubWheelGeometry(WHEELS.radius, WHEELS.width);

  const lods = [];
  for (const level of [0, 1, 2]) {
    const lod = out.createNode(`lod${level}`);
    scene.addChild(lod);

    const bodyParts =
      level === 0
        ? partitioned.bodyPrims
        : level === 1
          ? partitioned.bodyPrims.filter((bp) => !bp.prim.isDetailMaterial)
          : partitioned.bodyPrims.filter((bp) => silhouetteNames.has(bp.prim.materialName));

    const bodyPiecesWithMat = bodyParts
      .map((bp) => ({
        piece: transformSubset(bp.prim, bp.keep, alignment, null),
        material: copySrcMaterial(bp.prim.material),
      }))
      .filter((entry) => entry.piece !== null);
    let bodyPieces = bodyPiecesWithMat.map((entry) => entry.piece);
    if (level >= 1) {
      bodyPieces = await simplifyPrimitives(bodyPieces, level === 1 ? 0.7 : 0.3);
    }
    bodyPieces.forEach((piece, index) => {
      const material = bodyPiecesWithMat[index]?.material ?? null;
      const node = out.createNode(`lod${level}-part-${index}`);
      node.setMesh(
        out.createMesh().addPrimitive(writePrimitive(out, outBuffer, piece, material ?? undefined)),
      );
      lod.addChild(node);
    });

    for (const key of WHEEL_KEYS) {
      const pivot = out.createNode(`wheel-${key}-lod${level}`);
      pivot.setTranslation(wheelPivotPositions[key]);
      const spinner = out.createNode(`wheel-spinner-${key}-lod${level}`);
      pivot.addChild(spinner);
      if (level === 2) {
        // The stub rides in a child node: the spinner must stay an empty container (the runtime
        // rotates the spinner and validates that it is not a mesh itself).
        const stub = out.createNode(`wheel-${key}-lod${level}-stub`);
        stub.setMesh(
          out
            .createMesh()
            .addPrimitive(writePrimitive(out, outBuffer, stubGeometry, stubWheelMaterial(out))),
        );
        spinner.addChild(stub);
      } else {
        for (const [index, { material, geometry }] of wheelGeometry[key].entries()) {
          const node = out.createNode(`wheel-${key}-lod${level}-part-${index}`);
          node.setMesh(
            out.createMesh().addPrimitive(writePrimitive(out, outBuffer, geometry, material)),
          );
          spinner.addChild(node);
        }
      }
      lod.addChild(pivot);
    }

    const steering = out.createNode(`steering-wheel-pivot-lod${level}`);
    steering.setTranslation(STEERING_POSITION);
    if (level === 0) {
      steering.setMesh(
        out
          .createMesh()
          .addPrimitive(
            writePrimitive(out, outBuffer, steeringGeometry, steeringWheelMaterial(out)),
          ),
      );
    }
    lod.addChild(steering);

    lods.push({ level, node: `lod${level}`, triangles: countNodeTriangles(out, lod) });
  }

  // Textures: resize cap + KTX2 (all source textures are baseColor only — sRGB).
  const ktx2 = await encodeKtx2(out, {
    quality: KTX2_QUALITY,
    // Every Innerscene texture is a baseColor (sRGB) map; the patterns are here so a future
    // normal/ORM map is classified correctly instead of mis-encoded as sRGB.
    linearPattern: /metallicRoughness|occlusion|metal|occlusion|arm/i,
    normalPattern: /normal|norm/i,
  });
  const hasTextures = ktx2.textures > 0;

  // KHR_materials_clearcoat on the authored car's paint (Blender's coat inputs); absent on
  // the Innerscene sources.
  const hasClearcoat = out
    .getRoot()
    .listMaterials()
    .some((m) => m.getExtension('KHR_materials_clearcoat') !== undefined);

  await out.transform(dedup(), prune());
  // prune() drops the mesh-less LOD1/LOD2 steering pivots, but the runtime's LOD resolver requires
  // one per level (it rotates them). Recreate them after the prune.
  for (const level of [1, 2]) {
    const lod = out
      .getRoot()
      .listNodes()
      .find((n) => n.getName() === `lod${level}`);
    const missing = !lod
      .listChildren()
      .some((c) => c.getName() === `steering-wheel-pivot-lod${level}`);
    if (missing) {
      const pivot = out.createNode(`steering-wheel-pivot-lod${level}`);
      pivot.setTranslation(STEERING_POSITION);
      lod.addChild(pivot);
    }
  }
  await out.transform(meshopt({ encoder: MeshoptEncoder, level: 'high' }));

  const outBytes = await io.writeBinary(out);
  const outputPath = join(PUBLIC_DIR, `assets/models/${entry.id}.glb`);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, outBytes);

  return {
    entry,
    lods,
    bytes: outBytes.byteLength,
    sha256: sha256(outBytes),
    ktx2: ktx2.textures,
    hasTextures,
    hasClearcoat,
    wheelbase: alignment.wheelbase,
    track: alignment.track,
    radius: alignment.radius,
  };
}

function stubWheelMaterial(out) {
  let material = out
    .getRoot()
    .listMaterials()
    .find((m) => m.getName() === 'stub-wheel');
  if (!material) {
    material = out
      .createMaterial('stub-wheel')
      .setBaseColorFactor([0.08, 0.08, 0.09, 1])
      .setMetallicFactor(0.1)
      .setRoughnessFactor(0.9);
  }
  return material;
}

function steeringWheelMaterial(out) {
  let material = out
    .getRoot()
    .listMaterials()
    .find((m) => m.getName() === 'steering-wheel');
  if (!material) {
    material = out
      .createMaterial('steering-wheel')
      .setBaseColorFactor([0.05, 0.05, 0.05, 1])
      .setMetallicFactor(0)
      .setRoughnessFactor(0.8);
  }
  return material;
}

function countNodeTriangles(doc, node) {
  let total = 0;
  const walk = (n) => {
    const mesh = n.getMesh ? n.getMesh() : null;
    if (mesh) {
      for (const p of mesh.listPrimitives()) {
        const count =
          p.getIndices()?.getArray()?.length ?? p.getAttribute('POSITION')?.getArray().length;
        total += Math.floor(count / 3);
      }
    }
    for (const c of n.listChildren()) walk(c);
  };
  walk(node);
  return total;
}

/* ------------------------------ manifest ------------------------------ */

function buildManifestEntry(result) {
  const { entry, lods, bytes, sha256: digest, ktx2, hasTextures, hasClearcoat } = result;
  const budget = requireBudget('hero');
  assert(bytes <= budget.maxBytes, `${entry.id}: output ${bytes} B exceeds the hero budget`);
  assert(lods.length === budget.maxLods, `${entry.id}: expected ${budget.maxLods} LODs`);
  assert(
    lods[0].triangles <= budget.maxTriangles,
    `${entry.id}: LOD0 exceeds the hero triangle budget`,
  );
  for (let i = 1; i < lods.length; i += 1) {
    assert(
      lods[i].triangles < lods[i - 1].triangles,
      `${entry.id}: LOD${i} is not cheaper than LOD${i - 1}`,
    );
  }
  return {
    id: entry.id,
    kind: 'model',
    name: entry.name,
    assetClass: 'hero',
    source: {
      url: entry.sourceUrl,
      creator: entry.creator ?? 'Innerscene',
      licence: entry.licence ?? LICENCE,
      licenceUrl: entry.licenceUrl ?? LICENCE_URL,
      retrieved: RETRIEVAL_DATE,
      pinnedUrl: entry.pinnedUrl ?? `https://www.innerscene.com/api/library/${entry.slug}/download`,
    },
    role: entry.role,
    pipeline: {
      resolution: String(MAX_TEXTURE_SIZE),
      sourceBytes: entry.bytes,
      outputBytes: bytes,
      reductions: [
        'Game-space alignment: +Y up, -Z forward, wheels on the physics wheel layout',
        `Source wheelbase ${result.wheelbase.toFixed(3)} m scaled to ${REAR_WHEEL[2] - FRONT_WHEEL[2]} m; track ${result.track.toFixed(3)} m to ${2 * WHEELS.halfTrack} m; tyres to the ${WHEELS.radius} m physics radius`,
        'Wheel assemblies split from the body into per-wheel pivot/spinner nodes (nearest-wheel-centre)',
        'Three LODs: full / detail parts dropped + 0.7× decimated / silhouette + 0.3× decimated + stub wheels',
        `Texture resize cap ${MAX_TEXTURE_SIZE}px`,
        'EXT_meshopt_compression (high)',
        hasTextures
          ? 'KHR_texture_basisu (KTX2, Basis ETC1S)'
          : 'Flat-colour materials only (no textures)',
        ...(hasClearcoat ? ['KHR_materials_clearcoat (paint coat layer)'] : []),
      ],
      lods: lods.map((lod) => ({
        level: lod.level,
        node: lod.node,
        triangles: lod.triangles,
        ratio: Number((lod.triangles / lods[0].triangles).toFixed(3)),
      })),
    },
    sourceFiles: [
      {
        path: entry.file,
        provenance:
          entry.provenance ??
          'Innerscene CC0 vehicle library (original model, public domain dedication)',
        bytes: entry.bytes,
        sha256: entry.sha256,
      },
    ],
    files: [
      {
        slot: 'model',
        path: `assets/models/${entry.id}.glb`,
        bytes,
        sha256: digest,
        format: 'glb',
        triangles: lods[0].triangles,
        textures: ktx2,
      },
    ],
    verification: {
      extensionsUsed: [
        'EXT_meshopt_compression',
        ...(hasTextures ? ['KHR_texture_basisu'] : []),
        ...(hasClearcoat ? ['KHR_materials_clearcoat'] : []),
      ],
      hasTextures,
      hasClearcoat,
      wheelAlignment: {
        frontZ: FRONT_WHEEL[2],
        rearZ: REAR_WHEEL[2],
        halfTrack: WHEELS.halfTrack,
        wheelCentreY: WHEELS.anchorY - WHEELS.restLength,
      },
    },
  };
}

/* ------------------------------ main ------------------------------ */

async function main() {
  const args = process.argv.slice(2);
  const onlyIndex = args.indexOf('--only');
  const onlyId = onlyIndex >= 0 ? args[onlyIndex + 1] : null;
  const vehicles = onlyId ? VEHICLES.filter((v) => v.id === onlyId) : VEHICLES;
  assert(vehicles.length > 0, `no vehicle matches ${onlyId ?? ''}`);

  const basisu = await basisuAvailable();
  assert(basisu.ok, `Basis encoder unavailable: ${basisu.reason}`);
  await MeshoptSimplifier.ready;
  await MeshoptEncoder.ready;

  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8'));
  let changed = 0;
  for (const entry of vehicles) {
    const result = await buildVehicle(entry);
    console.log(
      `${entry.id}: ${(result.bytes / 1024).toFixed(0)} KB · LODs ${result.lods.map((l) => l.triangles).join(' → ')} · ${result.ktx2} KTX2 textures`,
    );
    const entryOut = buildManifestEntry(result);
    const existing = manifest.assets.findIndex((a) => a.id === entry.id);
    if (existing >= 0) manifest.assets[existing] = entryOut;
    else manifest.assets.push(entryOut);
    manifest.assets.sort((a, b) => a.id.localeCompare(b.id));
    changed += 1;
  }
  manifest.updated = new Date().toISOString().slice(0, 10);
  // Prettier-formatted with the repo's config so `npm run check` (format:check) stays green
  // on generated output.
  const prettierConfig = (await prettier.resolveConfig(MANIFEST_PATH)) ?? {};
  await writeFile(
    MANIFEST_PATH,
    await prettier.format(JSON.stringify(manifest, null, 2), { parser: 'json', ...prettierConfig }),
  );
  const { spawnSync } = await import('node:child_process');
  const credits = spawnSync(process.execPath, ['scripts/fetch-assets.mjs', '--credits'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (credits.error || credits.status !== 0) {
    throw new Error('CREDITS.md regeneration failed');
  }
  console.log(`Built ${changed} vehicle model(s); manifest + CREDITS updated.`);
}

main().catch((error) => {
  console.error(`vehicle build failed: ${error.message}`);
  if (error.stack) console.error(error.stack);
  process.exit(1);
});
