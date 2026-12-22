// Vegetation, rocks, corals and wildlife. A compute shader scatters instances
// around the camera every frame straight into GPU buffers that feed indirect
// draws: no per-instance CPU work at all. Culling is per view: the camera's list
// holds what it can see (frustum and Hi-Z), each shadow cascade's list only the
// casters that reach its map. The camera's draws fill the visibility buffer
// (PropsVisibility).
import {
  CASCADES,
  PARAM_BYTES,
  PARAM_STRIDE,
  SLOT_BYTES,
  U32_BYTES,
  buildLayers,
  cardFrame,
  cardVec,
  isCaster,
  packScatterUniforms,
  packSlots,
  setFades,
} from './scatter-layout.js';
import { MESH_BUFFER, mergeMeshes } from './prop-meshes.js';
import { bindGroup, bindLayout, buffer, bufferWithData, entry, flags, shader } from '../core/gpu.js';
import { finalizeWGSL, propShadowWGSL, scatterWGSL } from '../shaders/props.js';
import { CARDS } from '../scene/catalog.js';
import { DEPTH } from './layouts.js';
import { ImpostorCards } from './impostor-cards.js';
import { LeafTextures } from './leaf-textures.js';

// Per instance: two vec4f.
const INSTANCE_BYTES = 32,
  // An indexed indirect draw: indexCount, instanceCount, firstIndex, baseVertex, firstInstance.
  INDEXED_ARGS = 5,
  INDEXED_ARGS_BYTES = INDEXED_ARGS * U32_BYTES,
  FINALIZE_WORKGROUP = 64,
  INSTANCE_BUFFER = {
    arrayStride: INSTANCE_BYTES,
    attributes: [
      { format: 'float32x4', offset: 0, shaderLocation: 3 },
      { format: 'float32x4', offset: 16, shaderLocation: 4 },
    ],
    stepMode: 'instance',
  },
  // The triangle each vertex starts, for the visibility buffer.
  TRIANGLE_BUFFER = {
    arrayStride: U32_BYTES,
    attributes: [{ format: 'uint32', offset: 0, shaderLocation: 6 }],
  },
  // The slot's SlotInfo as constant attributes (stride 0): slot index and fade bands.
  SLOT_BUFFER = {
    arrayStride: 0,
    attributes: [
      { format: 'uint32', offset: 8, shaderLocation: 7 },
      { format: 'float32x4', offset: 16, shaderLocation: 8 },
    ],
    stepMode: 'instance',
  },
  SLOT_BUFFER_INDEX = 3,
  VISIBILITY_BUFFERS = [MESH_BUFFER, INSTANCE_BUFFER, TRIANGLE_BUFFER, SLOT_BUFFER];

export class PropsPass {
  // Created by the constructor's helpers.
  argsBuffer;
  argsTemplate;
  capsBuffer;
  instanceBuffer;
  layers;
  slots;
  vegDist;
  finalizeGroup;
  finalizePipeline;
  paramBuffer;
  scatterGroup;
  scatterLayout;
  scatterPipelines;
  shadowPipeline;
  slotBuffer;
  casters;
  drawOrder;
  shadowArgs;
  shadowInstances;
  shadowTemplate;
  triangleBuffer;

  // `sources`: { meshes, flockState, leaves }, the meshes and the buffers and textures other passes own.
  constructor(device, shared, quality, { flockState, leaves, meshes }) {
    this.device = device;
    this.flockState = flockState;
    this.leaves = leaves;
    this.leafLayout = bindLayout(device, 'leaves', LeafTextures.entries(GPUShaderStage.FRAGMENT));
    this.leafGroup = bindGroup(device, this.leafLayout, leaves.resources, 'leaves');
    const merged = mergeMeshes(meshes),
      frames = CARDS.map(([, name]) => cardFrame(meshes[name])),
      cardConst = `const CARD = array<vec4f, ${frames.length}>(${frames.map((frame) => cardVec(frame)).join(', ')});`;
    // Also read as storage by the visibility buffer passes.
    this.vertexBuffer = bufferWithData(
      device,
      merged.vertices,
      flags(GPUBufferUsage.VERTEX, GPUBufferUsage.STORAGE),
      'prop-verts',
    );
    this.indexBuffer = bufferWithData(
      device,
      merged.indices,
      flags(GPUBufferUsage.INDEX, GPUBufferUsage.STORAGE),
      'prop-indices',
    );
    this.triangleBuffer = bufferWithData(device, merged.triangles, GPUBufferUsage.VERTEX, 'prop-triangles');
    this.createSlots(device, merged.ranges, quality);
    this.createScatter(device, shared);
    // Shaders that include propVS need the framing of every impostor species.
    this.withCards = (code) => code.replace('/*CARD_FRAMES*/', () => cardConst);
    this.cards = new ImpostorCards(device, shared, { frames, merged, props: this });
    this.createShadowPipeline(device, shared);
  }

  createSlots(device, ranges, quality) {
    const { casters, instances, layers, slots } = buildLayers(ranges, quality);
    this.layers = layers;
    this.slots = slots;
    this.casters = casters;
    // Near slots first: what they cover is rejected by the depth test before it is shaded.
    this.drawOrder = slots.toSorted((a, b) => a.lod - b.lod);
    setFades(layers);
    // How far the forest reaches (the terrain fakes a canopy beyond it).
    this.vegDist = Math.max(...layers.filter((layer) => layer.type === 'tree').map((layer) => layer.maxDist));
    this.instanceBuffer = buffer(
      device,
      instances * INSTANCE_BYTES,
      flags(GPUBufferUsage.STORAGE, GPUBufferUsage.VERTEX),
      'prop-instances',
    );
    this.argsTemplate = new Uint32Array(slots.length * INDEXED_ARGS);
    for (const s of slots)
      this.argsTemplate.set([s.range.indexCount, 0, s.range.firstIndex, s.range.baseVertex, 0], s.index * INDEXED_ARGS);
    this.argsBuffer = buffer(
      device,
      this.argsTemplate.byteLength,
      flags(GPUBufferUsage.STORAGE, GPUBufferUsage.INDIRECT, GPUBufferUsage.COPY_DST, GPUBufferUsage.COPY_SRC),
      'prop-args',
    );
    this.capsBuffer = bufferWithData(
      device,
      new Uint32Array(slots.map((s) => s.cap)),
      GPUBufferUsage.STORAGE,
      'prop-caps',
    );
    this.slotBuffer = bufferWithData(
      device,
      packSlots(slots),
      flags(GPUBufferUsage.STORAGE, GPUBufferUsage.VERTEX),
      'prop-slots',
    );
    this.createShadowLists(device);
  }

  // The shadow casters: per cascade a list of instances and a set of draws, laid out like the camera's.
  createShadowLists(device) {
    this.shadowInstances = buffer(
      device,
      CASCADES * this.casters * INSTANCE_BYTES,
      flags(GPUBufferUsage.STORAGE, GPUBufferUsage.VERTEX),
      'shadow-instances',
    );
    this.shadowTemplate = new Uint32Array(CASCADES * this.argsTemplate.length);
    for (let cascade = 0; cascade < CASCADES; cascade += 1)
      this.shadowTemplate.set(this.argsTemplate, cascade * this.argsTemplate.length);
    this.shadowArgs = buffer(
      device,
      this.shadowTemplate.byteLength,
      flags(GPUBufferUsage.STORAGE, GPUBufferUsage.INDIRECT, GPUBufferUsage.COPY_DST),
      'shadow-args',
    );
  }

  createScatter(device, shared) {
    this.paramBuffer = bufferWithData(
      device,
      packScatterUniforms(this.layers),
      GPUBufferUsage.UNIFORM,
      'scatter-params',
    );
    this.scatterLayout = bindLayout(device, 'scatter', [
      entry.uniform(true),
      entry.storage(),
      entry.storage(),
      entry.texture('unfilterable-float', '2d', GPUShaderStage.COMPUTE),
      entry.storage(true),
      entry.storage(),
      entry.storage(),
    ]);
    this.setHiZ();
    const module = shader(device, scatterWGSL, 'scatter');
    // Plants on a lattice, then animals and landmarks (the layers with a count).
    this.scatterPipelines = ['lattice', 'counted'].map((entryPoint) =>
      device.createComputePipelineAsync({
        compute: { entryPoint, module },
        label: `scatter-${entryPoint}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [shared.frame, this.scatterLayout] }),
      }),
    );
    this.createFinalize(device);
  }

  // Clamps the draws' instance counts after the scatter.
  createFinalize(device) {
    const finalizeLayout = bindLayout(device, 'prop-finalize', [entry.storage(), entry.storage(), entry.storage(true)]);
    this.finalizeGroup = bindGroup(device, finalizeLayout, [this.argsBuffer, this.shadowArgs, this.capsBuffer]);
    this.finalizePipeline = device.createComputePipelineAsync({
      compute: { entryPoint: 'main', module: shader(device, finalizeWGSL, 'prop-finalize') },
      label: 'prop-finalize',
      layout: device.createPipelineLayout({ bindGroupLayouts: [finalizeLayout] }),
    });
  }

  createShadowPipeline(device, shared) {
    const module = shader(device, this.withCards(propShadowWGSL), 'props-shadow');
    this.shadowPipeline = device.createRenderPipelineAsync({
      depthStencil: {
        depthBias: 2,
        depthBiasSlopeScale: 2,
        depthCompare: 'less',
        depthWriteEnabled: true,
        format: DEPTH,
      },
      fragment: { entryPoint: 'fs', module, targets: [] },
      label: 'props-shadow',
      layout: device.createPipelineLayout({ bindGroupLayouts: [shared.frame, shared.cascade, this.leafLayout] }),
      primitive: { cullMode: 'none', topology: 'triangle-list' },
      vertex: { buffers: [MESH_BUFFER, INSTANCE_BUFFER], entryPoint: 'vs', module },
    });
  }

  // Depth pyramid from the previous frame for occlusion culling (none yet: a 1x1 placeholder).
  setHiZ(view) {
    this.scatterGroup = bindGroup(
      this.device,
      this.scatterLayout,
      [
        { buffer: this.paramBuffer, size: PARAM_BYTES },
        this.instanceBuffer,
        this.argsBuffer,
        view ??
          this.device
            .createTexture({ format: 'r32float', size: [1, 1], usage: GPUTextureUsage.TEXTURE_BINDING })
            .createView(),
        this.flockState,
        this.shadowInstances,
        this.shadowArgs,
      ],
      'scatter',
    );
  }

  // Layers with `every` keep last frame's instances on their off frames; their
  // draw arguments are only reset when they re-scatter.
  scatter(encoder, frameGroup, frame) {
    const run = this.resetDueLayers(frame),
      pass = encoder.beginComputePass({ label: 'scatter' });
    pass.setBindGroup(0, frameGroup);
    for (const layer of run) {
      pass.setPipeline(this.scatterPipelines[Number(Boolean(layer.count))]);
      pass.setBindGroup(1, this.scatterGroup, [this.layers.indexOf(layer) * PARAM_STRIDE]);
      pass.dispatchWorkgroups(layer.groups[0], layer.groups[1]);
    }
    pass.setPipeline(this.finalizePipeline);
    pass.setBindGroup(0, this.finalizeGroup);
    pass.dispatchWorkgroups(Math.ceil(this.slots.length / FINALIZE_WORKGROUP));
    pass.end();
  }

  // The layers that re-scatter this frame, with their draw arguments reset.
  resetDueLayers(frame) {
    const run = this.layers.filter((layer) => !layer.every || frame === 0 || frame % layer.every === layer.phase);
    // Only layers that scatter every frame cast shadows, so the cascades' lists always start over.
    this.device.queue.writeBuffer(this.shadowArgs, 0, this.shadowTemplate);
    for (const layer of run) {
      const first = layer.slots[0].index,
        end = layer.slots.at(-1).index + 1;
      this.device.queue.writeBuffer(
        this.argsBuffer,
        first * INDEXED_ARGS_BYTES,
        this.argsTemplate,
        first * INDEXED_ARGS,
        (end - first) * INDEXED_ARGS,
      );
    }
    return run;
  }

  // Everything the camera can see, near to far, with the attributes in VISIBILITY_BUFFERS.
  drawVisible(pass) {
    pass.setVertexBuffer(0, this.vertexBuffer);
    pass.setVertexBuffer(2, this.triangleBuffer);
    pass.setIndexBuffer(this.indexBuffer, 'uint32');
    for (const s of this.drawOrder) {
      pass.setVertexBuffer(1, this.instanceBuffer, s.base * INSTANCE_BYTES, s.cap * INSTANCE_BYTES);
      pass.setVertexBuffer(SLOT_BUFFER_INDEX, this.slotBuffer, s.index * SLOT_BYTES, SLOT_BYTES);
      pass.drawIndexedIndirect(this.argsBuffer, s.index * INDEXED_ARGS_BYTES);
    }
  }

  // Everything the visibility buffer passes read (binding order of propData).
  get visibilityResources() {
    return [
      ...this.cards.views,
      this.vertexBuffer,
      this.indexBuffer,
      this.instanceBuffer,
      this.slotBuffer,
      ...this.leaves.resources,
    ];
  }

  drawShadow(pass, frameGroup, cascadeGroup, cascade) {
    pass.setPipeline(this.shadowPipeline);
    pass.setBindGroup(0, frameGroup);
    pass.setBindGroup(1, cascadeGroup);
    pass.setBindGroup(2, this.leafGroup);
    pass.setVertexBuffer(0, this.vertexBuffer);
    pass.setIndexBuffer(this.indexBuffer, 'uint32');
    const casters = this.slots.filter((slot) => isCaster(slot, cascade));
    for (const s of casters) {
      const first = cascade * this.casters + s.shadowBase,
        draw = cascade * this.slots.length + s.index;
      pass.setVertexBuffer(1, this.shadowInstances, first * INSTANCE_BYTES, s.cap * INSTANCE_BYTES);
      pass.drawIndexedIndirect(this.shadowArgs, draw * INDEXED_ARGS_BYTES);
    }
  }
}

export { VISIBILITY_BUFFERS };
