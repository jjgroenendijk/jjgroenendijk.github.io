// Octahedral impostor atlas of the big plants: every species seen from a grid of directions, rendered once at start-up.
import { CARDS, CARD_SIZE, CARD_VIEWS } from '../scene/catalog.js';
import { PARAM_STRIDE, WORKGROUP, cardBakeData } from './scatter-layout.js';
import { bindGroup, bindLayout, buffer, entry, flags, shader } from '../core/gpu.js';
import { cardBakeWGSL, cardMipWGSL } from '../shaders/props.js';
import { DEPTH } from './layouts.js';
import { MESH_BUFFER } from './prop-meshes.js';

// Per card view: right + radius, up + centre height, view direction (three vec4f).
const CARD_PARAM_BYTES = 48,
  // Colour attachment on one layer of an impostor atlas.
  cardTarget = (texture, layer) => ({
    clearValue: [0, 0, 0, 0],
    loadOp: 'clear',
    storeOp: 'store',
    view: texture.createView({
      arrayLayerCount: 1,
      baseArrayLayer: layer,
      baseMipLevel: 0,
      dimension: '2d',
      mipLevelCount: 1,
    }),
  }),
  mipView = (texture, mip) => texture.createView({ baseMipLevel: mip, dimension: '2d-array', mipLevelCount: 1 });

export class ImpostorCards {
  bakeBuffer;
  bakeGroup;
  bakeLayout;
  bakePipeline;
  mipGroups;
  mipPipeline;

  // `frames`: framing per species; `merged`: the mesh ranges; `props`: the PropsPass whose buffers are drawn.
  // Impostor atlas: CARD_VIEWS orthographic views per species, rendered once,
  // from the directions of a hemi-octahedral grid (see cardImpostor).
  constructor(device, shared, { frames, merged, props }) {
    this.device = device;
    this.props = props;
    const layers = CARDS.length * CARD_VIEWS,
      // Down to 4x4.
      mips = Math.log2(CARD_SIZE) - 1,
      texture = (label) =>
        device.createTexture({
          format: 'rgba8unorm',
          label,
          mipLevelCount: mips,
          size: [CARD_SIZE, CARD_SIZE, layers],
          usage: flags(
            GPUTextureUsage.RENDER_ATTACHMENT,
            GPUTextureUsage.TEXTURE_BINDING,
            GPUTextureUsage.STORAGE_BINDING,
          ),
        });
    this.albedo = texture('card-albedo');
    this.normal = texture('card-normal');
    this.views = [this.albedo.createView({ dimension: '2d-array' }), this.normal.createView({ dimension: '2d-array' })];
    this.mips = mips;
    this.ranges = CARDS.map(([, name]) => merged.ranges[name]);
    this.createBake(device, shared, layers);
    this.createMips(device);
    device.queue.writeBuffer(this.bakeBuffer, 0, cardBakeData(frames));
    this.isBaked = false;
  }

  createBake(device, shared, layers) {
    const module = shader(device, this.props.withCards(cardBakeWGSL), 'card-bake');
    this.bakeLayout = bindLayout(device, 'card-bake', [entry.uniform(true, GPUShaderStage.VERTEX)]);
    this.bakeBuffer = buffer(
      device,
      PARAM_STRIDE * layers,
      flags(GPUBufferUsage.UNIFORM, GPUBufferUsage.COPY_DST),
      'card-bake',
    );
    this.bakeGroup = bindGroup(device, this.bakeLayout, [{ buffer: this.bakeBuffer, size: CARD_PARAM_BYTES }]);
    this.bakePipeline = device.createRenderPipelineAsync({
      depthStencil: { depthCompare: 'less', depthWriteEnabled: true, format: DEPTH },
      fragment: { entryPoint: 'fs', module, targets: [{ format: 'rgba8unorm' }, { format: 'rgba8unorm' }] },
      label: 'card-bake',
      layout: device.createPipelineLayout({ bindGroupLayouts: [shared.frame, this.bakeLayout, this.props.leafLayout] }),
      primitive: { cullMode: 'none', topology: 'triangle-list' },
      vertex: { buffers: [MESH_BUFFER], entryPoint: 'vs', module },
    });
  }

  createMips(device) {
    const mipLayout = bindLayout(device, 'card-mip', [
      entry.texture('float', '2d-array', GPUShaderStage.COMPUTE),
      entry.texture('float', '2d-array', GPUShaderStage.COMPUTE),
      entry.storageTexture('rgba8unorm', '2d-array'),
      entry.storageTexture('rgba8unorm', '2d-array'),
    ]);
    this.mipPipeline = device.createComputePipelineAsync({
      compute: { entryPoint: 'main', module: shader(device, cardMipWGSL, 'card-mip') },
      label: 'card-mip',
      layout: device.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
    });
    this.mipGroups = [];
    for (let m = 1; m < this.mips; m += 1)
      this.mipGroups.push(
        bindGroup(device, mipLayout, [
          mipView(this.albedo, m - 1),
          mipView(this.normal, m - 1),
          mipView(this.albedo, m),
          mipView(this.normal, m),
        ]),
      );
  }

  encode(encoder, frameGroup) {
    if (this.isBaked) return;
    this.isBaked = true;
    const depth = this.device.createTexture({
      format: DEPTH,
      size: [CARD_SIZE, CARD_SIZE],
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    for (const [sp, range] of this.ranges.entries())
      for (let k = 0; k < CARD_VIEWS; k += 1) this.bakeCard(encoder, { depth, frameGroup }, sp * CARD_VIEWS + k, range);
    this.bakeMips(encoder);
  }

  // Renders one (species, view) layer of the impostor atlas.
  bakeCard(encoder, { depth, frameGroup }, layer, range) {
    const pass = encoder.beginRenderPass({
      colorAttachments: [cardTarget(this.albedo, layer), cardTarget(this.normal, layer)],
      depthStencilAttachment: {
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard',
        view: depth.createView(),
      },
      label: 'card-bake',
    });
    pass.setPipeline(this.bakePipeline);
    pass.setBindGroup(0, frameGroup);
    pass.setBindGroup(1, this.bakeGroup, [layer * PARAM_STRIDE]);
    pass.setBindGroup(2, this.props.leafGroup);
    pass.setVertexBuffer(0, this.props.vertexBuffer);
    pass.setIndexBuffer(this.props.indexBuffer, 'uint32');
    pass.drawIndexed(range.indexCount, 1, range.firstIndex, range.baseVertex, 0);
    pass.end();
  }

  bakeMips(encoder) {
    const pass = encoder.beginComputePass({ label: 'card-mips' });
    pass.setPipeline(this.mipPipeline);
    for (const [index, group] of this.mipGroups.entries()) {
      const size = CARD_SIZE / 2 ** (index + 1);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(size / WORKGROUP), Math.ceil(size / WORKGROUP), CARDS.length * CARD_VIEWS);
    }
    pass.end();
  }
}
