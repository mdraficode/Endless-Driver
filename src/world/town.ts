import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  Group,
  InstancedMesh,
  Object3D,
  Quaternion,
  Vector3,
} from 'three';
import { MeshPhysicalNodeMaterial, type Node } from 'three/webgpu';
import { float, uv, vec2, vertexColor } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

import { BUILDING_ARCHETYPES, TOWN_CONFIG } from '../config/town';
import { configureTiledSurface, SurfaceTextureLibrary } from '../assets/SurfaceTextureLibrary';
import type { AssetResolution } from '../assets/AssetManifest';
import { surfaceAssetIdAtResolution } from '../config/asset-resolution';
import { DISTRICTS, type DistrictConfig } from '../config/districts';
import type { TerrainSampler } from './terrain-height';
import type { RoadNetwork } from './road-network';
import { districtAt } from './districts';
import {
  createArchitecturalMaterial,
  createVertexColorArchitecturalMaterial,
} from './architectural-materials';
import { bindScannedPbrMaps } from './scanned-pbr';
import { generateChunkVegetation } from './vegetation-placement';
import { hash01 } from './vegetation-placement';
import { townModelAssignment } from './world-model-plots';
import { WorldModelRig, type WorldModelLibrary } from './world-model-rig';

/**
 * Yūhi Town (Phase 4 Increment 5b): the built district. Placement is pure and
 * deterministic — buildings on a jittered plot grid inside the town district
 * (road-fronting, slope-checked, never through a tree), utility poles walking
 * every road edge at fixed spacing. Buildings are solid (two-circle vs OBB
 * analytic collision, same response contract as the trees); poles fold over
 * when hit hard, animated in place. Geometry is an authored low-poly kit —
 * walls/roofs as separate instanced meshes sharing transforms — behind the
 * same registry philosophy as the vegetation: scanned CC0 buildings can
 * replace these archetypes later without touching placement.
 */

export interface BuildingPlacement {
  readonly key: string;
  readonly archetype: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly scale: number;
  readonly halfWidth: number;
  readonly halfDepth: number;
  /**
   * Phase 19c: when set, this placement's procedural kit is hidden once the world-model library
   * loads and the named GLB house stands in instead (`TownWorld.adoptWorldModels`). The
   * halfWidth/halfDepth above already carry the MODEL's footprint for collision and
   * ground-cover blocking, so the car and the forest agree with what the player sees either
   * way (procedural fallback or model).
   */
  readonly modelId?: string;
  readonly modelScale?: number;
}

export interface PolePlacement {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

let townDistrictOverride: DistrictConfig | null = null;

/**
 * Phase 10: the town kit re-anchors to a generated small-town district. Omitted/null restores
 * the hand-placed Yūhi district (standalone scenes, unit fixtures).
 */
export function setTownDistrict(district: DistrictConfig | null): void {
  townDistrictOverride = district;
}

function townDistrict(): DistrictConfig {
  return townDistrictOverride ?? DISTRICTS.find((district) => district.id === 'yuhi-town')!;
}

/** Direction (yaw) of the road nearest a point, from the solved edge polylines. */
function nearestRoadYaw(network: RoadNetwork, x: number, z: number): number {
  let best = Number.POSITIVE_INFINITY;
  let yaw = 0;
  for (const edge of network.edges) {
    for (let index = 0; index + 1 < edge.points.length; index += 1) {
      const a = edge.points[index]!;
      const b = edge.points[index + 1]!;
      const mx = (a.x + b.x) / 2;
      const mz = (a.z + b.z) / 2;
      const d = (mx - x) ** 2 + (mz - z) ** 2;
      if (d < best) {
        best = d;
        yaw = Math.atan2(-(b.x - a.x), -(b.z - a.z));
      }
    }
  }
  return yaw;
}

export function generateTownBuildings(
  sampler: TerrainSampler,
  network: RoadNetwork | null,
): BuildingPlacement[] {
  const district = townDistrict();
  const placements: BuildingPlacement[] = [];
  if (network === null) {
    return placements;
  }
  // Trees got there first (chronologically the forest is older than the town):
  // collect nearby vegetation so no house swallows a tree.
  const treeCells = new Set<string>();
  const chunkSize = sampler.config.chunkSizeMeters;
  const minChunkX = Math.floor((district.centerX - district.radiusMeters) / chunkSize);
  const maxChunkX = Math.floor((district.centerX + district.radiusMeters) / chunkSize);
  const minChunkZ = Math.floor((district.centerZ - district.radiusMeters) / chunkSize);
  const maxChunkZ = Math.floor((district.centerZ + district.radiusMeters) / chunkSize);
  for (let cz = minChunkZ; cz <= maxChunkZ; cz += 1) {
    for (let cx = minChunkX; cx <= maxChunkX; cx += 1) {
      for (const plant of generateChunkVegetation(sampler, cx, cz)) {
        if (plant.species !== 'rock') {
          treeCells.add(`${Math.round(plant.x / 4)},${Math.round(plant.z / 4)}`);
        }
      }
    }
  }

  const pitch = TOWN_CONFIG.plotPitchMeters;
  const radius = district.radiusMeters * TOWN_CONFIG.districtRadiusFraction;
  const steps = Math.ceil((radius * 2) / pitch);
  for (let iz = 0; iz < steps; iz += 1) {
    for (let ix = 0; ix < steps; ix += 1) {
      const gx = district.centerX - radius + ix * pitch;
      const gz = district.centerZ - radius + iz * pitch;
      const cellX = Math.round(gx / pitch);
      const cellZ = Math.round(gz / pitch);
      const x = gx + (hash01(cellX, cellZ, 211) - 0.5) * 7;
      const z = gz + (hash01(cellX, cellZ, 223) - 0.5) * 7;
      if (Math.hypot(x - district.centerX, z - district.centerZ) > radius) {
        continue;
      }
      if (districtAt(x, z)?.id !== district.id) {
        continue;
      }
      if (hash01(cellX, cellZ, 227) < 0.22) {
        continue; // empty lots, gardens, the odd car park
      }
      const road = sampler.roadAt?.(x, z) ?? null;
      if (
        road !== null &&
        road.distance <
          Math.max(TOWN_CONFIG.roadClearanceMeters, road.halfWidthMeters + road.shoulderMeters + 3)
      ) {
        continue;
      }
      if (sampler.normalAt(x, z).y < 0.93) {
        continue;
      }
      let nearTree = false;
      for (let dz = -1; dz <= 1 && !nearTree; dz += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (treeCells.has(`${Math.round(x / 4) + dx},${Math.round(z / 4) + dz}`)) {
            nearTree = true;
            break;
          }
        }
      }
      if (nearTree) {
        continue;
      }
      const archetype = Math.floor(hash01(cellX, cellZ, 229) * BUILDING_ARCHETYPES.length);
      const spec = BUILDING_ARCHETYPES[archetype]!;
      const roadYaw = nearestRoadYaw(network, x, z);
      // Front the street: align to the road, or to the grid when far from one.
      const yaw =
        road !== null && road.distance < 30
          ? roadYaw + (hash01(cellX, cellZ, 233) < 0.5 ? 0 : Math.PI)
          : Math.floor(hash01(cellX, cellZ, 239) * 4) * (Math.PI / 2);
      const scale = 0.92 + hash01(cellX, cellZ, 241) * 0.22;
      // Phase 19c: a deterministic share of houses wear a GLB facade (adopted async by
      // TownWorld.adoptWorldModels; the procedural box is the standing fallback). The
      // collision/ground-cover footprint follows the MODEL when it is assigned.
      const model = townModelAssignment(cellX, cellZ, spec.width * scale);
      placements.push({
        key: `b${cellX},${cellZ}`,
        archetype,
        x,
        y: sampler.heightAt(x, z) - 0.25,
        z,
        yaw,
        scale,
        halfWidth: model !== null ? model.halfWidth : (spec.width / 2) * scale,
        halfDepth: model !== null ? model.halfDepth : (spec.depth / 2) * scale,
        ...(model === null ? {} : { modelId: model.modelId, modelScale: model.scale }),
      });
    }
  }
  return placements;
}

export function generateRoadPoles(sampler: TerrainSampler, network: RoadNetwork): PolePlacement[] {
  const poles: PolePlacement[] = [];
  const spacing = TOWN_CONFIG.poleSpacingMeters;
  network.edges.forEach((edge, edgeIndex) => {
    // Urban streets use the Aohara luminaire kit, not rural utility poles. The narrow mountain
    // route gets dedicated hazards/guardrails instead of poles; the access connector keeps poles.
    if (
      edge.roadClass === 'touge' ||
      edge.roadClass === 'urban-local' ||
      edge.roadClass === 'urban-arterial' ||
      edge.roadClass === 'urban-alley'
    ) {
      return;
    }
    const roadSideOffset = Math.max(
      TOWN_CONFIG.poleOffsetMeters,
      edge.halfWidthMeters + edge.shoulderMeters + 0.5,
    );
    let sinceLast = spacing * 0.5;
    let poleIndex = 0;
    for (let index = 0; index + 1 < edge.points.length; index += 1) {
      const a = edge.points[index]!;
      const b = edge.points[index + 1]!;
      const segmentLength = Math.hypot(b.x - a.x, b.z - a.z);
      if (segmentLength < 0.01) {
        continue;
      }
      sinceLast += segmentLength;
      if (sinceLast < spacing) {
        continue;
      }
      sinceLast = 0;
      const t = 0.5;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      const dirX = (b.x - a.x) / segmentLength;
      const dirZ = (b.z - a.z) / segmentLength;
      const side = (edgeIndex + poleIndex) % 2 === 0 ? 1 : -1;
      poleIndex += 1;
      const px = x + -dirZ * side * roadSideOffset;
      const pz = z + dirX * side * roadSideOffset;
      // Keep junctions walkable and poles off absurd slopes.
      let nearNode = false;
      for (const node of network.nodes) {
        if (Math.hypot(node.x - px, node.z - pz) < TOWN_CONFIG.junctionClearanceMeters) {
          nearNode = true;
          break;
        }
      }
      if (nearNode || sampler.normalAt(px, pz).y < 0.82) {
        continue;
      }
      // Phase 8.4a: the re-planned outer street ring can run close to the rural roads; a pole
      // must still belong to the road it was marched along, not end up inside a neighbour.
      const nearestRoad = sampler.roadAt?.(px, pz);
      if (nearestRoad !== null && nearestRoad !== undefined && nearestRoad.edgeId !== edge.id) {
        continue;
      }
      poles.push({
        key: `p${edge.id}:${poleIndex}`,
        x: px,
        y: sampler.heightAt(px, pz) - 0.1,
        z: pz,
        yaw: Math.atan2(dirX, dirZ),
      });
    }
  });
  return poles;
}

// ---------------------------------------------------------------------------
// Kit geometry (vertex-coloured, merged): wall bodies, painted details and roofs keep shared transforms but distinct materials.
// ---------------------------------------------------------------------------

function paint(geometry: BufferGeometry, hex: number): BufferGeometry {
  const color = new Color(hex);
  const count = geometry.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let index = 0; index < count; index += 1) {
    colors[index * 3] = color.r;
    colors[index * 3 + 1] = color.g;
    colors[index * 3 + 2] = color.b;
  }
  geometry.setAttribute('color', new BufferAttribute(colors, 3));
  return geometry;
}

function box(
  w: number,
  h: number,
  d: number,
  hex: number,
  x: number,
  y: number,
  z: number,
): BufferGeometry {
  const geometry = paint(new BoxGeometry(w, h, d).toNonIndexed(), hex);
  geometry.translate(x, y, z);
  return geometry;
}

const WALL_COLORS = [0xe8e0cc, 0xdfe5ea, 0xe6d3b8] as const;
const ROOF_COLORS = [0x3d4450, 0x7a4a38, 0x54443a] as const;

interface TownWindowPlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly width: number;
  readonly height: number;
}

function buildTownWindowPlacements(archetype: number): TownWindowPlacement[] {
  const spec = BUILDING_ARCHETYPES[archetype]!;
  const windowHeight = archetype === 1 ? 1.45 : archetype === 2 ? 1.18 : 1.15;
  const floorYs = archetype === 2 ? [1.55, 3.9] : [archetype === 1 ? 1.8 : 1.72];
  const faces = [
    {
      id: 'front',
      length: spec.width,
      x: 0,
      z: spec.depth / 2 + 0.055,
      yaw: -Math.PI / 2,
      along: 'x' as const,
    },
    {
      id: 'back',
      length: spec.width,
      x: 0,
      z: -spec.depth / 2 - 0.055,
      yaw: Math.PI / 2,
      along: 'x' as const,
    },
    {
      id: 'right',
      length: spec.depth,
      x: spec.width / 2 + 0.055,
      z: 0,
      yaw: 0,
      along: 'z' as const,
    },
    {
      id: 'left',
      length: spec.depth,
      x: -spec.width / 2 - 0.055,
      z: 0,
      yaw: Math.PI,
      along: 'z' as const,
    },
  ];
  const windows: TownWindowPlacement[] = [];
  for (const face of faces) {
    const columns = Math.max(1, Math.floor((face.length - 1.6) / (archetype === 1 ? 2.6 : 2.3)));
    const spacing = Math.min(archetype === 1 ? 2.8 : 2.55, (face.length - 1.5) / columns);
    const width = Math.min(archetype === 1 ? 1.8 : 1.28, spacing * 0.67);
    for (let column = 0; column < columns; column += 1) {
      const along = (column - (columns - 1) / 2) * spacing;
      const x = face.x + (face.along === 'x' ? along : 0);
      const z = face.z + (face.along === 'z' ? along : 0);
      if (face.id === 'front' && Math.abs(x + spec.width * 0.28) < 1.05) {
        continue; // keep the existing entrance and its trim unobstructed
      }
      for (const y of floorYs) {
        windows.push({ x, y, z, yaw: face.yaw, width, height: windowHeight });
      }
    }
  }
  return windows;
}

function buildWindowFrameGeometry(window: TownWindowPlacement, trimHex: number): BufferGeometry {
  const bar = 0.075;
  const depth = 0.1;
  const parts = [
    box(depth, window.height + bar * 2, bar, trimHex, 0, 0, -window.width / 2),
    box(depth, window.height + bar * 2, bar, trimHex, 0, 0, window.width / 2),
    box(depth, bar, window.width + bar * 2, trimHex, 0, -window.height / 2, 0),
    box(depth, bar, window.width + bar * 2, trimHex, 0, window.height / 2, 0),
    box(depth, window.height, bar * 0.6, trimHex, 0, 0, 0),
    box(depth * 1.35, bar, window.width + 0.2, trimHex, 0.02, -window.height / 2 - bar * 0.8, 0),
  ];
  for (const part of parts) {
    part.rotateY(window.yaw);
    part.translate(window.x, window.y, window.z);
  }
  const merged = mergeGeometries(parts, false);
  for (const part of parts) {
    part.dispose();
  }
  if (merged === null) {
    throw new Error('could not assemble Yūhi Town window frame');
  }
  return merged;
}

function buildWindowGeometry(archetype: number): {
  readonly geometry: BufferGeometry;
  readonly count: number;
} {
  const windows = buildTownWindowPlacements(archetype);
  const panes = windows.map((window) => {
    const pane = new BoxGeometry(0.055, window.height - 0.16, window.width - 0.16);
    pane.translate(0.075, 0, 0);
    pane.rotateY(window.yaw);
    pane.translate(window.x, window.y, window.z);
    return pane;
  });
  const merged = mergeGeometries(panes, false);
  for (const pane of panes) {
    pane.dispose();
  }
  if (merged === null) {
    throw new Error(`could not assemble Yūhi Town glazing for archetype ${archetype}`);
  }
  merged.name = `yuhi-town-glazing-${archetype}`;
  return { geometry: merged, count: windows.length };
}

function buildWallBodyGeometry(archetype: number): BufferGeometry {
  const spec = BUILDING_ARCHETYPES[archetype]!;
  const geometry = box(
    spec.width,
    spec.height,
    spec.depth,
    WALL_COLORS[archetype]!,
    0,
    spec.height / 2,
    0,
  );
  geometry.name = `yuhi-town-wall-body-${archetype}`;
  return geometry;
}

function buildWallDetailGeometry(archetype: number): BufferGeometry {
  const spec = BUILDING_ARCHETYPES[archetype]!;
  const trimHex = archetype === 1 ? 0x3e4547 : 0x57483a;
  const doorX = -spec.width * 0.28;
  const frontZ = spec.depth / 2 + 0.045;
  const parts = [
    box(spec.width * 0.98, 0.32, spec.depth * 0.98, 0x736b5e, 0, 0.16, 0),
    box(spec.width + 0.24, 0.11, spec.depth + 0.24, 0x3d454b, 0, spec.height + 0.035, 0),
    box(0.9, 1.86, 0.075, 0x49382c, doorX, 0.93, frontZ),
    box(0.095, 2.02, 0.12, trimHex, doorX - 0.5, 1.01, frontZ + 0.045),
    box(0.095, 2.02, 0.12, trimHex, doorX + 0.5, 1.01, frontZ + 0.045),
    box(1.08, 0.12, 0.12, trimHex, doorX, 1.98, frontZ + 0.045),
    box(1.12, 0.09, 0.28, 0x4b4b47, doorX, 0.045, frontZ + 0.12),
    box(0.045, 0.19, 0.045, 0xb08b50, doorX + 0.31, 1.02, frontZ + 0.1),
  ];
  for (const window of buildTownWindowPlacements(archetype)) {
    parts.push(buildWindowFrameGeometry(window, trimHex));
  }
  if (archetype === 1) {
    // Shop: unbranded sign panel, projecting awning and two support brackets.
    parts.push(
      box(spec.width * 0.92, 0.48, 0.1, 0xb8452e, 0, spec.height - 0.44, spec.depth / 2 + 0.07),
    );
    parts.push(
      box(spec.width * 0.82, 0.1, 1.0, 0x315365, 0, spec.height * 0.52, spec.depth / 2 + 0.48),
    );
    parts.push(
      box(0.09, 0.48, 0.1, 0x35464c, -spec.width * 0.31, spec.height * 0.52, spec.depth / 2 + 0.35),
    );
    parts.push(
      box(0.09, 0.48, 0.1, 0x35464c, spec.width * 0.31, spec.height * 0.52, spec.depth / 2 + 0.35),
    );
  }
  if (archetype === 2) {
    // The taller home has stronger vertical corner boards to break up the broad plaster faces.
    for (const sideX of [-1, 1] as const) {
      for (const sideZ of [-1, 1] as const) {
        parts.push(
          box(
            0.16,
            spec.height,
            0.16,
            0x73736c,
            sideX * (spec.width / 2 - 0.08),
            spec.height / 2,
            sideZ * (spec.depth / 2 - 0.08),
          ),
        );
      }
    }
  }
  const merged = mergeGeometries(parts, false);
  for (const part of parts) {
    part.dispose();
  }
  if (merged === null) {
    throw new Error(`could not assemble Yūhi Town wall details ${archetype}`);
  }
  merged.name = `yuhi-town-wall-details-${archetype}`;
  return merged;
}

function buildRoofGeometry(archetype: number): BufferGeometry {
  const spec = BUILDING_ARCHETYPES[archetype]!;
  const roof = paint(
    new ConeGeometry(0.72, spec.roofHeight, 4).toNonIndexed(),
    ROOF_COLORS[archetype]!,
  );
  roof.rotateY(Math.PI / 4);
  roof.scale(spec.width * 0.62, 1, spec.depth * 0.62);
  roof.translate(0, spec.height + spec.roofHeight / 2 - 0.04, 0);
  const parts = [
    roof,
    box(spec.width + 0.24, 0.13, spec.depth + 0.24, 0x343b41, 0, spec.height + 0.035, 0),
    box(spec.width * 0.5, 0.12, 0.3, 0x2c3138, 0, spec.height + spec.roofHeight - 0.02, 0),
  ];
  if (archetype === 0) {
    parts.push(
      box(
        0.48,
        0.92,
        0.5,
        0x785f4b,
        spec.width * 0.2,
        spec.height + spec.roofHeight * 0.52,
        -spec.depth * 0.15,
      ),
      box(
        0.58,
        0.1,
        0.58,
        0x3f4140,
        spec.width * 0.2,
        spec.height + spec.roofHeight * 0.98,
        -spec.depth * 0.15,
      ),
    );
  } else if (archetype === 1) {
    parts.push(
      box(0.72, 0.72, 0.72, 0x465258, spec.width * 0.18, spec.height + 0.46, -spec.depth * 0.14),
      box(0.25, 0.92, 0.25, 0x59656b, -spec.width * 0.2, spec.height + 0.54, spec.depth * 0.16),
    );
  } else {
    parts.push(
      box(0.52, 1.42, 0.52, 0x5e6666, -spec.width * 0.18, spec.height + 0.82, -spec.depth * 0.16),
      box(0.68, 0.18, 0.68, 0x454d51, spec.width * 0.18, spec.height + 0.24, spec.depth * 0.15),
    );
  }
  const merged = mergeGeometries(parts, false);
  for (const part of parts) {
    part.dispose();
  }
  if (merged === null) {
    throw new Error(`could not assemble Yūhi Town roof kit ${archetype}`);
  }
  merged.name = `yuhi-town-roof-kit-${archetype}`;
  return merged;
}

function buildPoleGeometry(): BufferGeometry {
  const parts = [
    paint(new CylinderGeometry(0.09, 0.13, 7.4, 5).toNonIndexed(), 0x4a3b2e).translate(0, 3.7, 0),
    box(2.0, 0.1, 0.1, 0x4a3b2e, 0, 6.7, 0),
    box(1.5, 0.09, 0.09, 0x4a3b2e, 0, 6.05, 0),
  ];
  return mergeGeometries(parts)!;
}

// ---------------------------------------------------------------------------
// Collision (analytic; response contract shared with tree-collision.ts).
// ---------------------------------------------------------------------------

export interface TownHit {
  readonly normalX: number;
  readonly normalZ: number;
  readonly penetration: number;
  readonly absorbedSpeed: number;
  readonly solid: boolean;
  readonly impact: boolean;
  readonly impactSpeed: number;
  readonly lateralOffset: number;
  /** Phase 12.3: longitudinal contact position (m, forward positive) for damage. */
  readonly forwardOffset: number;
  /**
   * Optional tag for hits on dynamic street elements. Untagged hits are buildings and
   * frontages (solid, immovable); `'street-lamp'` marks the destroyable lamp poles and
   * `'street-actor'` marks the living street life. The response path keys off this tag.
   */
  readonly element?: 'street-lamp' | 'street-actor';
}

export interface TownCarProbe {
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly velocityX: number;
  readonly velocityZ: number;
}

const CAR_CIRCLE_OFFSET = 1.05;
const CAR_CIRCLE_RADIUS = 1.18;

interface PoleRecord {
  damage: number;
  lastHitTime: number;
  down: boolean;
  leanAngle: number;
  leanVelocity: number;
  dirX: number;
  dirZ: number;
}

const UP = new Vector3(0, 1, 0);

export class TownWorld {
  readonly root = new Group();
  readonly buildings: readonly BuildingPlacement[];
  readonly poles: readonly PolePlacement[];
  readonly #poleRecords = new Map<string, PoleRecord>();
  readonly #poleMesh: InstancedMesh;
  readonly #poleIndex = new Map<string, number>();
  readonly #wallMaterial: MeshPhysicalNodeMaterial;
  readonly #wallDetailMaterial: MeshPhysicalNodeMaterial;
  readonly #roofMaterial: MeshPhysicalNodeMaterial;
  readonly #poleMaterial: MeshPhysicalNodeMaterial;
  readonly #glassMaterial: MeshPhysicalNodeMaterial;
  readonly #surfaceTextures: SurfaceTextureLibrary;
  readonly #ownsSurfaceTextures: boolean;
  #wallSurfaceBound = false;
  #facadeWindowCount = 0;
  #polesDown = 0;
  #time = 0;
  #disposed = false;
  /** Phase 19c: GLB houses standing in for adopted placements (see adoptWorldModels). */
  #modelRig = new WorldModelRig(this.root);
  /**
   * Phase 19c: per building, the instanced slots that draw its procedural kit — so adopting a
   * model can scale those four slots to zero without redrawing anything else.
   */
  #buildingSlots = new Map<string, { index: number; meshes: InstancedMesh[] }>();

  constructor(sampler: TerrainSampler, surfaceTextures?: SurfaceTextureLibrary) {
    this.root.name = 'TownWorld';
    this.#surfaceTextures = surfaceTextures ?? new SurfaceTextureLibrary();
    this.#ownsSurfaceTextures = surfaceTextures === undefined;
    const network = sampler.roadNetwork ?? null;
    this.buildings = generateTownBuildings(sampler, network);
    this.poles = network === null ? [] : generateRoadPoles(sampler, network);

    const wallMaterial = createVertexColorArchitecturalMaterial({
      name: 'yuhi-town-weathered-plaster-walls-pbr',
      roughness: 0.86,
      metalness: 0.025,
      detailAmplitude: 0.022,
      clearcoat: 0.075,
      clearcoatRoughness: 0.4,
    });
    const wallDetailMaterial = createVertexColorArchitecturalMaterial({
      name: 'yuhi-town-painted-trim-and-entry-details-pbr',
      roughness: 0.78,
      metalness: 0.035,
      detailAmplitude: 0.018,
      clearcoat: 0.06,
      clearcoatRoughness: 0.42,
    });
    const roofMaterial = createVertexColorArchitecturalMaterial({
      name: 'yuhi-town-weathered-roofs-pbr',
      roughness: 0.88,
      metalness: 0.015,
      detailAmplitude: 0.02,
      clearcoat: 0.045,
      clearcoatRoughness: 0.44,
    });
    const poleMaterial = createVertexColorArchitecturalMaterial({
      name: 'yuhi-town-wood-utility-poles-pbr',
      roughness: 0.84,
      metalness: 0,
      detailAmplitude: 0.015,
      clearcoat: 0.025,
      clearcoatRoughness: 0.5,
    });
    const glassMaterial = createArchitecturalMaterial({
      name: 'yuhi-town-hdri-tinted-glazing',
      colorHex: 0x1b3039,
      roughness: 0.26,
      metalness: 0.15,
      detailAmplitude: 0.012,
      clearcoat: 0.68,
      clearcoatRoughness: 0.14,
    });

    const dummy = new Object3D();
    for (let archetype = 0; archetype < BUILDING_ARCHETYPES.length; archetype += 1) {
      const placed = this.buildings.filter((b) => b.archetype === archetype);
      const archSlots: InstancedMesh[] = [];
      for (const [kind, build, material] of [
        ['walls', buildWallBodyGeometry, wallMaterial],
        ['wall-details', buildWallDetailGeometry, wallDetailMaterial],
        ['roofs', buildRoofGeometry, roofMaterial],
      ] as const) {
        const mesh = new InstancedMesh(build(archetype), material, Math.max(1, placed.length));
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        mesh.count = placed.length;
        mesh.name = `town-${kind}-${archetype}`;
        placed.forEach((building, index) => {
          dummy.position.set(building.x, building.y, building.z);
          dummy.quaternion.setFromAxisAngle(UP, building.yaw);
          dummy.scale.setScalar(building.scale);
          dummy.updateMatrix();
          mesh.setMatrixAt(index, dummy.matrix);
        });
        mesh.instanceMatrix.needsUpdate = true;
        this.root.add(mesh);
        archSlots.push(mesh);
      }

      const glazing = buildWindowGeometry(archetype);
      const glassMesh = new InstancedMesh(
        glazing.geometry,
        glassMaterial,
        Math.max(1, placed.length),
      );
      glassMesh.castShadow = false;
      glassMesh.receiveShadow = true;
      glassMesh.frustumCulled = false;
      glassMesh.count = placed.length;
      glassMesh.name = `town-glazing-${archetype}`;
      placed.forEach((building, index) => {
        dummy.position.set(building.x, building.y, building.z);
        dummy.quaternion.setFromAxisAngle(UP, building.yaw);
        dummy.scale.setScalar(building.scale);
        dummy.updateMatrix();
        glassMesh.setMatrixAt(index, dummy.matrix);
      });
      glassMesh.instanceMatrix.needsUpdate = true;
      this.root.add(glassMesh);
      archSlots.push(glassMesh);
      this.#facadeWindowCount += glazing.count * placed.length;
      // Phase 19c: remember the slots so adoptWorldModels can hide a building's box.
      placed.forEach((building, index) => {
        this.#buildingSlots.set(building.key, { index, meshes: archSlots });
      });
    }

    const poleMesh = new InstancedMesh(
      buildPoleGeometry(),
      poleMaterial,
      Math.max(1, this.poles.length),
    );
    poleMesh.castShadow = true;
    poleMesh.frustumCulled = false;
    poleMesh.count = this.poles.length;
    poleMesh.name = 'town-poles';
    this.poles.forEach((pole, index) => {
      dummy.position.set(pole.x, pole.y, pole.z);
      dummy.quaternion.setFromAxisAngle(UP, pole.yaw);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      poleMesh.setMatrixAt(index, dummy.matrix);
      this.#poleIndex.set(pole.key, index);
    });
    poleMesh.instanceMatrix.needsUpdate = true;
    this.root.add(poleMesh);
    this.#poleMesh = poleMesh;
    this.#wallMaterial = wallMaterial;
    this.#wallDetailMaterial = wallDetailMaterial;
    this.#roofMaterial = roofMaterial;
    this.#poleMaterial = poleMaterial;
    this.#glassMaterial = glassMaterial;
  }

  /** Loads CC0 cast-concrete maps for plaster/concrete wall bodies; trim, signage, roofs and glazing stay separate. */
  async loadSurfaces(resolution: AssetResolution = '1k'): Promise<void> {
    if (this.#disposed || this.#wallSurfaceBound || this.buildings.length === 0) {
      return;
    }
    const concrete = await this.#surfaceTextures.load(
      surfaceAssetIdAtResolution('tex-concrete-wall-009-1k', resolution),
    );
    if (this.#disposed || concrete === null) {
      return;
    }
    configureTiledSurface(concrete);
    const authoredRoughness = this.#wallMaterial.roughnessNode as Node<'float'> | null;
    bindScannedPbrMaps(this.#wallMaterial, concrete, uv().mul(vec2(5, 4)), {
      albedoTint: (this.#wallMaterial.colorNode as Node<'vec4'> | null) ?? vertexColor(),
      normalStrength: 0.48,
      aoStrength: 0.72,
      metalnessScale: 0,
      ...(authoredRoughness === null
        ? {}
        : {
            roughnessAdjustment: authoredRoughness.sub(float(this.#wallMaterial.roughness)),
          }),
    });
    this.#wallSurfaceBound = true;
  }

  /**
   * Tests the car (two plan circles) against buildings and standing poles.
   * Poles that fold register here and animate in `updateStreaming`.
   */
  collide(car: TownCarProbe, deltaSeconds: number): TownHit[] {
    this.#time += deltaSeconds;
    const hits: TownHit[] = [];
    const cos = Math.cos(car.yaw);
    const sin = Math.sin(car.yaw);
    const forwardX = -sin;
    const forwardZ = -cos;
    const circles = [
      { x: car.x + forwardX * CAR_CIRCLE_OFFSET, z: car.z + forwardZ * CAR_CIRCLE_OFFSET },
      { x: car.x - forwardX * CAR_CIRCLE_OFFSET, z: car.z - forwardZ * CAR_CIRCLE_OFFSET },
    ];

    const testCircleVsBox = (
      cx: number,
      cz: number,
      box: { x: number; z: number; yaw: number; halfWidth: number; halfDepth: number },
    ): { normalX: number; normalZ: number; penetration: number } | null => {
      const dx = cx - box.x;
      const dz = cz - box.z;
      const bcos = Math.cos(box.yaw);
      const bsin = Math.sin(box.yaw);
      const lx = dx * bcos - dz * bsin;
      const lz = dx * bsin + dz * bcos;
      const closestX = Math.max(-box.halfWidth, Math.min(box.halfWidth, lx));
      const closestZ = Math.max(-box.halfDepth, Math.min(box.halfDepth, lz));
      const offX = lx - closestX;
      const offZ = lz - closestZ;
      const distSq = offX * offX + offZ * offZ;
      if (distSq >= CAR_CIRCLE_RADIUS * CAR_CIRCLE_RADIUS) {
        return null;
      }
      let nlx: number;
      let nlz: number;
      let penetration: number;
      if (distSq > 1e-9) {
        const dist = Math.sqrt(distSq);
        nlx = offX / dist;
        nlz = offZ / dist;
        penetration = CAR_CIRCLE_RADIUS - dist;
      } else {
        // Circle centre inside the box: exit along the shallowest face.
        if (box.halfWidth - Math.abs(lx) < box.halfDepth - Math.abs(lz)) {
          nlx = lx >= 0 ? 1 : -1;
          nlz = 0;
          penetration = box.halfWidth - Math.abs(lx) + CAR_CIRCLE_RADIUS;
        } else {
          nlx = 0;
          nlz = lz >= 0 ? 1 : -1;
          penetration = box.halfDepth - Math.abs(lz) + CAR_CIRCLE_RADIUS;
        }
      }
      return {
        normalX: nlx * bcos + nlz * bsin,
        normalZ: -nlx * bsin + nlz * bcos,
        penetration,
      };
    };

    for (const building of this.buildings) {
      if ((building.x - car.x) ** 2 + (building.z - car.z) ** 2 > 900) {
        continue;
      }
      for (const circle of circles) {
        const contact = testCircleVsBox(circle.x, circle.z, building);
        if (contact === null) {
          continue;
        }
        const vn = car.velocityX * contact.normalX + car.velocityZ * contact.normalZ;
        hits.push({
          ...contact,
          absorbedSpeed: Math.max(0, -vn),
          solid: true,
          impact: false,
          impactSpeed: Math.max(0, -vn),
          lateralOffset: (circle.x - car.x) * cos - (circle.z - car.z) * sin,
          forwardOffset: -((circle.x - car.x) * sin + (circle.z - car.z) * cos),
        });
        break;
      }
    }

    for (const pole of this.poles) {
      const record = this.#poleRecords.get(pole.key);
      if (record?.down) {
        continue;
      }
      const dx = pole.x - car.x;
      const dz = pole.z - car.z;
      if (dx * dx + dz * dz > 36) {
        continue;
      }
      for (const circle of circles) {
        const offX = pole.x - circle.x;
        const offZ = pole.z - circle.z;
        const dist = Math.hypot(offX, offZ);
        const radius = 0.16 + CAR_CIRCLE_RADIUS;
        if (dist >= radius || dist < 1e-6) {
          continue;
        }
        const normalX = -offX / dist;
        const normalZ = -offZ / dist;
        const vn = car.velocityX * normalX + car.velocityZ * normalZ;
        const closing = Math.max(0, -vn);
        const rec: PoleRecord = record ?? {
          damage: 0,
          lastHitTime: -Number.POSITIVE_INFINITY,
          down: false,
          leanAngle: 0,
          leanVelocity: 0,
          dirX: -normalX,
          dirZ: -normalZ,
        };
        let impact = false;
        const onCooldown = this.#time - rec.lastHitTime < TOWN_CONFIG.poleHitCooldownSeconds;
        if (closing > 0.9 && !onCooldown) {
          rec.damage += closing * 10;
          rec.lastHitTime = this.#time;
          rec.dirX = -normalX;
          rec.dirZ = -normalZ;
          impact = rec.damage >= TOWN_CONFIG.poleHitPoints;
          if (impact) {
            rec.down = true;
            rec.leanVelocity = 1.2;
            this.#polesDown += 1;
          }
          this.#poleRecords.set(pole.key, rec);
        }
        hits.push({
          normalX,
          normalZ,
          penetration: radius - dist,
          absorbedSpeed: Math.min(closing, TOWN_CONFIG.poleStopSpeed),
          solid: false,
          impact,
          impactSpeed: closing,
          lateralOffset: (circle.x - car.x) * cos - (circle.z - car.z) * sin,
          forwardOffset: -((circle.x - car.x) * sin + (circle.z - car.z) * cos),
        });
        break;
      }
    }
    return hits;
  }

  /**
   * Phase 19c: adopt the loaded world-model library. For every placement that was assigned a
   * GLB house, its procedural kit's instanced slots are scaled to zero and the model stands in
   * on the same lot (same centre, yaw, ground). Placements whose model has not loaded keep the
   * box — the caller may invoke this again later, and each building is adopted at most once.
   * Returns how many buildings were adopted.
   */
  adoptWorldModels(library: WorldModelLibrary): number {
    if (this.#disposed) return 0;
    let adopted = 0;
    const dummy = new Object3D();
    for (const building of this.buildings) {
      if (building.modelId === undefined || building.modelScale === undefined) continue;
      const template = library.template(building.modelId);
      if (template === null) continue;
      const slot = this.#buildingSlots.get(building.key);
      if (slot !== undefined) {
        dummy.position.set(building.x, building.y, building.z);
        dummy.quaternion.setFromAxisAngle(UP, building.yaw);
        dummy.scale.setScalar(0);
        dummy.updateMatrix();
        for (const mesh of slot.meshes) {
          mesh.setMatrixAt(slot.index, dummy.matrix);
          mesh.instanceMatrix.needsUpdate = true;
        }
      }
      // The procedural kit sits its base at building.y (0.25 sunk against the ground seam);
      // rest the model's base on the same datum with a 5 cm sink for the same seam cover.
      const spawned = this.#modelRig.spawn(
        template,
        building.x,
        building.z,
        building.yaw,
        building.modelScale,
        building.y + 0.05,
      );
      if (spawned) adopted += 1;
    }
    return adopted;
  }

  /** Animates folding poles and switches the adopted houses' LODs (runs beside the terrain streaming hook). */
  updateStreaming(focus: { x: number; z: number }, deltaSeconds: number): void {
    if (this.#disposed || deltaSeconds <= 0) {
      return;
    }
    this.#modelRig.updateLods(focus.x, focus.z);
    if (this.#poleRecords.size === 0) {
      return;
    }
    const dt = Math.min(deltaSeconds, 0.05);
    const dummy = new Object3D();
    for (const [key, record] of this.#poleRecords) {
      if (!record.down) {
        continue;
      }
      const index = this.#poleIndex.get(key);
      const pole = this.poles.find((candidate) => candidate.key === key);
      if (index === undefined || pole === undefined) {
        continue;
      }
      // Tip over: accelerate to ~80 degrees and settle (no spring-back).
      record.leanVelocity += Math.sin(Math.max(0, 1.45 - record.leanAngle)) * 6 * dt;
      record.leanVelocity *= Math.pow(0.25, dt);
      record.leanAngle = Math.min(1.45, record.leanAngle + record.leanVelocity * dt);
      const axis = new Vector3(record.dirZ, 0, -record.dirX).normalize();
      dummy.position.set(pole.x, pole.y, pole.z);
      dummy.quaternion
        .setFromAxisAngle(UP, pole.yaw)
        .multiply(new Quaternion().setFromAxisAngle(axis, record.leanAngle));
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      this.#poleMesh.setMatrixAt(index, dummy.matrix);
      this.#poleMesh.instanceMatrix.needsUpdate = true;
    }
  }

  getContentStats(): Readonly<Record<string, number>> {
    return {
      townBuildings: this.buildings.length,
      townFacadeWindows: this.#facadeWindowCount,
      townPoles: this.poles.length,
      townPolesDown: this.#polesDown,
      townWorldModels: this.#modelRig.count,
    };
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    // Phase 19c: unparent the model clones before the sweep (their geometries are shared with
    // the library and must not be disposed here).
    this.#modelRig.dispose();
    this.root.traverse((object) => {
      if (object instanceof InstancedMesh) {
        object.geometry.dispose();
        object.dispose();
      }
    });
    this.#wallMaterial.dispose();
    this.#wallDetailMaterial.dispose();
    this.#roofMaterial.dispose();
    this.#poleMaterial.dispose();
    this.#glassMaterial.dispose();
    if (this.#ownsSurfaceTextures) {
      this.#surfaceTextures.dispose();
    }
    this.root.removeFromParent();
  }
}
