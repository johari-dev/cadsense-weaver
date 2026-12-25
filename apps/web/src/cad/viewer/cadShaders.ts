import type { CadLook } from "./cadLook";

/** The first light's shadow map covers the model, one side this many pixels. */
export const SHADOW_SIZE = 4096;
export const CONTACT_SIZE = 1024;

const HEAD = /* glsl */ `#version 300 es
#extension GL_ANGLE_clip_cull_distance : enable
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DShadow;
vec3 toLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 toSrgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
`;

/**
 * Drops what is on the far side of a section's plane, for programs that call `clip` once per vertex.
 * The GPU does it, or in browsers that cannot ask it to, every pixel.
 */
const CLIP = /* glsl */ `
/** All zero without a section, which keeps everything. */
uniform vec4 plane;
#ifdef GL_ANGLE_clip_cull_distance
out highp float gl_ClipDistance[1];
void clip(vec3 world) { gl_ClipDistance[0] = plane.w - dot(world, plane.xyz); }
#else
out float inside;
void clip(vec3 world) { inside = plane.w - dot(world, plane.xyz); }
#endif`;
const CLIPPED = /* glsl */ `
#ifdef GL_ANGLE_clip_cull_distance
void clipped() {}
#else
in float inside;
void clipped() { if (inside < 0.0) discard; }
#endif`;

/** Places a mesh vertex for one part. Attribute locations are shared by every program that draws parts. */
const PART = /* glsl */ `
layout(location = 0) in vec3 position;
layout(location = 2) in vec4 row0;
layout(location = 3) in vec4 row1;
layout(location = 4) in vec4 row2;
layout(location = 5) in vec4 explodeAndSize;
uniform mat4 viewProjection;
uniform float explode;
vec3 placed() {
  vec4 p = vec4(position, 1.0);
  return vec3(dot(row0, p), dot(row1, p), dot(row2, p)) + explodeAndSize.xyz * explode;
}${CLIP}`;

/** A rectangle on a section's plane for each part it cuts. Drawn only where the part is solid. */
const CUT = /* glsl */ `${HEAD}
layout(location = 0) in vec4 area;
layout(location = 1) in vec4 partColor;
layout(location = 2) in float partState;
uniform mat4 viewProjection;
uniform vec3 origin;
uniform vec3 across;
uniform vec3 along;
out vec3 world;
flat out vec4 base;
flat out float state;
void main() {
  vec2 at = mix(area.xy, area.zw, vec2(gl_VertexID & 1, gl_VertexID >> 1));
  world = origin + across * at.x + along * at.y;
  base = partColor;
  state = partState;
  gl_Position = viewProjection * vec4(world, 1.0);
}`;

/** Hides the steps between 8-bit colors, which show in dark gradients, with noise too faint to see. */
const DITHER = /* glsl */ `
float speckle() { return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))); }
vec4 dithered(vec3 color, float alpha) { return vec4(color + (speckle() - 0.5) / 255.0, alpha); }`;

const FULL_SCREEN = `${HEAD}
out vec2 uv;
void main() {
  uv = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

const vec3 = (values: ReadonlyArray<number>) =>
  `vec3(${values.map((v) => v.toFixed(6)).join(",")})`;
const color = (hex: string) =>
  `toLinear(${vec3([1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255))})`;
const float = (value: number) => value.toFixed(6);

/**
 * Each light is a spherical Gaussian: a soft spot on the sky with closed forms for both diffuse and
 * glossy reflection, so large studio lights need no environment map and no extra passes.
 */
const lighting = (look: CadLook) => /* glsl */ `
struct Material { vec3 color; float metalness; float roughness; };
${look.shader}
/** Whether every part is drawn as if it were made of clay. */
uniform bool clay;
Material materialOf(vec3 partColor) {
  if (clay) return Material(${color(look.clay.color)}, 0.0, ${float(look.clay.roughness)});
  return surface(toLinear(partColor));
}
/** How dark a part's own color is, whatever light falls on it, and that there is a part. */
vec2 darknessOf(Material m) {
  vec3 own = toSrgb(m.color);
  return vec2(1.0 - smoothstep(0.15, 0.3, max(own.r, max(own.g, own.b))), 1.0);
}
uniform highp sampler2DShadow shadowMap;
uniform mat4 shadowMatrix;

float diffuseShare(vec3 axis, float sharpness, vec3 normal) {
  float facing = dot(axis, normal);
  float e = exp(-sharpness), e2 = e * e, r = 1.0 / sharpness;
  float scale = 1.0 + 2.0 * e2 - r, bias = (e - e2) * r - e2;
  float x = sqrt(1.0 - scale), x0 = 0.36 * facing, x1 = x / (4.0 * 0.36), n = x0 + x1;
  return max(0.0, scale * (abs(x0) <= x1 ? n * n / x : clamp(facing, 0.0, 1.0)) + bias);
}

vec3 light(Material m, vec3 axis, vec3 power, float size, vec3 n, vec3 v, float visible) {
  float sharpness = 6.283185 / size;
  float facingEye = max(dot(n, v), 1e-3);
  vec3 diffuse = m.color * (1.0 - m.metalness) * diffuseShare(axis, sharpness, n) / 3.141593;
  float a2 = pow(m.roughness, 4.0);
  vec3 mirror = reflect(-v, n);
  float lobe = 2.0 / a2 / (4.0 * facingEye);
  float sum = length(lobe * mirror + sharpness * axis);
  float shine = 2.0 / a2 / 6.283185 * sharpness * exp(sum - lobe - sharpness) * (1.0 - exp(-2.0 * sum)) / sum;
  float facingLight = clamp(dot(n, mirror), 0.0, 1.0);
  float masking = 1.0 / ((facingLight + sqrt(a2 + (1.0 - a2) * facingLight * facingLight))
    * (facingEye + sqrt(a2 + (1.0 - a2) * facingEye * facingEye)));
  vec3 f0 = mix(vec3(0.04), m.color, m.metalness);
  vec3 fresnel = f0 + (1.0 - f0) * pow(1.0 - clamp(dot(normalize(v + mirror), mirror), 0.0, 1.0), 5.0);
  return (diffuse + fresnel * shine * masking * facingLight) * power * visible;
}

float shadow(vec3 world) {
  vec4 p = shadowMatrix * vec4(world, 1.0);
  vec3 at = p.xyz * 0.5 + 0.5;
  float lit = 0.0;
  for (int i = 0; i < 16; i++)
    lit += texture(shadowMap, vec3(at.xy + (vec2(i & 3, i >> 2) - 1.5) * 1.6 / float(${SHADOW_SIZE}), at.z));
  return 1.0 - ${float(look.shadow)} * (1.0 - lit / 16.0);
}

vec3 lit(Material m, vec3 world, vec3 n, vec3 v) {
  vec3 sum = m.color * ${color(look.ambient.color)} * ${float(look.ambient.power / Math.PI)};
  ${look.lights
    .map(({ direction, color: hue, power, size }, index) => {
      const length = Math.hypot(...direction);
      return `sum += light(m, ${vec3(direction.map((d) => d / length))}, ${color(hue)} * ${float(power)}, ${float(size)}, n, v, ${index === 0 ? "shadow(world)" : "1.0"});`;
    })
    .join("\n  ")}
  return toSrgb(tone(sum * ${float(look.exposure)}));
}`;

/**
 * What a part's state says: 0, 4 if it is faded or 8 if it is marked, plus 1 if it is hovered or 2 if
 * it is selected. See `writeHighlights`.
 */
const FADED = /* glsl */ `
bool isFaded(float state) { return state > 3.5 && state < 5.5; }`;

const highlight = ({ hover, selection, focus }: CadLook) => /* glsl */ `${FADED}
/** Metal shows what it reflects more than its color, so a tint takes that away too. */
Material tinted(Material m, vec3 color, float share) {
  return Material(mix(m.color, color, share), m.metalness * (1.0 - share), m.roughness);
}
Material highlighted(Material m, float state) {
  float mark = mod(state, 4.0);
  if (mark > 1.5) return tinted(m, ${color(selection.color)}, ${float(selection.mix)});
  if (state > 7.5) m = tinted(m, ${color(focus.marked.color)}, ${float(focus.marked.mix)});
  if (mark > 0.5) return tinted(m, ${color(hover.color)}, ${float(hover.mix)});
  return m;
}
/**
 * A faded part still hides what is behind it, but lets the page behind the canvas through. Solid
 * surfaces are not blended, so their color is multiplied by their alpha here.
 */
vec4 faded(vec4 color, float state) {
  if (!isFaded(state)) return color;
  float share = state > 4.5 ? ${float(focus.fadedHover)} : ${float(focus.faded)};
  return color.a < 1.0 ? vec4(color.rgb, color.a * share) : color * share;
}`;

export const shaders = (look: CadLook) =>
  ({
    surface: [
      `${HEAD}${PART}
layout(location = 1) in vec3 normal;
layout(location = 6) in vec4 partColor;
layout(location = 7) in float partState;
/** A painted face's color. Its last number is 0 when the part's own color applies. */
uniform vec4 faceColor;
/** For a highlighted face, drawn again over its part. */
uniform float faceState;
out vec3 world;
out vec3 facing;
flat out vec4 base;
flat out float state;
void main() {
  world = placed();
  facing = vec3(dot(row0.xyz, normal), dot(row1.xyz, normal), dot(row2.xyz, normal));
  base = faceColor.a > 0.0 ? faceColor : partColor;
  float mark = mod(partState, 4.0);
  state = partState - mark + max(faceState, mark);
  gl_Position = viewProjection * vec4(world, 1.0);
  clip(world);
}`,
      `${HEAD}${CLIPPED}${DITHER}${lighting(look)}${highlight(look)}
in vec3 world;
in vec3 facing;
flat in vec4 base;
flat in float state;
uniform vec3 eye;
layout(location = 0) out vec4 result;
layout(location = 1) out vec2 darkness;
void main() {
  clipped();
  Material material = highlighted(materialOf(base.rgb), state);
  darkness = darknessOf(material);
  vec3 n = normalize(facing), v = normalize(eye - world);
  if (dot(n, v) < 0.0) n = -n;
  result = faded(dithered(lit(material, world, n, v), base.a), state);
}`,
    ],
    depth: [
      `${HEAD}${PART}
out float height;
void main() {
  vec3 world = placed();
  gl_Position = viewProjection * vec4(world, 1.0);
  clip(world);
  height = gl_Position.z * 0.5 + 0.5;
}`,
      `${HEAD}${CLIPPED}
in float height;
layout(location = 0) out vec4 result;
/** Nothing, but a program must have one to draw while the picture's darkness is attached. */
layout(location = 1) out vec2 darkness;
void main() { clipped(); darkness = vec2(0.0); result = vec4(pow(1.0 - clamp(height, 0.0, 1.0), 2.2)); }`,
    ],
    edges: [
      `${HEAD}${PART}${FADED}
layout(location = 7) in float partState;
/** Pixels per meter at a depth of one, and the size in pixels at which lines reach full strength. */
uniform vec2 scale;
out float strength;
void main() {
  vec3 world = placed();
  gl_Position = viewProjection * vec4(world, 1.0);
  clip(world);
  strength = clamp(explodeAndSize.w * scale.x / gl_Position.w / scale.y, ${float(look.edges.faintest)}, 1.0);
  if (isFaded(partState)) strength *= ${float(look.focus.fadedEdges)};
}`,
      `${HEAD}${CLIPPED}
in float strength;
out vec4 result;
void main() { clipped(); result = vec4(toSrgb(${color(look.edges.color)}), strength * ${float(look.edges.opacity)}); }`,
    ],
    /** Which part and which corner of its mesh every pixel shows, both counted from one. */
    numbers: [
      `${HEAD}${PART}
/** Of the first part in this draw. */
uniform int firstPart;
uniform vec3 eye;
/** How many times to bring the depth forward. The place stays, so that every pass rounds it alike. */
uniform float nudges;
/** How far each time, but at least three steps of a 24-bit depth buffer. */
uniform float rounding;
flat out uvec2 number;
void main() {
  vec3 world = placed();
  gl_Position = viewProjection * vec4(world - eye, 1.0);
  gl_Position.z -= nudges * max(rounding, 3.0 * exp2(-23.0) * gl_Position.w);
  clip(world);
  number = uvec2(firstPart + gl_InstanceID, gl_VertexID) + 1u;
}`,
      `${HEAD}${CLIPPED}
flat in uvec2 number;
out uvec2 result;
void main() { clipped(); result = number; }`,
    ],
    /** The cut faces that a section gives to parts. */
    cut: [
      CUT,
      `${HEAD}${DITHER}${lighting(look)}${highlight(look)}
in vec3 world;
flat in vec4 base;
flat in float state;
uniform vec3 eye;
uniform vec3 normal;
layout(location = 0) out vec4 result;
layout(location = 1) out vec2 darkness;
void main() {
  Material material = highlighted(materialOf(base.rgb), state);
  material = tinted(material, ${color(look.section.color)}, ${float(look.section.mix)});
  darkness = darknessOf(material);
  result = faded(dithered(lit(material, world, normal, normalize(eye - world)), base.a), state);
}`,
    ],
    /** Only their depth. */
    cutDepth: [
      CUT,
      `${HEAD}
void main() {}`,
    ],
    lines: [
      `${HEAD}${CLIP}
layout(location = 0) in vec3 from;
layout(location = 1) in vec3 to;
/** How far along its line each end is. Only dashed lines give it. */
layout(location = 2) in vec2 travelled;
uniform mat4 viewProjection;
uniform vec3 eye;
uniform vec2 viewport;
uniform float width;
out float travel;
void main() {
  // The six corners of a box around the segment, half a width longer at each end to fill the joints.
  float end = float(gl_VertexID == 1 || gl_VertexID == 3 || gl_VertexID == 4);
  float side = float(gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5) * 2.0 - 1.0;
  // Slightly toward the eye, which does not move it on screen, so the line does not sink into the
  // curved surfaces beside it.
  vec4 a = viewProjection * vec4(mix(from, eye, 0.002), 1.0);
  vec4 b = viewProjection * vec4(mix(to, eye, 0.002), 1.0);
  // Points behind the eye have no place on screen, so shorten the segment to end in front of it.
  float least = 1e-5;
  vec2 kept = vec2(0.0, 1.0);
  if (a.w < least && b.w > least) kept.x = (least - a.w) / (b.w - a.w);
  if (b.w < least && a.w > least) kept.y = (a.w - least) / (a.w - b.w);
  clip(mix(from, to, end < 0.5 ? kept.x : kept.y));
  vec4 whole = a;
  a = mix(whole, b, kept.x);
  b = mix(whole, b, kept.y);
  vec2 along = (b.xy / b.w - a.xy / a.w) * viewport;
  along = length(along) > 1e-6 ? normalize(along) : vec2(1.0, 0.0);
  travel = mix(travelled.x, travelled.y, end < 0.5 ? kept.x : kept.y);
  vec4 p = mix(a, b, end);
  p.xy += (vec2(-along.y, along.x) * side + along * (end * 2.0 - 1.0)) * width / viewport * p.w;
  gl_Position = p;
}`,
      `${HEAD}${CLIPPED}
uniform vec3 color;
/** The length of a dash and the gap after it, or zero for a solid line. */
uniform float dash;
in float travel;
out vec4 result;
void main() {
  clipped();
  if (dash > 0.0 && fract(travel / dash) > 0.6) discard;
  result = vec4(color, 1.0);
}`,
    ],
    /** One color over the picture. */
    tint: [
      `${HEAD}
layout(location = 0) in vec3 position;
uniform mat4 viewProjection;
uniform vec3 eye;
/** What share of its way to the eye a point moves, so that a face it lies on does not hide it. */
uniform float nearer;
void main() { gl_Position = viewProjection * vec4(mix(position, eye, nearer), 1.0); }`,
      `${HEAD}
uniform vec4 color;
out vec4 result;
void main() { result = color; }`,
    ],
    floor: [
      `${HEAD}
uniform mat4 viewProjection;
/** Center, height and radius. */
uniform vec4 disc;
out vec2 offset;
void main() {
  offset = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  gl_Position = viewProjection * vec4(disc.xy + offset * disc.w, disc.z, 1.0);
}`,
      `${HEAD}${DITHER}
in vec2 offset;
uniform sampler2D contact;
/** From this disc to the square the contact shadow covers. */
uniform float contactScale;
out vec4 result;
void main() {
  float dark = min(texture(contact, offset * contactScale * 0.5 + 0.5).r * 1.5, 1.0) * ${float(look.floor?.contactShadow ?? 0)};
  result = vec4(vec3(0.0), max(dark + (speckle() - 0.5) / 255.0, 0.0));
}`,
    ],
    blur: [
      FULL_SCREEN,
      `${HEAD}
in vec2 uv;
uniform sampler2D source;
uniform vec2 stride;
out vec4 result;
void main() {
  float sum = 0.0, weight = 0.0;
  for (int i = -12; i <= 12; i++) {
    float w = exp(-float(i * i) / 60.0);
    sum += texture(source, uv + stride * float(i)).r * w;
    weight += w;
  }
  result = vec4(sum / weight);
}`,
    ],
    /** Writes how open each spot is to its surroundings, and its distance, at half resolution. */
    occlusion: [
      FULL_SCREEN,
      `${HEAD}${DITHER}
uniform sampler2D depthMap;
uniform vec2 range;
/** The picture's size at a depth of one. */
uniform vec2 extent;
uniform float radius;
out vec4 result;
float distanceAt(ivec2 p) {
  float z = texelFetch(depthMap, clamp(p, ivec2(0), textureSize(depthMap, 0) - 1), 0).r * 2.0 - 1.0;
  return 2.0 * range.x * range.y / (range.y + range.x - z * (range.y - range.x));
}
vec3 viewed(ivec2 p) {
  float d = distanceAt(p);
  return vec3(((vec2(p) + 0.5) / vec2(textureSize(depthMap, 0)) - 0.5) * extent * d, -d);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * 2;
  vec3 at = viewed(p);
  if (-at.z > range.y * 0.999) { result = vec4(1.0, -at.z, 0.0, 0.0); return; }
  // The nearer neighbor on each side is the one on the same surface.
  vec3 l = at - viewed(p - ivec2(1, 0)), r = viewed(p + ivec2(1, 0)) - at;
  vec3 d = at - viewed(p - ivec2(0, 1)), u = viewed(p + ivec2(0, 1)) - at;
  vec3 n = normalize(cross(abs(l.z) < abs(r.z) ? l : r, abs(d.z) < abs(u.z) ? d : u));
  float pixels = min(radius / (extent.y * -at.z) * float(textureSize(depthMap, 0).y), 160.0);
  float turn = speckle() * 6.283185;
  float sum = 0.0;
  for (int i = 0; i < 14; i++) {
    float share = (float(i) + 0.5) / 14.0, angle = float(i) * 2.399963 + turn;
    vec3 v = viewed(p + ivec2(vec2(cos(angle), sin(angle)) * share * pixels)) - at;
    float length2 = dot(v, v);
    float fade = max(0.0, 1.0 - length2 / (radius * radius));
    sum += max(0.0, dot(v, n) / sqrt(length2 + 1e-12) - 0.08) * fade;
  }
  result = vec4(clamp(1.0 - sum / 14.0 * 2.2 * ${float(look.occlusion.strength)}, 0.0, 1.0), -at.z, 0.0, 0.0);
}`,
    ],
    /** Smooths occlusion along one axis without crossing from one surface to another. */
    smooth: [
      FULL_SCREEN,
      `${HEAD}
uniform sampler2D source;
uniform ivec2 stride;
out vec4 result;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 center = texelFetch(source, p, 0).rg;
  float sum = 0.0, weight = 0.0;
  for (int i = -3; i <= 3; i++) {
    vec2 s = texelFetch(source, clamp(p + stride * i, ivec2(0), textureSize(source, 0) - 1), 0).rg;
    float w = exp(-float(i * i) / 6.0) * max(0.0, 1.0 - abs(s.g - center.g) / center.g * 60.0);
    sum += s.r * w;
    weight += w;
  }
  result = vec4(sum / max(weight, 1e-4), center.g, 0.0, 0.0);
}`,
    ],
    /** Darkens the finished picture by its occlusion. Colors are already multiplied by their alpha. */
    finish: [
      FULL_SCREEN,
      `${HEAD}${DITHER}
uniform sampler2D picture;
uniform sampler2D depthMap;
uniform sampler2D occlusion;
uniform sampler2D darkness;
uniform vec2 range;
/** In pixels, at least one. */
uniform float rimWidth;
out vec4 result;
/** The way to one of eight spots around a pixel, some rim widths away. */
ivec2 around(int i, float widths) {
  float angle = float(i) * 0.785398;
  return ivec2(round(vec2(cos(angle), sin(angle)) * rimWidth * widths));
}
/** How much of the rim shows here: only right outside a part, and only where that part is dark. */
float rim(ivec2 p, float covered) {
  if (covered == 1.0) return 0.0;
  float beside = 0.0;
  for (int i = 0; i < 8; i++)
    beside = max(beside, texelFetch(picture, p + around(i, 1.0), 0).a);
  // No shadow on the floor is this dense.
  beside = smoothstep(0.4, 1.0, beside);
  if (beside == 0.0) return 0.0;
  // Two steps in, because the line on a silhouette lies half outside the part.
  vec2 found = vec2(0.0);
  for (int i = 0; i < 16; i++)
    found += texelFetch(darkness, p + around(i, i < 8 ? 1.0 : 2.0), 0).rg;
  if (found.g == 0.0) return 0.0;
  return beside * found.r / found.g * (1.0 - covered) * ${float(look.rim.opacity)};
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 drawn = texelFetch(picture, p, 0);
  vec3 color = drawn.rgb / max(drawn.a, 1.0 / 255.0);
  float z = texelFetch(depthMap, p, 0).r * 2.0 - 1.0;
  float d = 2.0 * range.x * range.y / (range.y + range.x - z * (range.y - range.x));
  vec2 at = (vec2(p) + 0.5) * 0.5 - 0.5;
  ivec2 corner = ivec2(floor(at));
  float sum = 0.0, weight = 0.0;
  for (int i = 0; i < 4; i++) {
    ivec2 step = ivec2(i & 1, i >> 1);
    vec2 s = texelFetch(occlusion, clamp(corner + step, ivec2(0), textureSize(occlusion, 0) - 1), 0).rg;
    vec2 share = 1.0 - abs(at - vec2(corner + step));
    float w = share.x * share.y / (1e-3 + abs(s.g - d) / d) + 1e-6;
    sum += s.r * w;
    weight += w;
  }
  float open = sum / weight;
  // What shows through the picture is darkened too, by covering it. The browser mixes sRGB colors.
  float alpha = 1.0 - (1.0 - drawn.a) * toSrgb(vec3(open)).r;
  vec3 shaded = dithered(toSrgb(toLinear(color) * open), 1.0).rgb * drawn.a;
  float edge = rim(p, drawn.a);
  result = vec4(shaded * (1.0 - edge) + toSrgb(${color(look.rim.color)}) * edge, alpha * (1.0 - edge) + edge);
}`,
    ],
  }) satisfies Record<string, readonly [vertex: string, fragment: string]>;

export type CadProgramName = keyof ReturnType<typeof shaders>;
