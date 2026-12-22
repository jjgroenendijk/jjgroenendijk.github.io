// Bind group layouts and samplers shared across passes.
import { at, bindLayout, entry, flags } from '../core/gpu.js';
import { NOISE_BINDING } from '../shaders/common.js';

// The noise sampler follows the three noise textures.
const NOISE_SAMPLER = 3,
  DEPTH = 'depth32float',
  HDR = 'rgba16float',
  createShared = (device) => {
    const ALL = flags(GPUShaderStage.VERTEX, GPUShaderStage.FRAGMENT, GPUShaderStage.COMPUTE),
      frame = bindLayout(device, 'frame', [
        entry.uniform(),
        // Terrain clipmap cache
        entry.texture('unfilterable-float', '2d-array', ALL),
        // Sky radiance LUT
        entry.texture('float', '2d', ALL),
        // Sky irradiance SH9
        entry.uniform(),
        // Caustics
        entry.texture('float', '2d', ALL),
        entry.sampler('filtering', ALL),
        // Baked noise: world map, repeating tile, 3D value noise and their sampler
        at(NOISE_BINDING, entry.texture('float', '2d', ALL)),
        at(NOISE_BINDING + 1, entry.texture('float', '2d', ALL)),
        at(NOISE_BINDING + 2, entry.texture('float', '3d', ALL)),
        at(NOISE_BINDING + NOISE_SAMPLER, entry.sampler('filtering', ALL)),
      ]),
      shadow = bindLayout(device, 'shadow', [
        entry.texture('depth', '2d-array'),
        entry.sampler('comparison'),
        entry.sampler('filtering'),
      ]),
      cascade = bindLayout(device, 'cascade', [entry.uniform(false, GPUShaderStage.VERTEX)]),
      linear = device.createSampler({
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
      }),
      // Wraps around in u: the sky LUT's azimuth
      frameSampler = device.createSampler({
        addressModeU: 'repeat',
        addressModeV: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
      }),
      compare = device.createSampler({ compare: 'less', magFilter: 'linear', minFilter: 'linear' });
    return { cascade, compare, frame, frameSampler, linear, shadow };
  },
  // Common pipeline state for camera passes (reverse-Z depth).
  depthState = (isWritten = true, compare = 'greater') => ({
    depthCompare: compare,
    depthWriteEnabled: isWritten,
    format: DEPTH,
  });

export { DEPTH, HDR, createShared, depthState };
