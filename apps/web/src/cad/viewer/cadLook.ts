import type { CadHintVolume, Vec3 } from "./cadViewerTypes";

/**
 * Everything about how a model looks. Replace this file to change the look; nothing else holds a
 * color, a light or a material. Colors are sRGB hex.
 */
export interface CadLook {
  /** Where the model's soft shadow falls. The rest of the background is transparent. Null draws none. */
  readonly floor: {
    /** In model diagonals. */
    readonly radius: number;
    /** How dark the contact shadow gets, from 0 to 1. */
    readonly contactShadow: number;
  } | null;
  /** `shadow` is how much of the first light a part blocks, from 0 to 1. */
  readonly shadow: number;
  readonly lights: readonly [CadLight, ...Array<CadLight>];
  /** Reaches every surface from every direction. */
  readonly ambient: { readonly color: string; readonly power: number };
  readonly exposure: number;
  /**
   * GLSL. `surface` turns a part's linear color into a material, and `tone` turns linear light,
   * already multiplied by `exposure`, into linear display color.
   */
  readonly shader: string;
  /** The one matte material of every part in the clay view, whatever color it has. */
  readonly clay: { readonly color: string; readonly roughness: number };
  /** Darkens creases closer together than `radius`, in model diagonals. */
  readonly occlusion: { readonly radius: number; readonly strength: number };
  readonly edges: {
    readonly color: string;
    readonly opacity: number;
    /** Parts smaller than this many CSS pixels get fainter lines, so fasteners do not turn into scribble. */
    readonly fullAtSize: number;
    readonly faintest: number;
  };
  /** Beside the silhouette of dark parts, which a dark panel would swallow. Width is in CSS pixels. */
  readonly rim: { readonly color: string; readonly opacity: number; readonly width: number };
  /** The cut faces of a section take this much of `color`. */
  readonly section: { readonly color: string; readonly mix: number };
  readonly hover: CadHighlight;
  readonly selection: CadHighlight;
  /** While some parts are in focus. */
  readonly focus: {
    /** How much of the other parts and of their lines still covers what is behind the canvas. */
    readonly faded: number;
    readonly fadedEdges: number;
    /** Of a part that is faded and hovered. */
    readonly fadedHover: number;
    readonly marked: { readonly color: string; readonly mix: number };
  };
  /** The casing keeps the line visible on light parts and in a light theme. */
  readonly measure: { readonly color: string; readonly width: number; readonly casing: string };
  /** What an edit would cut away or add. Lengths are in CSS pixels. */
  readonly hint: Readonly<Record<CadHintVolume["effect"], CadHintLook>> & {
    readonly width: number;
  };
}

interface CadHintLook {
  readonly color: string;
  /** How much of what is behind it the color covers, where it is in sight and where it is not. */
  readonly inSight: number;
  readonly hidden: number;
  /** Of the hidden outline. Zero for a solid one. Tells the two apart without their colors. */
  readonly dash: number;
}

interface CadLight {
  /** From the model toward the light. */
  readonly direction: Vec3;
  readonly color: string;
  /** How bright a white surface facing it gets, where 3.14 is white. */
  readonly power: number;
  /** Solid angle in steradians. A larger light gives softer shading and wider highlights. */
  readonly size: number;
}

interface CadHighlight {
  readonly color: string;
  /** How much of a part's or face's own color is replaced, from 0 to 1. */
  readonly mix: number;
  readonly edgeColor: string;
  /** Of a highlighted edge, in CSS pixels. */
  readonly edgeWidth: number;
}

/** Studio: real part colors on the panel itself, under a large soft light from above. */
export const CAD_LOOK: CadLook = {
  floor: { radius: 1.05, contactShadow: 0.2 },
  shadow: 0.9,
  lights: [
    { direction: [2.2, -3, 5], color: "#fff6ea", power: 1.7, size: 0.02 },
    { direction: [-4, 4, 2.2], color: "#c8d8ff", power: 1, size: 0.02 },
    { direction: [0, 0, 1], color: "#ffffff", power: 3.1, size: 1 },
    { direction: [-7, -3, 2.5], color: "#e4ecff", power: 0.8, size: 0.29 },
    { direction: [6, -5, 2], color: "#fff0dd", power: 0.5, size: 0.15 },
    { direction: [2, 7, 2], color: "#c3d3ff", power: 0.45, size: 0.25 },
    // Only undersides see this one. Without it a view from below is black.
    { direction: [0, 0, -1], color: "#aab6cc", power: 1, size: 2 },
  ],
  ambient: { color: "#c8d0e0", power: 0.12 },
  exposure: 0.92,
  shader: /* glsl */ `
    Material surface(vec3 color) {
      // Onshape's default for unpainted aluminum is a light blue gray.
      vec3 shown = toSrgb(color);
      bool aluminum = shown.r > 0.6 && shown.b >= shown.r && shown.b - shown.r < 0.25;
      if (aluminum) return Material(vec3(0.42, 0.456, 0.509), 0.55, 0.42);
      return Material(color, 0.05, 0.6);
    }
    // The ACES filmic curve, as fitted by Stephen Hill.
    vec3 tone(vec3 light) {
      vec3 v = mat3(0.59719, 0.076, 0.0284, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * light / 0.6;
      v = (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
      return clamp(mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * v, 0.0, 1.0);
    }`,
  clay: { color: "#cfcac2", roughness: 0.85 },
  occlusion: { radius: 0.03, strength: 1 },
  edges: { color: "#05070a", opacity: 0.8, fullAtSize: 65, faintest: 0.12 },
  rim: { color: "#a3a9b4", opacity: 0.45, width: 1 },
  section: { color: "#4c7dff", mix: 0.3 },
  hover: { color: "#7d9fff", mix: 0.35, edgeColor: "#9db8ff", edgeWidth: 2 },
  selection: { color: "#4c7dff", mix: 0.9, edgeColor: "#9db8ff", edgeWidth: 3 },
  focus: {
    faded: 0.35,
    fadedEdges: 0.6,
    fadedHover: 0.6,
    marked: { color: "#f08a24", mix: 0.85 },
  },
  measure: { color: "#ffffff", width: 1.5, casing: "#05070a" },
  hint: {
    cut: { color: "#e5484d", inSight: 0.6, hidden: 0.2, dash: 7 },
    add: { color: "#30a46c", inSight: 0.4, hidden: 0.2, dash: 0 },
    mark: { color: "#f08a24", inSight: 0.4, hidden: 0.2, dash: 0 },
    width: 1.5,
  },
};
