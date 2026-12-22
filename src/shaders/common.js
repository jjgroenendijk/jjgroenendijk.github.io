// Shared WGSL: frame uniforms, periodic noise, terrain, waves, sky, fog, lighting.
import { CYCLE, W } from '../world/noise.js';
import { RIPPLES, WAVES, WAVE_T } from '../world/waves.js';
import { KNOTS } from '../world/terrain.js';

// Significant digits of the WGSL float literals that JS numbers are written as.
const FLOAT_DIGITS = 9,
  // A JS number as a WGSL float literal (always with a decimal point or exponent).
  f = (x) => {
    const s = Number(x).toPrecision(FLOAT_DIGITS);
    if (s.includes('.') || s.includes('e')) return s;
    return `${s}.0`;
  },
  vec4f = (...parts) => `vec4f(${parts.map((part) => f(part)).join(',')})`,
  knotArray = `var<private> KN: array<vec4f, ${KNOTS.length}> = array<vec4f, ${KNOTS.length}>(${KNOTS.map((k) => vec4f(k[0], k[1], k[2], k[3])).join(',')});
var<private> KW: array<f32, ${KNOTS.length}> = array<f32, ${KNOTS.length}>(${KNOTS.map((k) => f(k[4])).join(',')});`,
  waveArray = (
    name,
    list,
  ) => `var<private> ${name}: array<vec4f, ${list.length}> = array<vec4f, ${list.length}>(${list.map((w) => vec4f(w[0], w[1], w[2], w[4])).join(',')});
var<private> ${name}Q: array<f32, ${list.length}> = array<f32, ${list.length}>(${list.map((w) => f(w[3])).join(',')});`,
  // Terrain clipmap levels.
  LEVELS = 9,
  // Float layout of `struct Frame`: LEVELS_AT floats of matrices and vec4fs precede the clipmap levels, which are
  // followed by one vec4f for each FRAME_TAIL member but the last, the PATH_VEC4S vec4fs of the camera path.
  LEVELS_AT = 192,
  PATH_VEC4S = 3,
  VEC4_FLOATS = 4,
  AFTER_LEVELS = LEVELS_AT + LEVELS * VEC4_FLOATS,
  FRAME_TAIL = ['cloud', 'extra', 'fx', 'caustic', 'path'],
  // Float offsets of the clipmap levels and of the members that follow them, in struct order.
  FRAME_OFS = Object.fromEntries([
    ['levels', LEVELS_AT],
    ...FRAME_TAIL.map((name, slot) => [name, AFTER_LEVELS + slot * VEC4_FLOATS]),
  ]),
  FRAME_FLOATS = AFTER_LEVELS + (FRAME_TAIL.length - 1 + PATH_VEC4S) * VEC4_FLOATS,
  CLOUD_ALT = 1700,
  // Baked noise (see noise-textures.js): texels of the map of the whole world, texels and lattice cells of the
  // repeating noise tile, lattice points of the 3D value noise.
  WORLD_MAP = 1024,
  NOISE_TILE = 512,
  NOISE_TILE_CELLS = 64,
  NOISE_VOLUME = 64,
  // Bindings of the noise textures in the frame group, above those that bakes with their own group 0 write to.
  NOISE_BINDING = 10,
  NOISE_SAMPLER_BINDING = 13,
  frameStruct = /* wgsl */ `
struct Frame {
  viewProj: mat4x4f,
  invViewProj: mat4x4f,
  prevViewProj: mat4x4f,
  viewProjNJ: mat4x4f,
  camPos: vec4f,      // xyz world (wrapped), w time (s, mod ${WAVE_T})
  camFwd: vec4f,      // w: camera underwater
  lightDir: vec4f,    // w: sun-ness (1 sun, 0 moon)
  lightColor: vec4f,  // w: cloud coverage
  sunDir: vec4f,      // w: night factor
  moonDir: vec4f,     // w: star visibility
  skyAmb: vec4f,      // w: exposure
  groundAmb: vec4f,   // w: water level at camera
  fog: vec4f,         // x density, y height falloff, z jungle haze, w sky intensity
  waterFog: vec4f,    // rgb in-scatter colour, w visibility scale
  res: vec4f,         // w, h, 1/w, 1/h
  jitter: vec4f,      // xy TAA jitter, z reset history, w no occlusion history
  misc: vec4f,        // x frame, y cycle u, z wind time, w quality
  cascadeSplits: vec4f,
  lightVP: array<mat4x4f, 3>,
  frustum: array<vec4f, 6>,
  levels: array<vec4f, ${LEVELS}>,
  cloud: vec4f,       // xy wind offset, z coverage, w unused
  extra: vec4f,       // x underwater mode weight, y aerial weight, z land weight, w unused
  fx: vec4f,          // x rainbow, y morning mist, z vegetation draw distance, w ground wetness after rain
  caustic: vec4f,     // xy caustic map origin, z 1/span, w map valid
  path: array<vec4f, 3>, // camera path terms: x amplitude, y waves per period, z phase; path[0].w sideways offset
};
@group(0) @binding(0) var<uniform> F: Frame;
// baked lighting shared by every pass (see SkyLightPass and CausticsPass)
@group(0) @binding(2) var skyLut: texture_2d<f32>;    // sky radiance by direction
@group(0) @binding(3) var<uniform> skySH: array<vec4f, 9>; // sky irradiance, SH9, relative to straight up
@group(0) @binding(4) var causticMap: texture_2d<f32>;
@group(0) @binding(5) var frameSmp: sampler;
@group(0) @binding(${NOISE_BINDING}) var worldMap: texture_2d<f32>;
@group(0) @binding(${NOISE_BINDING + 1}) var noiseTile: texture_2d<f32>;
@group(0) @binding(${NOISE_BINDING + 2}) var noiseVolume: texture_3d<f32>;
@group(0) @binding(${NOISE_SAMPLER_BINDING}) var noiseSmp: sampler;
`,
  // Constants, hashing and periodic noise: needs no bindings, so bake shaders
  // that run outside the frame can use it too.
  noiseLibrary = /* wgsl */ `
const W: f32 = ${f(W)};
const CYCLE: f32 = ${f(CYCLE)};
const PI: f32 = 3.14159265;
const TAU: f32 = 6.28318531;
fn hashu(x: u32) -> u32 {
  var h = x * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
fn hf(x: u32) -> f32 { return f32(hashu(x)) * (1.0 / 4294967295.0); }
fn wrapi(a: i32, p: i32) -> i32 { return ((a % p) + p) % p; }
fn grad(ix: i32, iy: i32, per: i32, seed: u32) -> vec2f {
  let h = hashu(u32(wrapi(ix, per)) + hashu(u32(wrapi(iy, per)) + seed));
  return vec2f(f32(h & 0xffffu), f32(h >> 16u)) / 32767.5 - 1.0;
}
fn gnoise(p: vec2f, per: i32, seed: u32) -> f32 {
  let pi = floor(p);
  let fr = p - pi;
  let i = vec2i(pi);
  let u = fr * fr * fr * (fr * (fr * 6.0 - 15.0) + 10.0);
  let a = dot(grad(i.x, i.y, per, seed), fr);
  let b = dot(grad(i.x + 1, i.y, per, seed), fr - vec2f(1.0, 0.0));
  let c = dot(grad(i.x, i.y + 1, per, seed), fr - vec2f(0.0, 1.0));
  let d = dot(grad(i.x + 1, i.y + 1, per, seed), fr - vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
// gradient noise and its derivative (x: value, yz: d/dp in lattice units)
fn gnoiseD(p: vec2f, per: i32, seed: u32) -> vec3f {
  let pi = floor(p);
  let fr = p - pi;
  let i = vec2i(pi);
  let u = fr * fr * fr * (fr * (fr * 6.0 - 15.0) + 10.0);
  let du = 30.0 * fr * fr * (fr - 1.0) * (fr - 1.0);
  let ga = grad(i.x, i.y, per, seed);
  let gb = grad(i.x + 1, i.y, per, seed);
  let gc = grad(i.x, i.y + 1, per, seed);
  let gd = grad(i.x + 1, i.y + 1, per, seed);
  let a = dot(ga, fr);
  let b = dot(gb, fr - vec2f(1.0, 0.0));
  let c = dot(gc, fr - vec2f(0.0, 1.0));
  let d = dot(gd, fr - vec2f(1.0, 1.0));
  let k = a - b - c + d;
  let v = a + (b - a) * u.x + (c - a) * u.y + k * u.x * u.y;
  let dv = ga + (gb - ga) * u.x + (gc - ga) * u.y + (ga - gb - gc + gd) * u.x * u.y
         + du * vec2f(b - a + k * u.y, c - a + k * u.x);
  return vec3f(v, dv);
}
fn fbm(p: vec2f, per0: i32, oct: i32, seed: u32) -> f32 {
  var s = 0.0; var a = 0.5; var per = per0;
  var q = p * (f32(per0) / W);
  for (var i = 0; i < oct; i++) {
    s += a * gnoise(q, per, seed + u32(i) * 101u);
    q *= 2.0; per *= 2; a *= 0.5;
  }
  return s;
}
fn ign(px: vec2f, frame: f32) -> f32 {
  let p = px + 5.588238 * (frame % 64.0);
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}
fn sat(x: f32) -> f32 { return clamp(x, 0.0, 1.0); }
fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

`,
  commonLibrary = /* wgsl */ `${noiseLibrary}
const WATER_EXT: vec3f = vec3f(0.17, 0.042, 0.032);
// lighting attenuation is kept gentler than view extinction so reefs stay colourful
const LIGHT_EXT: vec3f = vec3f(0.075, 0.035, 0.03);
${knotArray}
${waveArray('WV', WAVES)}
${waveArray('RP', RIPPLES)}

// ------------------------------------------------------------ baked noise, for looks only
// gradient noise like gnoise, for lattice periods that are a multiple of ${NOISE_TILE_CELLS}; four patterns
fn noise4(p: vec2f) -> vec4f { return textureSampleLevel(noiseTile, noiseSmp, p * (1.0 / ${NOISE_TILE_CELLS}.0), 0.0); }
// up to four octaves of it, the first with per0 cells per world period
fn fbmTile(p: vec2f, per0: f32, oct: i32) -> f32 {
  var s = 0.0; var a = 0.5;
  var q = p * (per0 / W);
  for (var i = 0; i < oct; i++) { s += a * noise4(q)[i]; q *= 2.0; a *= 0.5; }
  return s;
}
// 3D value noise, 0..1
fn vnoise3(p: vec3f) -> f32 {
  let i = floor(p); let fr = p - i;
  return textureSampleLevel(noiseVolume, noiseSmp, (i + fr * fr * (3.0 - 2.0 * fr) + 0.5) * (1.0 / ${NOISE_VOLUME}.0), 0.0).x;
}

// ------------------------------------------------------------ terrain
fn pathX(z: f32) -> f32 {
  let k = TAU / W;
  // the path is drawn per visit (world/path.js) and passed in, so the shader source stays cacheable
  var x = F.path[0].w;
  for (var i = 0; i < 3; i++) { let q = F.path[i]; x += q.x * sin(k * q.y * z + q.z); }
  return x;
}
fn smin(a: f32, b: f32, k: f32) -> f32 {
  let h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}
fn corridorAt(z: f32) -> vec4f {
  let u = fract(z / CYCLE);
  var i = 0;
  for (var k = 0; k < ${KNOTS.length - 1}; k++) { if (u >= KN[k + 1].x) { i = k + 1; } }
  let j = min(i + 1, ${KNOTS.length - 1});
  let a = KN[i]; let b = KN[j];
  var t = clamp((u - a.x) / max(b.x - a.x, 1e-5), 0.0, 1.0);
  t = t * t * (3.0 - 2.0 * t);
  return vec4f(mix(a.yzw, b.yzw, t), mix(KW[i], KW[j], t));
}
// fbm with its derivative (world units). From octave damp0 on, octaves
// shrink where the octaves below are already steep: smooth slopes, crisp
// peaks and ridges, as erosion leaves them.
fn fbmD(p: vec2f, per0: i32, oct: i32, seed: u32, damp0: i32) -> vec3f {
  var s = vec3f(0.0);
  var a = 0.5;
  var per = per0;
  var slope = vec2f(0.0);
  for (var i = 0; i < oct; i++) {
    let n = gnoiseD(p * (f32(per) / W), per, seed + u32(i) * 101u);
    let damp = select(1.0, 1.0 / (1.0 + 0.35 * dot(slope, slope)), i >= damp0);
    s += vec3f(n.x, n.yz * (f32(per) / W)) * a * damp;
    slope += n.yz;
    per *= 2; a *= 0.5;
  }
  return s;
}

// Gullies: in cells along the slope, crests and troughs that run downhill
// (wave fronts across the slope direction), fading with the cell's distance.
// g is the height gradient; returns the relief (-1..1) and its gradient.
fn gullyOctave(p: vec2f, g: vec2f, cell: f32) -> vec3f {
  let n = i32(W / cell + 0.5);
  let q = p / cell;
  let c = vec2i(floor(q));
  let across = normalize(vec2f(-g.y, g.x) + vec2f(1e-6, 0.0));
  var v = 0.0; var dv = vec2f(0.0); var wsum = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let cc = c + vec2i(i, j);
      let h = hashu(u32(wrapi(cc.x, n)) * 3u + hashu(u32(wrapi(cc.y, n)) + 977u));
      let d = q - vec2f(cc) - vec2f(hf(h), hf(h + 1u));
      let wt = exp(-dot(d, d) * 1.5);
      let ph = dot(d, across) * TAU;
      v += cos(ph) * wt;
      dv -= sin(ph) * TAU * across * wt;
      wsum += wt;
    }
  }
  return vec3f(v, dv / cell) / wsum;
}
fn gullies(p: vec2f, g: vec2f) -> f32 {
  let steep = sat(length(g) * 1.5);
  if (steep < 0.01) { return 0.0; }
  let o1 = gullyOctave(p, g, 32.0);
  // the finer gullies follow the slope as the coarse ones bent it: branching
  let o2 = gullyOctave(p, g + o1.yz * 3.5, 8.0);
  return (o1.x * 3.5 + o2.x * 1.2 - 1.0) * steep;
}

fn baseHeight(p: vec2f) -> f32 {
  let c = fbmD(p, 8, 3, 11u, 99);
  let n = fbmD(p, 32, 6, 23u, 2);
  let e = n.x * 1.5 + c.x * 1.2 - 0.1;
  let de = n.yz * 1.5 + c.yz * 1.2;
  let r = 1.0 - abs(gnoise(p * (64.0 / W), 64, 37u));
  let r2 = 1.0 - abs(gnoise(p * (128.0 / W), 128, 41u));
  let ridge = r * r * 0.7 + r2 * r2 * 0.3;
  var h: f32;
  // gentle profile around sea level gives wide beaches and shallow shelves
  if (e > 0.0) {
    let hill = 950.0 * (0.35 + 0.65 * ridge);
    h = min(e, 0.12) * 14.0 + max(e - 0.12, 0.0) * 45.0 + pow(max(e - 0.14, 0.0), 1.5) * hill;
    // erosion on the hillsides (beaches and shelves stay smooth)
    let dhde = select(14.0, 45.0, e > 0.12) + 1.5 * sqrt(max(e - 0.14, 0.0)) * hill;
    h += gullies(p, de * dhde) * smoothstep(0.12, 0.2, e);
  }
  else { h = max(e, -0.08) * 30.0 + min(e + 0.08, 0.0) * 90.0; }
  return max(h, -48.0 + 8.0 * n.x);
}
fn terrainHeight(p: vec2f) -> f32 {
  var h = baseHeight(p);
  let d = abs(p.x - pathX(p.y));
  h = smin(h, 30.0 + d * 0.55, 25.0);
  let land = smoothstep(-2.0, 4.0, h);
  h += fbm(p, 512, 4, 59u) * 6.0 * land;
  h += gnoise(p * (2048.0 / W), 2048, 71u) * 0.4;
  let k = corridorAt(p.y);
  let w = k.y * (1.0 - smoothstep(k.w * 0.35, k.w, d));
  if (w > 0.0) {
    let t = k.x + k.z * pow(max(d - 14.0, 0.0), 1.35) * 0.22 + fbm(p, 512, 3, 83u) * 2.5;
    h = mix(h, t, w);
  }
  return h;
}
// Island character varies by region: x = dry (golden grass, sparse forest),
// y = volcanic (black sand and basalt), the rest is lush with white sand.
fn region(p: vec2f) -> vec2f {
  let dry = smoothstep(0.06, 0.2, fbm(p, 8, 2, 251u));
  let volc = smoothstep(0.08, 0.22, fbm(p, 8, 2, 257u)) * (1.0 - dry);
  return vec2f(dry, volc);
}
fn forestDensity(p: vec2f) -> f32 {
  return smoothstep(-0.28, 0.05, fbm(p, 64, 3, 97u)) * (1.0 - 0.75 * region(p).x);
}
fn reefMask(p: vec2f) -> f32 { return smoothstep(-0.22, 0.08, fbm(p, 256, 3, 113u)); }

// ------------------------------------------------------------ waves
struct WaveOut { disp: vec3f, n: vec3f };
fn gerstner(p: vec2f, t: f32, dist: f32) -> WaveOut {
  var d = vec3f(0.0); var dx = 0.0; var dz = 0.0;
  for (var i = 0; i < ${WAVES.length}; i++) {
    let w = WV[i];
    let k = length(w.xy);
    let dir = w.xy / k;
    let th = dot(w.xy, p) - w.w * t;
    let lambda = TAU / k;
    let a = w.z * sat(1.0 - dist / (lambda * 14.0));
    let q = WVQ[i] / (k * w.z * ${WAVES.length}.0);
    let s = sin(th); let c = cos(th);
    d += vec3f(dir.x * q * a * c, a * s, dir.y * q * a * c);
    dx += w.x * a * c; dz += w.y * a * c;
  }
  return WaveOut(d, normalize(vec3f(-dx, 1.0, -dz)));
}
fn rippleNormal(p: vec2f, t: f32, fade: f32) -> vec2f {
  var g = vec2f(0.0);
  for (var i = 0; i < ${RIPPLES.length}; i++) {
    let w = RP[i];
    let th = dot(w.xy, p) - w.w * t;
    g += w.xy * w.z * cos(th) * fade;
  }
  return g;
}
fn waveY(p: vec2f, t: f32) -> f32 {
  var y = 0.0;
  for (var i = 0; i < ${WAVES.length}; i++) { let w = WV[i]; y += w.z * sin(dot(w.xy, p) - w.w * t); }
  return y;
}

// ------------------------------------------------------------ sky
const BR: vec3f = vec3f(5.8e-6, 13.5e-6, 33.1e-6);
const BM: f32 = 21e-6;
fn airmass(c: f32) -> f32 {
  let zd = acos(clamp(c, -1.0, 1.0)) * 57.2957795;
  return 1.0 / (max(c, 0.0) + 0.50572 * pow(max(96.07995 - zd, 0.1), -1.6364));
}
fn sunTrans(sy: f32) -> vec3f {
  return exp(-(BR * 8000.0 + BM * 1200.0) * airmass(sy)) * smoothstep(-0.12, 0.02, sy);
}
fn scatterSky(rd: vec3f, sun: vec3f, E: f32, g: f32) -> vec3f {
  let mu = dot(rd, sun);
  let pR = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
  let pM = (1.0 - g * g) / (4.0 * PI * pow(1.0 + g * g - 2.0 * g * mu, 1.5));
  let mv = airmass(max(rd.y, 0.0));
  let dR = 8000.0 * mv; let dM = 1200.0 * mv;
  let ext = BR * dR + BM * dM;
  let sc = (BR * pR * dR + BM * pM * dM) / ext * (1.0 - exp(-ext));
  // light scattered towards the zenith comes from higher, thinner air, so it is
  // reddened less than light near the horizon (keeps sunset zeniths blue)
  let tsRaw = exp(-(BR * 8000.0 + BM * 1200.0) * airmass(sun.y));
  let thin = mix(1.0, 0.3, sat(rd.y * 1.6));
  var c = E * pow(tsRaw, vec3f(thin)) * smoothstep(-0.12, 0.02, sun.y) * sc;
  let tw = smoothstep(-0.25, 0.0, sun.y) * (1.0 - smoothstep(0.0, 0.25, sun.y));
  c += E * 0.012 * tw * vec3f(0.10, 0.07, 0.12) * (1.0 - rd.y * 0.5);
  return c;
}
// full sky radiance without sun disc / stars / clouds (evaluated exactly only
// for the sky dome and the bakes; everything else reads the baked LUT)
fn skyRadiance(rd: vec3f) -> vec3f {
  let E = F.fog.w;
  var c = scatterSky(rd, F.sunDir.xyz, E, 0.72);
  // moon light sky (stylised, brighter than reality)
  c += scatterSky(rd, F.moonDir.xyz, E * 0.0035, 0.6) * vec3f(0.75, 0.85, 1.1);
  // night floor
  c += vec3f(0.0009, 0.0016, 0.0034) * F.sunDir.w * (1.2 - 0.6 * max(rd.y, 0.0));
  return c;
}
// sky LUT parameterisation: azimuth across, sqrt of elevation down (dense at the horizon)
fn skyLutUV(rd: vec3f) -> vec2f {
  return vec2f(atan2(rd.z, rd.x) / TAU + 0.5, 0.5 - 0.5 * sign(rd.y) * sqrt(abs(rd.y)));
}
fn skyLutDir(uv: vec2f) -> vec3f {
  let s = 1.0 - 2.0 * uv.y;
  let y = sign(s) * s * s;
  let az = (uv.x - 0.5) * TAU;
  let r = sqrt(max(1.0 - y * y, 0.0));
  return vec3f(r * cos(az), y, r * sin(az));
}
fn skyBase(rd: vec3f) -> vec3f { return textureSampleLevel(skyLut, frameSmp, skyLutUV(rd), 0.0).rgb; }
// real SH9 basis (y up)
fn sh9(n: vec3f) -> array<f32, 9> {
  return array<f32, 9>(0.282095, 0.488603 * n.y, 0.488603 * n.z, 0.488603 * n.x,
    1.092548 * n.x * n.z, 1.092548 * n.y * n.z, 0.315392 * (3.0 * n.y * n.y - 1.0),
    1.092548 * n.x * n.y, 0.546274 * (n.x * n.x - n.z * n.z));
}
// irradiance from the sky for normal n, relative to an upward facing surface
fn skyIrradiance(n: vec3f) -> vec3f {
  let b = sh9(n);
  var e = vec3f(0.0);
  for (var i = 0; i < 9; i++) { e += skySH[i].rgb * b[i]; }
  return max(e, vec3f(0.0));
}
fn fogSkyColor(rd: vec3f) -> vec3f {
  return skyBase(normalize(vec3f(rd.x, max(rd.y, 0.0) * 0.6 + 0.015, rd.z)));
}

// ------------------------------------------------------------ clouds (2D coverage shared by shadows)
fn cloudCoverage(xz: vec2f) -> f32 {
  return textureSampleLevel(worldMap, noiseSmp, (xz + F.cloud.xy) / W, 0.0).x + F.cloud.z;
}
// where the ray from pw towards the light meets the cloud plane
fn cloudPlane(pw: vec3f) -> vec2f {
  let L = F.lightDir.xyz;
  return pw.xz + L.xz * (${f(CLOUD_ALT)} - pw.y) / max(L.y, 0.03);
}

// ------------------------------------------------------------ water lighting helpers
fn causticsProcedural(pw: vec3f) -> f32 {
  let t = F.camPos.w;
  let L = F.lightDir.xyz;
  let p = pw.xz - L.xz / max(L.y, 0.2) * pw.y * 0.75;
  let q1 = p * (4096.0 / W) + vec2f(t * 0.11, t * 0.07) % 4096.0;
  let q2 = p * (4096.0 / W) * 1.37 - vec2f(t * 0.09, -t * 0.12) % 4096.0;
  let a = noise4(q1).x;
  let b = noise4(q2).y;
  let c1 = sat(1.0 - abs(a - b) * 3.2);
  let a2 = noise4(q1 * 2.0 + 3.1).z;
  let c2 = sat(1.0 - abs(a2 + b) * 3.2);
  return pow(c1, 5.0) * 1.0 + pow(c2, 5.0) * 0.6;
}

// caustics: photon-splatted map near the camera, procedural pattern beyond it
fn caustics(pw: vec3f) -> f32 {
  let uv = (pw.xz - F.caustic.xy) * F.caustic.z;
  let m = F.caustic.w * smoothstep(0.0, 0.12, min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y)));
  if (m <= 0.0) { return causticsProcedural(pw); }
  // density relative to a flat surface, shaped like the procedural pattern
  let d = textureSampleLevel(causticMap, frameSmp, uv, 0.0).r;
  let c = pow(max(d - 0.5, 0.0), 1.6) * 1.1;
  if (m >= 1.0) { return c; }
  return mix(causticsProcedural(pw), c, m);
}

// light arriving at a world point (sun/moon colour, attenuated if underwater)
fn lightAt(pw: vec3f) -> vec3f {
  var lc = F.lightColor.rgb;
  if (pw.y < 0.0) {
    let depth = -pw.y;
    lc *= exp(-LIGHT_EXT * depth) * (0.55 + caustics(pw) * 0.9 * exp(-depth * 0.05));
  }
  return lc;
}
fn ambientAt(n: vec3f, pw: vec3f) -> vec3f {
  // the baked sky irradiance makes the ambient directional (warmer towards the sun)
  let sky = F.skyAmb.rgb * clamp(skyIrradiance(n), vec3f(0.35), vec3f(2.5));
  var a = mix(F.groundAmb.rgb, sky, n.y * 0.5 + 0.5);
  if (pw.y < 0.0) {
    let depth = -pw.y;
    a = mix(a, F.waterFog.rgb * 3.0, 0.5) * exp(-LIGHT_EXT * depth * 0.6);
  }
  return a;
}

// ------------------------------------------------------------ fog
fn applyFog(col: vec3f, rel: vec3f) -> vec3f {
  let dist = length(rel);
  let rd = rel / max(dist, 1e-4);
  if (F.camFwd.w > 0.5) {
    // underwater camera
    let T = exp(-WATER_EXT * dist * F.waterFog.w);
    let depthTint = exp(-WATER_EXT * max(-(F.camPos.y + rel.y), 0.0) * 0.25);
    return col * T + F.waterFog.rgb * depthTint * (1.0 - T);
  }
  let cy = F.camPos.y;
  let hf = F.fog.y;
  let dy = rel.y;
  var od: f32;
  let base = F.fog.x * exp(-hf * max(cy, 0.0));
  if (abs(dy) > 0.01) { od = base * (1.0 - exp(-hf * dy)) / (hf * dy) * dist; }
  else { od = base * dist; }
  // low morning mist hugging the water and valleys
  if (F.fx.y > 0.001) {
    // exact integral of an exponential layer (scale height MH) along the ray
    let MH = 18.0;
    let ya = max(cy, 0.0);
    let yb = max(cy + dy, 0.0);
    var layer = exp(-ya / MH);
    if (abs(yb - ya) > 0.01) { layer = MH * (exp(-ya / MH) - exp(-yb / MH)) / (yb - ya); }
    od += F.fx.y * 0.0035 * min(dist, 6000.0) * layer;
  }
  let T = exp(-od * vec3f(0.75, 0.9, 1.15));
  var fc = fogSkyColor(rd);
  // sun glow in the haze
  let mu = max(dot(rd, F.sunDir.xyz), 0.0);
  fc += F.lightColor.rgb * pow(mu, 12.0) * 0.03 * F.lightDir.w;
  let fogged = col * T + fc * (1.0 - T);
  // jungle haze (near-field, only at ground level): air in the shade of the
  // canopy, lit green-gold by light filtering through the leaves, not by the sky
  let jod = F.fog.z * 0.003 * min(dist, 140.0) * exp(-max(cy + rel.y * 0.5, 0.0) * 0.02);
  let Tj = exp(-jod);
  let jc = F.skyAmb.rgb * vec3f(0.55, 0.65, 0.4) + F.lightColor.rgb * max(F.lightDir.y, 0.0) * vec3f(0.06, 0.055, 0.03) * (1.0 + 2.0 * pow(mu, 8.0));
  return fogged * Tj + jc * (1.0 - Tj);
}

fn ggx(n: vec3f, v: vec3f, l: vec3f, rough: f32) -> f32 {
  let h = normalize(v + l);
  let nh = max(dot(n, h), 0.0);
  let a = rough * rough;
  let a2 = a * a;
  let d = nh * nh * (a2 - 1.0) + 1.0;
  let D = a2 / (PI * d * d);
  let nl = max(dot(n, l), 0.0);
  let nv = max(dot(n, v), 1e-3);
  let k = a * 0.5;
  let G = nl / (nl * (1.0 - k) + k) * nv / (nv * (1.0 - k) + k);
  return D * G / (4.0 * nv);
}
`,
  // Hi-Z occlusion test against last frame's depth pyramid (min depth per texel,
  // reverse-Z so smaller is farther). A camera-relative box is projected with
  // last frame's matrix; it is hidden if its nearest point lies behind the
  // farthest depth of every texel it covers. bias > 1 demands extra clearance.
  hizLibrary = /* wgsl */ `
fn occludedBox(hiz: texture_2d<f32>, c: vec3f, e: vec3f, bias: f32) -> bool {
  if (F.jitter.w > 0.5) { return false; } // no usable history (first frame, camera cut)
  var lo = vec2f(1e9); var hi = vec2f(-1e9); var zmax = 0.0;
  for (var i = 0u; i < 8u; i++) {
    let o = vec3f(select(-e.x, e.x, (i & 1u) != 0u), select(-e.y, e.y, (i & 2u) != 0u), select(-e.z, e.z, (i & 4u) != 0u));
    let q = F.prevViewProj * vec4f(c + o, 1.0);
    if (q.w <= 0.1) { return false; }
    let n = q.xyz / q.w;
    lo = min(lo, n.xy); hi = max(hi, n.xy); zmax = max(zmax, n.z);
  }
  // partly outside last frame's view: nothing is known about the hidden part
  if (any(lo < vec2f(-1.0)) || any(hi > vec2f(1.0))) { return false; }
  let dims = vec2f(textureDimensions(hiz, 0));
  let p0 = vec2f(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5) * dims - 0.5;
  let p1 = vec2f(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5) * dims + 0.5;
  let ext = max(p1.x - p0.x, p1.y - p0.y);
  let lvl = u32(clamp(ceil(log2(max(ext, 1.0))), 0.0, f32(textureNumLevels(hiz) - 1u)));
  let s = 1.0 / f32(1u << lvl);
  if (ext * s > 1.0) { return false; } // larger than the coarsest mip covers with 2x2 texels
  let ld = vec2i(textureDimensions(hiz, lvl)) - 1;
  let a = clamp(vec2i(floor(p0 * s)), vec2i(0), ld);
  let b = clamp(vec2i(floor(p1 * s)), vec2i(0), ld);
  let z = min(min(textureLoad(hiz, a, lvl).x, textureLoad(hiz, vec2i(b.x, a.y), lvl).x),
              min(textureLoad(hiz, vec2i(a.x, b.y), lvl).x, textureLoad(hiz, b, lvl).x));
  return zmax * bias < z;
}
`,
  shadowLibrary = /* wgsl */ `
@group(1) @binding(0) var shadowTex: texture_depth_2d_array;
@group(1) @binding(1) var shadowSmp: sampler_comparison;
@group(1) @binding(2) var linSmp: sampler;

// light let through the cloud layer on its way to pw
fn cloudShadow(pw: vec3f) -> f32 {
  if (F.lightDir.y < 0.03) { return 1.0; }
  return 1.0 - 0.75 * smoothstep(0.02, 0.35, cloudCoverage(cloudPlane(pw)));
}

var<private> POISSON: array<vec2f, 8> = array<vec2f, 8>(
  vec2f(-0.326, -0.406), vec2f(-0.840, -0.074), vec2f(-0.696, 0.457), vec2f(-0.203, 0.621),
  vec2f(0.962, -0.195), vec2f(0.473, -0.480), vec2f(0.519, 0.767), vec2f(0.185, -0.893));

fn shadowCascade(rel: vec3f, c: i32, rot: f32, taps: i32) -> f32 {
  let lp = F.lightVP[c] * vec4f(rel, 1.0);
  let uv = vec2f(lp.x * 0.5 + 0.5, 0.5 - lp.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || lp.z > 1.0) { return 1.0; }
  let texel = 1.0 / f32(textureDimensions(shadowTex).x);
  let radius = texel * (1.6 - f32(c) * 0.35);
  let cs = cos(rot); let sn = sin(rot);
  var s = 0.0;
  for (var i = 0; i < taps; i++) {
    let o = POISSON[i];
    let r = vec2f(o.x * cs - o.y * sn, o.x * sn + o.y * cs) * radius;
    s += textureSampleCompareLevel(shadowTex, shadowSmp, uv + r, c, lp.z);
  }
  return s / f32(taps);
}
fn shadowAt(rel: vec3f, n: vec3f, px: vec2f) -> f32 {
  let dist = length(rel);
  let sp = F.cascadeSplits;
  if (dist > sp.z || F.lightColor.r + F.lightColor.g < 1e-4) { return 1.0; }
  var c = 0;
  if (dist > sp.x) { c = 1; }
  if (dist > sp.y) { c = 2; }
  let nb = n * (0.03 + 0.06 * f32(c) * f32(c)) * (1.0 + dist * 0.01);
  let rot = ign(px, F.misc.x) * TAU;
  var s = shadowCascade(rel + nb, c, rot, 6);
  let fade = smoothstep(sp.z * 0.8, sp.z, dist);
  return mix(s, 1.0, fade);
}
`,
  simpleShadowLibrary = /* wgsl */ `
fn shadowPoint(rel: vec3f) -> f32 {
  let dist = length(rel);
  let sp = F.cascadeSplits;
  if (dist > sp.z) { return 1.0; }
  var c = 0;
  if (dist > sp.x) { c = 1; }
  if (dist > sp.y) { c = 2; }
  let lp = F.lightVP[c] * vec4f(rel, 1.0);
  let uv = vec2f(lp.x * 0.5 + 0.5, 0.5 - lp.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return 1.0; }
  return textureSampleCompareLevel(shadowTex, shadowSmp, uv, c, lp.z);
}
`;

export {
  FRAME_FLOATS,
  FRAME_OFS,
  LEVELS,
  NOISE_BINDING,
  NOISE_TILE,
  NOISE_TILE_CELLS,
  NOISE_VOLUME,
  WORLD_MAP,
  commonLibrary,
  frameStruct,
  hizLibrary,
  noiseLibrary,
  shadowLibrary,
  simpleShadowLibrary,
  waveArray,
};
