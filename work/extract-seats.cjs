// Offline outdoor seat geometry extraction, calibration, and verification script.
// Reads the SHA-verified output/campus.glb (plus src/labels.json & src/rooms.json)
// and generates src/seats.json in Three.js right-handed Y-up world coordinates.
//
// Usage: node work/extract-seats.cjs
'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const T = require('three');

const ROOT = resolve(__dirname, '..');
const MANIFEST_PATH = resolve(ROOT, 'assets', 'campus.map.json');
const LABELS_PATH = resolve(ROOT, 'src', 'labels.json');
const ROOMS_PATH = resolve(ROOT, 'src', 'rooms.json');
const OUTPUT_PATH = resolve(ROOT, 'src', 'seats.json');

// ---------------------------------------------------------------------------
// 1. Character & Slot Spacing Constants (aligned with src/sit-pose.js & #9/#11)
// ---------------------------------------------------------------------------
const METRICS = Object.freeze({
  frogSeatedWidth: 0.788,     // 奶蛙 seated shoulder/hip max width (governs spacing)
  niulaiSeatedWidth: 0.677,   // 牛来 seated width
  frogBackDepth: 0.306,       // 奶蛙 back extent behind slot center (uniform)
  frogToeExtent: 0.35,        // 奶蛙 forward toe extent in front of slot center
  minSlotSpacing: 0.85,       // Hard minimum center-to-center spacing (m)
  targetSlotSpacing: 0.92,    // Preferred spacing on straight benches (m)
  maxSlotSpacing: 0.95,       // Upper cap so multi-slot benches stay nicely grouped
  minEndMargin: 0.45,         // Minimum margin from bench end to outermost slot center (m)
  frontLipInset: 0.175,       // Inset behind front lip so calves drop cleanly over edge
  ringShoulderInset: 0.15,    // Radial offset inward from slot center to shoulder plane
  defaultInteractRadius: 1.8, // Default interaction distance (1.5–2.0m range)
  defaultStandDist: 0.85,     // Preferred clear forward stand-up offset from slot center (m)
  playerCapsuleRadius: 0.28,  // Standing player collision capsule radius (src/player.json)
});

// ---------------------------------------------------------------------------
// 2. Coordinate & Angle Helpers (exact match with src/campus-data.js & follow.js)
// ---------------------------------------------------------------------------
// Map coords (assets/campus.map.json, labels.json, rooms.json): Z-up [mx, my, mz]
// World coords (Three.js, output/campus.glb, seats.json):       Y-up [mx, mz, -my]
const mapToWorld = ([mx, my, mz = 0]) => [mx, mz, -my];
const worldToMap = ([wx, wy, wz]) => [wx, -wz, wy];

const r4 = (n) => {
  const v = Math.round(n * 10000) / 10000;
  return Object.is(v, -0) ? 0 : v;
};
const r3 = (n) => {
  const v = Math.round(n * 1000) / 1000;
  return Object.is(v, -0) ? 0 : v;
};

function normalizeAngle(a) {
  let v = ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  if (Math.abs(v + Math.PI) < 1e-6) v = Math.PI;
  if (Math.abs(v) < 1e-6) v = 0;
  return v;
}

// Forward convention (src/follow.js & src/frog.js): yaw = 0 faces +Z,
// forward(yaw) = (sin(yaw), 0, cos(yaw)), local +X = (cos(yaw), 0, -sin(yaw)).
function rotateY([lx, ly, lz], yaw) {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return [lx * c + lz * s, ly, -lx * s + lz * c];
}

function invRotateY([wx, wy, wz], yaw) {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return [wx * c - wz * s, wy, wx * s + wz * c];
}

function yawFromForward(fx, fz) {
  return normalizeAngle(Math.atan2(fx, fz));
}

// ---------------------------------------------------------------------------
// 3. Calibration & Override Section
// ---------------------------------------------------------------------------
// Keyed by deterministic seat ID (applied after geometry extraction & ID sorting)
// or by extractor-specific helpers. Allows targeted tuning without altering
// the geometry extraction pipeline.
//
// Supported per-seat override fields:
//   exclude: boolean             - Omit a bench if physically blocked / undesirable
//   yaw: number                  - Explicit facing yaw in radians
//   interactRadius: number       - Override interaction radius (1.5–2.0m)
//   standOffset: [dx, dy, dz]    - Local-frame stand-up offset (rotated by slot.yaw)
//   hasBackrest: boolean         - Override backrest flag
//   area: string                 - Override display area name
//   label: string                - Override human-readable label
//   frontLipInset: number        - Override depth shift behind front seat lip
const CALIBRATION_OVERRIDES = {
  // Gengdu Garden waterside stone stools face their paired stone table (±X),
  // with pond water to the south (+Z) and a wide open stone terrace to the north (-Z).
  // Use lateral stand-up offsets that rotate to world (0, 0, -0.80) (north onto terrace)
  // so standing up never clips the stone table or steps toward the pond edge.
  gengdu_stool_01: { standOffset: [0.8, 0, 0], interactRadius: 1.75 },   // faces +X -> local +X = -Z
  gengdu_stool_02: { standOffset: [-0.8, 0, 0], interactRadius: 1.75 },  // faces -X -> local -X = -Z
  gengdu_stool_03: { standOffset: [0.8, 0, 0], interactRadius: 1.75 },   // faces +X -> local +X = -Z
  gengdu_stool_04: { standOffset: [-0.8, 0, 0], interactRadius: 1.75 },  // faces -X -> local -X = -Z

  // Sishui Guitang courtyard benches sit along the north (Z≈153.8) and south (Z≈166.2)
  // flanks of the 3 central flowerbeds (Z∈[154.97..165.03]). Facing outward onto the
  // wide open brick plaza guarantees >15m unobstructed legroom and stand-up clearance.
  sishui_bench_01: { yaw: Math.PI },
  sishui_bench_02: { yaw: Math.PI },
  sishui_bench_03: { yaw: Math.PI },
  sishui_bench_04: { yaw: 0 },
  sishui_bench_05: { yaw: 0 },
  sishui_bench_06: { yaw: 0 },

  // V1.44 Houde Courtyard curved stone benches sit along the diamond-tiled pergola walkway;
  // 0.90m outward places all 12 stand-up positions squarely on class-1 paved walkway cells.
  houde_pergola_bench_01: { standOffset: [0, 0, 0.9] },
  houde_pergola_bench_02: { standOffset: [0, 0, 0.9] },
  houde_pergola_bench_03: { standOffset: [0, 0, 0.9] },
  houde_pergola_bench_04: { standOffset: [0, 0, 0.9] },
  houde_pergola_bench_05: { standOffset: [0, 0, 0.9] },
  houde_pergola_bench_06: { standOffset: [0, 0, 0.9] },

  // Canteen 2 2F open-air balcony benches face their outdoor wooden tables;
  // stand up backward (-0.72m) onto the wide open balcony walkway / parapet aisle.
  canteen2_balcony_bench_01: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
  canteen2_balcony_bench_02: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
  canteen2_balcony_bench_03: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
  canteen2_balcony_bench_04: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
  canteen2_balcony_bench_05: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
  canteen2_balcony_bench_06: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
  canteen2_balcony_bench_07: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
  canteen2_balcony_bench_08: { standOffset: [0, 0, -0.72], interactRadius: 1.75 },
};

// Explicitly inspected & excluded non-seat / indoor / blocked GLB structures:
// - arches_草坪景石 (V1.44): 6 irregular decorative lawn boulders (0.43–0.65m) inside 高三藤廊 garden -> boulders, not seats.
// - green_博物馆_上善若水* & green_立德楼③_根碑* (V1.44): commemorative landscape stone, boxwood hedge, and stele monument/pedestal -> monuments, not seats.
// - m377 (耕读园 · 池边六角亭): two stacked perimeter rails at identical radius (r=2.104 vs 2.098, 0.16m gap) -> railing, not seat.
// - m413 (尚德楼 ③ · 北廊窗间休息区与补板, 2F–5F, 8 benches): semi-indoor 3-wall bay under ceiling & lights + GLB backrest plank centered on seat midline (0.195m front depth < 0.306m frog back).
// - m287 (田径场 · 红砖步道和圆形树池, 11 planters): narrow 0.355m rim overgrown by shrubs to 0.245m -> planters.
// - m454 (高三网球场 · 角门、叠放课桌和彩凳): stacked storage stools & desks -> props.
// - m444 (梦想剧场 · 后门 · 乒乓球场、盆栽与栅栏): wood-framed planters with shrubs inside -> planters.
// - m178 / m60 / m510 / m291 / m389: facade plinths, column bases, track stepped referee stand, low curb.
// - Indoor seats strictly excluded in Phase 1: canteen dining halls (layer 14, 270 tables),
//   classrooms/lecture halls/offices (layers 16/27/29/54), dorm rooms (layer 13),
//   Dream Theater velvet seats (layer 35), sports halls (m201, m507), infirmary (m339), shop (m55).

// ---------------------------------------------------------------------------
// 4. Load & Verify GLB
// ---------------------------------------------------------------------------
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const glbFile = readFileSync(resolve(ROOT, 'output', manifest.geometry));
const glbSha256 = createHash('sha256').update(glbFile).digest('hex');
assert.equal(glbSha256, manifest.sha256, 'output/campus.glb SHA-256 mismatch against assets/campus.map.json');
assert.equal(glbFile.toString('ascii', 0, 4), 'glTF', 'Invalid GLB header');

const jsonLen = glbFile.readUInt32LE(12);
const gltf = JSON.parse(glbFile.toString('utf8', 20, 20 + jsonLen));
const binOffset = 20 + jsonLen + 8;
assert.equal(glbFile.toString('ascii', 20 + jsonLen + 4, 20 + jsonLen + 7), 'BIN', 'Missing GLB BIN chunk');

const COMP_TYPES = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const TYPE_WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessor(id) {
  const a = gltf.accessors[id];
  const bv = gltf.bufferViews[a.bufferView];
  const Ctor = COMP_TYPES[a.componentType];
  const width = TYPE_WIDTH[a.type];
  const stride = (bv.byteStride ?? width * Ctor.BYTES_PER_ELEMENT) / Ctor.BYTES_PER_ELEMENT;
  const start = glbFile.byteOffset + binOffset + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const len = (a.count - 1) * stride + width;
  return { array: new Ctor(glbFile.buffer, start, len), stride, count: a.count };
}

// Compute exact world transforms for all scene graph nodes
const nodeCount = gltf.nodes.length;
const parents = new Int32Array(nodeCount).fill(-1);
for (let i = 0; i < nodeCount; i++) {
  for (const c of gltf.nodes[i].children || []) parents[c] = i;
}
const worldMats = new Array(nodeCount);
function getWorldMatrix(i) {
  if (worldMats[i]) return worldMats[i];
  const n = gltf.nodes[i];
  const m = new T.Matrix4();
  if (n.matrix) {
    m.fromArray(n.matrix);
  } else {
    const pos = n.translation ? new T.Vector3(...n.translation) : new T.Vector3();
    const rot = n.rotation ? new T.Quaternion(...n.rotation) : new T.Quaternion();
    const scl = n.scale ? new T.Vector3(...n.scale) : new T.Vector3(1, 1, 1);
    m.compose(pos, rot, scl);
  }
  if (parents[i] >= 0) m.premultiply(getWorldMatrix(parents[i]));
  worldMats[i] = m;
  return m;
}
for (let i = 0; i < nodeCount; i++) getWorldMatrix(i);

function primTrianglesWorld(prim, worldMat) {
  const pos = readAccessor(prim.attributes.POSITION);
  const ind = prim.indices != null ? readAccessor(prim.indices) : null;
  const nVerts = pos.count;
  const verts = new Float64Array(nVerts * 3);
  const v = new T.Vector3();
  for (let i = 0; i < nVerts; i++) {
    v.set(pos.array[i * pos.stride], pos.array[i * pos.stride + 1], pos.array[i * pos.stride + 2]).applyMatrix4(worldMat);
    verts[i * 3] = v.x;
    verts[i * 3 + 1] = v.y;
    verts[i * 3 + 2] = v.z;
  }
  const nIdx = ind ? ind.count : nVerts;
  const tris = new Uint32Array(nIdx);
  for (let i = 0; i < nIdx; i++) tris[i] = ind ? ind.array[i * ind.stride] : i;
  return { verts, tris, nVerts, nTris: nIdx / 3 };
}

// ---------------------------------------------------------------------------
// 5. Fast 2D-Hashed 3D Triangle Raycaster (for floor, sky, wall, water checks)
// ---------------------------------------------------------------------------
const WATER_MAT_RE = /water|pond|pool/i;
const LEAF_MAT_RE = /foliage|leaf|leaves|canopy|crown|frond|bush|hedge|shrub/i;

function buildSpatialWorld(candidateRegions) {
  // Index all solid & water triangles overlapping any candidate region (+12m pad)
  const padded = candidateRegions.map((b) => ({
    minX: b.minX - 12, maxX: b.maxX + 12,
    minY: b.minY - 6,  maxY: b.maxY + 14,
    minZ: b.minZ - 12, maxZ: b.maxZ + 12,
  }));
  const overlapsAny = (box) => padded.some(
    (r) => box.max.x >= r.minX && box.min.x <= r.maxX &&
           box.max.y >= r.minY && box.min.y <= r.maxY &&
           box.max.z >= r.minZ && box.min.z <= r.maxZ
  );

  const CELL = 4;
  const solidCells = new Map();
  const waterCells = new Map();
  const cellKey = (cx, cz) => cx * 65536 + cz;

  const insertTri = (map, tri) => {
    const x0 = Math.floor(tri.minX / CELL), x1 = Math.floor(tri.maxX / CELL);
    const z0 = Math.floor(tri.minZ / CELL), z1 = Math.floor(tri.maxZ / CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const k = cellKey(cx, cz);
        let list = map.get(k);
        if (!list) map.set(k, (list = []));
        list.push(tri);
      }
    }
  };

  const pBox = new T.Box3();
  const v0 = new T.Vector3(), v1 = new T.Vector3(), v2 = new T.Vector3();
  for (let ni = 0; ni < nodeCount; ni++) {
    const node = gltf.nodes[ni];
    if (node.mesh == null) continue;
    const mesh = gltf.meshes[node.mesh];
    const mat = worldMats[ni];
    for (const prim of mesh.primitives) {
      const matName = prim.material != null ? (gltf.materials[prim.material].name || '') : '';
      const isWater = WATER_MAT_RE.test(matName);
      const isLeaves = LEAF_MAT_RE.test(matName);
      if (isLeaves && !isWater) continue;

      const pAcc = gltf.accessors[prim.attributes.POSITION];
      if (pAcc.min && pAcc.max) {
        pBox.min.set(...pAcc.min);
        pBox.max.set(...pAcc.max);
        pBox.applyMatrix4(mat);
        if (!overlapsAny(pBox)) continue;
      }

      const { verts, tris, nTris } = primTrianglesWorld(prim, mat);
      for (let t = 0; t < nTris; t++) {
        const ia = tris[t * 3] * 3, ib = tris[t * 3 + 1] * 3, ic = tris[t * 3 + 2] * 3;
        v0.set(verts[ia], verts[ia + 1], verts[ia + 2]);
        v1.set(verts[ib], verts[ib + 1], verts[ib + 2]);
        v2.set(verts[ic], verts[ic + 1], verts[ic + 2]);
        const minX = Math.min(v0.x, v1.x, v2.x), maxX = Math.max(v0.x, v1.x, v2.x);
        const minY = Math.min(v0.y, v1.y, v2.y), maxY = Math.max(v0.y, v1.y, v2.y);
        const minZ = Math.min(v0.z, v1.z, v2.z), maxZ = Math.max(v0.z, v1.z, v2.z);
        const triBox = { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
        if (!overlapsAny(triBox)) continue;
        const tri = {
          a: v0.clone(), b: v1.clone(), c: v2.clone(),
          minX, maxX, minY, maxY, minZ, maxZ,
          node: ni, matName,
        };
        insertTri(isWater ? waterCells : solidCells, tri);
      }
    }
  }

  const hitPt = new T.Vector3();
  const ray = new T.Ray();
  let stamp = 0;

  function cast(cellMap, ox, oy, oz, dx, dy, dz, maxDist, filterFn = null) {
    const ex = ox + dx * maxDist, ey = oy + dy * maxDist, ez = oz + dz * maxDist;
    const minX = Math.min(ox, ex), maxX = Math.max(ox, ex);
    const minY = Math.min(oy, ey), maxY = Math.max(oy, ey);
    const minZ = Math.min(oz, ez), maxZ = Math.max(oz, ez);
    ray.origin.set(ox, oy, oz);
    ray.direction.set(dx, dy, dz).normalize();
    let best = null;
    stamp++;
    const x0 = Math.floor(minX / CELL), x1 = Math.floor(maxX / CELL);
    const z0 = Math.floor(minZ / CELL), z1 = Math.floor(maxZ / CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = cellMap.get(cellKey(cx, cz));
        if (!list) continue;
        for (const tri of list) {
          if (tri._s === stamp) continue;
          tri._s = stamp;
          if (tri.maxX < minX || tri.minX > maxX || tri.maxY < minY || tri.minY > maxY || tri.maxZ < minZ || tri.minZ > maxZ) continue;
          if (filterFn && !filterFn(tri)) continue;
          if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, hitPt) || ray.intersectTriangle(tri.a, tri.c, tri.b, false, hitPt)) {
            const d = ray.origin.distanceTo(hitPt);
            if (d > 0.005 && d <= maxDist && (!best || d < best.dist)) {
              best = { dist: d, point: hitPt.clone(), matName: tri.matName, node: tri.node };
            }
          }
        }
      }
    }
    return best;
  }

  return {
    groundAt(x, startY, z, filterFn = null) {
      const h = cast(solidCells, x, startY, z, 0, -1, 0, 8, filterFn);
      return h ? h.point.y : null;
    },
    ceilingAt(x, startY, z, maxDist = 12) {
      return cast(solidCells, x, startY, z, 0, 1, 0, maxDist);
    },
    raySolid(ox, oy, oz, dx, dy, dz, maxDist, filterFn = null) {
      return cast(solidCells, ox, oy, oz, dx, dy, dz, maxDist, filterFn);
    },
    waterAt(x, startY, z) {
      return cast(waterCells, x, startY, z, 0, -1, 0, 6);
    },
  };
}

// ---------------------------------------------------------------------------
// 6. Geometry Clustering & Exact 2D OBB Helpers
// ---------------------------------------------------------------------------
function clusterSpatialComponents(verts, tris, xyGap = 0.16, yGap = 0.15) {
  // Step 1: connected components by shared vertex indices
  const nVerts = verts.length / 3;
  const uf = new Int32Array(nVerts);
  for (let i = 0; i < nVerts; i++) uf[i] = i;
  const find = (x) => {
    while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; }
    return x;
  };
  const union = (a, b) => {
    a = find(a); b = find(b);
    if (a !== b) uf[a] = b;
  };
  for (let i = 0; i < tris.length; i += 3) {
    union(tris[i], tris[i + 1]);
    union(tris[i + 1], tris[i + 2]);
  }
  const comps = new Map();
  for (let i = 0; i < nVerts; i++) {
    const r = find(i);
    let c = comps.get(r);
    if (!c) comps.set(r, (c = { verts: [], minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity }));
    const x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
    c.verts.push([x, y, z]);
    if (x < c.minX) c.minX = x; if (x > c.maxX) c.maxX = x;
    if (y < c.minY) c.minY = y; if (y > c.maxY) c.maxY = y;
    if (z < c.minZ) c.minZ = z; if (z > c.maxZ) c.maxZ = z;
  }

  // Step 2: merge slats/planks belonging to the same bench via expanded AABB overlap
  const arr = [...comps.values()];
  const muf = arr.map((_, i) => i);
  const mfind = (x) => (muf[x] === x ? x : (muf[x] = mfind(muf[x])));
  const munion = (a, b) => { a = mfind(a); b = mfind(b); if (a !== b) muf[a] = b; };
  for (let i = 0; i < arr.length; i++) {
    for (let j = i + 1; j < arr.length; j++) {
      const A = arr[i], B = arr[j];
      if (A.maxX + xyGap >= B.minX && B.maxX + xyGap >= A.minX &&
          A.maxZ + xyGap >= B.minZ && B.maxZ + xyGap >= A.minZ &&
          A.maxY + yGap  >= B.minY && B.maxY + yGap  >= A.minY) {
        munion(i, j);
      }
    }
  }
  const merged = new Map();
  for (let i = 0; i < arr.length; i++) {
    const r = mfind(i);
    let g = merged.get(r);
    if (!g) merged.set(r, (g = { verts: [], minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity }));
    const c = arr[i];
    for (const p of c.verts) g.verts.push(p);
    g.minX = Math.min(g.minX, c.minX); g.maxX = Math.max(g.maxX, c.maxX);
    g.minY = Math.min(g.minY, c.minY); g.maxY = Math.max(g.maxY, c.maxY);
    g.minZ = Math.min(g.minZ, c.minZ); g.maxZ = Math.max(g.maxZ, c.maxZ);
  }
  return [...merged.values()];
}

// Minimum-area 2D OBB in XZ plane via convex hull + edge orientations
function computeOBB2D(pts) {
  // Deduplicate XZ points rounded to 1mm
  const uniq = new Map();
  for (const [x, , z] of pts) {
    const k = `${Math.round(x * 1000)},${Math.round(z * 1000)}`;
    if (!uniq.has(k)) uniq.set(k, [x, z]);
  }
  const P = [...uniq.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of P) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = P.length - 1; i >= 0; i--) {
    const p = P[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  if (hull.length < 2) {
    const p0 = P[0];
    return { cx: p0[0], cz: p0[1], length: 0, depth: 0, ux: 1, uz: 0, vx: 0, vz: 1 };
  }

  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const ex = b[0] - a[0], ez = b[1] - a[1];
    const len = Math.hypot(ex, ez);
    if (len < 1e-6) continue;
    let ux = ex / len, uz = ez / len;
    let vx = -uz, vz = ux;
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (const [px, pz] of hull) {
      const u = px * ux + pz * uz;
      const v = px * vx + pz * vz;
      if (u < uMin) uMin = u; if (u > uMax) uMax = u;
      if (v < vMin) vMin = v; if (v > vMax) vMax = v;
    }
    const du = uMax - uMin, dv = vMax - vMin;
    const area = du * dv;
    if (!best || area < best.area - 1e-9) {
      // Ensure u is the longer axis (length >= depth)
      if (du >= dv) {
        const cu = (uMin + uMax) / 2, cv = (vMin + vMax) / 2;
        best = { area, length: du, depth: dv, ux, uz, vx, vz, cx: cu * ux + cv * vx, cz: cu * uz + cv * vz };
      } else {
        const cu = (vMin + vMax) / 2, cv = (uMin + uMax) / 2;
        best = { area, length: dv, depth: du, ux: vx, uz: vz, vx: -ux, vz: -uz, cx: cu * vx - cv * ux, cz: cu * vz - cv * uz };
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// 7. Dynamic Multi-Person Slot Layout
// ---------------------------------------------------------------------------
function computeStraightOffsets(usableLength) {
  if (usableLength < 1.2) return [0];
  const { minEndMargin, minSlotSpacing, targetSlotSpacing, maxSlotSpacing } = METRICS;
  const maxCount = Math.max(1, Math.floor((usableLength - 2 * minEndMargin) / minSlotSpacing) + 1);
  if (maxCount === 1) return [0];
  const maxAllowedSpacing = (usableLength - 2 * minEndMargin) / (maxCount - 1);
  const spacing = Math.max(minSlotSpacing, Math.min(maxSlotSpacing, Math.min(targetSlotSpacing, maxAllowedSpacing)));
  const span = spacing * (maxCount - 1);
  const out = [];
  for (let i = 0; i < maxCount; i++) out.push(-span / 2 + i * spacing);
  return out;
}

function buildSlotRecord({ id, seatPos, seatYaw, worldPos, worldYaw, floorHeight, localStandOffset }) {
  const [sx, sy, sz] = worldPos;
  const relWorld = [sx - seatPos[0], sy - seatPos[1], sz - seatPos[2]];
  const localOff = invRotateY(relWorld, seatYaw);
  const yawOffset = normalizeAngle(worldYaw - seatYaw);
  const standDelta = rotateY(localStandOffset, worldYaw);
  const standPosition = [r4(sx + standDelta[0]), r4(floorHeight), r4(sz + standDelta[2])];
  return {
    id,
    position: [r4(sx), r4(sy), r4(sz)],
    offset: [r4(localOff[0]), r4(localOff[1]), r4(localOff[2])],
    yaw: r4(normalizeAngle(worldYaw)),
    yawOffset: r4(yawOffset),
    standOffset: [r4(localStandOffset[0]), r4(localStandOffset[1]), r4(localStandOffset[2])],
    standPosition,
  };
}

// ---------------------------------------------------------------------------
// 8. Extract All Outdoor Seat Families Directly from GLB Geometry
// ---------------------------------------------------------------------------
const labels = JSON.parse(readFileSync(LABELS_PATH, 'utf8'));
const roomsData = JSON.parse(readFileSync(ROOMS_PATH, 'utf8'));
const roomsList = Array.isArray(roomsData) ? roomsData : (roomsData.rooms || []);

function classifyRoadsideArea(wx, wz) {
  const [mx, my] = worldToMap([wx, 0, wz]);
  const nearest = labels
    .map((l) => ({ name: l.name, d: Math.hypot(l.x - mx, l.y - my) }))
    .sort((a, b) => a.d - b.d)[0];
  if (!nearest) return { area: '校园步道', label: '步道长椅' };
  if (/立德楼/.test(nearest.name)) return { area: '立德楼步道', label: '立德楼步道长椅' };
  if (/尚德楼/.test(nearest.name)) return { area: '尚德楼步道', label: '尚德楼步道长椅' };
  if (/求真园|南门/.test(nearest.name)) return { area: '求真园南路', label: '求真园南路长椅' };
  if (/北阶梯/.test(nearest.name)) return { area: '北阶梯教室旁', label: '北阶梯教室旁长椅' };
  if (/主席台|南阶梯|田径/.test(nearest.name)) return { area: '田径场西侧', label: '田径场西侧步道长椅' };
  return { area: `${nearest.name}旁`, label: `${nearest.name}旁长椅` };
}

function findNodesByName(re) {
  const out = [];
  for (let i = 0; i < nodeCount; i++) {
    const n = gltf.nodes[i];
    if (n.mesh != null && n.name && re.test(n.name)) out.push(i);
  }
  return out;
}

const rawCandidates = [];

// Family A: Roadside wood-slat benches (NODE 4 · 校园 · 人行道与地面细部, Cherry slats)
for (const ni of findNodesByName(/^校园 · 人行道与地面细部$/)) {
  const mesh = gltf.meshes[gltf.nodes[ni].mesh];
  const mat = worldMats[ni];
  for (const prim of mesh.primitives) {
    const matName = prim.material != null ? gltf.materials[prim.material].name : '';
    if (matName !== 'Cherry') continue;
    const { verts, tris } = primTrianglesWorld(prim, mat);
    for (const c of clusterSpatialComponents(verts, tris, 0.16, 0.15)) {
      const obb = computeOBB2D(c.verts);
      if (obb.length < 1.3 || obb.length > 3.5 || obb.depth < 0.35 || obb.depth > 0.7) continue;
      if (c.maxY - c.minY > 0.15 || c.maxY < 0.45 || c.maxY > 0.85) continue;
      const meta = classifyRoadsideArea(obb.cx, obb.cz);
      rawCandidates.push({
        family: 'roadside_bench',
        type: 'bench',
        area: meta.area,
        label: meta.label,
        sourceNode: ni,
        sourceMesh: gltf.nodes[ni].name,
        hasBackrest: false,
        obb,
        seatHeight: c.maxY,
        seatMinY: c.minY,
        bbox: { minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY, minZ: c.minZ, maxZ: c.maxZ },
      });
    }
  }
}

// Family B: Sishui Guitang courtyard benches (NODE 69 · 四水归堂 · 砖道与三座花坛, Cherry slats)
for (const ni of findNodesByName(/^四水归堂 · 砖道与三座花坛$/)) {
  const mesh = gltf.meshes[gltf.nodes[ni].mesh];
  const mat = worldMats[ni];
  for (const prim of mesh.primitives) {
    const matName = prim.material != null ? gltf.materials[prim.material].name : '';
    if (matName !== 'Cherry') continue;
    const { verts, tris } = primTrianglesWorld(prim, mat);
    for (const c of clusterSpatialComponents(verts, tris, 0.16, 0.15)) {
      const obb = computeOBB2D(c.verts);
      if (obb.length < 1.3 || obb.length > 3.5 || obb.depth < 0.35 || obb.depth > 0.7) continue;
      rawCandidates.push({
        family: 'sishui_bench',
        type: 'bench',
        area: '四水归堂',
        label: '四水归堂庭院长椅',
        sourceNode: ni,
        sourceMesh: gltf.nodes[ni].name,
        hasBackrest: false,
        obb,
        seatHeight: c.maxY,
        seatMinY: c.minY,
        bbox: { minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY, minZ: c.minZ, maxZ: c.maxZ },
      });
    }
  }
}

// Family C: Gengdu Garden waterside stone stools (NODE 7 · 耕读园 · 临水石台与桌凳, RailingStone caps)
for (const ni of findNodesByName(/^耕读园 · 临水石台与桌凳$/)) {
  const mesh = gltf.meshes[gltf.nodes[ni].mesh];
  const mat = worldMats[ni];
  const tables = [];
  const stools = [];
  for (const prim of mesh.primitives) {
    const matName = prim.material != null ? gltf.materials[prim.material].name : '';
    if (matName !== 'RailingStone') continue;
    const { verts, tris } = primTrianglesWorld(prim, mat);
    for (const c of clusterSpatialComponents(verts, tris, 0.08, 0.12)) {
      const dx = c.maxX - c.minX, dz = c.maxZ - c.minZ, dy = c.maxY - c.minY;
      const cx = (c.minX + c.maxX) / 2, cz = (c.minZ + c.maxZ) / 2;
      if (dx >= 0.85 && dx <= 1.45 && dz >= 0.70 && dz <= 1.25 && dy < 0.25 && c.maxY > 1.25 && c.maxY < 1.50) {
        tables.push({ cx, cz, topY: c.maxY });
      } else if (dx >= 0.38 && dx <= 0.60 && dz >= 0.38 && dz <= 0.60 && dy < 0.18 && c.maxY > 1.0 && c.maxY < 1.25) {
        stools.push({ c, cx, cz, dia: (dx + dz) / 2 });
      }
    }
  }
  for (const s of stools) {
    const nearTable = tables.slice().sort((a, b) => Math.hypot(a.cx - s.cx, a.cz - s.cz) - Math.hypot(b.cx - s.cx, b.cz - s.cz))[0];
    assert.ok(nearTable, 'Expected paired stone table near Gengdu stool');
    const fx = nearTable.cx - s.cx, fz = nearTable.cz - s.cz;
    const fLen = Math.hypot(fx, fz);
    // Snap cleanly to exact cardinal table direction if within 3°
    let yaw = yawFromForward(fx / fLen, fz / fLen);
    if (Math.abs(yaw - Math.PI / 2) < 0.06) yaw = Math.PI / 2;
    else if (Math.abs(yaw + Math.PI / 2) < 0.06) yaw = -Math.PI / 2;
    rawCandidates.push({
      family: 'gengdu_stool',
      type: 'single',
      area: '耕读园 · 临水石台',
      label: '耕读园临水石凳',
      sourceNode: ni,
      sourceMesh: gltf.nodes[ni].name,
      hasBackrest: false,
      fixedYaw: yaw,
      obb: { cx: s.cx, cz: s.cz, length: s.dia, depth: s.dia, ux: 0, uz: 1, vx: Math.sin(yaw), vz: Math.cos(yaw) },
      seatHeight: s.c.maxY,
      seatMinY: s.c.minY,
      bbox: { minX: s.c.minX, maxX: s.c.maxX, minY: s.c.minY, maxY: s.c.maxY, minZ: s.c.minZ, maxZ: s.c.maxZ },
    });
  }
}

// Family D: Houde Courtyard curved vine pergola stone benches (V1.44 arches_弧形石凳, Limestone arc slabs)
function circleFrom3Points([x1, z1], [x2, z2], [x3, z3]) {
  const d = 2 * (x1 * (z2 - z3) + x2 * (z3 - z1) + x3 * (z1 - z2));
  assert.ok(Math.abs(d) > 1e-6, 'Collinear points in curved bench arc fit');
  const a1 = x1 * x1 + z1 * z1;
  const a2 = x2 * x2 + z2 * z2;
  const a3 = x3 * x3 + z3 * z3;
  const cx = (a1 * (z2 - z3) + a2 * (z3 - z1) + a3 * (z1 - z2)) / d;
  const cz = (a1 * (x3 - x2) + a2 * (x1 - x3) + a3 * (x2 - x1)) / d;
  return { cx, cz, r: Math.hypot(x1 - cx, z1 - cz) };
}

for (const ni of findNodesByName(/^arches_弧形石凳$/)) {
  const mesh = gltf.meshes[gltf.nodes[ni].mesh];
  const mat = worldMats[ni];
  for (const prim of mesh.primitives) {
    const matName = prim.material != null ? gltf.materials[prim.material].name : '';
    if (matName !== 'Limestone') continue;
    const { verts, tris, nVerts } = primTrianglesWorld(prim, mat);
    // Split exact connected curved bench slabs by welding vertices within 2mm
    const weldMap = new Map();
    const vMap = new Int32Array(nVerts);
    for (let i = 0; i < nVerts; i++) {
      const k = `${Math.round(verts[i * 3] * 500)},${Math.round(verts[i * 3 + 1] * 500)},${Math.round(verts[i * 3 + 2] * 500)}`;
      if (!weldMap.has(k)) weldMap.set(k, weldMap.size);
      vMap[i] = weldMap.get(k);
    }
    const uf = Int32Array.from({ length: weldMap.size }, (_, i) => i);
    const find = (x) => { while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; } return x; };
    for (let i = 0; i < tris.length; i += 3) {
      const r = find(vMap[tris[i]]);
      uf[find(vMap[tris[i + 1]])] = r;
      uf[find(vMap[tris[i + 2]])] = r;
    }
    const slabMap = new Map();
    for (let i = 0; i < nVerts; i++) {
      const r = find(vMap[i]);
      let s = slabMap.get(r);
      if (!s) slabMap.set(r, (s = { verts: [], minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity }));
      const x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
      s.verts.push([x, y, z]);
      if (x < s.minX) s.minX = x; if (x > s.maxX) s.maxX = x;
      if (y < s.minY) s.minY = y; if (y > s.maxY) s.maxY = y;
      if (z < s.minZ) s.minZ = z; if (z > s.maxZ) s.maxZ = z;
    }

    // First estimate the shared garden arc center across all curved bench slabs (Kasa circle fit)
    const allTopPts = [];
    const slabs = [...slabMap.values()].map((s) => {
      const topUniq = new Map();
      for (const [x, y, z] of s.verts) {
        if (y > s.maxY - 0.005) {
          const k = `${Math.round(x * 1000)},${Math.round(z * 1000)}`;
          if (!topUniq.has(k)) topUniq.set(k, [x, z]);
        }
      }
      const top2d = [...topUniq.values()];
      for (const p of top2d) allTopPts.push(p);
      return { s, top2d };
    });
    const mx = allTopPts.reduce((acc, p) => acc + p[0], 0) / allTopPts.length;
    const mz = allTopPts.reduce((acc, p) => acc + p[1], 0) / allTopPts.length;
    let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
    for (const [x, z] of allTopPts) {
      const u = x - mx, v = z - mz;
      suu += u * u; svv += v * v; suv += u * v;
      suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
    }
    const det = suu * svv - suv * suv;
    assert.ok(Math.abs(det) > 1e-6, 'Failed to fit shared arc center for arches_弧形石凳');
    const approxCx = mx + (((suuu + suvv) / 2) * svv - ((svvv + svuu) / 2) * suv) / det;
    const approxCz = mz + (suu * ((svvv + svuu) / 2) - suv * ((suuu + suvv) / 2)) / det;

    // Fit each curved bench's exact inner & outer circular arcs
    for (const { s, top2d } of slabs) {
      if (top2d.length < 6 || s.maxY - s.minY > 0.16) continue;
      const rs = top2d.map(([x, z]) => Math.hypot(x - approxCx, z - approxCz));
      const rSplit = (Math.min(...rs) + Math.max(...rs)) / 2;
      const inner = [], outer = [];
      top2d.forEach((p, i) => (rs[i] < rSplit ? inner : outer).push(p));
      const angOf = ([x, z]) => Math.atan2(z - approxCz, x - approxCx);
      // Unwrap angles around slab mean vector so ordering works across ±PI wrap
      const aRef = Math.atan2(
        top2d.reduce((acc, p) => acc + Math.sin(angOf(p)), 0),
        top2d.reduce((acc, p) => acc + Math.cos(angOf(p)), 0)
      );
      const relAng = (p) => normalizeAngle(angOf(p) - aRef);
      inner.sort((a, b) => relAng(a) - relAng(b));
      outer.sort((a, b) => relAng(a) - relAng(b));
      assert.ok(inner.length >= 3 && outer.length >= 3, 'Expected >=3 inner/outer vertices per curved bench');

      const cIn = circleFrom3Points(inner[0], inner[Math.floor(inner.length / 2)], inner[inner.length - 1]);
      const cOut = circleFrom3Points(outer[0], outer[Math.floor(outer.length / 2)], outer[outer.length - 1]);
      const arcCx = (cIn.cx + cOut.cx) / 2;
      const arcCz = (cIn.cz + cOut.cz) / 2;
      const rIn = cIn.r;
      const rOut = cOut.r;
      const rMid = (rIn + rOut) / 2;
      const depth = rOut - rIn;

      const aEnd0 = Math.atan2(outer[0][1] - arcCz, outer[0][0] - arcCx);
      const aEnd1 = Math.atan2(outer[outer.length - 1][1] - arcCz, outer[outer.length - 1][0] - arcCx);
      const aSpan = Math.abs(normalizeAngle(aEnd1 - aEnd0));
      const aMid = normalizeAngle(aEnd0 + normalizeAngle(aEnd1 - aEnd0) / 2);
      const arcLen = rMid * aSpan;
      if (arcLen < 1.2 || arcLen > 4.0 || depth < 0.30 || depth > 0.70) continue;

      const midX = arcCx + rMid * Math.cos(aMid);
      const midZ = arcCz + rMid * Math.sin(aMid);
      rawCandidates.push({
        family: 'houde_pergola_bench',
        type: 'curved',
        area: '厚德楼内院 · 藤廊',
        label: '厚德楼藤廊弧形石凳',
        sourceNode: ni,
        sourceMesh: gltf.nodes[ni].name,
        hasBackrest: false,
        cx: midX,
        cz: midZ,
        arc: { cx: arcCx, cz: arcCz, rIn, rOut, rMid, aMid, aSpan, arcLen },
        seatHeight: s.maxY,
        seatMinY: s.minY,
        bbox: { minX: s.minX, maxX: s.maxX, minY: s.minY, maxY: s.maxY, minZ: s.minZ, maxZ: s.maxZ },
      });
    }
  }
}

// Family E: Dormitory courtyard circular tree-pit ring seats (至明/至贤/至诚楼 · 1F 内院砖地与树池座椅)
const DORM_ID_MAP = { 至诚楼: 'dorm_zhicheng_ring', 至明楼: 'dorm_zhiming_ring', 至贤楼: 'dorm_zhixian_ring' };
for (const ni of findNodesByName(/^(至明楼|至贤楼|至诚楼) · 1F 内院砖地与树池座椅$/)) {
  const name = gltf.nodes[ni].name;
  const dormName = name.match(/^(至明楼|至贤楼|至诚楼)/)[1];
  const mesh = gltf.meshes[gltf.nodes[ni].mesh];
  const mat = worldMats[ni];
  const ringPts = [];
  for (const prim of mesh.primitives) {
    const matName = prim.material != null ? gltf.materials[prim.material].name : '';
    if (matName !== 'Sill') continue;
    const { verts } = primTrianglesWorld(prim, mat);
    for (let i = 0; i < verts.length; i += 3) {
      const x = verts[i], y = verts[i + 1], z = verts[i + 2];
      if (y >= 0.45 && y <= 0.72) ringPts.push([x, y, z]);
    }
  }
  assert.ok(ringPts.length > 20, `Missing Sill ring vertices in ${name}`);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, y, z] of ringPts) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  let rIn = Infinity, rOut = 0;
  for (const [x, , z] of ringPts) {
    const r = Math.hypot(x - cx, z - cz);
    if (r < rIn) rIn = r;
    if (r > rOut) rOut = r;
  }
  rawCandidates.push({
    family: DORM_ID_MAP[dormName],
    type: 'ring',
    ringKind: 'circle',
    area: `${dormName}内院`,
    label: `${dormName}内院树池环椅`,
    sourceNode: ni,
    sourceMesh: name,
    hasBackrest: false,
    cx, cz, rIn, rOut,
    seatHeight: maxY,
    seatMinY: minY,
    bbox: { minX, maxX, minY, maxY, minZ, maxZ },
  });
}

// Family F: Houde II 5F open-air viewing terrace rectangular rosewood ring bench (NODE 2266 · 厚德楼 ② · 红木条环椅与树池)
for (const ni of findNodesByName(/^厚德楼 ② · 红木条环椅与树池$/)) {
  const mesh = gltf.meshes[gltf.nodes[ni].mesh];
  const mat = worldMats[ni];
  const slatPts = [];
  const planterPts = [];
  for (const prim of mesh.primitives) {
    const matName = prim.material != null ? gltf.materials[prim.material].name : '';
    const { verts } = primTrianglesWorld(prim, mat);
    if (/^Rosewood/i.test(matName)) {
      for (let i = 0; i < verts.length; i += 3) {
        const y = verts[i + 1];
        if (y > 18.25 && y < 18.45) {
          slatPts.push([verts[i], y, verts[i + 2]]);
        } else if (y >= 18.50 && y < 18.90) {
          planterPts.push([verts[i], y, verts[i + 2]]);
        }
      }
    } else if (/Aluminium/i.test(matName)) {
      for (let i = 0; i < verts.length; i += 3) {
        const y = verts[i + 1];
        if (y >= 18.50 && y < 18.90) {
          planterPts.push([verts[i], y, verts[i + 2]]);
        }
      }
    }
  }
  assert.ok(slatPts.length > 30, 'Missing Rosewood ring bench vertices');
  assert.ok(planterPts.length > 20, 'Missing inner planter backrest vertices in Rosewood ring bench');
  const obb = computeOBB2D(slatPts);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, y, z] of slatPts) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  // Measure inner planter wall extent along the exact same OBB axes
  let puMin = Infinity, puMax = -Infinity, pvMin = Infinity, pvMax = -Infinity, planterTopY = -Infinity;
  for (const [x, y, z] of planterPts) {
    const u = (x - obb.cx) * obb.ux + (z - obb.cz) * obb.uz;
    const v = (x - obb.cx) * obb.vx + (z - obb.cz) * obb.vz;
    if (u < puMin) puMin = u; if (u > puMax) puMax = u;
    if (v < pvMin) pvMin = v; if (v > pvMax) pvMax = v;
    if (y > planterTopY) planterTopY = y;
  }
  const innerLength = puMax - puMin;
  const innerDepth = pvMax - pvMin;
  const rimDepthU = (obb.length - innerLength) / 2;
  const rimDepthV = (obb.depth - innerDepth) / 2;
  const hasBackrest = planterTopY > maxY + 0.20;
  rawCandidates.push({
    family: 'houde_terrace_ring',
    type: 'ring',
    ringKind: 'rect',
    area: '厚德楼 ② · 5F 观景平台',
    label: '厚德楼 ② 5F 红木环椅',
    sourceNode: ni,
    sourceMesh: gltf.nodes[ni].name,
    hasBackrest,
    obb,
    innerLength,
    innerDepth,
    rimDepth: (rimDepthU + rimDepthV) / 2,
    seatHeight: maxY,
    seatMinY: minY,
    bbox: { minX, maxX, minY, maxY, minZ, maxZ },
  });
}

// Family G: Canteen 2 2F open-air rooftop balcony picnic benches (NODE 3095 · 二饭堂 · 二层露天阳台与架空廊)
for (const ni of findNodesByName(/^二饭堂 · 二层露天阳台与架空廊$/)) {
  const mesh = gltf.meshes[gltf.nodes[ni].mesh];
  const mat = worldMats[ni];
  const tables = [];
  const benches = [];
  for (const prim of mesh.primitives) {
    const matName = prim.material != null ? gltf.materials[prim.material].name : '';
    if (matName === 'HallPaper') {
      const { verts, tris } = primTrianglesWorld(prim, mat);
      for (const c of clusterSpatialComponents(verts, tris, 0.16, 0.15)) {
        const obb = computeOBB2D(c.verts);
        if (obb.length > 1.5 && c.maxY > 4.9) tables.push({ obb, topY: c.maxY });
      }
    } else if (matName === 'HallOak') {
      const { verts, tris } = primTrianglesWorld(prim, mat);
      for (const c of clusterSpatialComponents(verts, tris, 0.16, 0.15)) {
        const obb = computeOBB2D(c.verts);
        if (obb.length >= 1.5 && obb.length <= 3.0 && obb.depth >= 0.30 && obb.depth <= 0.55 && c.maxY > 4.5 && c.maxY < 4.9) {
          benches.push({ c, obb });
        }
      }
    }
  }
  for (const { c, obb } of benches) {
    const nearTable = tables.slice().sort(
      (a, b) => Math.hypot(a.obb.cx - obb.cx, a.obb.cz - obb.cz) - Math.hypot(b.obb.cx - obb.cx, b.obb.cz - obb.cz)
    )[0];
    assert.ok(nearTable, 'Expected paired outdoor table on Canteen 2 2F balcony');
    const toTableX = nearTable.obb.cx - obb.cx, toTableZ = nearTable.obb.cz - obb.cz;
    const dot = toTableX * obb.vx + toTableZ * obb.vz;
    const fx = dot >= 0 ? obb.vx : -obb.vx;
    const fz = dot >= 0 ? obb.vz : -obb.vz;
    rawCandidates.push({
      family: 'canteen2_balcony_bench',
      type: 'bench',
      area: '二饭堂 · 2F 露天阳台',
      label: '二饭堂 2F 露天阳台长椅',
      sourceNode: ni,
      sourceMesh: gltf.nodes[ni].name,
      hasBackrest: false,
      fixedYaw: yawFromForward(fx, fz),
      frontLipInset: obb.depth / 2, // narrow 0.37m bench: center sits 0.185m behind front lip & maximizes table clearance
      obb,
      seatHeight: c.maxY,
      seatMinY: c.minY,
      bbox: { minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY, minZ: c.minZ, maxZ: c.maxZ },
    });
  }
}

// ---------------------------------------------------------------------------
// 9. Build Spatial Raycaster Around All Extracted Candidates
// ---------------------------------------------------------------------------
const world = buildSpatialWorld(rawCandidates.map((c) => c.bbox));

// Deterministically group & sort candidates by spatial coordinates before assigning IDs
const FAMILY_ORDER = [
  'roadside_bench',
  'sishui_bench',
  'gengdu_stool',
  'houde_pergola_bench',
  'dorm_zhicheng_ring',
  'dorm_zhiming_ring',
  'dorm_zhixian_ring',
  'houde_terrace_ring',
  'canteen2_balcony_bench',
];

const byFamily = new Map();
for (const c of rawCandidates) {
  if (!byFamily.has(c.family)) byFamily.set(c.family, []);
  byFamily.get(c.family).push(c);
}

const ordered = [];
for (const fam of FAMILY_ORDER) {
  const list = byFamily.get(fam) || [];
  // Deterministic spatial sort: for sishui_bench sort by (Z row, then X);
  // for all others sort by (round(X*2), round(Z*2), round(Y*2))
  list.sort((a, b) => {
    const ax = a.obb ? a.obb.cx : a.cx, az = a.obb ? a.obb.cz : a.cz;
    const bx = b.obb ? b.obb.cx : b.cx, bz = b.obb ? b.obb.cz : b.cz;
    if (fam === 'sishui_bench') {
      return Math.round(az * 2) - Math.round(bz * 2) || Math.round(ax * 2) - Math.round(bx * 2);
    }
    if (fam === 'houde_pergola_bench' && a.arc && b.arc) {
      return a.arc.aMid - b.arc.aMid;
    }
    return Math.round(ax * 2) - Math.round(bx * 2) ||
           Math.round(az * 2) - Math.round(bz * 2) ||
           Math.round(a.seatHeight * 2) - Math.round(b.seatHeight * 2);
  });
  list.forEach((c, idx) => {
    c.id = `${fam}_${String(idx + 1).padStart(2, '0')}`;
    ordered.push(c);
  });
}

// ---------------------------------------------------------------------------
// 10. Resolve Floor Height, Facing Yaw, Slots, and Calibration Overrides
// ---------------------------------------------------------------------------
const seats = [];

for (const c of ordered) {
  const ov = CALIBRATION_OVERRIDES[c.id] || {};
  if (ov.exclude) continue;

  const cx = c.obb ? c.obb.cx : c.cx;
  const cz = c.obb ? c.obb.cz : c.cz;
  const seatHeight = c.seatHeight;
  const seatBoxFilter = (tri) => !(
    tri.minX >= c.bbox.minX - 0.05 && tri.maxX <= c.bbox.maxX + 0.05 &&
    tri.minZ >= c.bbox.minZ - 0.05 && tri.maxZ <= c.bbox.maxZ + 0.05 &&
    tri.minY >= c.seatMinY - 0.05 && tri.maxY <= c.seatHeight + 0.05
  );

  // Measure floor height directly beneath or just outside seat footprint
  let floorHeight = null;
  if (c.type === 'ring') {
    const probeR = c.ringKind === 'circle' ? c.rOut + 0.55 : Math.max(c.obb.length, c.obb.depth) / 2 + 0.55;
    const samples = [];
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4;
      const gy = world.groundAt(cx + Math.cos(a) * probeR, seatHeight - 0.05, cz + Math.sin(a) * probeR);
      if (gy != null && seatHeight - gy > 0.30 && seatHeight - gy < 0.75) samples.push(gy);
    }
    assert.ok(samples.length > 0, `Could not detect floor height around ring seat ${c.id}`);
    samples.sort((a, b) => a - b);
    floorHeight = samples[Math.floor(samples.length / 2)];
  } else {
    const probes = [
      [cx, cz],
      [cx + 0.65, cz], [cx - 0.65, cz],
      [cx, cz + 0.65], [cx, cz - 0.65],
    ];
    const samples = [];
    for (const [px, pz] of probes) {
      const gy = world.groundAt(px, c.seatMinY - 0.04, pz, seatBoxFilter);
      if (gy != null && seatHeight - gy > 0.30 && seatHeight - gy < 0.75) samples.push(gy);
    }
    assert.ok(samples.length > 0, `Could not detect floor height under seat ${c.id}`);
    samples.sort((a, b) => a - b);
    floorHeight = samples[Math.floor(samples.length / 2)];
  }

  const interactRadius = ov.interactRadius ?? METRICS.defaultInteractRadius;
  const hasBackrest = ov.hasBackrest ?? c.hasBackrest;
  const area = ov.area ?? c.area;
  const label = ov.label ?? c.label;
  const standOffset = ov.standOffset ?? [0, 0, METRICS.defaultStandDist];

  // Determine seat yaw & construct slots per geometry type
  let seatYaw = 0;
  let seatLength = 0;
  let seatDepth = 0;
  const slots = [];
  const seatPos = [r4(cx), r4(seatHeight), r4(cz)];

  if (c.type === 'single') {
    seatYaw = ov.yaw ?? c.fixedYaw;
    seatLength = c.obb.length;
    seatDepth = c.obb.depth;
    slots.push(buildSlotRecord({
      id: 0,
      seatPos,
      seatYaw,
      worldPos: [cx, seatHeight, cz],
      worldYaw: seatYaw,
      floorHeight,
      localStandOffset: standOffset,
    }));
  } else if (c.type === 'bench') {
    seatLength = c.obb.length;
    seatDepth = c.obb.depth;
    if (ov.yaw != null) {
      seatYaw = normalizeAngle(ov.yaw);
    } else if (c.fixedYaw != null) {
      seatYaw = normalizeAngle(c.fixedYaw);
    } else {
      // Auto-orient facing toward the more unobstructed open side (+v vs -v)
      const { vx, vz } = c.obb;
      const clearSide = (sx, sz) => {
        const h1 = world.raySolid(cx, seatHeight + 0.35, cz, sx, 0, sz, 10, seatBoxFilter);
        const h2 = world.raySolid(cx, floorHeight + 0.25, cz, sx, 0, sz, 10, seatBoxFilter);
        return Math.min(h1 ? h1.dist : 10, h2 ? h2.dist : 10);
      };
      const dPos = clearSide(vx, vz);
      const dNeg = clearSide(-vx, -vz);
      if (Math.abs(dPos - dNeg) > 0.25) {
        seatYaw = dPos > dNeg ? yawFromForward(vx, vz) : yawFromForward(-vx, -vz);
      } else {
        // Tie-break deterministically toward +Z (south/sunward) or +X
        const preferPos = vz > 0.1 || (Math.abs(vz) <= 0.1 && vx >= 0);
        seatYaw = preferPos ? yawFromForward(vx, vz) : yawFromForward(-vx, -vz);
      }
    }

    // Shift slots slightly forward toward front lip on deeper benches so calves drop cleanly
    const lipInset = ov.frontLipInset ?? c.frontLipInset ?? METRICS.frontLipInset;
    const forwardShift = Math.max(0, seatDepth / 2 - lipInset);
    const alongOffsets = computeStraightOffsets(seatLength);

    // Local +X along bench is rotateY([1, 0, 0], seatYaw) = (cos(yaw), 0, -sin(yaw))
    const fwdX = Math.sin(seatYaw), fwdZ = Math.cos(seatYaw);
    const sideX = Math.cos(seatYaw), sideZ = -Math.sin(seatYaw);

    alongOffsets.forEach((sOff, idx) => {
      const wx = cx + sideX * sOff + fwdX * forwardShift;
      const wz = cz + sideZ * sOff + fwdZ * forwardShift;
      slots.push(buildSlotRecord({
        id: idx,
        seatPos,
        seatYaw,
        worldPos: [wx, seatHeight, wz],
        worldYaw: seatYaw,
        floorHeight,
        localStandOffset: standOffset,
      }));
    });
  } else if (c.type === 'curved') {
    const { cx: arcCx, cz: arcCz, rIn, rOut, aMid, aSpan, arcLen } = c.arc;
    const lipInset = ov.frontLipInset ?? METRICS.frontLipInset;
    const rSlot = rOut - lipInset;
    seatLength = arcLen;
    seatDepth = rOut - rIn;
    // Face radially outward onto the diamond-tiled covered pergola walkway
    seatYaw = ov.yaw ?? yawFromForward(Math.cos(aMid), Math.sin(aMid));
    const arcLenAtSlot = rSlot * aSpan;
    const alongOffsets = computeStraightOffsets(arcLenAtSlot);
    alongOffsets.forEach((sOff, idx) => {
      const aSlot = normalizeAngle(aMid + sOff / rSlot);
      const wx = arcCx + Math.cos(aSlot) * rSlot;
      const wz = arcCz + Math.sin(aSlot) * rSlot;
      const slotYaw = yawFromForward(Math.cos(aSlot), Math.sin(aSlot));
      slots.push(buildSlotRecord({
        id: idx,
        seatPos,
        seatYaw,
        worldPos: [wx, seatHeight, wz],
        worldYaw: slotYaw,
        floorHeight,
        localStandOffset: standOffset,
      }));
    });
  } else if (c.type === 'ring' && c.ringKind === 'circle') {
    seatYaw = ov.yaw ?? 0;
    seatLength = 2 * c.rOut;
    seatDepth = c.rOut - c.rIn;
    const rSlot = c.rOut - METRICS.frontLipInset;
    const rShoulder = rSlot - METRICS.ringShoulderInset;
    // Dynamically pick maximum N whose shoulder-plane chord >= 0.88m
    let nSlots = 1;
    for (let n = 2; n <= 24; n++) {
      const shoulderChord = 2 * rShoulder * Math.sin(Math.PI / n);
      if (shoulderChord >= 0.88) nSlots = n;
      else break;
    }
    for (let idx = 0; idx < nSlots; idx++) {
      const yaw = normalizeAngle((idx * 2 * Math.PI) / nSlots);
      const wx = cx + Math.sin(yaw) * rSlot;
      const wz = cz + Math.cos(yaw) * rSlot;
      slots.push(buildSlotRecord({
        id: idx,
        seatPos,
        seatYaw,
        worldPos: [wx, seatHeight, wz],
        worldYaw: yaw,
        floorHeight,
        localStandOffset: standOffset,
      }));
    }
  } else if (c.type === 'ring' && c.ringKind === 'rect') {
    const { ux, uz, vx, vz, length: L, depth: D } = c.obb;
    // Base seat yaw aligns with +v outward normal
    seatYaw = ov.yaw ?? yawFromForward(vx, vz);
    seatLength = L;
    seatDepth = c.rimDepth;
    const halfU = L / 2 - METRICS.frontLipInset;
    const halfV = D / 2 - METRICS.frontLipInset;
    // Lay out slots along all 4 sides using inner flat backrest span so corners never collide
    const longOffsets = computeStraightOffsets(c.innerLength);
    const shortOffsets = computeStraightOffsets(c.innerDepth);
    const sideDefs = [
      { offsets: longOffsets,  ax: ux,  az: uz,  nx: vx,  nz: vz,  dist: halfV },
      { offsets: shortOffsets, ax: -vx, az: -vz, nx: ux,  nz: uz,  dist: halfU },
      { offsets: longOffsets,  ax: -ux, az: -uz, nx: -vx, nz: -vz, dist: halfV },
      { offsets: shortOffsets, ax: vx,  az: vz,  nx: -ux, nz: -uz, dist: halfU },
    ];
    let idx = 0;
    for (const side of sideDefs) {
      const yaw = yawFromForward(side.nx, side.nz);
      for (const sOff of side.offsets) {
        const wx = cx + side.nx * side.dist + side.ax * sOff;
        const wz = cz + side.nz * side.dist + side.az * sOff;
        slots.push(buildSlotRecord({
          id: idx++,
          seatPos,
          seatYaw,
          worldPos: [wx, seatHeight, wz],
          worldYaw: yaw,
          floorHeight,
          localStandOffset: standOffset,
        }));
      }
    }
  }

  seats.push({
    id: c.id,
    zone: 'outdoor',
    type: c.type,
    area,
    label,
    position: seatPos,
    seatHeight: r4(seatHeight),
    floorHeight: r4(floorHeight),
    yaw: r4(normalizeAngle(seatYaw)),
    length: r3(seatLength),
    depth: r3(seatDepth),
    hasBackrest,
    interactRadius: r3(interactRadius),
    standOffset: [r4(standOffset[0]), r4(standOffset[1]), r4(standOffset[2])],
    slots,
  });
}

// ---------------------------------------------------------------------------
// 11. Strict Built-In Verification Suite
// ---------------------------------------------------------------------------
const seenIds = new Set();
let totalSlots = 0;
const warnings = [];

for (const seat of seats) {
  // 11.1 Unique deterministic ID & schema sanity
  assert.ok(!seenIds.has(seat.id), `Duplicate seat id: ${seat.id}`);
  seenIds.add(seat.id);
  assert.equal(seat.zone, 'outdoor', `Non-outdoor seat: ${seat.id}`);
  assert.ok(['bench', 'single', 'ring', 'curved'].includes(seat.type), `Invalid type: ${seat.type}`);
  assert.ok(seat.position.every(Number.isFinite), `Non-finite position on ${seat.id}`);
  assert.ok(Number.isFinite(seat.seatHeight) && Number.isFinite(seat.floorHeight), `Non-finite height on ${seat.id}`);
  assert.ok(Number.isFinite(seat.yaw), `Non-finite yaw on ${seat.id}`);
  assert.ok(Number.isFinite(seat.length) && seat.length > 0.3, `Invalid length on ${seat.id}: ${seat.length}`);
  assert.ok(Number.isFinite(seat.depth) && seat.depth > 0.3, `Invalid depth on ${seat.id}: ${seat.depth}`);
  assert.ok(seat.standOffset.every(Number.isFinite), `Non-finite standOffset on ${seat.id}`);
  assert.ok(seat.interactRadius >= 1.5 && seat.interactRadius <= 2.0, `interactRadius out of [1.5, 2.0] for ${seat.id}`);
  assert.ok(seat.slots.length >= 1, `Seat has zero slots: ${seat.id}`);

  // 11.2 Seat-to-floor height sanity (0.38m–0.62m)
  const seatRise = seat.seatHeight - seat.floorHeight;
  assert.ok(seatRise >= 0.38 && seatRise <= 0.62, `Unrealistic seat height rise ${seatRise.toFixed(3)}m for ${seat.id}`);

  // 11.3 Non-indoor sanity against src/rooms.json (map coords)
  const [mx, my, mz] = worldToMap(seat.position);
  for (const r of roomsList) {
    if (!r.centre || !r.width || !r.depth) continue;
    if (Math.abs(mz - r.centre[2]) > 2.2) continue;
    const dx = mx - r.centre[0], dy = my - r.centre[1];
    const a = r.a || 0;
    const ca = Math.cos(-a), sa = Math.sin(-a);
    const lx = dx * ca - dy * sa, ly = dx * sa + dy * ca;
    if (Math.abs(lx) < r.width / 2 - 0.25 && Math.abs(ly) < r.depth / 2 - 0.25) {
      assert.fail(`Seat ${seat.id} falls inside indoor room ${r.wing || ''} F${r.floor || ''} (${r.title || r.kind || ''})`);
    }
  }

  // 11.4 Per-slot invariants (transform round-trip, spacing, sky, water, stand-up safety)
  seat.slots.forEach((slot, idx) => {
    assert.equal(slot.id, idx, `Non-contiguous slot id on ${seat.id}`);
    totalSlots++;

    // Exact rotateY(offset, seat.yaw) === slot.position - seat.position
    const rotOff = rotateY(slot.offset, seat.yaw);
    const px = seat.position[0] + rotOff[0];
    const py = seat.position[1] + rotOff[1];
    const pz = seat.position[2] + rotOff[2];
    const posErr = Math.hypot(px - slot.position[0], py - slot.position[1], pz - slot.position[2]);
    assert.ok(posErr < 0.002, `Slot offset/position mismatch (${posErr}m) on ${seat.id}:${slot.id}`);

    // Exact yawOffset check
    const yawErr = Math.abs(normalizeAngle(seat.yaw + slot.yawOffset - slot.yaw));
    assert.ok(yawErr < 0.002, `Slot yaw/yawOffset mismatch (${yawErr}rad) on ${seat.id}:${slot.id}`);

    // Exact standOffset -> standPosition check
    const sDelta = rotateY(slot.standOffset, slot.yaw);
    const stErr = Math.hypot(
      slot.position[0] + sDelta[0] - slot.standPosition[0],
      slot.position[2] + sDelta[2] - slot.standPosition[2]
    );
    assert.ok(stErr < 0.002, `Slot standOffset/standPosition mismatch (${stErr}m) on ${seat.id}:${slot.id}`);

    // Open-sky / outdoor headroom check (no solid indoor ceiling < 4.5m; open-air pergola trellis/arch ribs >= 2.05m above seat allowed)
    const ceil = world.ceilingAt(slot.position[0], slot.position[1] + 0.3, slot.position[2], 4.5);
    if (ceil) {
      const ceilNodeName = gltf.nodes[ceil.node]?.name || '';
      const isPergolaTrellis = (/Rimwood/i.test(ceil.matName) || /藤廊/.test(ceilNodeName)) && ceil.dist >= 1.75;
      assert.ok(isPergolaTrellis, `Low ceiling ${ceil.dist.toFixed(2)}m (${ceil.matName} / ${ceilNodeName}) above outdoor seat ${seat.id}:${slot.id}`);
    }

    // Non-water check for both seat slot and standPosition
    const wSeat = world.waterAt(slot.position[0], slot.position[1] + 0.2, slot.position[2]);
    if (wSeat && wSeat.point.y > seat.floorHeight - 0.5) {
      assert.fail(`Seat slot ${seat.id}:${slot.id} sits over water`);
    }
    const wStand = world.waterAt(slot.standPosition[0], slot.standPosition[1] + 0.5, slot.standPosition[2]);
    if (wStand && wStand.point.y > seat.floorHeight - 0.5) {
      assert.fail(`Stand position ${seat.id}:${slot.id} lands in water`);
    }

    // Stand-up floor check (solid walkable triangle at floorHeight ± 0.15m)
    const [stx, sty, stz] = slot.standPosition;
    const standGround = world.groundAt(stx, sty + 0.65, stz);
    assert.ok(standGround != null, `No floor triangle under standPosition for ${seat.id}:${slot.id}`);
    const floorDiff = Math.abs(standGround - seat.floorHeight);
    assert.ok(floorDiff < 0.15, `Stand floor mismatch (${floorDiff.toFixed(3)}m) for ${seat.id}:${slot.id}`);

    // 8-ray horizontal capsule clearance at hip & chest heights at standPosition
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4;
      const dx = Math.cos(a), dz = Math.sin(a);
      for (const hOff of [0.35, 0.85]) {
        const hit = world.raySolid(stx, standGround + hOff, stz, dx, 0, dz, METRICS.playerCapsuleRadius + 0.06);
        assert.ok(
          !hit,
          `Stand position blocked at ${hit?.dist.toFixed(2)}m (${hit?.matName}) for ${seat.id}:${slot.id} at h+${hOff}`
        );
      }
    }
  });

  // 11.5 Multi-person pairwise spacing check (>= 0.85m between every pair of slots)
  for (let i = 0; i < seat.slots.length; i++) {
    for (let j = i + 1; j < seat.slots.length; j++) {
      const a = seat.slots[i].position, b = seat.slots[j].position;
      const d = Math.hypot(a[0] - b[0], a[2] - b[2]);
      assert.ok(d >= METRICS.minSlotSpacing - 1e-3, `Slots ${i}&${j} too close (${d.toFixed(3)}m) on ${seat.id}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 12. Write Deterministic src/seats.json
// ---------------------------------------------------------------------------
// Each theater row shares one mesh. The Velvet top faces give the true
// cushion height and center even across the two aisles and wider central block.
const rows = findNodesByName(/^梦想剧场 · 红绒座椅 · (池座|楼座) \d+$/);
assert.equal(rows.length, 23);
for (const ni of rows) {
  const node = gltf.nodes[ni];
  const [, level, number] = node.name.match(/(池座|楼座) (\d+)$/);
  const balcony = level === '楼座';
  const prim = gltf.meshes[node.mesh].primitives.find(p => gltf.materials[p.material].name === 'Velvet');
  const { verts, tris } = primTrianglesWorld(prim, worldMats[ni]);
  const pads = clusterSpatialComponents(verts, tris, .002, .002).sort((a,b) => a.minX-b.minX);
  assert.equal(pads.length, 30);
  const origin = new T.Vector3().setFromMatrixPosition(worldMats[ni]);
  const slots = pads.map((pad,id) => {
    const x = r4((pad.minX+pad.maxX)/2);
    // The two draped tables block the front of the middle block.
    // Approach these chairs from the clear gap behind the backrest.
    const rear = !balcony && [6,8].includes(Number(number)) && Math.abs(x-origin.x)<5.5;
    // Face +Z toward the stage. Stand halfway between the cushion lip
    // (+.333) and the preceding backrest (pitch minus .442).
    const position = [x, r4(pad.maxY), r4(pad.maxZ-(rear?.35:.13))];
    const standPosition = rear
      ? [x, r4(origin.y+.134), r4(origin.z-.625)]
      : [x, r4(origin.y-(balcony?.185:.134)), r4(origin.z+(balcony?.625:.515))];
    return {id, position, standPosition};
  });
  for (let i=1; i<slots.length; i++) {
    assert.ok(slots[i].position[0]-slots[i-1].position[0] > .67);
  }
  seats.push({
    id: 'theater_'+(balcony?'upper_':'lower_')+number, type: 'theater',
    area: level+Number(number)+'排', position: [r4(origin.x), ...slots[0].position.slice(1)],
    floorHeight: r4(origin.y), seatHeight: slots[0].position[1],
    yaw: 0, hasBackrest: true, interactRadius: .88, slots
  });
  totalSlots += slots.length;
}

const catalog = {
  version: 1,
  coordSystem: 'threejs-world-yup',
  source: {
    glb: `output/${manifest.geometry}`,
    glbSha256,
    mapSha256: manifest.sha256,
  },
  metrics: {
    characterMaxWidth: METRICS.frogSeatedWidth,
    minSlotSpacing: METRICS.minSlotSpacing,
    defaultEndMargin: METRICS.minEndMargin,
    frontLipInset: METRICS.frontLipInset,
  },
  seats,
};

const jsonText = JSON.stringify(catalog, null, 2) + '\n';
writeFileSync(OUTPUT_PATH, jsonText, 'utf8');
const outSha = createHash('sha256').update(jsonText).digest('hex');

// ---------------------------------------------------------------------------
// 13. Print Verification Summary
// ---------------------------------------------------------------------------
const byArea = new Map();
const byType = new Map();
for (const s of seats) {
  const a = byArea.get(s.area) || { seats: 0, slots: 0, types: new Set() };
  a.seats++; a.slots += s.slots.length; a.types.add(s.type);
  byArea.set(s.area, a);
  const t = byType.get(s.type) || { seats: 0, slots: 0 };
  t.seats++; t.slots += s.slots.length;
  byType.set(s.type, t);
}

console.log(`Extracted ${seats.length} seat groups (${totalSlots} slots) -> src/seats.json`);
console.log(`Output SHA-256: ${outSha}`);
console.log('\nBy type:');
for (const [type, info] of byType) {
  console.log(`  ${type.padEnd(10)} ${String(info.seats).padStart(3)} seats  ${String(info.slots).padStart(3)} slots`);
}
console.log('\nBy area:');
for (const [area, info] of byArea) {
  console.log(`  ${area.padEnd(20)} ${String(info.seats).padStart(3)} seats  ${String(info.slots).padStart(3)} slots  [${[...info.types].join(',')}]`);
}
if (warnings.length) {
  console.log('\nWarnings:');
  for (const w of warnings) console.log('  -', w);
}
console.log('\nAll verification assertions PASSED.');
