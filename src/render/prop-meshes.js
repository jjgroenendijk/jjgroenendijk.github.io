// Prepares the prop meshes for the GPU: one merged vertex and index buffer, laid out for the visibility buffer (each
// triangle is identified by its first vertex), wind phases per vertex and tight culling bounds. Pure data packing.
import { MAT } from '../scene/catalog.js';
import { valueNoise3 } from '../world/noise.js';

// Mesh vertices as built: position, normal (f32x3 each) and colour (f32x4); the GPU's have the wind phases appended.
const SOURCE_FLOATS = 10,
  VERTEX_FLOATS = SOURCE_FLOATS + 1,
  // Mesh vertices: position and normal (f32x3 each), colour (f32x4), wind phases (f32).
  MESH_BUFFER = {
    arrayStride: 44,
    attributes: [
      { format: 'float32x3', offset: 0, shaderLocation: 0 },
      { format: 'float32x3', offset: 12, shaderLocation: 1 },
      { format: 'float32x4', offset: 24, shaderLocation: 2 },
      { format: 'float32', offset: 40, shaderLocation: 5 },
    ],
  },
  MATERIAL_OFFSET = 6,
  CORNERS = 3,
  // Materials that treeWind (shaders/props.js) moves.
  WINDY = new Set([MAT.bark, MAT.bananaLeaf, MAT.stem, MAT.foliage]),
  // Limb and leaf phase noise frequencies (per mesh unit), and the steps each phase is quantised to when packed.
  WIND = { leaf: 40, limb: 3, steps: 2047 },
  // Both wind phases of a vertex in one float (exact in f32): limb * 2048 + leaf.
  windPhase = (v, at) => {
    if (!WINDY.has(Math.round(v[at + MATERIAL_OFFSET]))) return 0;
    const phase = (scale) => Math.round(valueNoise3(v[at] * scale, v[at + 1] * scale, v[at + 2] * scale) * WIND.steps);
    return phase(WIND.limb) * (WIND.steps + 1) + phase(WIND.leaf);
  },
  // Rotates and, where needed, duplicates corners so that every triangle starts at a vertex no other triangle starts
  // at. That vertex's flat attributes then identify the triangle, so an indexed draw (which shades shared vertices
  // once) can write triangle ids. Returns the indices, the source vertex of each vertex and the triangle it starts.
  provoke = (indices, vertexCount) => {
    const out = new Uint32Array(indices.length),
      source = Array.from({ length: vertexCount }, (_, vertex) => vertex),
      started = new Set(),
      triangles = [];
    for (let at = 0; at < indices.length; at += CORNERS) {
      const corners = [...indices.subarray(at, at + CORNERS)],
        free = Math.max(
          0,
          corners.findIndex((vertex) => !started.has(vertex)),
        ),
        turned = [...corners.slice(free), ...corners.slice(0, free)];
      if (started.has(turned[0])) {
        source.push(source[turned[0]]);
        turned[0] = source.length - 1;
      }
      started.add(turned[0]);
      triangles[turned[0]] = at / CORNERS;
      out.set(turned, at);
    }
    return { indices: out, source, triangles };
  },
  // Bounds of a mesh around its vertical axis: [radius, lowest y, highest y].
  meshExtent = ({ v }) => {
    let high = -Infinity,
      low = Infinity,
      radius = 0;
    for (let at = 0; at < v.length; at += SOURCE_FLOATS) {
      radius = Math.max(radius, Math.hypot(v[at], v[at + 2]));
      low = Math.min(low, v[at + 1]);
      high = Math.max(high, v[at + 1]);
    }
    return [radius, low, high];
  },
  // Writes one laid out mesh into the merged vertices at vertex `base`.
  appendVertices = (vertices, base, mesh, source) => {
    for (const [vertex, from] of source.entries()) {
      const to = (base + vertex) * VERTEX_FLOATS;
      vertices.set(mesh.v.subarray(from * SOURCE_FLOATS, (from + 1) * SOURCE_FLOATS), to);
      vertices[to + SOURCE_FLOATS] = windPhase(mesh.v, from * SOURCE_FLOATS);
    }
  },
  // All meshes in one vertex and one index buffer, with the triangle each vertex starts and each mesh's range.
  mergeMeshes = (meshes) => {
    const laidOut = Object.entries(meshes).map(([name, mesh]) => ({
        mesh,
        name,
        ...provoke(mesh.i, mesh.v.length / SOURCE_FLOATS),
      })),
      total = (field) => laidOut.reduce((sum, item) => sum + item[field].length, 0),
      indices = new Uint32Array(total('indices')),
      ranges = {},
      triangles = new Uint32Array(total('source')),
      vertices = new Float32Array(total('source') * VERTEX_FLOATS);
    let baseVertex = 0,
      firstIndex = 0;
    for (const item of laidOut) {
      const { bound } = item.mesh;
      ranges[item.name] = {
        baseVertex,
        bound,
        extent: meshExtent(item.mesh),
        firstIndex,
        indexCount: item.indices.length,
      };
      indices.set(item.indices, firstIndex);
      for (const [vertex, triangle = 0] of item.triangles.entries()) triangles[baseVertex + vertex] = triangle;
      appendVertices(vertices, baseVertex, item.mesh, item.source);
      baseVertex += item.source.length;
      firstIndex += item.indices.length;
    }
    return { indices, ranges, triangles, vertices };
  };

export { MESH_BUFFER, mergeMeshes };
