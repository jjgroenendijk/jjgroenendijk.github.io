import { LEVELS, commonLibrary, frameStruct, hizLibrary, shadowLibrary } from './common.js';
import { groundSampleLibrary, groundShadingLibrary } from './ground.js';
import { GROUND_COUNT } from './materials.js';
import { shoreLibrary } from './shore.js';

// Half-size of a clipmap level in cells.
const GRID_M = 96,
  // Vertices per level side.
  SIDE = GRID_M * 2 + 1,
  // Each level is split into TILES x TILES clusters for culling.
  TILES = 8,
  TILE = (GRID_M * 2) / TILES,
  VEC4_BYTES = 16,
  // Cache layers: one per level with (height, normal x, normal z, horizon shadow),
  // then one per level with the ground's shape and cover (horizon occlusion, curvature, packed region and forest).
  CACHE_LAYERS = LEVELS * 2,
  // The clipmap cache is addressed toroidally: a world lattice point keeps its
  // texel while its level moves, so a move only re-bakes the rows and columns
  // that scrolled into view (see terrainCacheWGSL).
  cacheLibrary = /* wgsl */ `
@group(0) @binding(1) var cacheTex: texture_2d_array<f32>;
// texel of grid point g (-GRID_M..GRID_M around the level centre) of a level
fn cacheTexel(lvl: u32, g: vec2i) -> vec2i {
  let Lv = F.levels[lvl];
  let G = vec2i(round(Lv.xy / Lv.z)) + clamp(g, vec2i(-${GRID_M}), vec2i(${GRID_M}));
  return ((G % ${SIDE}) + ${SIDE}) % ${SIDE};
}
fn cacheFetch(lvl: u32, g: vec2i) -> vec4f { return textureLoad(cacheTex, cacheTexel(lvl, g), lvl, 0); }
// x: sky visibility (horizon based occlusion), y: curvature (1/m, > 0 in hollows)
// z: region (dry, volcanic), w: forest density and canopy lumps, two 12 bit values each
struct Shape { sky: vec2f, region: vec2f, forest: vec2f };
fn unpack12(x: f32) -> vec2f { return vec2f(floor(x / 4096.0), x % 4096.0) / 4095.0; }
fn cacheShape(lvl: u32, g: vec2i) -> Shape {
  let s = textureLoad(cacheTex, cacheTexel(lvl, g), lvl + ${LEVELS}u, 0);
  return Shape(s.xy, unpack12(s.z), unpack12(s.w));
}

// Terrain height as drawn: bilinear lookup in the finest clipmap level that
// covers the point (used to place distant instances without any noise).
fn cacheHeight(p: vec2f) -> f32 {
  for (var l = 0u; l < ${LEVELS}u; l++) {
    let Lv = F.levels[l];
    let g = (p - Lv.xy) / Lv.z;
    // the outermost level reaches further than anything is placed
    if (l < ${LEVELS - 1}u && any(abs(g) > vec2f(${GRID_M - 1}.0))) { continue; }
    let i = vec2i(floor(g)); let f = g - floor(g);
    let h00 = cacheFetch(l, i).x;
    let h10 = cacheFetch(l, i + vec2i(1, 0)).x;
    let h01 = cacheFetch(l, i + vec2i(0, 1)).x;
    let h11 = cacheFetch(l, i + vec2i(1, 1)).x;
    return mix(mix(h00, h10, f.x), mix(h01, h11, f.x), f.y);
  }
  return 0.0;
}
`,
  // Compute: bake heights, normals and far horizon shadows into a clipmap texture
  // array. Each dispatch covers one rectangle of a level: the rows or columns that
  // scrolled into its window, or a band refreshed so horizon shadows follow the sun.
  BAKE_BYTES = 2 * VEC4_BYTES,
  BAKE_WORKGROUP = 64,
  terrainCacheWGSL = /* wgsl */ `${frameStruct}${commonLibrary}
@group(0) @binding(1) var cacheOut: texture_storage_2d_array<rgba32float, write>;
struct Bake {
  rect: vec4u,  // first column and row, columns, rows
  level: u32,
  fresh: u32,   // 1: new texels, 0: only the sun-dependent shadow changed
};
@group(0) @binding(6) var<uniform> B: Bake;

fn horizonShadow(p: vec2f, h: f32, spacing: f32) -> f32 {
  let L = F.lightDir.xyz;
  if (L.y < -0.05) { return 1.0; }
  var sh = 1.0;
  let dir = normalize(L.xz + vec2f(1e-5));
  let slope = L.y / max(length(L.xz), 1e-3);
  var t = spacing * 2.0;
  for (var i = 0; i < 12; i++) {
    let q = p + dir * t;
    let th = baseHeight(q);
    let ry = max(h, 0.0) + 2.0 + t * slope;
    sh = min(sh, sat((ry - th) / (t * 0.06) + 0.5));
    t *= 1.55;
    if (t > 4000.0 || sh < 0.01) { break; }
  }
  return sh;
}

// Sky visibility from the horizon in 6 directions, out to ~15 grid cells.
fn horizonOcclusion(p: vec2f, h: f32, spacing: f32) -> f32 {
  var vis = 0.0;
  for (var d = 0; d < 6; d++) {
    let a = f32(d) * (TAU / 6.0) + 0.3;
    let dir = vec2f(cos(a), sin(a));
    var t = max(spacing, 0.5) * 2.0;
    var top = 0.0;
    for (var i = 0; i < 4; i++) {
      top = max(top, (terrainHeight(p + dir * t) - h) / t);
      t *= 2.0;
    }
    vis += 1.0 - top / sqrt(1.0 + top * top); // 1 - sin(horizon elevation)
  }
  return vis / 6.0;
}

// Laplacian of the height over a few metres: > 0 in hollows, < 0 on ridges.
fn curvature(p: vec2f, h: f32, spacing: f32) -> f32 {
  let r = max(spacing * 2.0, 3.0);
  let s = terrainHeight(p + vec2f(r, 0.0)) + terrainHeight(p - vec2f(r, 0.0))
        + terrainHeight(p + vec2f(0.0, r)) + terrainHeight(p - vec2f(0.0, r));
  return (s - 4.0 * h) / (r * r);
}

fn pack12(v: vec2f) -> f32 { let k = round(clamp(v, vec2f(0.0), vec2f(1.0)) * 4095.0); return k.x * 4096.0 + k.y; }

@compute @workgroup_size(${BAKE_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= B.rect.z * B.rect.w) { return; }
  let lvl = B.level;
  let g = vec2f(B.rect.xy + vec2u(gid.x % B.rect.z, gid.x / B.rect.z)) - ${GRID_M}.0;
  let Lv = F.levels[lvl];
  let p = Lv.xy + g * Lv.z;
  let h = terrainHeight(p);
  let e = max(Lv.z, 0.35);
  let hx0 = terrainHeight(p - vec2f(e, 0.0));
  let hx1 = terrainHeight(p + vec2f(e, 0.0));
  let hz0 = terrainHeight(p - vec2f(0.0, e));
  let hz1 = terrainHeight(p + vec2f(0.0, e));
  let n = normalize(vec3f(hx0 - hx1, 2.0 * e, hz0 - hz1));
  let sh = select(1.0, horizonShadow(p, h, Lv.z), lvl >= 2u);
  let G = vec2i(round(Lv.xy / Lv.z)) + vec2i(g);
  let texel = ((G % ${SIDE}) + ${SIDE}) % ${SIDE};
  textureStore(cacheOut, texel, i32(lvl), vec4f(h, n.x, n.z, sh));
  // shape and cover do not depend on the sun: only new texels need them
  if (B.fresh == 1u) {
    let lump = 0.5 + 0.5 * gnoise(p * (1024.0 / W), 1024, 191u);
    textureStore(cacheOut, texel, i32(lvl + ${LEVELS}u), vec4f(horizonOcclusion(p, h, Lv.z), curvature(p, h, Lv.z),
      pack12(region(p)), pack12(vec2f(forestDensity(p), lump))));
  }
}
`,
  terrainVS = /* wgsl */ `${cacheLibrary}

struct TV {
  @builtin(position) pos: vec4f,
  @location(0) rel: vec3f,
  @location(1) n: vec3f,
  @location(2) misc: vec4f, // horizon shadow, canopy shell factor, forest, unused
  @location(3) region: vec2f, // dry / volcanic (large scale, so per vertex is plenty)
  @location(4) shape: vec2f,  // sky visibility, curvature (from the cache)
};

// Grid vertex from vertex_index: indices carry the level (level * SIDE^2 +
// local index), so no vertex buffer is needed.
fn gridPoint(vi: u32) -> vec3f {
  let lvl = vi / ${SIDE * SIDE}u;
  let k = vi - lvl * ${SIDE * SIDE}u;
  return vec3f(f32(k % ${SIDE}u) - ${GRID_M}.0, f32(k / ${SIDE}u) - ${GRID_M}.0, f32(lvl));
}

fn terrainVertex(g: vec2f, lvl: u32) -> TV {
  let Lv = F.levels[lvl];
  let a = max(abs(g.x), abs(g.y)) / ${GRID_M}.0;
  var morph = smoothstep(0.70, 0.90, a);
  if (Lv.w > 0.5) { morph = 0.0; }
  let odd = g - 2.0 * floor(g * 0.5);
  let t0 = cacheFetch(lvl, vec2i(g));
  let t1 = cacheFetch(lvl, vec2i(g - odd));
  let tt = mix(t0, t1, morph);
  let s0 = cacheShape(lvl, vec2i(g));
  let s1 = cacheShape(lvl, vec2i(g - odd));
  let gm = g - odd * morph;
  let xz = Lv.xy + gm * Lv.z;
  var h = tt.x;
  let nxz = tt.yz;
  let n = vec3f(nxz.x, sqrt(max(1.0 - dot(nxz, nxz), 0.0)), nxz.y);
  var rel = vec3f(xz.x - F.camPos.x, h - F.camPos.y, xz.y - F.camPos.z);
  let dist = length(rel.xz);
  let cover = mix(s0.forest, s1.forest, morph);
  let forest = cover.x * smoothstep(3.5, 9.0, h);
  // beyond the scattered trees the forest becomes a raised, lumpy canopy shell
  let shell = smoothstep(F.fx.z * 0.54, F.fx.z * 1.03, dist);
  rel.y += shell * forest * 17.0 * (0.25 + cover.y);
  var o: TV;
  o.rel = rel;
  o.n = n;
  o.misc = vec4f(select(1.0, tt.w, lvl >= 2u), shell, forest, 0.0);
  o.region = mix(s0.region, s1.region, morph);
  o.shape = mix(s0.sky, s1.sky, morph);
  return o;
}
`,
  // Ground materials blended from slope, curvature, height and region; at most
  // two per pixel (see ground.js for the texture budget).
  groundChoice = /* wgsl */ `
struct Pick { m0: u32, m1: u32, w0: f32, w1: f32 };
// the two strongest of the material weights, renormalised
fn pickTwo(w: array<f32, ${GROUND_COUNT}>) -> Pick {
  var a = 0u; var b = 1u;
  if (w[1] > w[0]) { a = 1u; b = 0u; }
  for (var i = 2u; i < GROUND_COUNT; i++) {
    if (w[i] > w[a]) { b = a; a = i; } else if (w[i] > w[b]) { b = i; }
  }
  let s = max(w[a] + w[b], 1e-5);
  return Pick(a, b, w[a] / s, w[b] / s);
}
// crowns of the far forest: bumps of about 8 m
fn crowns(q: vec2f) -> f32 { return noise4(q).x + 0.5 * noise4(q * 2.0).y; }
fn isRocky(m: u32) -> bool { return m == G_ROCK || m == G_BASALT; }
`,
  terrainWGSL = /* wgsl */ `${frameStruct}${commonLibrary}${shadowLibrary}${terrainVS}${shoreLibrary}${groundSampleLibrary}${groundShadingLibrary}${groundChoice}
@vertex fn vs(@builtin(vertex_index) vi: u32) -> TV {
  let gp = gridPoint(vi);
  var o = terrainVertex(gp.xy, u32(gp.z));
  o.pos = F.viewProj * vec4f(o.rel, 1.0);
  return o;
}

@fragment fn fs(in: TV) -> @location(0) vec4f {
  // screen derivatives for texture filtering, before any branching
  let pw = in.rel + F.camPos.xyz;
  let dpx = dpdx(pw);
  let dpy = dpdy(pw);
  let h = pw.y;
  let dist = length(in.rel);
  var n = normalize(in.n);
  let rg = in.region;
  let skyVis = in.shape.x;
  let curv = in.shape.y;
  let shell = in.misc.y;
  let forest = in.misc.z;

  // distant rainforest: per-pixel tree crowns (bumps that catch the light, dark gaps between)
  // (materials are chosen from the true slope, before the crown bumps below)
  let slope = 1.0 - n.y;
  let crownW = forest * smoothstep(120.0, 450.0, dist) * smoothstep(-0.5, 3.0, h);
  var crownShade = 1.0;
  if (crownW > 0.01) {
    let cq = pw.xz * (2048.0 / W);
    let c0 = crowns(cq);
    let cx = crowns(cq + vec2f(0.12, 0.0));
    let cz = crowns(cq + vec2f(0.0, 0.12));
    n = normalize(n - vec3f(cx - c0, 0.0, cz - c0) * 9.0 * crownW);
    crownShade = mix(1.0, 0.45 + 0.9 * smoothstep(-0.4, 0.5, c0), crownW);
  }
  // low-frequency variation: metres (mn), tens of metres (big), half a kilometre (macroV)
  let mn = fbmTile(pw.xz, 2048.0, 2);
  let big = fbmTile(pw.xz, 256.0, 3);
  let macroV = textureSampleLevel(worldMap, noiseSmp, pw.xz / W, 0.0).y;

  let beachH = 2.2 + mn * 1.2 + big * 0.8;
  let swash = swashAt(pw.xz, h);
  // footprints on the dry sand near the camera (the swash washes them away)
  let sandy = (1.0 - smoothstep(beachH - 0.8, beachH - 0.3, h)) * smoothstep(-0.2, 0.3, h) * (1.0 - rg.y);
  var printK = 0.0;
  if (dist < 70.0 && sandy > 0.0 && abs(pw.x - pathX(pw.z) - 2.2) < 1.5) {
    let fp = footprints(pw.xz);
    let k = sandy * (1.0 - swash.wet) * (1.0 - smoothstep(35.0, 70.0, dist));
    n = normalize(n + vec3f(fp.x, 0.0, fp.y) * k * 1.6);
    printK = fp.z * k;
  }

  // ---- material weights
  let underwater = h < -0.4;
  let convex = sat(-curv * 6.0);
  let hollow = sat(curv * 6.0);
  var w: array<f32, ${GROUND_COUNT}>;
  let landW = select(smoothstep(beachH - 0.4, beachH + 0.6, h), 0.0, underwater);
  let beach = 1.0 - landW;
  // tropical hillsides stay green under forest; only cliffs and the highest peaks are bare
  let rockness = sat(smoothstep(0.42 + 0.2 * forest, 0.62 + 0.2 * forest, slope + mn * 0.2 + convex * 0.25 - hollow * 0.2)
                   + smoothstep(160.0, 260.0, h + big * 40.0) * 0.7);
  let rockOnShore = smoothstep(0.35, 0.6, slope);
  w[G_SAND] = beach * (1.0 - rg.y) * (1.0 - rockOnShore);
  w[G_BLACK_SAND] = beach * rg.y * (1.0 - rockOnShore);
  let floorK = sat(forest * (1.0 - shell) * 0.9 + hollow * 0.4);
  w[G_GRASS] = landW * (1.0 - rockness) * (1.0 - floorK);
  w[G_LITTER] = landW * (1.0 - rockness) * floorK;
  let rocky = max(landW * rockness, beach * rockOnShore);
  w[G_ROCK] = rocky * (1.0 - rg.y);
  w[G_BASALT] = rocky * rg.y;
  let pick = pickTwo(w);

  // ---- sample the two materials and blend them by height
  let k = sat(noise4(pw.xz * (1024.0 / W)).w * 0.7 + 0.5); // tile variant index
  let s0 = groundSurface(pick.m0, pw, n, dpx, dpy, k, isRocky(pick.m0) && n.y < 0.85);
  var g = s0;
  if (pick.w1 > 0.01) {
    let s1 = groundSurface(pick.m1, pw, n, dpx, dpy, k, isRocky(pick.m1) && n.y < 0.85);
    g = blendSurf(s0, s1, heightBlend(s0.h, pick.w0, s1.h, pick.w1));
  }

  // ---- colour variation by region and over large distances
  var alb = g.alb;
  let sandiness = (w[G_SAND] + w[G_BLACK_SAND]) / max(w[G_SAND] + w[G_BLACK_SAND] + w[G_GRASS] + w[G_LITTER] + w[G_ROCK] + w[G_BASALT], 1e-5);
  alb *= mix(vec3f(1.0), vec3f(0.93, 0.825, 0.667), rg.x * sandiness);           // golden sand on the dry side
  let grassiness = w[G_GRASS] / max(w[G_GRASS] + w[G_LITTER] + w[G_ROCK] + w[G_BASALT] + w[G_SAND], 1e-5);
  alb = mix(alb, luma(alb) * vec3f(1.6, 1.3, 0.62), rg.x * grassiness * 0.75);   // dry golden grass
  alb *= mix(vec3f(0.92, 1.0, 0.9), vec3f(1.06, 0.97, 0.9), sat(macroV * 2.0 + 0.5)) * (0.9 + 0.2 * sat(big * 2.0 + 0.5));
  if (underwater) {
    alb = mix(alb, alb * vec3f(0.65, 0.6, 0.55), reefMask(pw.xz) * 0.6);
  }
  // far forest: the raised canopy shell
  let canopy = mix(vec3f(0.035, 0.09, 0.025), vec3f(0.09, 0.16, 0.04), sat(noise4(pw.xz * (2048.0 / W)).z * 1.6 + 0.5));
  let canopyW = sat(shell * forest * 1.2) * landW;
  alb = mix(alb, canopy, canopyW);
  var rough = mix(g.rough, 0.8, canopyW);
  n = normalize(mix(g.n, n, canopyW));

  // ---- wetness: the swash on the beach, and rain soaking in (most in hollows)
  let rain = F.fx.w * select(1.0, 0.0, underwater) * (1.0 - 0.6 * forest * (1.0 - shell));
  var wet = max(max(swash.wet * step(-0.4, h), printK * 0.4), rain * (0.55 + 0.45 * hollow));
  let porous = sandiness;
  alb *= mix(1.0, mix(0.72, 0.5, porous), wet);
  rough = mix(rough, mix(0.2, 0.3, porous), wet);
  // puddles in flat hollows after heavy rain
  let puddle = smoothstep(0.55, 0.9, rain) * smoothstep(0.01, 0.06, curv) * smoothstep(0.9, 0.98, n.y) * (1.0 - smoothstep(0.35, 0.55, g.h));
  n = normalize(mix(n, normalize(in.n), puddle));
  rough = mix(rough, 0.04, puddle);
  alb *= 1.0 - 0.35 * puddle;

  // ---- light: occlusion from the material, the surrounding terrain and its hollows
  let cavity = clamp(1.0 - curv * 3.0, 0.6, 1.1);
  let forestAO = 1.0 - 0.3 * forest * (1.0 - shell) * smoothstep(1.0, 5.0, h);
  let ao = g.ao * mix(1.0, skyVis, 0.85) * cavity * forestAO;
  let sh = min(shadowAt(in.rel, n, in.pos.xy), in.misc.x) * cloudShadow(pw);
  var col = shadeGround(alb * crownShade, n, rough, in.rel, GroundLight(sh, ao));

  // the thin sheet of a running-up wave with its foam edge
  let V = -in.rel / max(dist, 1e-4);
  let L = F.lightDir.xyz;
  if (swash.sheet > 0.0 && h > -0.4) {
    let nf = normalize(mix(n, vec3f(0.0, 1.0, 0.0), 0.8));
    let fres = 0.02 + 0.98 * pow(1.0 - max(dot(nf, V), 0.0), 5.0);
    col = mix(col, col * vec3f(0.75, 0.88, 0.9), swash.sheet * 0.5);
    col += (skyBase(reflect(-V, nf)) * fres + lightAt(pw) * ggx(nf, V, L, 0.08) * sh) * swash.sheet * 0.8;
    let foam = swash.edge * smoothstep(0.35, 0.65, noise4(pw.xz * (16384.0 / W) * 2.0).y + 0.5);
    col = mix(col, (lightAt(pw) * max(L.y, 0.0) * sh + ambientAt(vec3f(0.0, 1.0, 0.0), pw)) * 0.8, foam * 0.8);
  }
  // canopy translucency glow at grazing light (far forest)
  col += canopy * F.lightColor.rgb * pow(max(dot(V, -L), 0.0), 3.0) * shell * forest * 0.6 * sh;
  col = applyFog(col, in.rel);
  return vec4f(col, 1.0);
}
`,
  terrainShadowWGSL = /* wgsl */ `${frameStruct}${commonLibrary}${terrainVS}
struct Cascade { vp: mat4x4f };
@group(1) @binding(0) var<uniform> CS: Cascade;
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let gp = gridPoint(vi);
  let o = terrainVertex(gp.xy, u32(gp.z));
  return CS.vp * vec4f(o.rel, 1.0);
}
`,
  // Cluster culling: one workgroup per terrain tile finds the tile's exact height
  // range in the cache and tests its box against the frustum and last frame's
  // depth pyramid; the sea on the same grid is tested as its own, flat box, and
  // only over tiles that reach below the waves. Visible tiles append their indices
  // (made absolute: the level is folded into the vertex index) to the land's and
  // the sea's compact list, so each is a single indexed indirect draw.
  terrainCullWGSL = /* wgsl */ `${frameStruct}${commonLibrary}${hizLibrary}${cacheLibrary}
struct Cluster { first: u32, count: u32, level: u32, tile: u32 };
@group(1) @binding(0) var<storage, read> clusters: array<Cluster>;
@group(1) @binding(1) var<storage, read_write> args: array<atomic<u32>>; // indexed indirect args: land, sea; cleared each frame
@group(1) @binding(2) var hiz: texture_2d<f32>;
@group(1) @binding(3) var<storage, read> gridIdx: array<u32>;
@group(1) @binding(4) var<storage, read_write> drawIdx: array<u32>;      // first half land, second half sea
var<workgroup> lo: array<f32, 64>;
var<workgroup> hi: array<f32, 64>;
var<workgroup> dst: vec2u;
const T: u32 = ${TILE}u;
const HIDDEN: u32 = 0xffffffffu;
// highest wave crest and deepest trough, and how far waves move sideways (m)
const SWELL: f32 = 3.0;
const DRIFT: f32 = 2.0;

fn boxVisible(x0: vec2f, x1: vec2f, y0: f32, y1: f32) -> bool {
  let c = vec3f((x0.x + x1.x) * 0.5, (y0 + y1) * 0.5 - F.camPos.y, (x0.y + x1.y) * 0.5);
  let e = vec3f((x1.x - x0.x) * 0.5, (y1 - y0) * 0.5, (x1.y - x0.y) * 0.5);
  for (var i = 0; i < 6; i++) {
    let pl = F.frustum[i];
    if (dot(pl.xyz, c) + dot(abs(pl.xyz), e) + pl.w < 0.0) { return false; }
  }
  // demand clearance: a wrongly hidden tile would leave a hole, not a missing plant
  return !occludedBox(hiz, c, e, 1.05);
}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let cl = clusters[wg.x];
  let t0 = vec2u(cl.tile % ${TILES}u, cl.tile / ${TILES}u) * T;
  var mn = 1e9; var mx = -1e9;
  for (var i = li; i < (T + 1u) * (T + 1u); i += 64u) {
    let g = vec2i(t0 + vec2u(i % (T + 1u), i / (T + 1u))) - ${GRID_M};
    let h = cacheFetch(cl.level, g).x;
    mn = min(mn, h); mx = max(mx, h);
  }
  lo[li] = mn; hi[li] = mx;
  for (var s = 32u; s > 0u; s >>= 1u) {
    workgroupBarrier();
    if (li < s) { lo[li] = min(lo[li], lo[li + s]); hi[li] = max(hi[li], hi[li + s]); }
  }
  if (li == 0u) {
    dst = vec2u(HIDDEN);
    let Lv = F.levels[cl.level];
    let x0 = Lv.xy + (vec2f(t0) - ${GRID_M}.0) * Lv.z - F.camPos.xz;
    let x1 = x0 + f32(T) * Lv.z;
    // the raised canopy shell stands on far, dry tiles only (see terrainVertex)
    let shell = length(max(abs(x0), abs(x1))) > F.fx.z * 0.54 && hi[0] > 3.5;
    if (boxVisible(x0, x1, lo[0] - 1.0, hi[0] + select(1.0, 23.0, shell))) {
      dst.x = atomicAdd(&args[0], cl.count);
      atomicStore(&args[1], 1u);
    }
    if (lo[0] < SWELL && boxVisible(x0 - DRIFT, x1 + DRIFT, -SWELL, SWELL)) {
      dst.y = arrayLength(&drawIdx) / 2u + atomicAdd(&args[5], cl.count);
      atomicStore(&args[6], 1u);
    }
  }
  let base = workgroupUniformLoad(&dst);
  if (all(base == vec2u(HIDDEN))) { return; }
  let vbase = cl.level * ${SIDE * SIDE}u;
  for (var i = li; i < cl.count; i += 64u) {
    let v = gridIdx[cl.first + i] + vbase;
    if (base.x != HIDDEN) { drawIdx[base.x + i] = v; }
    if (base.y != HIDDEN) { drawIdx[base.y + i] = v; }
  }
}
`;

export {
  BAKE_BYTES,
  BAKE_WORKGROUP,
  CACHE_LAYERS,
  GRID_M,
  SIDE,
  TILE,
  TILES,
  cacheLibrary,
  terrainCacheWGSL,
  terrainCullWGSL,
  terrainShadowWGSL,
  terrainWGSL,
};
