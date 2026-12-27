import type { CadColor, CadPart } from "@t3tools/contracts";

import {
  CadViewerError,
  isCadViewerError,
  type CadCamera,
  type CadHintVolume,
  type CadSection,
  type Vec3,
} from "./cadViewerTypes";
import { add, cameraFrame, dot, subtract, TAN_HALF_FOV, viewProjection } from "./cadCamera";
import {
  cutLayers,
  entityPoints,
  entityRange,
  boxAround,
  partCorners,
  sampleModel,
  type CadEntity,
  type CadGeometry,
} from "./cadGeometry";
import { outlineHint, shapeHint } from "./cadHint";
import { CAD_LOOK } from "./cadLook";
import { CONTACT_SIZE, shaders, SHADOW_SIZE, type CadProgramName } from "./cadShaders";

const SAMPLES = 4;
/** About how far apart two things at one depth can come out, as a share of their distance to the eye. */
const ROUNDING = 2e-5;
/** How much of a model, in bytes, goes to the GPU at a time, unless a single mesh is larger. */
const PIECE = 4e6;
/** A rectangle on the plane, a color and a highlight. */
const CUT_VALUES = 9;
/** Three rows of the part's matrix, its explode offset, its size and its color. */
const INSTANCE_BYTES = 68;

/** Index runs of one mesh, drawn for a run of parts that share it. */
interface Batch {
  readonly mesh: number;
  readonly vertexArray: WebGLVertexArrayObject;
  /** In bytes, as WebGL takes it. */
  readonly offset: number;
  readonly count: number;
  /** Where its parts are in the instance buffers. */
  readonly first: number;
  readonly instances: number;
  /** Of a painted face, from 0 to 1. Null draws each part's own color. */
  readonly color: ReadonlyArray<number> | null;
}

interface CadAnchor {
  readonly point: Vec3;
  readonly part: number;
}

export interface CadHighlights {
  readonly hovered: CadEntity | null;
  readonly selected: ReadonlyArray<CadEntity>;
  /** A line between two points of the assembled model, each on the part it moves with. */
  readonly measured: readonly [CadAnchor, CadAnchor] | null;
  readonly hint: ReadonlyArray<CadHintVolume> | null;
  /** One of `LOOKS` for each part. Null while none is in focus. */
  readonly looks: Uint8Array | null;
  /** Faces in the color of a marked part. */
  readonly marked: ReadonlyArray<CadEntity>;
}
export const LOOKS = { clear: 0, faded: 1, marked: 2 };
export const NO_HIGHLIGHTS: CadHighlights = {
  hovered: null,
  selected: [],
  measured: null,
  hint: null,
  looks: null,
  marked: [],
};

export interface CadScene {
  readonly camera: CadCamera;
  readonly explode: number;
  readonly section: CadSection | null;
  /** Whether all parts look the same, apart from what highlights say. */
  readonly clay: boolean;
  readonly highlights: CadHighlights;
}

/** A model's buffers and draw calls. Copies with their parts at other places share all but `geometry`. */
export interface CadGpuModel {
  readonly geometry: CadGeometry;
  /** Moves the parts in the instance buffer to where a geometry of this model has them. */
  readonly moveTo: (geometry: CadGeometry) => void;
  readonly gpuBytes: number;
  readonly opaque: ReadonlyArray<Batch>;
  readonly translucent: ReadonlyArray<Batch>;
  readonly edges: ReadonlyArray<Batch>;
  /** Where the triangles of each mesh start in their index buffer, in bytes. */
  readonly indicesAt: ReadonlyArray<number>;
  /** Where each part is in the instance buffers. */
  readonly instanceOf: Uint32Array;
  /** The other way around. */
  readonly partOf: Uint32Array;
  /** One number per instance, which the shaders take apart. See `writeHighlights`. */
  readonly states: WebGLBuffer;
  /** For drawing one part's triangles alone. */
  readonly arrayOf: (part: number) => WebGLVertexArrayObject;
  readonly free: () => void;
}

/** What an instance starts with: three rows of the part's matrix, its explode offset and its size. */
function placementOf({ header, explodeOffsets }: CadGeometry, index: number) {
  const { transform, mesh } = header.parts[index]!;
  const { min, max } = header.meshes[mesh]!.bounds;
  const row = (r: number) => [0, 4, 8, 12].map((column) => transform[column + r]!);
  const size = Math.hypot(...subtract(max, min));
  return [...row(0), ...row(1), ...row(2), ...explodeOffsets[index]!, size];
}

const hexToRgb = (hex: string) =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [
    number,
    number,
    number,
  ];

/**
 * Draws models on one canvas. A model costs one pass over its triangles and one over its edges per
 * frame, and one more over the triangles of the parts that a section cuts. Shadows are drawn again
 * only when the model, the place of a part, explode or section changes, never for the camera. While a
 * section is on, a capture draws the whole model in between, which changes it twice.
 */
export function createCadRenderer(canvas: OffscreenCanvas) {
  const context = canvas.getContext("webgl2", {
    // The panel behind the canvas is the background, so it follows the theme.
    alpha: true,
    antialias: false,
    depth: false,
    powerPreference: "high-performance",
  });
  if (!context?.getExtension("EXT_color_buffer_float"))
    throw new CadViewerError({ reason: "unsupported" });
  const gl = context;
  // Turned on before the shaders are compiled, which ask whether it is there.
  const clipping = gl.getExtension("WEBGL_clip_cull_distance") as {
    CLIP_DISTANCE0_WEBGL: number;
  } | null;

  const programs = new Map(
    Object.entries(shaders(CAD_LOOK)).map(([name, sources]) => {
      const program = gl.createProgram();
      for (const [index, source] of sources.entries()) {
        const shader = gl.createShader(index === 0 ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      return [name, { program, locations: new Map<string, WebGLUniformLocation | null>() }];
    }),
  );
  gl.flush();
  // Asking about a program waits for it, so only once all of them are compiling side by side.
  for (const [name, { program }] of programs)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      const logs = gl.getAttachedShaders(program)?.map((shader) => gl.getShaderInfoLog(shader));
      const detail = `${name} shader: ${logs?.join("")}`;
      throw new CadViewerError({ reason: "unsupported", detail });
    }
  function use(name: CadProgramName, section: CadSection | null = null) {
    const { program, locations } = programs.get(name)!;
    gl.useProgram(program);
    const at = (uniform: string) => {
      let location = locations.get(uniform);
      if (location === undefined)
        locations.set(uniform, (location = gl.getUniformLocation(program, uniform)));
      return location;
    };
    const plane = at("plane");
    if (plane) gl.uniform4f(plane, ...(section?.normal ?? [0, 0, 0]), section?.offset ?? 0);
    // Only for programs that say where to clip. The others would be clipped anywhere.
    if (clipping) gl[plane && section ? "enable" : "disable"](clipping.CLIP_DISTANCE0_WEBGL);
    return at;
  }

  function texture(width: number, height: number, format: number, filter: number = gl.NEAREST) {
    const created = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, created);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    for (const size of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
      gl.texParameteri(gl.TEXTURE_2D, size, filter);
    return created;
  }
  /** WebGL carries on without the memory it could not get, and the picture would be blank. */
  function checkMemory(free: () => void) {
    for (let error = gl.getError(); error !== gl.NO_ERROR; error = gl.getError())
      if (error === gl.OUT_OF_MEMORY) {
        free();
        throw new CadViewerError({ reason: "out-of-memory" });
      } else if (error === gl.CONTEXT_LOST_WEBGL) return;
  }
  function framebuffer(
    color: WebGLTexture | null,
    depth: WebGLTexture | null,
    depthAttachment: number = gl.DEPTH_STENCIL_ATTACHMENT,
  ) {
    const created = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, created);
    if (color)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
    if (depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, depthAttachment, gl.TEXTURE_2D, depth, 0);
    return created;
  }
  const bindTexture = (unit: number, bound: WebGLTexture, at: WebGLUniformLocation | null) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, bound);
    gl.uniform1i(at, unit);
  };

  let shadowTargets: ReturnType<typeof createShadowTargets> | null = null;
  function createShadowTargets(share = 1) {
    const [size, contactSize] = [SHADOW_SIZE * share, CONTACT_SIZE * share];
    const shadowMap = texture(size, size, gl.DEPTH_COMPONENT16, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    const shadowBuffer = framebuffer(null, shadowMap, gl.DEPTH_ATTACHMENT);
    const contacts = [0, 1].map(() => texture(contactSize, contactSize, gl.R8, gl.LINEAR));
    const contactBuffers = contacts.map((each) => framebuffer(each, null));
    const free = () => {
      for (const each of [shadowMap, ...contacts]) gl.deleteTexture(each);
      for (const each of [shadowBuffer, ...contactBuffers]) gl.deleteFramebuffer(each);
    };
    checkMemory(free);
    return {
      size,
      contactSize,
      shadowMap,
      shadowBuffer,
      contacts,
      contactBuffers,
      free,
    };
  }

  // Everything here depends on the canvas size.
  let targets: ReturnType<typeof createTargets> | null = null;
  function createTargets(width: number, height: number) {
    const multisampled = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, multisampled);
    const buffers = (
      [
        [gl.RGBA8, gl.COLOR_ATTACHMENT0],
        [gl.RG8, gl.COLOR_ATTACHMENT1],
        [gl.DEPTH24_STENCIL8, gl.DEPTH_STENCIL_ATTACHMENT],
      ] as const
    ).map(([format, attachment]) => {
      const buffer = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, format, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, buffer);
      return buffer;
    });
    const [halfWidth, halfHeight] = [Math.ceil(width / 2), Math.ceil(height / 2)];
    const picture = texture(width, height, gl.RGBA8);
    const darkness = texture(width, height, gl.RG8);
    const depth = texture(width, height, gl.DEPTH24_STENCIL8);
    const occlusion = [0, 1].map(() => texture(halfWidth, halfHeight, gl.RG16F));
    const flat = framebuffer(picture, depth);
    const flatDarkness = framebuffer(darkness, null);
    const occlusionBuffers = occlusion.map((each) => framebuffer(each, null));
    const free = () => {
      for (const each of buffers) gl.deleteRenderbuffer(each);
      for (const each of [picture, darkness, depth, ...occlusion]) gl.deleteTexture(each);
      for (const each of [multisampled, flat, flatDarkness, ...occlusionBuffers])
        gl.deleteFramebuffer(each);
    };
    checkMemory(free);
    return {
      width,
      height,
      halfWidth,
      halfHeight,
      multisampled,
      flat,
      flatDarkness,
      picture,
      darkness,
      depth,
      occlusion,
      occlusionBuffers,
      free,
    };
  }

  const empty = gl.createVertexArray();
  const lineArray = gl.createVertexArray();
  const lineBuffer = gl.createBuffer();
  gl.bindVertexArray(lineArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
  for (const index of [0, 1]) {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, 3, gl.FLOAT, false, 24, index * 12);
    gl.vertexAttribDivisor(index, 1);
  }
  gl.bindVertexArray(null);

  /**
   * Uploads a model in steps short enough to draw frames between them, because the whole page waits
   * for the GPU while it copies.
   */
  function* upload(geometry: CadGeometry): Generator<void, CadGpuModel> {
    const { parts, meshes } = geometry.header;
    let gpuBytes = 0;
    const buffers: Array<WebGLBuffer> = [];
    const vertexArrays: Array<WebGLVertexArrayObject> = [];
    const free = () => {
      for (const each of vertexArrays) gl.deleteVertexArray(each);
      for (const each of buffers) gl.deleteBuffer(each);
    };
    const buffer = (
      target: number,
      data: ArrayBufferView<ArrayBuffer>,
      usage: number = gl.STATIC_DRAW,
    ) => {
      // Otherwise the last one drawn with would lose its own index buffer.
      gl.bindVertexArray(null);
      const created = gl.createBuffer();
      gl.bindBuffer(target, created);
      gl.bufferData(target, data, usage);
      gl.bindBuffer(target, null);
      buffers.push(created);
      gpuBytes += data.byteLength;
      return created;
    };
    /** Neighboring meshes share a buffer up to the size of a piece. Returns where each one's run went. */
    function* inPieces(
      target: number,
      data: Float32Array<ArrayBuffer> | Int16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
      runs: ReadonlyArray<{ readonly start: number; readonly count: number }>,
    ) {
      const placed: Array<{ buffer: WebGLBuffer; offset: number }> = [];
      const size = data.BYTES_PER_ELEMENT;
      while (placed.length < runs.length) {
        const { start, count } = runs[placed.length]!;
        const offsets = [0];
        let end = start + count;
        for (const run of runs.slice(placed.length + 1)) {
          if (run.start !== end || (end + run.count - start) * size > PIECE) break;
          offsets.push((end - start) * size);
          end += run.count;
        }
        const piece = buffer(target, data.subarray(start, end));
        for (const offset of offsets) placed.push({ buffer: piece, offset });
        checkMemory(free);
        yield;
      }
      return placed;
    }
    const vertexRuns = meshes.map((mesh) => mesh.positions);
    const positions = yield* inPieces(gl.ARRAY_BUFFER, geometry.positions, vertexRuns);
    const normals = yield* inPieces(
      gl.ARRAY_BUFFER,
      geometry.normals,
      vertexRuns.map(({ start, count }) => ({ start: (start / 3) * 4, count: (count / 3) * 4 })),
    );
    const edgePoints = yield* inPieces(
      gl.ARRAY_BUFFER,
      geometry.edgePoints,
      meshes.map((mesh) => mesh.edgePoints),
    );

    // Parts that share a mesh and its painted faces become one draw call, unless only some are invisible.
    const groups = new Map<string, Array<number>>();
    for (const [index, part] of parts.entries()) {
      const opacity = part.color[3];
      const kind = opacity === 0 ? "invisible" : opacity < 255 ? "see-through" : "solid";
      const key = `${part.mesh} ${kind} ${JSON.stringify(part.faceColors)}`;
      const group = groups.get(key);
      if (group) group.push(index);
      else groups.set(key, [index]);
    }
    const instanceData = new DataView(new ArrayBuffer(parts.length * INSTANCE_BYTES));
    const instanceOf = new Uint32Array(parts.length);
    const partOf = new Uint32Array(parts.length);
    for (const [instance, index] of [...groups.values()].flat().entries()) {
      instanceOf[index] = instance;
      partOf[instance] = index;
      for (const [i, value] of placementOf(geometry, index).entries())
        instanceData.setFloat32(instance * INSTANCE_BYTES + i * 4, value, true);
      for (const [i, value] of parts[index]!.color.entries())
        instanceData.setUint8(instance * INSTANCE_BYTES + 64 + i, value);
    }
    const instances = buffer(gl.ARRAY_BUFFER, instanceData);
    let placed = geometry;
    const moveTo = (wanted: CadGeometry) => {
      if (wanted === placed) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, instances);
      for (const [index, { transform }] of wanted.header.parts.entries())
        if (transform !== placed.header.parts[index]!.transform)
          gl.bufferSubData(
            gl.ARRAY_BUFFER,
            instanceOf[index]! * INSTANCE_BYTES,
            new Float32Array(placementOf(wanted, index)),
          );
      placed = wanted;
    };
    const states = buffer(gl.ARRAY_BUFFER, new Float32Array(parts.length), gl.DYNAMIC_DRAW);

    // Two points per segment, so an index buffer can draw all of a mesh's edges at once.
    const segments = new Uint32Array(
      (geometry.edgePoints.length / 3 - geometry.edgeEnds.length) * 2,
    );
    let written = 0;
    const segmentRuns = meshes.map(({ edges }) => {
      const start = written;
      let point = 0;
      for (let edge = 0; edge < edges.count; edge++) {
        const end = geometry.edgeEnds[edges.start + edge]!;
        for (; point + 1 < end; point++) {
          segments[written++] = point;
          segments[written++] = point + 1;
        }
        point = end;
      }
      return { start, count: written - start };
    });
    const indices = yield* inPieces(
      gl.ELEMENT_ARRAY_BUFFER,
      geometry.indices,
      meshes.map((mesh) => mesh.indices),
    );
    const segmentIndices = yield* inPieces(gl.ELEMENT_ARRAY_BUFFER, segments, segmentRuns);

    /** Points the bound vertex array at a mesh and the parts that draw it, starting with `instance`. */
    const pointAt = (mesh: number, instance: number, edges: boolean) => {
      const attribute = (at: number, size: number, type: number, normalized: boolean) => {
        gl.enableVertexAttribArray(at);
        return (stride: number, offset: number, divisor: number) => {
          gl.vertexAttribPointer(at, size, type, normalized, stride, offset);
          gl.vertexAttribDivisor(at, divisor);
        };
      };
      const points = (edges ? edgePoints : positions)[mesh]!;
      gl.bindBuffer(gl.ARRAY_BUFFER, points.buffer);
      attribute(0, 3, gl.FLOAT, false)(12, points.offset, 0);
      if (!edges) {
        const { buffer: facing, offset } = normals[mesh]!;
        gl.bindBuffer(gl.ARRAY_BUFFER, facing);
        // Direct3D has no format for three shorts, so take the unused fourth too.
        attribute(1, 4, gl.SHORT, true)(8, offset, 0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, instances);
      const base = instance * INSTANCE_BYTES;
      for (let row = 0; row < 4; row++)
        attribute(2 + row, 4, gl.FLOAT, false)(INSTANCE_BYTES, base + row * 16, 1);
      attribute(6, 4, gl.UNSIGNED_BYTE, true)(INSTANCE_BYTES, base + 64, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, states);
      attribute(7, 1, gl.FLOAT, false)(4, instance * 4, 1);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, (edges ? segmentIndices : indices)[mesh]!.buffer);
    };

    const opaque: Array<Batch> = [];
    const translucent: Array<Batch> = [];
    const edges: Array<Batch> = [];
    const vertexArrayFor = (mesh: number, instance: number, forEdges: boolean) => {
      const created = gl.createVertexArray();
      gl.bindVertexArray(created);
      pointAt(mesh, instance, forEdges);
      vertexArrays.push(created);
      return created;
    };
    for (const [first, ...rest] of groups.values()) {
      const part = parts[first!]!;
      const mesh = meshes[part.mesh]!;
      const shared = {
        mesh: part.mesh,
        first: instanceOf[first!]!,
        instances: rest.length + 1,
      };
      const vertexArray = vertexArrayFor(part.mesh, instanceOf[first!]!, false);
      const add = (
        from: number,
        to: number,
        color: (typeof part.faceColors)[number]["color"] | null,
      ) => {
        const opacity = (color ?? part.color)[3];
        // Drawn, an invisible face would still hide what is behind it.
        if (to > from && opacity > 0)
          (opacity < 255 ? translucent : opaque).push({
            ...shared,
            vertexArray,
            offset: indices[part.mesh]!.offset + from * 4,
            count: to - from,
            color: color && color.map((channel) => channel / 255),
          });
      };
      // Neighboring faces of one color are one run of triangles.
      const paint = new Map(part.faceColors.map(({ face, color }) => [face, color]));
      const sameColor = (a: number, b: number) => paint.get(a)?.join() === paint.get(b)?.join();
      let from = 0;
      if (paint.size > 0)
        for (let face = 0; face + 1 < mesh.faces.count; face++)
          if (!sameColor(face, face + 1)) {
            const end = geometry.faceEnds[mesh.faces.start + face]!;
            add(from, end, paint.get(face) ?? null);
            from = end;
          }
      add(from, mesh.indices.count, paint.get(mesh.faces.count - 1) ?? null);

      const run = segmentRuns[part.mesh]!;
      if (run.count > 0)
        edges.push({
          ...shared,
          vertexArray: vertexArrayFor(part.mesh, instanceOf[first!]!, true),
          offset: segmentIndices[part.mesh]!.offset,
          count: run.count,
          color: null,
        });
    }
    const partArrays = new Map<number, WebGLVertexArrayObject>();
    const arrayOf = (part: number) => {
      const made =
        partArrays.get(part) ?? vertexArrayFor(parts[part]!.mesh, instanceOf[part]!, false);
      partArrays.set(part, made);
      return made;
    };
    gl.bindVertexArray(null);
    checkMemory(free);
    return {
      geometry,
      moveTo,
      gpuBytes,
      opaque,
      translucent,
      edges,
      indicesAt: indices.map(({ offset }) => offset),
      instanceOf,
      partOf,
      states,
      arrayOf,
      free,
    };
  }

  function drawBatches(
    batches: ReadonlyArray<Batch>,
    mode: number,
    colorAt: WebGLUniformLocation | null = null,
  ) {
    for (const { vertexArray, offset, count, instances, color } of batches) {
      if (colorAt) gl.uniform4fv(colorAt, color ?? [0, 0, 0, 0]);
      gl.bindVertexArray(vertexArray);
      gl.drawElementsInstanced(mode, count, gl.UNSIGNED_INT, offset, instances);
    }
  }

  /** The box around a model as exploded, and the height of the floor under it. */
  function measureModel({ geometry }: CadGpuModel, explode: number) {
    const box = boxAround(partCorners(geometry, explode));
    return { ...box, floor: box.min[2] - box.radius * 0.003 };
  }

  // What the shadow textures currently hold, and where.
  let shadows: ReturnType<typeof drawShadows> | null = null;
  function drawShadows(model: CadGpuModel, explode: number, section: CadSection | null) {
    const { size, contactSize, shadowMap, shadowBuffer, contacts, contactBuffers } =
      (shadowTargets ??= createShadowTargets());
    const bounds = measureModel(model, explode);
    const { min, max, center, radius, floor } = bounds;
    const drawDepth = (matrix: Float32Array) => {
      const at = use("depth", section);
      gl.uniformMatrix4fv(at("viewProjection"), false, matrix);
      gl.uniform1f(at("explode"), explode);
      drawBatches(model.opaque, gl.TRIANGLES);
    };

    const [x, y, z] = CAD_LOOK.lights[0].direction;
    const toLight = cameraFrame({
      target: center,
      azimuth: Math.atan2(y, x),
      elevation: Math.atan2(z, Math.hypot(x, y)),
      distance: 0,
    });
    const matrix = orthographic(center, toLight, [radius, radius, radius]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowBuffer);
    gl.viewport(0, 0, size, size);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    // Keeps a lit surface from shading itself.
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(2.5, 8);
    drawDepth(matrix);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.DEPTH_TEST);

    // The contact shadow is how low the model hangs over each spot of the floor, blurred.
    const reach = Math.max(max[0] - min[0], max[1] - min[1], 1e-6) * 0.85;
    const height = Math.max(max[2] - floor, 1e-6) / 2;
    gl.bindFramebuffer(gl.FRAMEBUFFER, contactBuffers[0]!);
    gl.viewport(0, 0, contactSize, contactSize);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.MAX);
    drawDepth(
      orthographic(
        [center[0], center[1], floor + height],
        { right: [1, 0, 0], up: [0, 1, 0], back: [0, 0, -1] },
        [reach, reach, height],
      ),
    );
    gl.blendEquation(gl.FUNC_ADD);
    gl.disable(gl.BLEND);
    const at = use("blur");
    gl.bindVertexArray(empty);
    for (const width of [1, 2, 3.2])
      for (const [pass, [dx, dy]] of (
        [
          [width, 0],
          [0, width],
        ] as const
      ).entries()) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, contactBuffers[1 - pass]!);
        bindTexture(0, contacts[pass]!, at("source"));
        gl.uniform2f(at("stride"), dx / contactSize, dy / contactSize);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    return {
      shadowMap,
      contact: contacts[0]!,
      model,
      explode,
      section,
      bounds,
      matrix,
      reach,
    };
  }

  const cutArray = gl.createVertexArray();
  const cutBuffer = gl.createBuffer();
  // What the cut buffer currently holds.
  let cut: ReturnType<typeof writeCut> | null = null;
  /** The cut faces of a section, with each part's highlight, or without, for when only their depth counts. */
  function writeCut(
    model: CadGpuModel,
    explode: number,
    section: CadSection,
    states: Float32Array | null,
  ) {
    const { parts } = model.geometry.header;
    const values: Array<number> = [];
    const place = (wanted: (part: CadPart) => boolean) => {
      const { layers, ...plane } = cutLayers(model.geometry, explode, section, wanted);
      return {
        plane,
        layers: layers.map((layer) => {
          const first = values.length / CUT_VALUES;
          for (const { part, area } of layer) {
            const color = parts[part]!.color.map((channel) => channel / 255);
            const [left, bottom, right, top] = area;
            // Rounding must not leave out the pixels at the border. The stencil keeps the rest out, but
            // among parts side by side a larger rectangle would give one the color of another.
            const more = (right - left + top - bottom) * (states ? 1e-5 : 1);
            values.push(left - more, bottom - more, right + more, top + more);
            values.push(...color, states?.[model.instanceOf[part]!] ?? 0);
          }
          return { first, parts: layer.map(({ part }) => part) };
        }),
      };
    };
    const solid = place(({ color }) => color[3] === 255);
    const seeThrough = place(({ color }) => color[3] < 255);
    gl.bindBuffer(gl.ARRAY_BUFFER, cutBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.DYNAMIC_DRAW);
    return { section, states, solid, seeThrough };
  }

  /**
   * Draws cut faces before anything they hide. Behind a spot on the plane a closed part has one more
   * inside surface than outside ones if the spot is in it, and else equally many. The stencil buffer
   * counts that up from 0xc0, a whole layer at once. Its top bit goes off once a layer covers the spot.
   */
  function drawCut(
    model: CadGpuModel,
    { plane, layers }: ReturnType<typeof writeCut>["solid"],
    section: CadSection,
    /** The programs for a part's triangles and for the cut faces, with their other uniforms set. */
    [solid, cutFace]: readonly ["depth", "cut"] | readonly ["numbers", "cutDepth"],
    /** From where `matrix` counts, to the plane. */
    origin: Vec3,
    matrix: Float32Array,
    /** For `polygonOffset`, where that is on. */
    back: readonly [slopes: number, steps: number] = [0, 0],
  ) {
    if (layers.length === 0) return;
    const { parts, meshes } = model.geometry.header;
    const visible = cutFace === "cut";
    const at = use(cutFace);
    gl.uniformMatrix4fv(at("viewProjection"), false, matrix);
    gl.uniform3f(at("origin"), ...origin);
    gl.uniform3f(at("across"), ...plane.across);
    gl.uniform3f(at("along"), ...plane.along);
    gl.enable(gl.STENCIL_TEST);
    gl.clearStencil(0xc0);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    for (const layer of layers.toReversed()) {
      gl.stencilMask(0x7f);
      gl.clear(gl.STENCIL_BUFFER_BIT);
      gl.stencilFunc(gl.ALWAYS, 0, 0xff);
      gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.DECR_WRAP, gl.DECR_WRAP);
      gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.INCR_WRAP, gl.INCR_WRAP);
      gl.colorMask(false, false, false, false);
      gl.depthMask(false);
      use(solid, section);
      for (const part of layer.parts) {
        const { mesh } = parts[part]!;
        gl.bindVertexArray(model.arrayOf(part));
        const { count } = meshes[mesh]!.indices;
        gl.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_INT, model.indicesAt[mesh]!, 1);
      }

      gl.stencilMask(0x80);
      gl.stencilFunc(gl.LESS, 0xc0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
      gl.colorMask(visible, visible, visible, visible);
      gl.depthMask(true);
      gl.depthFunc(gl.ALWAYS);
      use(cutFace);
      gl.bindVertexArray(cutArray);
      gl.bindBuffer(gl.ARRAY_BUFFER, cutBuffer);
      for (const [index, size, before] of [
        [0, 4, 0],
        [1, 4, 4],
        [2, 1, 8],
      ] as const) {
        const from = (layer.first * CUT_VALUES + before) * 4;
        gl.enableVertexAttribArray(index);
        gl.vertexAttribPointer(index, size, gl.FLOAT, false, CUT_VALUES * 4, from);
        gl.vertexAttribDivisor(index, 1);
      }
      // Set back as other surfaces are, it would fall behind the walls that begin at it.
      gl.polygonOffset(...back);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, layer.parts.length);
      gl.polygonOffset(1, 1);
      gl.depthFunc(gl.LEQUAL);
    }
    gl.colorMask(true, true, true, true);
    gl.stencilMask(0xff);
    gl.clearStencil(0);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    gl.disable(gl.STENCIL_TEST);
  }
  /** From the side it keeps, a section is only ever seen from behind. */
  const showsCut = (section: CadSection | null, eye: Vec3): section is CadSection =>
    section !== null && dot(eye, section.normal) > section.offset;

  // What the highlight buffers currently hold.
  let highlighted: ReturnType<typeof writeHighlights> | null = null;
  function writeHighlights(model: CadGpuModel, explode: number, highlights: CadHighlights) {
    const { geometry } = model;
    const { hovered, selected, measured, looks, marked } = highlights;
    // Four times its look, plus 1 if it is hovered or 2 if it is selected.
    const states = new Float32Array(geometry.header.parts.length);
    const lookOf = (part: number) => (looks?.[part] ?? LOOKS.clear) * 4;
    for (const part of geometry.header.parts.keys()) states[model.instanceOf[part]!] = lookOf(part);
    /** Runs of a part's neighboring faces, because a feature can make thousands. Counted in indices. */
    const faces: Array<{
      part: number;
      state: number;
      paint: CadColor | null;
      start: number;
      end: number;
    }> = [];
    const paints = new Map<number, ReadonlyMap<number, CadColor>>();
    const paintOf = ({ part, index }: CadEntity) => {
      let painted = paints.get(part);
      if (!painted) {
        const { faceColors } = geometry.header.parts[part]!;
        paints.set(part, (painted = new Map(faceColors.map(({ face, color }) => [face, color]))));
      }
      return painted.get(index) ?? null;
    };
    const segments: Array<number> = [];
    const lines: Array<{ start: number; count: number; color: string; width: number }> = [];
    const moved = (point: Vec3, part: number) =>
      add(point, geometry.explodeOffsets[part]!, explode);
    const addLine = (points: ReadonlyArray<Vec3>, color: string, width: number) => {
      const start = segments.length / 6;
      for (let i = 0; i + 1 < points.length; i++) segments.push(...points[i]!, ...points[i + 1]!);
      lines.push({ start, count: points.length - 1, color, width });
    };
    for (const [entity, state, look] of [
      ...marked.map((each) => [each, LOOKS.marked * 4, CAD_LOOK.selection] as const),
      ...(hovered ? [[hovered, 1, CAD_LOOK.hover] as const] : []),
      ...selected.map((each) => [each, 2, CAD_LOOK.selection] as const),
    ]) {
      if (entity.kind === "part")
        states[model.instanceOf[entity.part]!] = lookOf(entity.part) + state;
      else if (entity.kind === "face") {
        const { part } = entity;
        const { start, end } = entityRange(geometry, entity);
        const paint = paintOf(entity);
        const last = faces.at(-1);
        const joins =
          last?.part === part &&
          last.state === state &&
          last.end === start &&
          last.paint?.join() === paint?.join();
        if (joins) last.end = end;
        else faces.push({ part, state, paint, start, end });
      } else {
        const flat = entityPoints(geometry, entity);
        const points = Array.from({ length: flat.length / 3 }, (_, i) =>
          moved([flat[i * 3]!, flat[i * 3 + 1]!, flat[i * 3 + 2]!], entity.part),
        );
        addLine(points, look.edgeColor, look.edgeWidth);
      }
    }
    const occluded = lines.length;
    if (measured) {
      const ends = measured.map(({ point, part }) => moved(point, part));
      const { color, width, casing } = CAD_LOOK.measure;
      addLine(ends, casing, width + 2);
      addLine(ends, color, width);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, model.states);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, states);
    gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(segments), gl.DYNAMIC_DRAW);
    return { model, explode, highlights, states, faces, lines, occluded };
  }

  const tintArray = gl.createVertexArray();
  const tintBuffer = gl.createBuffer();
  const outlineArray = gl.createVertexArray();
  const outlineBuffer = gl.createBuffer();
  /** Two points and how far along the line they are. */
  const OUTLINE_VALUES = 8;
  gl.bindVertexArray(tintArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, tintBuffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  gl.bindVertexArray(outlineArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, outlineBuffer);
  for (const [index, size, before] of [
    [0, 3, 0],
    [1, 3, 3],
    [2, 2, 6],
  ] as const) {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, OUTLINE_VALUES * 4, before * 4);
    gl.vertexAttribDivisor(index, 1);
  }
  gl.bindVertexArray(null);

  // What the tint buffer currently holds.
  let hinted: ReturnType<typeof writeHint> | null = null;
  function writeHint(volumes: ReadonlyArray<CadHintVolume>) {
    let first = 0;
    const shapes = volumes.map((volume) => {
      const shape = shapeHint(volume);
      const run = { shape, first, count: shape.triangles.length };
      first += run.count;
      return run;
    });
    const corners = shapes.flatMap(({ shape }) => shape.triangles.flat());
    gl.bindBuffer(gl.ARRAY_BUFFER, tintBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.DYNAMIC_DRAW);
    return { volumes, shapes };
  }

  /**
   * Draws volumes over the finished model, fainter where it hides them. The stencil buffer keeps a
   * pixel from being tinted twice, where one side of a volume is behind another.
   */
  function drawHint(
    { shapes }: ReturnType<typeof writeHint>,
    camera: CadCamera,
    eye: Vec3,
    matrix: Float32Array,
    { width, height, ratio }: { width: number; height: number; ratio: number },
  ) {
    const tint = use("tint");
    gl.uniformMatrix4fv(tint("viewProjection"), false, matrix);
    gl.uniform3f(tint("eye"), ...eye);
    // Rounding grows with the distance from the origin, and a share of the way to the eye shrinks close up.
    const nearer = (2e-5 * Math.hypot(...eye)) / camera.distance;
    gl.uniform1f(tint("nearer"), Math.min(2e-3, Math.max(1e-4, nearer)));
    gl.bindVertexArray(tintArray);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.EQUAL, 0, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
    for (const inSight of [true, false]) {
      gl.depthFunc(inSight ? gl.LEQUAL : gl.GREATER);
      for (const { shape, first, count } of shapes) {
        const look = CAD_LOOK.hint[shape.effect];
        gl.uniform4f(tint("color"), ...hexToRgb(look.color), inSight ? look.inSight : look.hidden);
        gl.drawArrays(gl.TRIANGLES, first, count);
      }
    }
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);

    const lines = use("lines");
    gl.uniformMatrix4fv(lines("viewProjection"), false, matrix);
    gl.uniform3f(lines("eye"), ...eye);
    gl.uniform2f(lines("viewport"), width, height);
    gl.uniform1f(lines("width"), CAD_LOOK.hint.width * ratio);
    gl.bindVertexArray(outlineArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, outlineBuffer);
    for (const { shape } of shapes) {
      const look = CAD_LOOK.hint[shape.effect];
      const segments = outlineHint(shape, eye);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(segments), gl.DYNAMIC_DRAW);
      gl.uniform3f(lines("color"), ...hexToRgb(look.color));
      // How long a pixel is as far away as the volume's middle, which can also be behind the eye.
      const away = Math.hypot(...subtract(eye, shape.center));
      const pixel = (2 * TAN_HALF_FOV * away * ratio) / height;
      for (const inSight of [true, false]) {
        gl.depthFunc(inSight ? gl.LEQUAL : gl.GREATER);
        gl.uniform1f(lines("dash"), inSight ? 0 : look.dash * pixel);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, segments.length / OUTLINE_VALUES);
      }
    }
    gl.depthFunc(gl.LEQUAL);
  }

  /** How a camera sees a model with these bounds. */
  function lookAt(
    { geometry }: CadGpuModel,
    { min, max, center, radius, floor }: ReturnType<typeof measureModel>,
    camera: CadCamera,
    aspect: number,
  ) {
    const { eye, up, back } = cameraFrame(camera);
    const floorRadius = geometry.diagonal * (CAD_LOOK.floor?.radius ?? 0);
    const away = Math.hypot(...subtract(eye, center));
    const far = away + Math.max(radius, floorRadius * Math.SQRT2) * 1.05;
    // As far out as the model and the floor in view allow, because depth is then most precise.
    let nearest = Infinity;
    for (const x of [min[0], max[0]])
      for (const y of [min[1], max[1]])
        for (const z of [min[2], max[2]])
          nearest = Math.min(nearest, dot(subtract(eye, [x, y, z]), back));
    const aboveFloor = eye[2] - floor;
    // The floor comes closest at the bottom of the picture.
    const drop = back[2] + up[2] * TAN_HALF_FOV;
    if (floorRadius > 0 && aboveFloor > 0 && drop > 0)
      nearest = Math.min(nearest, aboveFloor / drop);
    const near = Math.max(nearest * 0.99, camera.distance * 0.005);
    const matrix = viewProjection(camera, aspect, near, far);
    return { eye, floorRadius, near, far, matrix };
  }

  /**
   * Which corners of which parts are in sight inside an area, given as runs of pixels per row, from
   * the bottom of the picture. Draws numbers instead of colors, one for the center of every pixel.
   */
  function look(
    model: CadGpuModel,
    { camera, explode, section }: Omit<CadScene, "highlights" | "clay">,
    { width, height }: { width: number; height: number },
    rows: ReadonlyArray<{ y: number; from: number; to: number }>,
  ) {
    let [left, right, bottom, top] = [width, 0, height, 0];
    for (const { y, from, to } of rows) {
      left = Math.min(left, from);
      right = Math.max(right, to);
      bottom = Math.min(bottom, y);
      top = Math.max(top, y + 1);
    }
    const [wide, tall] = [right - left, top - bottom];
    let pixels: Uint32Array<ArrayBuffer>;
    try {
      pixels = new Uint32Array(wide * tall * 4);
    } catch {
      throw new CadViewerError({ reason: "out-of-memory" });
    }
    model.moveTo(model.geometry);
    const bounds = measureModel(model, explode);
    const aspect = width / height;
    const { eye, near, far } = lookAt(model, bounds, camera, aspect);
    // Measured from the eye. From an origin far away, rounding would tell apart parts that touch.
    const atEye = { ...camera, target: subtract(camera.target, eye) };
    const matrix = viewProjection(atEye, aspect, near, far);
    // What the depth of a point changes by if it moves that share of its way to the eye.
    const rounding = (ROUNDING * 2 * near * far) / (far - near);
    const numbers = texture(wide, tall, gl.RG32UI);
    const depth = texture(wide, tall, gl.DEPTH24_STENCIL8);
    const buffer = framebuffer(numbers, depth);
    const free = () => {
      gl.deleteTexture(numbers);
      gl.deleteTexture(depth);
      gl.deleteFramebuffer(buffer);
      // The viewer may be suspended, and then nothing else would send these deletions for a long time.
      gl.flush();
    };
    checkMemory(free);

    // The picture is as large as the canvas's, but only the area is kept.
    gl.viewport(-left, -bottom, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.clear(gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    const at = use("numbers", section);
    gl.uniformMatrix4fv(at("viewProjection"), false, matrix);
    gl.uniform1f(at("explode"), explode);
    gl.uniform3f(at("eye"), ...eye);
    gl.uniform1f(at("rounding"), rounding);
    gl.uniform1f(at("nudges"), 0);
    const drawNumbers = (batches: ReadonlyArray<Batch>, mode: number) => {
      for (const batch of batches) {
        gl.uniform1i(at("firstPart"), batch.first);
        drawBatches([batch], mode);
      }
    };
    // What is behind a cut face is not in sight. A see-through one hides only see-through faces.
    const hidden = showsCut(section, eye) ? writeCut(model, explode, section, null) : null;
    cut = null;
    const hideBehind = (which: "solid" | "seeThrough", back?: readonly [number, number]) => {
      if (!hidden || !section) return;
      const faces = hidden[which];
      const origin = subtract(faces.plane.origin, eye);
      drawCut(model, faces, section, ["numbers", "cutDepth"], origin, matrix, back);
      use("numbers", section);
    };
    /** One pixel is enough to list a face, so none may show where a wall is as near as the cut face. */
    const hideFacesBehind = (which: "solid" | "seeThrough") => {
      gl.enable(gl.POLYGON_OFFSET_FILL);
      hideBehind(which, [-1, -64]);
      gl.disable(gl.POLYGON_OFFSET_FILL);
    };
    hideFacesBehind("solid");
    /** How many pixels show each corner of each part. */
    const see = (batches: ReadonlyArray<Batch>, mode: number) => {
      if (batches.length === 0) return [];
      gl.clearBufferuiv(gl.COLOR, 0, [0, 0, 0, 0]);
      if (mode === gl.TRIANGLES) {
        // At an outline the front of a part is as deep as its back, which rounding must not favor.
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
        drawNumbers(batches, mode);
        gl.cullFace(gl.FRONT);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(0, 16);
        drawNumbers(batches, mode);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.disable(gl.CULL_FACE);
      } else drawNumbers(batches, mode);
      gl.readPixels(0, 0, wide, tall, gl.RGBA_INTEGER, gl.UNSIGNED_INT, pixels);
      const seen = new Map<number, Map<number, number>>();
      const count = (instance: number, corner: number, more: number) => {
        if (instance === 0) return;
        let corners = seen.get(instance - 1);
        if (!corners) seen.set(instance - 1, (corners = new Map()));
        corners.set(corner - 1, (corners.get(corner - 1) ?? 0) + more);
      };
      // Neighbors mostly show the same, so they are counted together.
      let [instance, corner, same] = [0, 0, 0];
      for (const { y, from, to } of rows)
        for (let x = from; x < to; x++) {
          const pixel = ((y - bottom) * wide + x - left) * 4;
          if (pixels[pixel] !== instance || pixels[pixel + 1] !== corner) {
            count(instance, corner, same);
            [instance, corner, same] = [pixels[pixel]!, pixels[pixel + 1]!, 0];
          }
          same++;
        }
      count(instance, corner, same);
      return [...seen].map(([index, corners]) => ({ part: model.partOf[index]!, corners }));
    };
    // Solid faces show through see-through ones, so both count.
    const opaque = see(model.opaque, gl.TRIANGLES);
    hideFacesBehind("seeThrough");
    const faces = [...opaque, ...see(model.translucent, gl.TRIANGLES)];

    // Edges show through those too, so only solid faces hide them. As in the picture, faces sit back
    // by their slope, because an edge is as deep as the faces beside it. The nudge is only for rounding.
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 1);
    hideBehind("solid");
    gl.colorMask(false, false, false, false);
    drawNumbers(model.opaque, gl.TRIANGLES);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    // Then the edges themselves, so that one hides those behind it.
    gl.uniform1f(at("nudges"), 1);
    drawNumbers(model.edges, gl.LINES);
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    // Parts that touch often share an edge exactly, and then only the last one drawn would show. A
    // second look keeps the first one at every pixel instead. Rounding must not tell them apart.
    gl.uniform1f(at("nudges"), 2);
    const last = see(model.edges, gl.LINES);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.EQUAL, 0, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
    const first = see(model.edges, gl.LINES);
    gl.disable(gl.STENCIL_TEST);
    gl.depthMask(true);
    gl.disable(gl.DEPTH_TEST);
    // Whatever went wrong on the way left the numbers at zero, which would read as an empty area.
    checkMemory(free);
    free();
    if (gl.isContextLost()) throw new CadViewerError({ reason: "lost" });
    return { faces, edges: [first, last] };
  }

  /** Draws one frame. The size is in device pixels, `ratio` of them per CSS pixel. */
  function draw(
    model: CadGpuModel,
    { camera, explode, section, clay, highlights }: CadScene,
    { width, height, ratio }: { width: number; height: number; ratio: number },
  ) {
    if (targets?.width !== width || targets.height !== height) {
      targets?.free();
      targets = null;
      targets = createTargets(width, height);
    }
    model.moveTo(model.geometry);
    if (
      highlighted?.model !== model ||
      highlighted.explode !== explode ||
      highlighted.highlights !== highlights
    )
      highlighted = writeHighlights(model, explode, highlights);

    if (shadows?.model !== model || shadows.explode !== explode || shadows.section !== section)
      shadows = drawShadows(model, explode, section);
    const { bounds, contact, reach, shadowMap, matrix: shadowMatrix } = shadows;
    const aspect = width / height;
    const { hint } = highlights;
    if (hint && explode === 0 && hinted?.volumes !== hint) hinted = writeHint(hint);
    const tinted = hint && explode === 0 ? hinted : null;
    // A volume can stick out of the model, and the depth range must not cut it off.
    const corners = tinted?.shapes.flatMap(({ shape }) => shape.triangles) ?? [];
    const seen = { ...bounds, ...boxAround([bounds.min, bounds.max, ...corners]) };
    const { eye, floorRadius, near, far, matrix } = lookAt(model, seen, camera, aspect);

    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.multisampled);
    // Only solid surfaces say how dark they are.
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    // Lets a highlighted face draw again exactly where it already is.
    gl.depthFunc(gl.LEQUAL);
    // Surfaces sit slightly back, so the lines on them stay whole.
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 1);

    const surface = use("surface", section);
    gl.uniformMatrix4fv(surface("viewProjection"), false, matrix);
    gl.uniform1f(surface("explode"), explode);
    gl.uniform3f(surface("eye"), ...eye);
    gl.uniformMatrix4fv(surface("shadowMatrix"), false, shadows.matrix);
    bindTexture(0, shadows.shadowMap, surface("shadowMap"));
    gl.uniform1f(surface("faceState"), 0);
    gl.uniform1i(surface("clay"), Number(clay));
    const { states } = highlighted;
    if (!showsCut(section, eye)) cut = null;
    else if (cut?.section !== section || cut.states !== states)
      cut = writeCut(model, explode, section, states);
    const drawCutFaces = (which: "solid" | "seeThrough") => {
      if (!cut || !section) return;
      const count = use("depth", section);
      gl.uniformMatrix4fv(count("viewProjection"), false, matrix);
      gl.uniform1f(count("explode"), explode);
      const at = use("cut");
      gl.uniform3f(at("eye"), ...eye);
      gl.uniform3f(at("normal"), ...section.normal);
      gl.uniform1i(at("clay"), Number(clay));
      gl.uniformMatrix4fv(at("shadowMatrix"), false, shadowMatrix);
      bindTexture(0, shadowMap, at("shadowMap"));
      drawCut(model, cut[which], section, ["depth", "cut"], cut[which].plane.origin, matrix);
    };
    drawCutFaces("solid");
    use("surface", section);
    drawBatches(model.opaque, gl.TRIANGLES, surface("faceColor"));
    const { faces } = highlighted;
    const drawFaces = (seeThrough: boolean) => {
      for (const { part, state, paint, start, end } of faces) {
        const { mesh, color } = model.geometry.header.parts[part]!;
        const opacity = (paint ?? color)[3];
        if (opacity === 0 || opacity < 255 !== seeThrough) continue;
        gl.uniform4fv(surface("faceColor"), paint?.map((channel) => channel / 255) ?? [0, 0, 0, 0]);
        gl.bindVertexArray(model.arrayOf(part));
        gl.uniform1f(surface("faceState"), state);
        const first = model.indicesAt[mesh]! + start * 4;
        gl.drawElementsInstanced(gl.TRIANGLES, end - start, gl.UNSIGNED_INT, first, 1);
      }
      gl.uniform1f(surface("faceState"), 0);
    };
    drawFaces(false);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

    const drawFloor = () => {
      if (!CAD_LOOK.floor || eye[2] <= bounds.floor) return;
      const at = use("floor");
      gl.uniformMatrix4fv(at("viewProjection"), false, matrix);
      gl.uniform4f(at("disc"), bounds.center[0], bounds.center[1], bounds.floor, floorRadius);
      gl.uniform1f(at("contactScale"), floorRadius / reach);
      bindTexture(0, contact, at("contact"));
      gl.bindVertexArray(empty);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    // Only its shadow shows, so a volume that goes below it is still in sight.
    gl.depthMask(tinted === null);
    drawFloor();

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    const edges = use("edges", section);
    gl.uniformMatrix4fv(edges("viewProjection"), false, matrix);
    gl.uniform1f(edges("explode"), explode);
    gl.uniform2f(edges("scale"), height / (2 * TAN_HALF_FOV), CAD_LOOK.edges.fullAtSize * ratio);
    // Only surfaces sit back. SwiftShader, which draws where there is no graphics card, moves lines too
    // unless this is off, by amounts that do not fit them: they come out in pieces, and hidden ones show.
    gl.disable(gl.POLYGON_OFFSET_FILL);
    drawBatches(model.edges, gl.LINES);
    gl.enable(gl.POLYGON_OFFSET_FILL);

    gl.depthMask(true);
    drawCutFaces("seeThrough");
    if (model.translucent.length > 0) {
      // Only the nearest see-through surface is drawn, so their order does not matter.
      use("surface", section);
      bindTexture(0, shadows.shadowMap, surface("shadowMap"));
      gl.colorMask(false, false, false, false);
      drawBatches(model.translucent, gl.TRIANGLES, surface("faceColor"));
      gl.colorMask(true, true, true, true);
      drawBatches(model.translucent, gl.TRIANGLES, surface("faceColor"));
      drawFaces(true);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
    if (tinted) {
      gl.depthMask(false);
      drawHint(tinted, camera, eye, matrix, { width, height, ratio });
      // The model still darkens the floor around it, which takes the floor's depth.
      gl.depthMask(true);
      gl.colorMask(false, false, false, false);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      drawFloor();
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.colorMask(true, true, true, true);
    }
    gl.disable(gl.BLEND);
    // The lines are nearer than the surfaces they are on, which would look like a ridge that darkens them.
    gl.depthMask(false);

    if (highlighted.lines.length > 0) {
      gl.bindVertexArray(lineArray);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
      for (const [index, line] of highlighted.lines.entries()) {
        // A measurement shows through the model, and a section does not cut it.
        const through = index >= highlighted.occluded;
        const at = use("lines", through ? null : section);
        if (through) gl.disable(gl.DEPTH_TEST);
        gl.uniformMatrix4fv(at("viewProjection"), false, matrix);
        gl.uniform3f(at("eye"), ...eye);
        gl.uniform2f(at("viewport"), width, height);
        gl.uniform1f(at("width"), line.width * ratio);
        gl.uniform3f(at("color"), ...hexToRgb(line.color));
        gl.uniform1f(at("dash"), 0);
        for (const point of [0, 1])
          gl.vertexAttribPointer(point, 3, gl.FLOAT, false, 24, line.start * 24 + point * 12);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, line.count);
      }
    }
    gl.disable(gl.DEPTH_TEST);

    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, targets.multisampled);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, targets.flat);
    const area = [0, 0, width, height] as const;
    const planes = gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT;
    gl.blitFramebuffer(...area, ...area, planes, gl.NEAREST);
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, targets.flatDarkness);
    gl.blitFramebuffer(...area, ...area, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);

    gl.bindVertexArray(empty);
    gl.viewport(0, 0, targets.halfWidth, targets.halfHeight);
    const occlusion = use("occlusion");
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.occlusionBuffers[0]!);
    bindTexture(0, targets.depth, occlusion("depthMap"));
    gl.uniform2f(occlusion("range"), near, far);
    gl.uniform2f(occlusion("extent"), 2 * TAN_HALF_FOV * aspect, 2 * TAN_HALF_FOV);
    gl.uniform1f(occlusion("radius"), model.geometry.diagonal * CAD_LOOK.occlusion.radius);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const smooth = use("smooth");
    for (const pass of [0, 1]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets.occlusionBuffers[1 - pass]!);
      bindTexture(0, targets.occlusion[pass]!, smooth("source"));
      gl.uniform2i(smooth("stride"), 1 - pass, pass);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // Resizing clears the canvas, so it waits until nothing before the last pass can fail.
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    const finish = use("finish");
    bindTexture(0, targets.picture, finish("picture"));
    bindTexture(1, targets.depth, finish("depthMap"));
    bindTexture(2, targets.occlusion[0]!, finish("occlusion"));
    bindTexture(3, targets.darkness, finish("darkness"));
    gl.uniform2f(finish("range"), near, far);
    gl.uniform1f(finish("rimWidth"), Math.max(1, CAD_LOOK.rim.width * ratio));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  const renderer = {
    upload,
    draw,
    /** The next animation frame can arrive seconds before a large draw finishes on the GPU. */
    fencePicture: () => {
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!fence)
        throw new CadViewerError({ reason: gl.isContextLost() ? "lost" : "out-of-memory" });
      gl.flush();
      return {
        ready: () => {
          const result = gl.clientWaitSync(fence, 0, 0);
          if (result === gl.WAIT_FAILED)
            throw new CadViewerError({ reason: gl.isContextLost() ? "lost" : "unexpected" });
          return result !== gl.TIMEOUT_EXPIRED;
        },
        dispose: () => gl.deleteSync(fence),
      };
    },
    look,
    clear: () => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    /** Frees everything but the models. The next `draw` makes it again. */
    freeTargets: () => {
      targets?.free();
      shadowTargets?.free();
      targets = shadowTargets = shadows = null;
      // Nothing may draw for a long time, and deletions wait in a queue until something sends them.
      gl.flush();
    },
    forget: (model: CadGpuModel) => {
      // Any copy of it with its parts at other places has the same buffers.
      if (shadows?.model.states === model.states) shadows = null;
      if (highlighted?.model.states === model.states) highlighted = null;
      model.free();
      gl.flush();
    },
  };

  // The graphics driver finishes a program only when something is drawn with it, which takes much
  // longer than a frame. Drawing a sample now, in every way that a picture does, keeps that out of the
  // first one. It needs textures of the right kinds, not of the right sizes.
  let sample: CadGpuModel | null = null;
  try {
    shadowTargets = createShadowTargets(1 / 256);
    sample = finish(upload(sampleModel()));
    draw(
      sample,
      {
        camera: { target: [0, 0, 0], azimuth: 0, elevation: 1, distance: 3 },
        explode: 0,
        section: { normal: [1, 0, 0], offset: 0.5 },
        clay: false,
        highlights: {
          ...NO_HIGHLIGHTS,
          selected: [{ kind: "edge", part: 0, index: 0 }],
          hint: [
            {
              effect: "cut",
              loops: [
                [
                  [0, 0, 0],
                  [1, 0, 0],
                  [0, 1, 0],
                ],
              ],
              along: [0, 0, 1],
            },
          ],
        },
      },
      { width: 1, height: 1, ratio: 1 },
    );
    // An error nobody asked about would fail the first real model instead.
    checkMemory(() => {});
  } catch (cause) {
    // Memory can be free again by the time there is a model, and its own calls report it if not.
    if (!isCadViewerError(cause) || cause.reason !== "out-of-memory") throw cause;
  }
  if (sample) renderer.forget(sample);
  renderer.freeTargets();
  renderer.clear();
  return renderer;
}

/** Runs every step that is left, and returns the result. */
export function finish<Result>(steps: Generator<void, Result>): Result {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** A box around `center`, seen along `axes`, as a column-major matrix. */
function orthographic(
  center: Vec3,
  axes: Pick<ReturnType<typeof cameraFrame>, "right" | "up" | "back">,
  [halfWidth, halfHeight, halfDepth]: Vec3,
) {
  const rows = [
    add([0, 0, 0], axes.right, 1 / halfWidth),
    add([0, 0, 0], axes.up, 1 / halfHeight),
    add([0, 0, 0], axes.back, -1 / halfDepth),
  ];
  return new Float32Array([
    ...([0, 1, 2] as const).flatMap((axis) => [...rows.map((row) => row[axis]), 0]),
    ...rows.map((row) => -dot(row, center)),
    1,
  ]);
}
