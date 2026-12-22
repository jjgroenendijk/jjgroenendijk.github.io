// Bakes of the noise that shading evaluates per pixel: a lookup replaces dozens of hashes. Heights and placement keep
// the exact functions in common.js, because the CPU mirrors them.
import { NOISE_TILE, NOISE_TILE_CELLS, WORLD_MAP, noiseLibrary } from './common.js';

const noiseBakeWGSL = /* wgsl */ `${noiseLibrary}
@group(0) @binding(0) var worldOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(1) var tileOut: texture_storage_2d<rgba16float, write>;

// the whole periodic world: x cloud cover (before weather), y tint over half kilometres
@compute @workgroup_size(8, 8, 1)
fn world(@builtin(global_invocation_id) gid: vec3u) {
  let p = (vec2f(gid.xy) + 0.5) * (W / ${WORLD_MAP}.0);
  let cloud = fbm(p, 4, 4, 131u) + 0.35 * fbm(p, 32, 2, 151u);
  textureStore(worldOut, vec2i(gid.xy), vec4f(cloud, fbm(p, 32, 3, 215u), 0.0, 1.0));
}

// a tile of gradient noise that repeats, with an independent pattern per channel
@compute @workgroup_size(8, 8, 1)
fn tile(@builtin(global_invocation_id) gid: vec3u) {
  let p = (vec2f(gid.xy) + 0.5) * (${NOISE_TILE_CELLS}.0 / ${NOISE_TILE}.0);
  var v: vec4f;
  for (var i = 0u; i < 4u; i++) { v[i] = gnoise(p, ${NOISE_TILE_CELLS}, 401u + i * 7u); }
  textureStore(tileOut, vec2i(gid.xy), v);
}
`;

export { noiseBakeWGSL };
