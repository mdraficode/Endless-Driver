#!/usr/bin/env node
/**
 * Reproducible GLB → runtime world pipeline for the Innerscene CC0 building & street library.
 *
 * Usage:
 *   node scripts/build-world-models.mjs                  # build every configured world model
 *   node scripts/build-world-models.mjs --only <id>      # build one
 *
 * The sources are original Innerscene models, released CC0 (public domain dedication) and hosted
 * by Innerscene with a stable download endpoint. No account, no purchase, no attribution
 * required — the provenance is recorded in the manifest anyway. The exact downloaded bytes are
 * hash-pinned below, and the optimized GLB is committed, not the source (mirrors the vehicle and
 * hero-car pipelines' rule).
 *
 * Unlike the vehicles, world models are NOT rescaled or axis-remapped: the sources are authored
 * in real-world metres, and the city places them by (x, z, yaw) on a plot, so keeping the native
 * scale is what makes placement drift-free. The only transform is a base-centre alignment — the
 * footprint centre sits at the origin with the lowest point on y=0, so a plot's ground plane
 * meets the model's ground plane.
 *
 * What this does, per model:
 *   1. verifies the source bytes (size + SHA-256) against the pinned record;
 *   2. folds the scene to world space (real metres) and records the footprint bounds;
 *   3. base-centre alignment (footprint centre at the origin, lowest point on y=0);
 *   4. three LODs: full detail / ~0.5× / ~0.15×. LOD1+LOD2 are built by adaptive voxel
 *      clustering — topology-independent decimation that the dense UV-split facade meshes defeat
 *      in meshoptimizer's edge-collapse — with smooth recomputed normals;
 *   5. textures capped at 1024 px (a city streams dozens of buildings at once; a 2048 ETC1S map
 *      would hold ~2 MB in video memory each) then KTX2 (Basis ETC1S);
 *   6. meshopt compression (high) + quantization, dedup, prune;
 *   7. rewrites the manifest (assetClass `world`) + CREDITS.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, prune, meshopt } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

import * as prettier from 'prettier';
import { requireBudget } from './asset-budgets.mjs';
import { encodeKtx2, basisuAvailable } from './lib/ktx2.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(ROOT, 'public');
const MANIFEST_PATH = join(PUBLIC_DIR, 'assets', 'manifest.json');
const SOURCE_DIR = join(ROOT, '.asset-cache', 'world-sources');

const MAX_TEXTURE_SIZE = 1024;
const KTX2_QUALITY = 170;
const LOD_RATIOS = [1, 0.5, 0.15];
const RETRIEVAL_DATE = '2026-12-01';
const LICENCE = 'CC0-1.0';
const LICENCE_URL = 'https://creativecommons.org/publicdomain/zero/1.0/';

/** The 11 world models, hash-pinned to the exact downloaded bytes (Innerscene CC0 library). */
const WORLD_MODELS = [
  {
    id: 'building-glass-office-14',
    name: 'Modern Glass Office (14 storeys) — Innerscene',
    file: 'detailed-facade-building-modern-glass-office-14-storeys.glb',
    slug: 'detailed-facade-building-modern-glass-office-14-storeys-fe7ed50e',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/detailed-facade-building-modern-glass-office-14-storeys-fe7ed50e',
    bytes: 2141732,
    sha256: 'ffb697e6c36fa59a43994212499fea4696fa494f12ed035acba52ef704794119',
    role: 'City high-rise: modern glass office tower for the financial district.',
  },
  {
    id: 'building-brick-6storeys',
    name: 'Classic Brick Building (6 storeys) — Innerscene',
    file: 'detailed-facade-building-classic-brick-6-storeys.glb',
    slug: 'detailed-facade-building-classic-brick-6-storeys-83165656',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/detailed-facade-building-classic-brick-6-storeys-83165656',
    bytes: 5152264,
    sha256: '06c7e2e5f46574224d900ce0c711eefd527833fb32d011860ead09f5bdd67c4f',
    role: 'City mid-rise: classic brick commercial block.',
  },
  {
    id: 'building-art-deco-8storeys',
    name: 'Art Deco Building (8 storeys) — Innerscene',
    file: 'detailed-facade-building-art-deco-style-stone-8-storeys.glb',
    slug: 'detailed-facade-building-art-deco-style-stone-8-storeys-1c54ff94',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/detailed-facade-building-art-deco-style-stone-8-storeys-1c54ff94',
    bytes: 4716188,
    sha256: '1e596799f9a2cca93791bdfc20a45ae05554cb478d3964d53023c692be2b1d63',
    role: 'City mid-rise: art-deco stone landmark.',
  },
  {
    id: 'building-police-station',
    name: 'Two-Storey Police Station — Innerscene',
    file: 'police-station-two-storeys-with-cells-wing-and-sally-port-ge.glb',
    slug: 'police-station-two-storeys-with-cells-wing-and-sally-port-ge-c8de11c6',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/police-station-two-storeys-with-cells-wing-and-sally-port-ge-c8de11c6',
    bytes: 512044,
    sha256: '86295d614be7012f5c8e838e415d3d2315d94aa69cde5c6fe9c1be51b796eac8',
    role: 'City civic: two-storey police station with cells wing and sally port.',
  },
  {
    id: 'house-japanese-row',
    name: 'Japanese Row House (Sumiyoshi azuma) — Innerscene',
    file: 'row-house-in-sumiyoshi-azuma-house-approximate-model.glb',
    slug: 'row-house-in-sumiyoshi-azuma-house-approximate-model-44ffe4f2',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/row-house-in-sumiyoshi-azuma-house-approximate-model-44ffe4f2',
    bytes: 326756,
    sha256: 'b7f7f2951c6b64bebbd487d27ed263543ff606bb13222346fd03640d65ff7106',
    role: 'Residential: Japanese-style row house (Sumiyoshi azuma house).',
  },
  {
    id: 'house-japanese-minimalist',
    name: 'Minimalist Japanese Row House — Innerscene',
    file: 'minimalist-row-house-japanese-style-generic.glb',
    slug: 'minimalist-row-house-japanese-style-generic-9f432221',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/minimalist-row-house-japanese-style-generic-9f432221',
    bytes: 347136,
    sha256: '85e5f2d73791c0ab86a89fa8da113dd952892a9f09398a6cb58e466e57240556',
    role: 'Residential: minimalist Japanese-style row house.',
  },
  {
    id: 'house-concrete-light-slot',
    name: 'Concrete House (light slot & water court) — Innerscene',
    file: 'concrete-house-with-light-slot-and-water-court-generic.glb',
    slug: 'concrete-house-with-light-slot-and-water-court-generic-c93ea161',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/concrete-house-with-light-slot-and-water-court-generic-c93ea161',
    bytes: 246892,
    sha256: 'eb678306c489b5960102a14078800fff9d841e93021d2e392924deb2fe494bdd',
    role: 'Residential: exposed-concrete house with light slot and water court.',
  },
  {
    id: 'house-concrete-courtyard',
    name: 'Minimalist Concrete Courtyard House — Innerscene',
    file: 'minimalist-exposed-concrete-courtyard-house-generic.glb',
    slug: 'minimalist-exposed-concrete-courtyard-house-generic-5be1b53a',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/minimalist-exposed-concrete-courtyard-house-generic-5be1b53a',
    bytes: 275584,
    sha256: '51aee4d1bcc180cf898457b3ffc9429f007ede25a991ec4aaf9747b525dd2236',
    role: 'Residential: minimalist exposed-concrete courtyard house.',
  },
  {
    id: 'street-furniture-kit',
    name: 'Sidewalk & Street Furniture Kit — Innerscene',
    file: 'sidewalk-and-street-furniture-kit.glb',
    slug: 'sidewalk-and-street-furniture-kit-1d4f6cc5',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/sidewalk-and-street-furniture-kit-1d4f6cc5',
    bytes: 3214484,
    sha256: '8bb832bae688a331aaf4b6a4a7288b29a7013732253445926c22f67b8605a27b',
    role: 'Street set: sidewalk strip with benches, bins, lamps and bollards.',
  },
  {
    id: 'prop-fuel-station',
    name: 'Fuel Station (canopy, shop & car wash) — Innerscene',
    file: 'fuel-station-with-canopy-shop-and-car-wash-generic.glb',
    slug: 'fuel-station-with-canopy-shop-and-car-wash-generic-7c56b449',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/fuel-station-with-canopy-shop-and-car-wash-generic-7c56b449',
    bytes: 849244,
    sha256: '917f595d1f681f3e68b3ebc6b5f61203857eeed6ab92abeedccb5faa7cdf694f',
    role: 'Street set: fuel station with canopy, shop and car wash.',
  },
  {
    id: 'prop-street-kiosk',
    name: 'Crêpe & Churro Street Kiosk — Innerscene',
    file: 'crepe-and-churro-kiosk-stall.glb',
    slug: 'crepe-and-churro-kiosk-stall-491cfff9',
    sourceUrl:
      'https://www.innerscene.com/tools/library/3d-parts/crepe-and-churro-kiosk-stall-491cfff9',
    bytes: 348636,
    sha256: '2d8e4e15443076455809469af0b3d604caaff70bb4bce4c0aab2acd85811c364',
    role: 'Street set: small street food kiosk for plaza and roadside plots.',
  },
];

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

/** TRS → column-major 4×4 (the vehicle builder's trio; validated on 13 vehicle builds). */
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

/* ------------------------------ source analysis ------------------------------ */

/** Walks the scene collecting per-primitive vertex data in source (local) space + world bounds. */
function collectPrimitives(doc) {
  const scene = doc.getRoot().listScenes()[0];
  const primitives = [];
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };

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
        const triangleCount = Math.round((indices ? indices.length : positions.length / 3) / 3);

        for (let i = 0; i < positions.length; i += 3) {
          const wp = applyMatrix(m, [positions[i], positions[i + 1], positions[i + 2]]);
          for (let k = 0; k < 3; k += 1) {
            bounds.min[k] = Math.min(bounds.min[k], wp[k]);
            bounds.max[k] = Math.max(bounds.max[k], wp[k]);
          }
        }

        primitives.push({ material, positions, normals, uvs, indices, triangleCount });
      }
    }
    for (const child of node.listChildren()) fold(child, m);
  }
  for (const child of scene.listChildren()) fold(child, null);
  return { primitives, bounds };
}

/* ------------------------------ document building ------------------------------ */

function makeIO() {
  return new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });
}

/** Copies a material (and its textures) into the destination document. */
function copyMaterial(src, destDoc, materialMap, textureMap) {
  if (!src) return null;
  const existing = materialMap.get(src);
  if (existing) return existing;
  const material = destDoc.createMaterial(src.getName() ?? `material-${src.getId()}`);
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

/**
 * Caps every texture at `maxSize` px (longest edge, proportional). A city streams dozens of
 * buildings at once, so the 2048 px facade maps the sources ship are halved before encoding —
 * the window grid still reads at the 12 m LOD switch and video memory stays bounded.
 */
async function resizeTextures(document, maxSize) {
  const root = document.getRoot();
  let resized = 0;
  for (const texture of root.listTextures()) {
    const size = texture.getSize();
    const image = texture.getImage();
    if (!size || !image) continue;
    const [w, h] = size;
    if (w <= maxSize && h <= maxSize) continue;
    const { default: sharp } = await import('sharp');
    const scale = maxSize / Math.max(w, h);
    const width = Math.max(4, Math.round(w * scale));
    const height = Math.max(4, Math.round(h * scale));
    const format = texture.getMimeType() === 'image/png' ? 'png' : 'jpeg';
    const out = await sharp(image, { format })
      .resize({ width, height, fit: 'fill', kernel: 'lanczos3' })
      .toBuffer();
    texture.setImage(new Uint8Array(out));
    resized += 1;
  }
  return resized;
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

/** Applies the (identity scale, base-centre translation) alignment to a kept subset of a primitive. */
function transformSubset(prim, keep, alignment) {
  const keepSet = new Set(keep);
  const remap = new Map();
  keep.forEach((vi, k) => remap.set(vi, k));
  const { scale, translation } = alignment;

  const positions = new Float32Array(keep.length * 3);
  const normals = prim.normals ? new Float32Array(keep.length * 3) : null;
  const uvs = prim.uvs ? new Float32Array(keep.length * 2) : null;
  for (let i = 0; i < keep.length; i += 1) {
    const vi = keep[i];
    positions[i * 3] = prim.positions[vi * 3] * scale.x + translation[0];
    positions[i * 3 + 1] = prim.positions[vi * 3 + 1] * scale.y + translation[1];
    positions[i * 3 + 2] = prim.positions[vi * 3 + 2] * scale.z + translation[2];
    if (normals) {
      // Identity scale: normals pass through unchanged.
      normals[i * 3] = prim.normals[vi * 3];
      normals[i * 3 + 1] = prim.normals[vi * 3 + 1];
      normals[i * 3 + 2] = prim.normals[vi * 3 + 2];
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

/* ------------------------------ decimation ------------------------------ */

/**
 * Snap every vertex to a grid of the given cell size, weld the snapped positions, and drop the
 * degenerate triangles that collapse. Topology-independent, so it decimates the densely UV-split
 * facade meshes that defeat meshoptimizer's edge-collapse (whose duplicated seam vertices break
 * edge connectivity). The surviving vertices keep the first source vertex's UV per cell — at the
 * distances the far LODs are seen from that is visually indistinguishable — and normals are
 * recomputed smooth below.
 */
function clusterPiece(positions, indices, uvs, cell) {
  const vertCount = positions.length / 3;
  const remap = new Int32Array(vertCount);
  const cellId = new Map();
  const newPos = [];
  const newUv = [];
  for (let v = 0; v < vertCount; v += 1) {
    const i = v * 3;
    const key =
      Math.round(positions[i] / cell) +
      ',' +
      Math.round(positions[i + 1] / cell) +
      ',' +
      Math.round(positions[i + 2] / cell);
    let id = cellId.get(key);
    if (id === undefined) {
      id = newPos.length / 3;
      cellId.set(key, id);
      newPos.push(positions[i], positions[i + 1], positions[i + 2]);
      newUv.push(uvs ? uvs[v * 2] : 0, uvs ? uvs[v * 2 + 1] : 0);
    }
    remap[v] = id;
  }
  const out = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = remap[indices[i]];
    const b = remap[indices[i + 1]];
    const c = remap[indices[i + 2]];
    if (a !== b && b !== c && a !== c) out.push(a, b, c);
  }
  return {
    positions: new Float32Array(newPos),
    indices: new Uint32Array(out),
    uvs: new Float32Array(newUv),
    triangleCount: out.length / 3,
  };
}

/** Smooth (area-weighted, normalised) vertex normals from a triangle soup. */
function recomputeNormals(positions, indices) {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    const ax = positions[a * 3],
      ay = positions[a * 3 + 1],
      az = positions[a * 3 + 2];
    const ux = positions[b * 3] - ax,
      uy = positions[b * 3 + 1] - ay,
      uz = positions[b * 3 + 2] - az;
    const vx = positions[c * 3] - ax,
      vy = positions[c * 3 + 1] - ay,
      vz = positions[c * 3 + 2] - az;
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) {
      normals[v * 3] += nx;
      normals[v * 3 + 1] += ny;
      normals[v * 3 + 2] += nz;
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= len;
    normals[i + 1] /= len;
    normals[i + 2] /= len;
  }
  return normals;
}

/**
 * Decimate a set of transformed primitives to `ratio` of their source triangle count by adaptive
 * voxel clustering: the cell size is swept from fine to coarse (geometric) until the result first
 * fits the triangle budget, so every model lands near its target LOD level regardless of size or
 * feature density. Falls back to the coarsest fit — or the originals, for meshes too small to
 * decimate — when even the finest cell overshoots.
 */
async function simplifyPrimitives(pieces, ratio) {
  if (pieces.length === 0) return pieces;
  const out = [];
  for (const piece of pieces) {
    const sourceTriangles = piece.indices ? piece.indices.length / 3 : 0;
    const target = Math.floor((sourceTriangles * ratio) / 3) * 3;
    if (sourceTriangles <= 24) {
      out.push(piece);
      continue;
    }
    let mnx = Infinity,
      mxx = -Infinity,
      mny = Infinity,
      mxy = -Infinity,
      mnz = Infinity,
      mxz = -Infinity;
    for (let i = 0; i < piece.positions.length; i += 3) {
      mnx = Math.min(mnx, piece.positions[i]);
      mxx = Math.max(mxx, piece.positions[i]);
      mny = Math.min(mny, piece.positions[i + 1]);
      mxy = Math.max(mxy, piece.positions[i + 1]);
      mnz = Math.min(mnz, piece.positions[i + 2]);
      mxz = Math.max(mxz, piece.positions[i + 2]);
    }
    const diag = Math.hypot(mxx - mnx, mxy - mny, mxz - mnz) || 1;
    const finest = diag / 400;
    const coarsest = diag / 6;
    // Track the coarsest NON-DEGENERATE fit: a thin flat piece (a gravel strip, a water court)
    // can collapse to zero triangles at every cell — writing that would emit a broken unindexed
    // fragment, so degenerate results are skipped entirely.
    let best = null;
    let chosen = null;
    for (let cell = finest; cell <= coarsest; cell *= 1.25) {
      const clamped = Math.min(cell, coarsest);
      const result = clusterPiece(piece.positions, piece.indices, piece.uvs, clamped);
      if (result.triangleCount === 0) continue;
      if (!best || result.triangleCount < best.triangleCount) best = result;
      if (result.triangleCount <= target) {
        chosen = result;
        break;
      }
    }
    if (!chosen) chosen = best;
    if (!chosen) {
      // Degenerate at every cell: keep the original piece (it is small enough that this costs
      // almost nothing, and a missing piece would read as a hole in the LOD).
      out.push(piece);
      continue;
    }
    out.push({
      positions: chosen.positions,
      indices: chosen.indices,
      uvs: chosen.uvs,
      normals: recomputeNormals(chosen.positions, chosen.indices),
    });
  }
  return out;
}

function countNodeTriangles(doc, node) {
  // Matches verify-assets' semantics exactly: indexed primitives count index entries / 3;
  // unindexed primitives count VERTICES / 3 (float count / 3 would count vertices, not tris).
  let total = 0;
  const walk = (n) => {
    const mesh = n.getMesh ? n.getMesh() : null;
    if (mesh) {
      for (const p of mesh.listPrimitives()) {
        const indices = p.getIndices()?.getArray();
        const count = indices ? indices.length : p.getAttribute('POSITION')?.getArray().length / 3;
        total += Math.floor(count / 3);
      }
    }
    for (const c of n.listChildren()) walk(c);
  };
  walk(node);
  return total;
}

/* ------------------------------ per-model build ------------------------------ */

async function buildModel(entry) {
  const io = makeIO();
  const sourcePath = await verifySource(entry);
  const doc = await io.readBinary(await readFile(sourcePath));

  const { primitives, bounds } = collectPrimitives(doc);
  assert(primitives.length > 0, `${entry.id}: no primitives found`);

  // Real-world scale (the sources are authored in metres); the base centre sits at the origin
  // with the lowest point on y=0, so a plot's (x, z, yaw) places the model without drift.
  const cx = (bounds.min[0] + bounds.max[0]) / 2;
  const cz = (bounds.min[2] + bounds.max[2]) / 2;
  const alignment = {
    scale: { x: 1, y: 1, z: 1 },
    translation: [-cx, -bounds.min[1], -cz],
  };

  const out = new Document();
  const outBuffer = out.createBuffer();
  const scene = out.createScene('scene');
  const materialMap = new Map();
  const textureMap = new Map();
  const copySrcMaterial = (src) => copyMaterial(src, out, materialMap, textureMap);

  const totalTriangles = primitives.reduce((sum, p) => sum + p.triangleCount, 0);

  const lods = [];
  for (const level of [0, 1, 2]) {
    const lod = out.createNode(`lod${level}`);
    scene.addChild(lod);

    // One merged piece per material (facade, glazing, trim …) keeps the PBR finishes distinct.
    const byMaterial = new Map();
    for (const prim of primitives) {
      const keep = Array.from({ length: prim.positions.length / 3 }, (_, i) => i);
      const piece = transformSubset(prim, keep, alignment);
      if (piece === null) continue;
      const material = copySrcMaterial(prim.material);
      const list = byMaterial.get(material) ?? [];
      list.push(piece);
      byMaterial.set(material, list);
    }

    if (level > 0) {
      // Decimation is per material group, so the PBR finishes survive as distinct pieces.
      let index = 0;
      for (const [material, sourcePieces] of byMaterial.entries()) {
        const merged = mergePieces(sourcePieces);
        const [decimated] = await simplifyPrimitives([merged], LOD_RATIOS[level]);
        if (!decimated.indices || decimated.indices.length === 0) continue;
        const part = out.createNode(`lod${level}-part-${index}`);
        part.setMesh(
          out.createMesh().addPrimitive(writePrimitive(out, outBuffer, decimated, material)),
        );
        lod.addChild(part);
        index += 1;
      }
    } else {
      let index = 0;
      for (const [material, piecesForMaterial] of byMaterial.entries()) {
        const merged = mergePieces(piecesForMaterial);
        const part = out.createNode(`lod0-part-${index}`);
        part.setMesh(
          out.createMesh().addPrimitive(writePrimitive(out, outBuffer, merged, material)),
        );
        lod.addChild(part);
        index += 1;
      }
    }

    lods.push({ level, node: `lod${level}`, triangles: countNodeTriangles(out, lod) });
  }

  // Textures: cap at MAX_TEXTURE_SIZE px, then KTX2 (baseColor sRGB; the patterns classify the
  // rest so a normal/ORM map is never mis-encoded as sRGB).
  const resized = await resizeTextures(out, MAX_TEXTURE_SIZE);
  const ktx2 = await encodeKtx2(out, {
    quality: KTX2_QUALITY,
    linearPattern: /metallicRoughness|occlusion|metal|occlusion|arm/i,
    normalPattern: /normal|norm/i,
  });
  const hasTextures = ktx2.textures > 0;

  await out.transform(dedup(), prune());
  await out.transform(meshopt({ encoder: MeshoptEncoder, level: 'high' }));

  const outBytes = await io.writeBinary(out);
  const outputPath = join(PUBLIC_DIR, `assets/models/${entry.id}.glb`);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, outBytes);

  const boundsMeters = [
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  ].map((v) => Number(v.toFixed(2)));

  return {
    entry,
    lods,
    bytes: outBytes.byteLength,
    sha256: sha256(outBytes),
    ktx2: ktx2.textures,
    hasTextures,
    resized,
    boundsMeters,
    totalTriangles,
  };
}

/* ------------------------------ manifest ------------------------------ */

function buildManifestEntry(result) {
  const { entry } = result;
  const bytes = result.bytes;
  const digest = result.sha256;
  const { lods, ktx2, hasTextures, boundsMeters } = result;

  const budget = requireBudget('world');
  assert(bytes <= budget.maxBytes, `${entry.id}: output ${bytes} B exceeds the world budget`);
  assert(lods.length === budget.maxLods, `${entry.id}: expected ${budget.maxLods} LODs`);
  assert(lods[0].triangles <= budget.maxTriangles, `${entry.id}: LOD0 exceeds the world budget`);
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
    assetClass: 'world',
    source: {
      url: entry.sourceUrl,
      creator: 'Innerscene',
      licence: LICENCE,
      licenceUrl: LICENCE_URL,
      retrieved: RETRIEVAL_DATE,
      pinnedUrl: `https://www.innerscene.com/api/library/${entry.slug}/download`,
    },
    role: entry.role,
    pipeline: {
      resolution: String(MAX_TEXTURE_SIZE),
      sourceBytes: entry.bytes,
      outputBytes: bytes,
      reductions: [
        'Real-world metre scale kept; base-centre origin (footprint centre at y=0) for plot placement',
        'Three LODs: full / ~0.5× / ~0.15× by adaptive voxel clustering (topology-independent)',
        `Texture cap ${MAX_TEXTURE_SIZE}px (${result.resized} resized)`,
        'EXT_meshopt_compression (high) + KHR_mesh_quantization',
        hasTextures
          ? 'KHR_texture_basisu (KTX2, Basis ETC1S)'
          : 'Flat-colour materials only (no textures)',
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
        provenance: 'Innerscene CC0 library (original model, public domain dedication)',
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
      extensionsUsed: hasTextures
        ? ['EXT_meshopt_compression', 'KHR_mesh_quantization', 'KHR_texture_basisu']
        : ['EXT_meshopt_compression', 'KHR_mesh_quantization'],
      hasTextures,
      boundsMeters,
    },
  };
}

/* ------------------------------ main ------------------------------ */

async function main() {
  const args = process.argv.slice(2);
  const onlyIndex = args.indexOf('--only');
  const onlyId = onlyIndex >= 0 ? args[onlyIndex + 1] : null;
  const models = onlyId ? WORLD_MODELS.filter((m) => m.id === onlyId) : WORLD_MODELS;
  assert(models.length > 0, `no world model matches ${onlyId ?? ''}`);

  const basisu = await basisuAvailable();
  assert(basisu.ok, `Basis encoder unavailable: ${basisu.reason}`);
  await MeshoptEncoder.ready;

  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8'));
  let changed = 0;
  for (const entry of models) {
    const result = await buildModel(entry);
    console.log(
      `${entry.id}: ${(result.bytes / 1024).toFixed(0)} KB · LODs ${result.lods
        .map((l) => l.triangles)
        .join(' → ')} · ${result.ktx2} KTX2 textures · ${result.boundsMeters.join('×')} m`,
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
  console.log(`Built ${changed} world model(s); manifest + CREDITS updated.`);
}

main().catch((error) => {
  console.error(`world build failed: ${error.message}`);
  if (error.stack) console.error(error.stack);
  process.exit(1);
});
