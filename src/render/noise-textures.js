// Noise textures read through the frame bind group, filled once at start-up (see shaders/noise-textures.js).
import { NOISE_TILE, NOISE_VOLUME, WORLD_MAP } from '../shaders/common.js';
import { bindGroup, bindLayout, entry, flags, shader } from '../core/gpu.js';
import { noiseBakeWGSL } from '../shaders/noise-textures.js';
import { valueHash } from '../world/noise.js';

const FORMAT = 'rgba16float',
  UNORM8_MAX = 255,
  WORKGROUP = 8;

export class NoiseTextures {
  constructor(device) {
    this.device = device;
    const usage = flags(GPUTextureUsage.STORAGE_BINDING, GPUTextureUsage.TEXTURE_BINDING),
      square = (label, size) => device.createTexture({ format: FORMAT, label, size: [size, size], usage }).createView();
    this.world = square('world-map', WORLD_MAP);
    this.tile = square('noise-tile', NOISE_TILE);
    this.volume = this.createVolume();
    this.sampler = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      label: 'noise',
      magFilter: 'linear',
      minFilter: 'linear',
    });
    // In the order of the frame group's bindings, from NOISE_BINDING on.
    this.resources = [this.world, this.tile, this.volume, this.sampler];
    // Pipelines compile asynchronously
    this.ready = this.bake();
  }

  // The random lattice of 3D value noise; the sampler interpolates it.
  createVolume() {
    const n = NOISE_VOLUME,
      data = new Uint8Array(n * n * n),
      texture = this.device.createTexture({
        dimension: '3d',
        format: 'r8unorm',
        label: 'noise-volume',
        size: [n, n, n],
        usage: flags(GPUTextureUsage.TEXTURE_BINDING, GPUTextureUsage.COPY_DST),
      });
    for (let at = 0; at < data.length; at += 1)
      data[at] = Math.round(valueHash(at % n, Math.floor(at / n) % n, Math.floor(at / (n * n))) * UNORM8_MAX);
    this.device.queue.writeTexture({ texture }, data, { bytesPerRow: n, rowsPerImage: n }, [n, n, n]);
    return texture.createView();
  }

  async bake() {
    const layout = bindLayout(this.device, 'noise-bake', [entry.storageTexture(FORMAT), entry.storageTexture(FORMAT)]),
      module = shader(this.device, noiseBakeWGSL, 'noise-bake'),
      pipelines = await Promise.all(
        ['world', 'tile'].map((entryPoint) =>
          this.device.createComputePipelineAsync({
            compute: { entryPoint, module },
            label: `noise-${entryPoint}`,
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
          }),
        ),
      ),
      encoder = this.device.createCommandEncoder({ label: 'noise-bake' }),
      pass = encoder.beginComputePass({ label: 'noise-bake' });
    pass.setBindGroup(0, bindGroup(this.device, layout, [this.world, this.tile], 'noise-bake'));
    for (const [index, size] of [WORLD_MAP, NOISE_TILE].entries()) {
      pass.setPipeline(pipelines[index]);
      pass.dispatchWorkgroups(size / WORKGROUP, size / WORKGROUP);
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }
}
