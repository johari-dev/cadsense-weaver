import type { CadColor } from "@t3tools/contracts";

import { CadViewerError, type CadCamera, type CadSection, type Vec3 } from "./cadViewerTypes";
import { add, cameraFrame, dot, subtract, TAN_HALF_FOV, viewProjection } from "./cadCamera";
import {
  entityPoints,
  entityRange,
  partCorners,
  type CadEntity,
  type CadGeometry,
} from "./cadGeometry";
import { CAD_LOOK } from "./cadLook";
import { CONTACT_SIZE, shaders, SHADOW_SIZE, type CadProgramName } from "./cadShaders";

const SAMPLES = 4;
/** Ends one polyline and starts the next in an index buffer. */
const RESTART = 0xffffffff;
/** Three rows of the part's matrix, its explode offset, its size and its color. */
const INSTANCE_BYTES = 68;

/** Index runs of one mesh, drawn for a run of parts that share it. */
interface Batch {
  readonly mesh: number;
  readonly vertexArray: WebGLVertexArrayObject;
  /** In bytes, as WebGL takes it. */
  readonly offset: number;
  readonly count: number;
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
}
export const NO_HIGHLIGHTS: CadHighlights = { hovered: null, selected: [], measured: null };

export interface CadScene {
  readonly camera: CadCamera;
  readonly explode: number;
  readonly section: CadSection | null;
  readonly highlights: CadHighlights;
}

/** A model's buffers and draw calls. */
export interface CadGpuModel {
  readonly geometry: CadGeometry;
  readonly gpuBytes: number;
  readonly opaque: ReadonlyArray<Batch>;
  readonly translucent: ReadonlyArray<Batch>;
  readonly edges: ReadonlyArray<Batch>;
  /** Where each part is in the instance buffers. */
  readonly instanceOf: Uint32Array;
  /** One number per instance: 0 plain, 1 hovered, 2 selected. */
  readonly states: WebGLBuffer;
  /** Points the bound vertex array at a mesh and the parts that draw it, starting with `instance`. */
  readonly pointAt: (mesh: number, instance: number, edges: boolean) => void;
  /** For drawing one part at a time. */
  readonly partArray: WebGLVertexArrayObject;
  readonly free: () => void;
}

const hexToRgb = (hex: string) =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [
    number,
    number,
    number,
  ];

/**
 * Draws models on one canvas. A model costs one pass over its triangles and one over its edges per
 * frame, and two more over its triangles while a section shows cut faces. Shadows are drawn again only when the model, section or explode changes, never for the camera.
 */
export function createCadRenderer(canvas: OffscreenCanvas) {
  const context = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    powerPreference: "high-performance",
  });
  if (!context?.getExtension("EXT_color_buffer_float"))
    throw new CadViewerError({ reason: "unsupported" });
  const gl = context;

  const sources = shaders(CAD_LOOK);
  const programs = new Map<string, ReturnType<typeof link>>();
  function link(name: CadProgramName, sectioned: boolean) {
    const program = gl.createProgram();
    for (const [index, source] of sources[name].entries()) {
      const shader = gl.createShader(index === 0 ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)!;
      gl.shaderSource(shader, sectioned ? source.replace("\n", "\n#define SECTION\n") : source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      const logs = gl.getAttachedShaders(program)?.map((shader) => gl.getShaderInfoLog(shader));
      throw new CadViewerError({
        reason: "unsupported",
        detail: `${name} shader: ${logs?.join("")}`,
      });
    }
    const locations = new Map<string, WebGLUniformLocation | null>();
    return {
      program,
      at: (uniform: string) => {
        let location = locations.get(uniform);
        if (location === undefined)
          locations.set(uniform, (location = gl.getUniformLocation(program, uniform)));
        return location;
      },
    };
  }
  function use(name: CadProgramName, section: CadSection | null = null) {
    const key = section ? `${name} section` : name;
    let program = programs.get(key);
    if (!program) programs.set(key, (program = link(name, section !== null)));
    gl.useProgram(program.program);
    if (section) gl.uniform4f(program.at("plane"), ...section.normal, section.offset);
    return program.at;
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
    depthAttachment: number = gl.DEPTH_ATTACHMENT,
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
  function createShadowTargets() {
    const shadowMap = texture(SHADOW_SIZE, SHADOW_SIZE, gl.DEPTH_COMPONENT16, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    const shadowBuffer = framebuffer(null, shadowMap);
    const contacts = [0, 1].map(() => texture(CONTACT_SIZE, CONTACT_SIZE, gl.R8, gl.LINEAR));
    const contactBuffers = contacts.map((each) => framebuffer(each, null));
    const free = () => {
      for (const each of [shadowMap, ...contacts]) gl.deleteTexture(each);
      for (const each of [shadowBuffer, ...contactBuffers]) gl.deleteFramebuffer(each);
    };
    checkMemory(free);
    return {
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
    const depth = texture(width, height, gl.DEPTH24_STENCIL8);
    const occlusion = [0, 1].map(() => texture(halfWidth, halfHeight, gl.RG16F));
    const flat = framebuffer(picture, depth, gl.DEPTH_STENCIL_ATTACHMENT);
    const occlusionBuffers = occlusion.map((each) => framebuffer(each, null));
    const free = () => {
      for (const each of buffers) gl.deleteRenderbuffer(each);
      for (const each of [picture, depth, ...occlusion]) gl.deleteTexture(each);
      for (const each of [multisampled, flat, ...occlusionBuffers]) gl.deleteFramebuffer(each);
    };
    checkMemory(free);
    return {
      width,
      height,
      halfWidth,
      halfHeight,
      multisampled,
      flat,
      picture,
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

  function upload(geometry: CadGeometry): CadGpuModel {
    const { parts, meshes } = geometry.header;
    let gpuBytes = 0;
    const buffer = (
      target: number,
      data: ArrayBufferView<ArrayBuffer>,
      usage: number = gl.STATIC_DRAW,
    ) => {
      const created = gl.createBuffer();
      gl.bindBuffer(target, created);
      gl.bufferData(target, data, usage);
      gpuBytes += data.byteLength;
      return created;
    };
    gl.bindVertexArray(null);
    const positions = buffer(gl.ARRAY_BUFFER, geometry.positions);
    const normals = buffer(gl.ARRAY_BUFFER, geometry.normals);
    const edgePoints = buffer(gl.ARRAY_BUFFER, geometry.edgePoints);

    // Parts that share a mesh and its painted faces become one draw call.
    const groups = new Map<string, Array<number>>();
    for (const [index, part] of parts.entries()) {
      const key = `${part.mesh} ${part.color[3] < 255} ${JSON.stringify(part.faceColors)}`;
      const group = groups.get(key);
      if (group) group.push(index);
      else groups.set(key, [index]);
    }
    const instanceData = new DataView(new ArrayBuffer(parts.length * INSTANCE_BYTES));
    const instanceOf = new Uint32Array(parts.length);
    for (const [instance, index] of [...groups.values()].flat().entries()) {
      instanceOf[index] = instance;
      const { transform, mesh, color } = parts[index]!;
      const { min, max } = meshes[mesh]!.bounds;
      const row = (r: number) => [0, 4, 8, 12].map((column) => transform[column + r]!);
      const values = [
        ...row(0),
        ...row(1),
        ...row(2),
        ...geometry.explodeOffsets[index]!,
        Math.hypot(...subtract(max, min)),
      ];
      for (const [i, value] of values.entries())
        instanceData.setFloat32(instance * INSTANCE_BYTES + i * 4, value, true);
      for (const [i, value] of color.entries())
        instanceData.setUint8(instance * INSTANCE_BYTES + 64 + i, value);
    }
    const instances = buffer(gl.ARRAY_BUFFER, instanceData);
    const states = buffer(gl.ARRAY_BUFFER, new Float32Array(parts.length), gl.DYNAMIC_DRAW);

    // A strip of points per edge, so an index buffer can draw all of a mesh's edges at once.
    const strips = new Uint32Array(geometry.edgePoints.length / 3 + geometry.edgeEnds.length);
    let written = 0;
    const stripRuns = meshes.map(({ edges }) => {
      const start = written;
      let point = 0;
      for (let edge = 0; edge < edges.count; edge++) {
        for (const end = geometry.edgeEnds[edges.start + edge]!; point < end; point++)
          strips[written++] = point;
        strips[written++] = RESTART;
      }
      return { start, count: written - start };
    });
    const indices = buffer(gl.ELEMENT_ARRAY_BUFFER, geometry.indices);
    const stripIndices = buffer(gl.ELEMENT_ARRAY_BUFFER, strips);

    const pointAt: CadGpuModel["pointAt"] = (mesh, instance, edges) => {
      const { positions: vertexRun, edgePoints: pointRun } = meshes[mesh]!;
      const attribute = (at: number, size: number, type: number, normalized: boolean) => {
        gl.enableVertexAttribArray(at);
        return (stride: number, offset: number, divisor: number) => {
          gl.vertexAttribPointer(at, size, type, normalized, stride, offset);
          gl.vertexAttribDivisor(at, divisor);
        };
      };
      gl.bindBuffer(gl.ARRAY_BUFFER, edges ? edgePoints : positions);
      attribute(0, 3, gl.FLOAT, false)(12, (edges ? pointRun : vertexRun).start * 4, 0);
      if (!edges) {
        gl.bindBuffer(gl.ARRAY_BUFFER, normals);
        // Direct3D has no format for three shorts, so take the unused fourth too.
        attribute(1, 4, gl.SHORT, true)(8, (vertexRun.start / 3) * 8, 0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, instances);
      const base = instance * INSTANCE_BYTES;
      for (let row = 0; row < 4; row++)
        attribute(2 + row, 4, gl.FLOAT, false)(INSTANCE_BYTES, base + row * 16, 1);
      attribute(6, 4, gl.UNSIGNED_BYTE, true)(INSTANCE_BYTES, base + 64, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, states);
      attribute(7, 1, gl.FLOAT, false)(4, instance * 4, 1);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, edges ? stripIndices : indices);
    };

    const opaque: Array<Batch> = [];
    const translucent: Array<Batch> = [];
    const edges: Array<Batch> = [];
    const vertexArrays: Array<WebGLVertexArrayObject> = [];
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
      const shared = { mesh: part.mesh, instances: rest.length + 1 };
      const vertexArray = vertexArrayFor(part.mesh, instanceOf[first!]!, false);
      const add = (
        from: number,
        to: number,
        color: (typeof part.faceColors)[number]["color"] | null,
      ) => {
        if (to > from)
          ((color ?? part.color)[3] < 255 ? translucent : opaque).push({
            ...shared,
            vertexArray,
            offset: (mesh.indices.start + from) * 4,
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

      const strip = stripRuns[part.mesh]!;
      if (strip.count > 0)
        edges.push({
          ...shared,
          vertexArray: vertexArrayFor(part.mesh, instanceOf[first!]!, true),
          offset: strip.start * 4,
          count: strip.count,
          color: null,
        });
    }
    const partArray = gl.createVertexArray();
    vertexArrays.push(partArray);
    gl.bindVertexArray(null);
    // A buffer left bound here would outlive its model.
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    const free = () => {
      for (const each of vertexArrays) gl.deleteVertexArray(each);
      for (const each of [positions, normals, edgePoints, instances, states, indices, stripIndices])
        gl.deleteBuffer(each);
    };
    checkMemory(free);
    return {
      geometry,
      gpuBytes,
      opaque,
      translucent,
      edges,
      instanceOf,
      states,
      pointAt,
      partArray,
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

  // What the shadow textures currently hold, and where.
  let shadows: ReturnType<typeof drawShadows> | null = null;
  function drawShadows(model: CadGpuModel, explode: number, section: CadSection | null) {
    const { shadowMap, shadowBuffer, contacts, contactBuffers } = (shadowTargets ??=
      createShadowTargets());
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const corner of partCorners(model.geometry, explode))
      for (const axis of [0, 1, 2] as const) {
        min[axis] = Math.min(min[axis], corner[axis]);
        max[axis] = Math.max(max[axis], corner[axis]);
      }
    const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const radius = Math.max(1e-6, Math.hypot(...subtract(max, min)) / 2);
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
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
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
    const floor = min[2] - radius * 0.003;
    const reach = Math.max(max[0] - min[0], max[1] - min[1], 1e-6) * 0.85;
    const height = Math.max(max[2] - floor, 1e-6) / 2;
    gl.bindFramebuffer(gl.FRAMEBUFFER, contactBuffers[0]!);
    gl.viewport(0, 0, CONTACT_SIZE, CONTACT_SIZE);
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
        gl.uniform2f(at("stride"), dx / CONTACT_SIZE, dy / CONTACT_SIZE);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    return {
      shadowMap,
      contact: contacts[0]!,
      model,
      explode,
      section,
      min,
      max,
      center,
      radius,
      matrix,
      floor,
      reach,
    };
  }

  /**
   * Covers the solid that a section opens. Behind a spot on the cut, each closed part has one more
   * inside surface than outside ones if the spot is in the part, and equally many if it is not. So
   * their difference, counted in the stencil buffer, is how many parts the cut goes through there.
   */
  function drawCutFaces(
    { opaque }: CadGpuModel,
    explode: number,
    section: CadSection,
    { center, radius }: NonNullable<typeof shadows>,
    matrix: Float32Array,
    surface: ReturnType<typeof use>,
  ) {
    const { normal, offset } = section;
    const { right, up } = cameraFrame({
      target: center,
      azimuth: Math.atan2(normal[1], normal[0]),
      elevation: Math.atan2(normal[2], Math.hypot(normal[0], normal[1])),
      distance: 0,
    });
    /** Sets the depth of every covered spot, to the plane's or to the farthest there is. */
    const setDepth = (farthest: boolean) => {
      const at = use("cut");
      gl.uniformMatrix4fv(at("viewProjection"), false, matrix);
      gl.uniform3f(at("center"), ...add(center, normal, offset - dot(normal, center)));
      gl.uniform3f(at("across"), ...add([0, 0, 0], right, radius * 1.1));
      gl.uniform3f(at("along"), ...add([0, 0, 0], up, radius * 1.1));
      if (farthest) gl.depthRange(1, 1);
      gl.depthFunc(gl.ALWAYS);
      gl.colorMask(false, false, false, false);
      gl.bindVertexArray(empty);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.colorMask(true, true, true, true);
      gl.depthFunc(gl.LEQUAL);
      gl.depthRange(0, 1);
    };

    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.ALWAYS, 0, 0xff);
    gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.DECR_WRAP, gl.DECR_WRAP);
    gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.INCR_WRAP, gl.INCR_WRAP);
    gl.colorMask(false, false, false, false);
    gl.depthMask(false);
    const count = use("depth", section);
    gl.uniformMatrix4fv(count("viewProjection"), false, matrix);
    gl.uniform1f(count("explode"), explode);
    drawBatches(opaque, gl.TRIANGLES);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);

    // Of the parts the cut goes through, the one that ends first gives the cut face its color.
    gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    setDepth(true);
    use("surface", section);
    gl.uniform1f(surface("cutFace"), 1);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT);
    drawBatches(opaque, gl.TRIANGLES, surface("faceColor"));
    gl.disable(gl.CULL_FACE);
    gl.uniform1f(surface("cutFace"), 0);
    // What is drawn from here on is hidden behind the cut face.
    setDepth(false);
    gl.disable(gl.STENCIL_TEST);
    use("surface", section);
  }

  // What the highlight buffers currently hold.
  let highlighted: ReturnType<typeof writeHighlights> | null = null;
  function writeHighlights(model: CadGpuModel, explode: number, highlights: CadHighlights) {
    const { geometry } = model;
    const { hovered, selected, measured } = highlights;
    const states = new Float32Array(geometry.header.parts.length);
    const faces: Array<{ entity: CadEntity; state: number; paint: CadColor | null }> = [];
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
      ...(hovered ? [[hovered, 1, CAD_LOOK.hover] as const] : []),
      ...selected.map((each) => [each, 2, CAD_LOOK.selection] as const),
    ]) {
      if (entity.kind === "part") states[model.instanceOf[entity.part]!] = state;
      else if (entity.kind === "face") {
        const { faceColors } = geometry.header.parts[entity.part]!;
        const paint = faceColors.find(({ face }) => face === entity.index)?.color ?? null;
        faces.push({ entity, state, paint });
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
      addLine(ends, CAD_LOOK.measure.color, CAD_LOOK.measure.width);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, model.states);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, states);
    gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(segments), gl.DYNAMIC_DRAW);
    return { model, explode, highlights, faces, lines, occluded };
  }

  /** Draws one frame. The size is in device pixels, `ratio` of them per CSS pixel. */
  function draw(
    model: CadGpuModel,
    { camera, explode, section, highlights }: CadScene,
    { width, height, ratio }: { width: number; height: number; ratio: number },
  ) {
    if (targets?.width !== width || targets.height !== height) {
      targets?.free();
      targets = null;
      targets = createTargets(width, height);
    }
    if (shadows?.model !== model || shadows.explode !== explode || shadows.section !== section)
      shadows = drawShadows(model, explode, section);
    if (
      highlighted?.model !== model ||
      highlighted.explode !== explode ||
      highlighted.highlights !== highlights
    )
      highlighted = writeHighlights(model, explode, highlights);

    const { eye, up, back } = cameraFrame(camera);
    const aspect = width / height;
    const floorRadius = model.geometry.diagonal * (CAD_LOOK.floor?.radius ?? 0);
    const away = Math.hypot(...subtract(eye, shadows.center));
    const far = away + Math.max(shadows.radius, floorRadius * Math.SQRT2) * 1.05;
    // As far out as the model and the floor in view allow, because depth is then most precise.
    let nearest = Infinity;
    for (const x of [shadows.min[0], shadows.max[0]])
      for (const y of [shadows.min[1], shadows.max[1]])
        for (const z of [shadows.min[2], shadows.max[2]])
          nearest = Math.min(nearest, dot(subtract(eye, [x, y, z]), back));
    const aboveFloor = eye[2] - shadows.floor;
    // The floor comes closest at the bottom of the picture.
    const drop = back[2] + up[2] * TAN_HALF_FOV;
    if (floorRadius > 0 && aboveFloor > 0 && drop > 0)
      nearest = Math.min(nearest, aboveFloor / drop);
    const near = Math.max(nearest * 0.99, camera.distance * 0.005);
    const matrix = viewProjection(camera, aspect, near, far);

    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.multisampled);
    gl.viewport(0, 0, width, height);
    gl.clearColor(...hexToRgb(CAD_LOOK.background), 1);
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
    gl.uniform1f(surface("cutFace"), 0);
    drawBatches(model.opaque, gl.TRIANGLES, surface("faceColor"));
    // From the side it keeps, a section is only ever seen from behind.
    const showsCut = section !== null && dot(eye, section.normal) > section.offset;
    if (showsCut) drawCutFaces(model, explode, section, shadows, matrix, surface);
    const { faces } = highlighted;
    const drawFaces = (seeThrough: boolean) => {
      gl.bindVertexArray(model.partArray);
      for (const { entity, state, paint } of faces) {
        const { mesh, color } = model.geometry.header.parts[entity.part]!;
        if ((paint ?? color)[3] < 255 !== seeThrough) continue;
        const { start, end } = entityRange(model.geometry, entity);
        gl.uniform4fv(surface("faceColor"), paint?.map((channel) => channel / 255) ?? [0, 0, 0, 0]);
        model.pointAt(mesh, model.instanceOf[entity.part]!, false);
        gl.uniform1f(surface("faceState"), state);
        const first = model.geometry.header.meshes[mesh]!.indices.start + start;
        gl.drawElementsInstanced(gl.TRIANGLES, end - start, gl.UNSIGNED_INT, first * 4, 1);
      }
      gl.uniform1f(surface("faceState"), 0);
    };
    drawFaces(false);

    if (CAD_LOOK.floor && eye[2] > shadows.floor) {
      const at = use("floor");
      gl.uniformMatrix4fv(at("viewProjection"), false, matrix);
      gl.uniform4f(at("disc"), shadows.center[0], shadows.center[1], shadows.floor, floorRadius);
      gl.uniform1f(at("contactScale"), floorRadius / shadows.reach);
      bindTexture(0, shadows.contact, at("contact"));
      gl.bindVertexArray(empty);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE);
    gl.depthMask(false);
    const edges = use("edges", section);
    gl.uniformMatrix4fv(edges("viewProjection"), false, matrix);
    gl.uniform1f(edges("explode"), explode);
    gl.uniform2f(edges("scale"), height / (2 * TAN_HALF_FOV), CAD_LOOK.edges.fullAtSize * ratio);
    drawBatches(model.edges, gl.LINE_STRIP);

    if (model.translucent.length > 0) {
      // Only the nearest see-through surface is drawn, so their order does not matter.
      use("surface", section);
      bindTexture(0, shadows.shadowMap, surface("shadowMap"));
      gl.depthMask(true);
      gl.uniform1f(surface("cutFace"), showsCut ? 1 : 0);
      gl.colorMask(false, false, false, false);
      drawBatches(model.translucent, gl.TRIANGLES, surface("faceColor"));
      gl.colorMask(true, true, true, true);
      drawBatches(model.translucent, gl.TRIANGLES, surface("faceColor"));
      gl.uniform1f(surface("cutFace"), 0);
      drawFaces(true);
    }
    gl.disable(gl.BLEND);
    gl.disable(gl.POLYGON_OFFSET_FILL);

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
    gl.uniform2f(finish("range"), near, far);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  return {
    upload,
    draw,
    clear: () => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(...hexToRgb(CAD_LOOK.background), 1);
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
      if (shadows?.model === model) shadows = null;
      if (highlighted?.model === model) highlighted = null;
      model.free();
      gl.flush();
    },
  };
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
